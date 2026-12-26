const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore, stableId } = require('../../src/main/store');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
const { EntryPersistenceAdapter } = require('../../src/main/entry-persistence-adapter');
const { SyncAccountError, SyncAccountService } = require('../../src/main/sync-account-service');
const { nextScheduledRefreshAt } = require('../../src/main/feed-refresh-scheduler');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-service-'));
  const store = new JsonStore(dir);
  store.load();
  return { dir, store };
}

async function setupWorker(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-sync-worker-'));
  const worker = new EntryQueryWorker(dir);
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  t.after(async () => {
    clearTimeout(store.cacheEnforcementTimer);
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.loadMetadata();
  const loaded = await worker.loadEntries(store.pendingLegacyEntries, { lightweight: true });
  store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  await store.installLoadedEntries(loaded.entries, loaded);
  return { dir, store, worker };
}

function input(overrides = {}) {
  return {
    id: 'sync:freshrss:test',
    provider: 'freshrss',
    displayName: 'Home FreshRSS',
    serverUrl: 'https://rss.example/',
    username: 'reader',
    credentials: { password: 'api-password' },
    ...overrides
  };
}

function emptyClient(overrides = {}) {
  return {
    testConnection: async () => ({ ok: true }),
    pull: async () => ({ subscriptions: [], categories: [], items: [] }),
    applyMutation: async () => ({ ok: true }),
    ...overrides
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test('enabling exclusive display on one account disables it on every other account', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount(input({ id: 'account-one', showOnlyThisAccount: true }));
  store.upsertSyncAccount(input({ id: 'account-two', username: 'other', showOnlyThisAccount: false }));
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });

  await service.updateAccount('account-two', { showOnlyThisAccount: true });

  const accounts = service.listAccounts();
  assert.equal(accounts.find((account) => account.id === 'account-one').showOnlyThisAccount, false);
  assert.equal(accounts.find((account) => account.id === 'account-two').showOnlyThisAccount, true);
});

test('disabling network keeps cached intent but blocks every sync network path and retry timer', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  let networkCalls = 0;
  const scheduled = [];
  const service = new SyncAccountService({
    store,
    setTimer: (callback, delay) => { scheduled.push({ callback, delay }); return scheduled.length; },
    clearTimer: () => {},
    clientFactory: () => emptyClient({ pull: async () => { networkCalls += 1; return { subscriptions: [], categories: [], items: [] }; } })
  });
  service.enqueue(input().id, 'entry.read', { remoteId: 'entry/locked', read: true });
  assert.equal(service.resumePendingMutations(), 1);
  assert.equal(scheduled.length, 1);

  service.setNetworkEnabled(false);

  assert.equal(service.resumePendingMutations(), 0);
  assert.throws(() => service.syncNow(input().id), (error) => error.code === 'SYNC_ACCOUNT_DISABLED');
  assert.throws(() => service.flush(input().id), (error) => error.code === 'SYNC_ACCOUNT_DISABLED');
  await assert.rejects(
    service.importSubscriptions(input().id, [{ xmlUrl: 'https://example.com/locked.xml' }]),
    (error) => error.code === 'SYNC_ACCOUNT_DISABLED'
  );
  assert.equal(networkCalls, 0);
  assert.equal(store.getData().syncMutationQueue.length, 1);
  assert.equal((await service.removeAccount(input().id)).removed, true);
});

test('disabling network aborts an in-flight pull without applying its snapshot and reactivation can sync again', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const started = deferred();
  let pulls = 0;
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: ({ signal }) => {
        pulls += 1;
        if (pulls > 1) return Promise.resolve({ subscriptions: [], categories: [], items: [] });
        started.resolve();
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
        }, { once: true }));
      }
    })
  });

  const syncing = service.syncNow(input().id);
  await started.promise;
  service.setNetworkEnabled(false);
  await assert.rejects(syncing, (error) => error.code === 'SYNC_ACCOUNT_DISABLED');
  assert.equal(store.getData().feeds.length, 0);
  assert.equal(store.getData().settings.sync.accounts[0].lastSyncAt || '', '');

  service.setNetworkEnabled(true);
  const recovered = await service.syncNow(input().id);
  assert.equal(recovered.ok, true);
  assert.equal(pulls, 2);
});

test('disabling network aborts an in-flight flush and keeps the mutation pending', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const started = deferred();
  let pushes = 0;
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      applyMutation: (_mutation, { signal }) => {
        pushes += 1;
        if (pushes > 1) return Promise.resolve({ ok: true });
        started.resolve();
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
        }, { once: true }));
      }
    })
  });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/abort', read: true });

  const flushing = service.flush(input().id);
  await started.promise;
  service.setNetworkEnabled(false);
  await assert.rejects(flushing, (error) => error.code === 'SYNC_ACCOUNT_DISABLED');
  assert.equal(store.getData().syncMutationQueue.length, 1);
  assert.equal(store.getData().syncMutationQueue[0].attempts, 0);

  service.setNetworkEnabled(true);
  const recovered = await service.flush(input().id);
  assert.equal(recovered.flushed, 1);
  assert.equal(store.getData().syncMutationQueue.length, 0);
});

test('disabling network aborts an in-flight OPML import before any local projection', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const started = deferred();
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      listSubscriptions: async () => [],
      importSubscriptions: (_opml, { signal }) => {
        started.resolve();
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
        }, { once: true }));
      }
    })
  });

  const importing = service.importSubscriptions(input().id, [{ xmlUrl: 'https://example.com/abort.xml' }]);
  await started.promise;
  service.setNetworkEnabled(false);
  await assert.rejects(importing, (error) => error.code === 'SYNC_ACCOUNT_DISABLED');
  assert.equal(store.getData().feeds.length, 0);
});

test('disabling network aborts an in-flight migration and preserves the local feed', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const localFeed = store.upsertFeed({
    title: 'Local feed', xmlUrl: 'https://example.com/local-abort.xml', category: 'Tech'
  });
  const started = deferred();
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      listSubscriptions: async () => [],
      importSubscriptions: (_opml, { signal }) => {
        started.resolve();
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
        }, { once: true }));
      }
    })
  });
  const preview = await service.previewFeedMigration({
    targetAccountId: input().id,
    feedIds: [localFeed.id]
  });

  const migrating = service.migrateFeedsToAccount({
    targetAccountId: input().id,
    feedIds: [localFeed.id],
    confirmationToken: preview.confirmationToken
  });
  await started.promise;
  service.setNetworkEnabled(false);
  await assert.rejects(migrating, (error) => error.code === 'SYNC_ACCOUNT_DISABLED');
  assert.ok(store.getData().feeds.some((feed) => feed.id === localFeed.id && !feed.accountId));
  assert.equal(store.getData().feeds.filter((feed) => feed.accountId === input().id).length, 0);
});

test('reconciles a timed-out OPML import as success when every subscription reached FreshRSS', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const urls = ['https://example.com/one.xml', 'https://example.com/two.xml'];
  let imported = false;
  let listCalls = 0;
  let pullCalls = 0;
  const remoteSubscriptions = () => urls.map((url) => ({ id: `feed/${url}`, url, title: url }));
  const service = new SyncAccountService({
    store,
    importReconcileAttempts: 3,
    importReconcileDelayMs: 0,
    sleep: async () => {},
    clientFactory: () => emptyClient({
      listSubscriptions: async () => {
        listCalls += 1;
        return imported ? remoteSubscriptions() : [];
      },
      importSubscriptions: async () => {
        imported = true;
        throw Object.assign(new Error('request deadline'), { code: 'FRESHRSS_TIMEOUT' });
      },
      pull: async () => {
        pullCalls += 1;
        return { subscriptions: remoteSubscriptions(), categories: [], items: [] };
      }
    })
  });

  const result = await service.importSubscriptions(input().id, urls.map((xmlUrl) => ({ xmlUrl })));

  assert.equal(result.added, 2);
  assert.equal(result.abnormal, 0);
  assert.equal(listCalls, 2);
  assert.equal(pullCalls, 1);
  assert.equal(store.getData().feeds.filter((feed) => feed.accountId === input().id).length, 2);
});

test('reconciles uncertain OPML server and response failures without posting the import twice', async (t) => {
  for (const clientCode of ['FRESHRSS_SERVER_ERROR', 'FRESHRSS_RESPONSE_TOO_LARGE']) {
    await t.test(clientCode, async (subtest) => {
      const { dir, store } = setup();
      subtest.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
      const url = `https://example.com/${clientCode}.xml`;
      let imported = false;
      let importCalls = 0;
      const remote = () => [{ id: `feed/${url}`, url, title: clientCode }];
      const service = new SyncAccountService({
        store,
        importReconcileAttempts: 2,
        importReconcileDelayMs: 0,
        sleep: async () => {},
        clientFactory: () => emptyClient({
          listSubscriptions: async () => imported ? remote() : [],
          importSubscriptions: async () => {
            importCalls += 1;
            imported = true;
            throw Object.assign(new Error('uncertain response'), { code: clientCode });
          },
          pull: async () => ({ subscriptions: remote(), categories: [], items: [] })
        })
      });

      const result = await service.importSubscriptions(input().id, [{ xmlUrl: url }]);

      assert.equal(result.added, 1);
      assert.equal(importCalls, 1);
    });
  }
});

test('network abort after an OPML post restores fail-close without starting reconciliation requests', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  let listCalls = 0;
  let service;
  service = new SyncAccountService({
    store,
    importReconcileAttempts: 3,
    importReconcileDelayMs: 0,
    sleep: async () => {},
    clientFactory: () => emptyClient({
      listSubscriptions: async () => { listCalls += 1; return []; },
      importSubscriptions: async () => {
        service.setNetworkEnabled(false);
        throw Object.assign(new Error('network abort'), { code: 'FRESHRSS_ABORTED' });
      }
    })
  });

  await assert.rejects(
    service.importSubscriptions(input().id, [{ xmlUrl: 'https://example.com/locked-after-post.xml' }]),
    (error) => error.code === 'SYNC_ACCOUNT_DISABLED'
  );
  assert.equal(listCalls, 1);
});

test('reports a stable partial import result after bounded reconciliation without resubmitting OPML', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const urls = ['https://example.com/one.xml', 'https://example.com/two.xml'];
  let listCalls = 0;
  let importCalls = 0;
  let sleeps = 0;
  const service = new SyncAccountService({
    store,
    importReconcileAttempts: 3,
    importReconcileDelayMs: 1,
    sleep: async () => { sleeps += 1; },
    clientFactory: () => emptyClient({
      listSubscriptions: async () => {
        listCalls += 1;
        return listCalls === 1 ? [] : [{ id: `feed/${urls[0]}`, url: urls[0] }];
      },
      importSubscriptions: async () => {
        importCalls += 1;
        throw Object.assign(new Error('socket closed'), { code: 'FRESHRSS_NETWORK_ERROR' });
      }
    })
  });

  await assert.rejects(
    service.importSubscriptions(input().id, urls.map((xmlUrl) => ({ xmlUrl }))),
    (error) => error instanceof SyncAccountError
      && error.code === 'SYNC_IMPORT_PARTIAL'
      && error.total === 2
      && error.confirmed === 1
      && error.missing === 1
  );
  assert.equal(importCalls, 1);
  assert.equal(listCalls, 4);
  assert.equal(sleeps, 2);
});

test('reports a stable import timeout after a bounded number of empty inventory checks', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  let listCalls = 0;
  const service = new SyncAccountService({
    store,
    importReconcileAttempts: 2,
    importReconcileDelayMs: 0,
    sleep: async () => {},
    clientFactory: () => emptyClient({
      listSubscriptions: async () => { listCalls += 1; return []; },
      importSubscriptions: async () => {
        throw Object.assign(new Error('request deadline'), { code: 'FRESHRSS_TIMEOUT' });
      }
    })
  });

  await assert.rejects(
    service.importSubscriptions(input().id, [{ xmlUrl: 'https://example.com/missing.xml' }]),
    (error) => error instanceof SyncAccountError
      && error.code === 'SYNC_IMPORT_TIMEOUT'
      && error.total === 1
      && error.confirmed === 0
      && error.missing === 1
  );
  assert.equal(listCalls, 3);
});

test('add validates before persistence, performs a pull-only first sync, and returns no credentials', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertFeed({ title: 'Local only', xmlUrl: 'https://local.example/feed.xml' });
  store.enqueueSyncMutation({
    idempotencyKey: 'pending-before-add',
    accountId: 'sync:freshrss:test',
    type: 'entry.read',
    payload: { remoteId: 'remote:1', read: true }
  });
  let tested = 0;
  let pushed = 0;
  let pulled = 0;
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      testConnection: async () => { tested += 1; return { ok: true }; },
      applyMutation: async () => { pushed += 1; },
      pull: async () => { pulled += 1; return { subscriptions: [], categories: [], items: [] }; }
    })
  });

  const result = await service.addAccount(input());

  assert.equal(tested, 1);
  assert.equal(pulled, 1);
  assert.equal(pushed, 0);
  assert.equal(result.account.status, 'ok');
  assert.equal(result.account.hasCredentials, true);
  assert.equal(Object.hasOwn(result.account, 'credentials'), false);
  assert.equal(store.getData().syncMutationQueue.length, 1);
  assert.equal(store.getData().feeds.some((feed) => feed.xmlUrl.includes('local.example')), true);
});

test('persisted syncing status keeps the last verified health after restart', (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), status: 'syncing', lastSyncAt: '2026-08-20T08:00:00.000Z' });
  store.upsertSyncAccount({ ...input({ id: 'never-synced', username: 'new-reader' }), status: 'syncing' });

  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });

  assert.equal(service.listAccounts().find((account) => account.id === input().id).status, 'ok');
  assert.equal(service.listAccounts().find((account) => account.id === 'never-synced').status, 'idle');
});

test('remote account scheduling state survives a store restart', (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({
    ...input(),
    lastAttemptAt: '2026-08-20T09:00:00.000Z',
    nextSyncAt: '2026-08-20T10:00:00.000Z',
    serverRetryAt: '2026-08-23T09:00:00.000Z',
    syncFailureCount: 3
  });
  store.writeNow();

  const reloaded = new JsonStore(dir);
  const account = reloaded.load().settings.sync.accounts[0];

  assert.equal(account.lastAttemptAt, '2026-08-20T09:00:00.000Z');
  assert.equal(account.nextSyncAt, '2026-08-20T10:00:00.000Z');
  assert.equal(account.serverRetryAt, '2026-08-23T09:00:00.000Z');
  assert.equal(account.syncFailureCount, 3);
});

test('failed add never persists an account', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      testConnection: async () => { const error = new Error('secret server response'); error.status = 401; throw error; }
    })
  });

  await assert.rejects(service.addAccount(input()), (error) => error.code === 'SYNC_AUTH_FAILED');
  assert.deepEqual(service.listAccounts(), []);
});

test('failed initial pull rolls back the account and any account-bound data', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let durableDeletes = 0;
  const withDurableEntryDelete = store.withDurableEntryDelete.bind(store);
  store.withDurableEntryDelete = async (remove) => {
    durableDeletes += 1;
    return withDurableEntryDelete(remove);
  };
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async () => { throw Object.assign(new Error('offline'), { code: 'FRESHRSS_NETWORK_ERROR' }); }
    })
  });

  await assert.rejects(service.addAccount(input()), (error) => error.code === 'SYNC_NETWORK_ERROR');
  assert.equal(durableDeletes, 1);
  assert.deepEqual(service.listAccounts(), []);
  assert.equal(store.getData().feeds.some((feed) => feed.accountId === input().id), false);
  assert.equal(store.getData().entries.some((entry) => entry.accountId === input().id), false);
});

test('maps FreshRSS client failures to stable sync error codes', async (t) => {
  const cases = [
    ['FRESHRSS_UNAUTHORIZED', 'SYNC_AUTH_FAILED'],
    ['FRESHRSS_AUTH_FAILED', 'SYNC_AUTH_FAILED'],
    ['FRESHRSS_RATE_LIMITED', 'SYNC_RATE_LIMITED'],
    ['FRESHRSS_NETWORK_ERROR', 'SYNC_NETWORK_ERROR'],
    ['FRESHRSS_TIMEOUT', 'SYNC_NETWORK_ERROR'],
    ['FRESHRSS_ABORTED', 'SYNC_NETWORK_ERROR']
  ];
  for (const [clientCode, expectedCode] of cases) {
    await t.test(clientCode, async (subtest) => {
      const { dir, store } = setup();
      subtest.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const service = new SyncAccountService({
        store,
        clientFactory: () => emptyClient({
          testConnection: async () => { throw Object.assign(new Error('private response'), { code: clientCode }); }
        })
      });

      await assert.rejects(service.addAccount(input()), (error) => error.code === expectedCode);
      assert.deepEqual(service.listAccounts(), []);
    });
  }
});

test('FreshRSS login stores the encrypted API password with the renewable session', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const service = new SyncAccountService({
    store,
    clientFactory: (account) => ({
      login: async (username, password) => {
        calls.push(['login', username, password]);
        return { auth: 'session-auth' };
      },
      listSubscriptions: async () => [],
      listTags: async () => [],
      listStreamContents: async () => ({ items: [] })
    })
  });

  await service.addAccount(input());

  assert.deepEqual(calls, [['login', 'reader', 'api-password']]);
  assert.deepEqual(store.getData().settings.sync.accounts[0].credentials, { password: 'api-password', auth: 'session-auth' });
  assert.doesNotMatch(JSON.stringify(service.listAccounts()), /session-auth|api-password/);
});

test('FreshRSS-style testConnection session keeps the API password for renewal', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      testConnection: async () => ({ ok: true, session: { auth: 'fresh-session-auth' } })
    })
  });

  const result = await service.addAccount(input());

  assert.equal(result.id, input().id);
  assert.deepEqual(store.getData().settings.sync.accounts[0].credentials, { password: 'api-password', auth: 'fresh-session-auth' });
  assert.doesNotMatch(JSON.stringify(service.listAccounts()), /fresh-session-auth|api-password/);
});

test('maps raw GReader subscriptions, categories and item state idempotently', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remoteItemId = 'tag:google.com,2005:reader/item/0000000000000042';
  const snapshot = {
    subscriptions: [{
      id: 'feed/https://example.com/feed.xml',
      title: 'Remote feed',
      htmlUrl: 'https://example.com/',
      iconUrl: 'https://rss.example/f.php?hash=remote-icon',
      categories: [{ id: 'user/-/label/Tech', label: 'Tech' }]
    }],
    categories: [{ id: 'user/-/label/Tech' }],
    items: [{
      id: remoteItemId,
      title: 'Remote article',
      author: 'Writer',
      origin: { streamId: 'feed/https://example.com/feed.xml', title: 'Remote feed' },
      alternate: [{ href: 'https://example.com/article' }],
      content: { content: '<p>Hello <b>world</b></p>' },
      published: 1786723200,
      categories: ['user/-/state/com.google/read', 'user/-/state/com.google/starred'],
      enclosure: [{ href: 'https://cdn.example/audio.mp3', type: 'audio/mpeg', length: '42' }]
    }]
  };
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient({ pull: async () => snapshot }) });

  await service.addAccount(input());
  await service.syncNow('sync:freshrss:test');

  assert.equal(store.getData().feeds.length, 1);
  assert.equal(store.getData().feeds[0].remoteId, 'feed/https://example.com/feed.xml');
  assert.equal(store.getData().feeds[0].iconSourceUrl, 'https://rss.example/f.php?hash=remote-icon');
  assert.equal(store.getData().categories.find((category) => category.id === store.getData().feeds[0].categoryId).name, 'Tech');
  assert.equal(store.getData().entries.length, 1);
  assert.equal(store.getData().entries[0].remoteId, remoteItemId);
  assert.equal(store.getData().entries[0].read, true);
  assert.equal(store.getData().entries[0].starred, true);
  assert.equal(store.getData().entries[0].text, 'Hello world');
  assert.equal(store.getData().entries[0].media[0].type, 'audio/mpeg');
  assert.equal(store.getData().entries[0].type, 'audio');
  assert.equal(store.getData().entries[0].audioUrl, 'https://cdn.example/audio.mp3');
  assert.equal(store.getData().entries[0].audioBytes, 42);
});

test('maps GReader video enclosures into playable video entries', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const snapshot = {
    subscriptions: [{ id: 'feed/https://example.com/videos.xml', title: 'Remote videos' }],
    categories: [],
    items: [1, 2].map((index) => ({
      id: `video-${index}`,
      title: `Video ${index}`,
      origin: { streamId: 'feed/https://example.com/videos.xml', title: 'Remote videos' },
      alternate: [{ href: `https://example.com/videos/${index}` }],
      enclosure: [{ href: `https://cdn.example/video-${index}.mp4`, type: 'video/mp4', length: '42' }]
    }))
  };
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient({ pull: async () => snapshot }) });

  await service.addAccount(input());
  await service.syncNow('sync:freshrss:test');

  assert.equal(store.getData().feeds[0].type, 'videos');
  assert.deepEqual(store.getData().entries.map((entry) => entry.type), ['videos', 'videos']);
  assert.deepEqual(store.getData().entries.map((entry) => entry.videoUrl), [
    'https://cdn.example/video-1.mp4',
    'https://cdn.example/video-2.mp4'
  ]);
});

test('a changed FreshRSS icon invalidates the cached icon without discovering the origin site', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let iconUrl = 'https://rss.example/icon/one';
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async () => ({
        subscriptions: [{
          id: 'feed/icon', url: 'https://origin.example/private.xml', title: 'Private feed', iconUrl
        }],
        categories: [], items: []
      })
    })
  });

  await service.addAccount(input());
  const feed = store.getData().feeds[0];
  feed.iconUrl = 'data:image/png;base64,b2xk';
  feed.iconFetchedAt = new Date(0).toISOString();
  feed.iconRetryAt = '';
  store.save();
  iconUrl = 'https://rss.example/icon/two';

  await service.syncNow(input().id);

  assert.equal(feed.iconSourceUrl, iconUrl);
  assert.equal(feed.iconUrl, '');
  assert.equal(feed.iconFetchedAt, '');
  assert.ok(feed.iconRetryAt);
});

test('FreshRSS fallback category and title follow the configured non-Chinese language', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.getData().settings.general.language = 'en-US';
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async () => ({
        subscriptions: [{ id: 'feed/english', url: 'https://example.com/english.xml', title: 'English feed' }],
        categories: [],
        items: [{ id: 'item/english', subscriptionId: 'feed/english', url: 'https://example.com/item' }]
      })
    })
  });

  await service.syncNow(input().id);

  const feed = store.getData().feeds.find((item) => item.remoteId === 'feed/english');
  const entry = store.getData().entries.find((item) => item.remoteId === 'item/english');
  assert.equal(store.getData().categories.find((item) => item.id === feed.categoryId).name, 'Default category');
  assert.equal(entry.title, '(Untitled)');
});

test('a remote subscription URL change updates the bound feed instead of duplicating it', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let url = 'https://example.com/old.xml';
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async () => ({ subscriptions: [{ id: 'feed/42', url, title: 'Same feed' }], categories: [], items: [] })
    })
  });
  await service.addAccount(input());
  url = 'https://example.com/new.xml';
  await service.syncNow('sync:freshrss:test');

  assert.equal(store.getData().feeds.length, 1);
  assert.equal(store.getData().feeds[0].xmlUrl, 'https://example.com/new.xml');
  assert.equal(store.getData().feeds[0].remoteId, 'feed/42');
});

test('remote feed identity never takes over a local feed or another account with the same URL', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const url = 'https://example.com/shared.xml';
  const local = store.upsertFeed({ title: 'Local copy', xmlUrl: url });
  const second = input({ id: 'sync:freshrss:second', username: 'second' });
  const service = new SyncAccountService({
    store,
    clientFactory: (account) => emptyClient({
      pull: async () => ({
        subscriptions: [{ id: `feed/${account.username}`, url, title: `${account.username} copy` }],
        categories: [],
        items: []
      })
    })
  });

  await service.addAccount(input());
  await service.addAccount(second);

  const matches = store.getData().feeds.filter((feed) => feed.xmlUrl === url);
  assert.equal(matches.length, 3);
  assert.equal(matches.find((feed) => feed.id === local.id).accountId, '');
  assert.deepEqual(new Set(matches.map((feed) => feed.accountId)), new Set(['', input().id, second.id]));
  assert.equal(new Set(matches.map((feed) => feed.id)).size, 3);
});

test('truncated pulls fail closed without advancing the sync cursor', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async () => ({ subscriptions: [], categories: [], items: [], continuation: 'next', hasMore: true })
    })
  });

  await assert.rejects(service.syncNow(input().id), (error) => error.code === 'SYNC_PULL_FAILED');
  assert.equal(store.getData().settings.sync.accounts[0].lastSyncAt, '');
});

test('malformed subscription snapshots cannot delete previously bound feeds', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const feed = store.upsertFeed({
    title: 'Keep me', xmlUrl: 'https://example.com/keep.xml', accountId: input().id,
    provider: 'freshrss', remoteId: 'feed/keep'
  });
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async () => ({ subscriptions: [{ id: '', url: '' }], categories: [], items: [] })
    })
  });

  await assert.rejects(service.syncNow(input().id), (error) => error.code === 'SYNC_PULL_FAILED');
  assert.equal(store.getData().feeds.some((item) => item.id === feed.id), true);
});

test('snapshot persistence failures roll back feed and entry projections together', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const originalUpsertEntriesBatch = store.upsertEntriesBatch.bind(store);
  let injected = true;
  store.upsertEntriesBatch = (...args) => {
    if (injected) {
      injected = false;
      throw new Error('injected entry persistence failure');
    }
    return originalUpsertEntriesBatch(...args);
  };
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async () => ({
        subscriptions: [{ id: 'feed/ghost', url: 'https://example.com/ghost.xml', title: 'Ghost feed' }],
        categories: [],
        items: [{
          id: 'item/ghost', subscriptionId: 'feed/ghost', title: 'Ghost item',
          url: 'https://example.com/ghost-item', read: false, starred: false
        }]
      })
    })
  });

  await assert.rejects(service.syncNow(input().id), (error) => error.code === 'SYNC_PULL_FAILED');

  assert.equal(store.getData().feeds.some((feed) => feed.remoteId === 'feed/ghost'), false);
  assert.equal(store.getData().entries.some((entry) => entry.remoteId === 'item/ghost'), false);
});

test('snapshot rollback after worker commit and repair failures preserves concurrent foreground state', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const account = store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const otherAccount = store.upsertSyncAccount(input({
    id: 'sync:freshrss:other', username: 'other', displayName: 'Other FreshRSS', credentials: { auth: 'other' }
  }));
  const remoteFeed = store.upsertFeed({
    accountId: account.id, provider: 'freshrss', remoteId: 'feed/a',
    title: 'Remote before', xmlUrl: 'https://example.com/remote-a.xml'
  });
  const otherFeed = store.upsertFeed({
    accountId: otherAccount.id, provider: 'freshrss', remoteId: 'feed/other',
    title: 'Other', xmlUrl: 'https://example.com/other.xml'
  });
  const localFeed = store.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/local.xml' });
  store.upsertEntries(remoteFeed.id, [{
    id: 'entry/a', accountId: account.id, provider: 'freshrss', remoteId: 'item/a',
    title: 'Entry before', body: [], read: false, starred: false
  }]);
  store.upsertEntries(otherFeed.id, [{
    id: 'entry/other', accountId: otherAccount.id, provider: 'freshrss', remoteId: 'item/other',
    title: 'Other before', body: [], read: false, starred: false
  }]);
  store.upsertEntries(localFeed.id, [{
    id: 'entry/local', title: 'Local before', body: [], read: false, starred: false
  }]);

  const workerStarted = deferred();
  const releaseWorker = deferred();
  let failedProjectionWrites = 0;
  store.attachEntryPersistence(new EntryPersistenceAdapter({
    async applyEntryCommands(commands) {
      const payload = commands.flatMap((command) => command.args?.[0] || []);
      const snapshotProjection = payload.some((entry) => entry?.remoteId === 'item/new');
      const rollbackProjection = commands.some((command) => command.method === 'removeEntries');
      if ((snapshotProjection || rollbackProjection) && failedProjectionWrites < 2) {
        failedProjectionWrites += 1;
        if (failedProjectionWrites === 1) {
          workerStarted.resolve();
          await releaseWorker.promise;
        }
        throw Object.assign(new Error(`projection persistence failure ${failedProjectionWrites}`), { code: 'SQLITE_IOERR' });
      }
    },
    async flush() {}
  }));
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });
  const applying = service._applySnapshot(account, {
    subscriptions: [{ id: 'feed/a', url: remoteFeed.xmlUrl, title: 'Remote after' }],
    categories: [],
    items: [
      { id: 'item/a', subscriptionId: 'feed/a', title: 'Entry after', read: false, starred: false },
      { id: 'item/new', subscriptionId: 'feed/a', title: 'Snapshot only', read: false, starred: false }
    ]
  });
  await workerStarted.promise;

  store.updateFeed(remoteFeed.id, { title: 'Foreground remote rename' });
  store.updateEntry('entry/a', { read: true, foregroundToken: 'same-account' });
  store.updateEntry('entry/other', { starred: true, foregroundToken: 'other-account' });
  store.updateEntry('entry/local', { title: 'Local foreground', foregroundToken: 'local' });
  releaseWorker.resolve();
  await assert.rejects(applying, (error) => error.code === 'SQLITE_IOERR');

  const data = store.getData();
  assert.equal(failedProjectionWrites, 2);
  assert.equal(data.feeds.find((feed) => feed.id === remoteFeed.id).title, 'Foreground remote rename');
  assert.deepEqual(
    (({ title, read, foregroundToken }) => ({ title, read, foregroundToken }))(data.entries.find((entry) => entry.id === 'entry/a')),
    { title: 'Entry before', read: true, foregroundToken: 'same-account' }
  );
  assert.equal(data.entries.some((entry) => entry.remoteId === 'item/new'), false);
  assert.deepEqual(
    (({ starred, foregroundToken }) => ({ starred, foregroundToken }))(data.entries.find((entry) => entry.id === 'entry/other')),
    { starred: true, foregroundToken: 'other-account' }
  );
  assert.deepEqual(
    (({ title, foregroundToken }) => ({ title, foregroundToken }))(data.entries.find((entry) => entry.id === 'entry/local')),
    { title: 'Local foreground', foregroundToken: 'local' }
  );
});

test('a 10k remote snapshot yields repeatedly before one atomic apply', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const persistenceBatches = [];
  store.attachEntryPersistence(new EntryPersistenceAdapter({
    applyEntryCommands: async (commands) => { persistenceBatches.push(commands); },
    flush: async () => {}
  }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const unrelatedFeed = store.upsertFeed({
    accountId: 'sync:freshrss:unrelated', provider: 'freshrss', remoteId: 'feed/unrelated',
    title: 'Unrelated', xmlUrl: 'https://example.com/unrelated.xml'
  });
  store.getData().entries = Array.from({ length: 20_000 }, (_, index) => ({
    id: `unrelated-${index}`, feedId: unrelatedFeed.id, accountId: 'sync:freshrss:unrelated',
    remoteId: `item/unrelated-${index}`, title: `Unrelated ${index}`,
    contentHtml: `<p>${'x'.repeat(256)}</p>`, body: [], read: false, starred: false
  }));
  const existingEntries = store.getData().entries;
  const subscriptions = Array.from({ length: 100 }, (_, index) => ({
    id: `feed/large-${index}`,
    url: `https://example.com/large-${index}.xml`,
    title: `Large feed ${index}`
  }));
  const items = Array.from({ length: 10_000 }, (_, index) => ({
    id: `item/large-${index}`,
    subscriptionId: `feed/large-${index % subscriptions.length}`,
    title: `Large item ${index}`,
    url: `https://example.com/large/${index}`,
    content: { content: `<p>Large body ${index}</p>` },
    read: index % 2 === 0,
    starred: index % 5 === 0
  }));
  const itemYields = [];
  let atomicApplies = 0;
  let atomicApplyMs = 0;
  let entryBatchMs = 0;
  let persistenceCloneMs = 0;
  let atomicEntryVisits = 0;
  let persistenceUpserts = 0;
  let fullLibraryClones = 0;
  const nativeStructuredClone = globalThis.structuredClone;
  globalThis.structuredClone = (value, ...args) => {
    if (value === store.getData() || value === existingEntries) fullLibraryClones += 1;
    return nativeStructuredClone(value, ...args);
  };
  const persistence = store.entryPersistenceTarget();
  const upsertPreparedEntries = persistence.upsertPreparedEntries.bind(persistence);
  persistence.upsertPreparedEntries = (entries) => {
    persistenceUpserts += 1;
    const started = performance.now();
    try {
      return upsertPreparedEntries(entries);
    } finally {
      persistenceCloneMs += performance.now() - started;
    }
  };
  const upsertEntriesBatch = store.upsertEntriesBatch.bind(store);
  store.upsertEntriesBatch = (...args) => {
    const started = performance.now();
    try {
      return upsertEntriesBatch(...args);
    } finally {
      entryBatchMs += performance.now() - started;
    }
  };
  const withDurableEntryDelete = store.withDurableEntryDelete.bind(store);
  store.withDurableEntryDelete = async (apply, options) => {
    atomicApplies += 1;
    const started = performance.now();
    return withDurableEntryDelete(() => {
      const before = store.getData().entries.length;
      const result = apply();
      atomicEntryVisits += before;
      return result;
    }, options).finally(() => { atomicApplyMs = performance.now() - started - persistenceCloneMs; });
  };
  const service = new SyncAccountService({
    store,
    yieldForMain: async (progress) => {
      if (progress.phase !== 'snapshot-items') return;
      itemYields.push({ ...progress, appliedEntries: store.getData().entries.length });
    },
    clientFactory: () => emptyClient({
      pull: async () => ({
        subscriptions,
        categories: [],
        items
      })
    })
  });

  let result;
  try {
    result = await service._applySnapshot(
      store.getData().settings.sync.accounts.find((account) => account.id === input().id),
      { subscriptions, categories: [], items },
      { source: 'scheduled' }
    );
  } finally {
    globalThis.structuredClone = nativeStructuredClone;
  }

  assert.ok(itemYields.length > 1);
  assert.equal(itemYields.every((item) => item.source === 'scheduled'), true);
  assert.equal(itemYields.every((item) => item.total === 10_000), true);
  assert.equal(itemYields.every((item) => item.appliedEntries === 20_000), true);
  assert.equal(result.items, 10_000);
  assert.equal(result.insertedEntries, 10_000);
  assert.equal(store.getData().entries.length, 30_000);
  assert.equal(fullLibraryClones, 0);
  assert.equal(atomicApplies, 1);
  assert.equal(persistenceUpserts, 1);
  assert.equal(persistenceBatches.length, 1);
  assert.equal(persistenceBatches[0].filter((command) => command.method === 'upsertEntries').length, 1);
  assert.equal(persistenceBatches[0][0].args[0].length, 10_000);
  assert.ok(atomicEntryVisits <= 100_000, `atomic snapshot apply visited entries ${atomicEntryVisits} times`);
  assert.ok(atomicApplyMs < 50, JSON.stringify({ atomicApplyMs, entryBatchMs, persistenceCloneMs, atomicEntryVisits }));
  assert.ok(persistenceCloneMs < 50, JSON.stringify({ atomicApplyMs, entryBatchMs, persistenceCloneMs, atomicEntryVisits }));
});

test('pull removes only missing feeds bound to the same account', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  store.upsertFeed({
    title: 'Remote stale', xmlUrl: 'https://example.com/stale.xml', accountId: input().id,
    provider: 'freshrss', remoteId: 'feed/stale', remoteCategoryIds: ['user/-/label/Stale'], category: 'Stale'
  });
  store.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/local.xml' });
  let durableDeletes = 0;
  const withDurableEntryDelete = store.withDurableEntryDelete.bind(store);
  store.withDurableEntryDelete = async (remove) => {
    durableDeletes += 1;
    return withDurableEntryDelete(remove);
  };
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });

  await service.syncNow(input().id);

  assert.equal(durableDeletes, 1);
  assert.deepEqual(store.getData().feeds.map((feed) => feed.title), ['Local']);
  assert.equal(store.getData().categories.some((category) => category.accountId === input().id), false);
});

test('a subscription add remains visible when the immediate pull is stale', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const url = 'https://example.com/stale-add.xml';
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      applyMutation: async () => ({ ok: true }),
      pull: async () => ({ subscriptions: [], categories: [], items: [] })
    })
  });
  service.enqueue(input().id, 'subscription.add', { url, title: 'Pending add', categoryId: 'News' });

  await service.syncNow(input().id);

  assert.equal(store.getData().syncMutationQueue.length, 0);
  const feed = store.getData().feeds.find((item) => item.accountId === input().id && item.xmlUrl === url);
  assert.equal(feed?.remoteId, `feed/${url}`);
  assert.equal(feed?.title, 'Pending add');
});

test('normal sync flushes mutations through native FreshRSS methods before pulling', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const calls = [];
  const client = {
    markRead: async (ids) => calls.push(['read', ids]),
    setStarred: async (ids, value) => calls.push(['star', ids, value]),
    listSubscriptions: async () => { calls.push(['pull']); return []; },
    listTags: async () => [],
    listStreamContents: async () => ({ items: [] })
  };
  const service = new SyncAccountService({ store, clientFactory: () => client });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/1', read: true, token: 'must-not-persist' });
  service.enqueue(input().id, 'entry.star', { remoteId: 'item/1', starred: true });

  await service.syncNow(input().id);

  assert.deepEqual(calls.slice(0, 2), [['read', ['item/1']], ['star', ['item/1'], true]]);
  assert.equal(calls.some(([name]) => name === 'pull'), true);
  assert.equal(store.getData().syncMutationQueue.length, 0);
});

test('enqueue validates and compacts state mutations without retaining extra payload fields', (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });

  service.enqueue(input().id, 'entry.read', { remoteId: 'item/1', read: true, token: 'secret' });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/1', read: false, password: 'secret' });

  assert.equal(store.getData().syncMutationQueue.length, 1);
  assert.deepEqual(store.getData().syncMutationQueue[0].payload, { remoteId: 'item/1', read: false });
  assert.throws(() => service.enqueue(input().id, 'entry.read', { remoteId: '', read: true }), (error) => error.code === 'SYNC_MUTATION_INVALID');
});

test('offline subscription updates merge independent title and category fields in either order', (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });

  service.enqueue(input().id, 'subscription.update', {
    remoteId: 'feed/title-first', title: 'Renamed first'
  });
  service.enqueue(input().id, 'subscription.update', {
    remoteId: 'feed/title-first', categoryId: 'News', removeCategoryIds: ['Old']
  });
  service.enqueue(input().id, 'subscription.update', {
    remoteId: 'feed/category-first', categoryId: 'Tech', removeCategoryIds: ['Archive']
  });
  service.enqueue(input().id, 'subscription.update', {
    remoteId: 'feed/category-first', title: 'Renamed second', removeCategoryIds: ['Legacy']
  });
  service.enqueue(input().id, 'subscription.update', {
    remoteId: 'feed/roundtrip', categoryId: 'B', removeCategoryIds: ['A']
  });
  service.enqueue(input().id, 'subscription.update', {
    remoteId: 'feed/roundtrip', categoryId: 'A', removeCategoryIds: ['B']
  });

  const byRemoteId = new Map(store.getData().syncMutationQueue.map((mutation) => [mutation.payload.remoteId, mutation.payload]));
  assert.deepEqual(byRemoteId.get('feed/title-first'), {
    remoteId: 'feed/title-first', title: 'Renamed first', categoryId: 'News', removeCategoryIds: ['Old']
  });
  assert.deepEqual(byRemoteId.get('feed/category-first'), {
    remoteId: 'feed/category-first', categoryId: 'Tech', removeCategoryIds: ['Archive', 'Legacy'], title: 'Renamed second'
  });
  assert.deepEqual(byRemoteId.get('feed/roundtrip'), {
    remoteId: 'feed/roundtrip', categoryId: 'A', removeCategoryIds: ['A', 'B']
  });
});

test('mutation normalization preserves remote IDs longer than one thousand characters', (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });
  const remoteId = `feed/https://example.com/${'segment'.repeat(220)}`;

  service.enqueue(input().id, 'subscription.remove', { remoteId });

  assert.equal(store.getData().syncMutationQueue[0].payload.remoteId, remoteId);
});

test('enqueueBatch rejects capacity overflow before persisting any partial mutation', (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const service = new SyncAccountService({ store, maxQueueSize: 2, clientFactory: () => emptyClient() });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/1', read: true });

  assert.throws(() => service.enqueueBatch([
    { accountId: input().id, type: 'entry.read', payload: { remoteId: 'item/2', read: true } },
    { accountId: input().id, type: 'entry.star', payload: { remoteId: 'item/3', starred: true } }
  ]), (error) => error.code === 'SYNC_QUEUE_FULL');
  assert.deepEqual(store.getData().syncMutationQueue.map((item) => item.resourceId), ['item/1']);
});

test('failed flush records a stable error and exponential retry time', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-08-15T12:00:00.000Z');
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const service = new SyncAccountService({
    store,
    now: () => now,
    baseRetryMs: 1000,
    clientFactory: () => emptyClient({ applyMutation: async () => { const error = new Error('private response'); error.status = 429; throw error; } })
  });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/1', read: true });

  await assert.rejects(service.flush(input().id), (error) => error.code === 'SYNC_RATE_LIMITED');

  const mutation = store.getData().syncMutationQueue[0];
  assert.equal(mutation.attempts, 1);
  assert.equal(mutation.nextAttemptAt, '2026-08-15T12:00:01.000Z');
  assert.equal(mutation.lastErrorCode, 'SYNC_RATE_LIMITED');
  assert.equal(store.getData().settings.sync.accounts[0].lastErrorCode, 'SYNC_RATE_LIMITED');
  assert.doesNotMatch(JSON.stringify(store.getData().settings.sync.accounts[0]), /private response/);
});

test('startup recovery automatically flushes a persisted due mutation', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-08-15T12:00:00.000Z');
  const timers = new Map();
  let timerId = 0;
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  store.enqueueSyncMutation({
    idempotencyKey: `${input().id}:entry.read:item/startup`,
    accountId: input().id,
    type: 'entry.read',
    resourceType: 'entry',
    resourceId: 'item/startup',
    remoteId: 'item/startup',
    payload: { remoteId: 'item/startup', read: true },
    nextAttemptAt: new Date(now).toISOString()
  });
  let pushes = 0;
  const service = new SyncAccountService({
    store,
    now: () => now,
    setTimer: (callback, delay) => {
      const timer = { id: ++timerId, callback, delay };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimer: (timer) => timers.delete(timer.id),
    clientFactory: () => emptyClient({ applyMutation: async () => { pushes += 1; } })
  });

  assert.equal(service.resumePendingMutations(), 1);
  assert.equal(timers.size, 1);
  const timer = [...timers.values()][0];
  assert.equal(timer.delay, 0);
  timers.delete(timer.id);
  await timer.callback();

  assert.equal(pushes, 1);
  assert.equal(store.getData().syncMutationQueue.length, 0);
  assert.equal(timers.size, 0);
});

test('simultaneous account recovery is bounded by the shared retry concurrency limit', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-08-15T12:00:00.000Z');
  const timers = new Map();
  let timerId = 0;
  let active = 0;
  let peak = 0;
  const release = deferred();
  for (let index = 0; index < 12; index += 1) {
    const accountId = `sync:freshrss:retry-${index}`;
    store.upsertSyncAccount(input({ id: accountId, username: `reader-${index}`, credentials: { auth: 'auth' } }));
    store.enqueueSyncMutation({
      idempotencyKey: `${accountId}:entry.read:item/${index}`,
      accountId,
      type: 'entry.read',
      resourceType: 'entry',
      resourceId: `item/${index}`,
      remoteId: `item/${index}`,
      payload: { remoteId: `item/${index}`, read: true },
      nextAttemptAt: new Date(now).toISOString()
    });
  }
  const service = new SyncAccountService({
    store,
    now: () => now,
    setTimer: (callback, delay) => {
      const timer = { id: ++timerId, callback, delay };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimer: (timer) => timers.delete(timer.id),
    clientFactory: () => emptyClient({
      applyMutation: async () => {
        active += 1;
        peak = Math.max(peak, active);
        try {
          await release.promise;
        } finally {
          active -= 1;
        }
      }
    })
  });

  assert.equal(service.resumePendingMutations(), 12);
  const scheduled = [...timers.values()];
  const recoveries = scheduled.map((timer) => {
    timers.delete(timer.id);
    return timer.callback();
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(active, 4);
  assert.equal(peak, 4);
  release.resolve();
  await Promise.all(recoveries);

  assert.equal(store.getData().syncMutationQueue.length, 0);
  assert.equal(peak, 4);
});

test('explicit background flushes across accounts share the same concurrency limit', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let active = 0;
  let peak = 0;
  const release = deferred();
  const accountIds = [];
  for (let index = 0; index < 12; index += 1) {
    const accountId = `sync:freshrss:flush-${index}`;
    accountIds.push(accountId);
    store.upsertSyncAccount(input({ id: accountId, username: `flush-reader-${index}`, credentials: { auth: 'auth' } }));
  }
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      applyMutation: async () => {
        active += 1;
        peak = Math.max(peak, active);
        try {
          await release.promise;
        } finally {
          active -= 1;
        }
      }
    })
  });
  accountIds.forEach((accountId, index) => {
    service.enqueue(accountId, 'entry.read', { remoteId: `item/flush-${index}`, read: true });
  });

  const flushes = accountIds.map((accountId) => service.flush(accountId));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(active, 4);
  assert.equal(peak, 4);
  release.resolve();
  await Promise.all(flushes);

  assert.equal(store.getData().syncMutationQueue.length, 0);
  assert.equal(peak, 4);
});

test('a failed mutation wakes automatically when its backoff expires', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-08-15T12:00:00.000Z');
  const timers = new Map();
  let timerId = 0;
  let pushes = 0;
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const service = new SyncAccountService({
    store,
    now: () => now,
    baseRetryMs: 1000,
    setTimer: (callback, delay) => {
      const timer = { id: ++timerId, callback, delay };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimer: (timer) => timers.delete(timer.id),
    clientFactory: () => emptyClient({
      applyMutation: async () => {
        pushes += 1;
        if (pushes === 1) throw Object.assign(new Error('offline'), { code: 'FRESHRSS_NETWORK_ERROR' });
      }
    })
  });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/retry', read: true });

  await assert.rejects(service.flush(input().id), (error) => error.code === 'SYNC_NETWORK_ERROR');
  assert.equal(timers.size, 1);
  const timer = [...timers.values()][0];
  assert.equal(timer.delay, 1000);
  now += timer.delay;
  timers.delete(timer.id);
  await timer.callback();

  assert.equal(pushes, 2);
  assert.equal(store.getData().syncMutationQueue.length, 0);
  assert.equal(timers.size, 0);
});

test('a deferred retry keeps local entry and subscription intent over a stale remote pull', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-08-16T00:00:00.000Z');
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const keep = store.upsertFeed({
    accountId: input().id, provider: 'freshrss', remoteId: 'feed/keep',
    xmlUrl: 'https://example.com/keep.xml', title: 'Old title', category: 'Old'
  });
  store.upsertFeed({
    accountId: input().id, provider: 'freshrss', remoteId: 'feed/remove',
    xmlUrl: 'https://example.com/remove.xml', title: 'Remove me'
  });
  store.upsertEntries(keep.id, [{
    id: 'local-item', accountId: input().id, provider: 'freshrss', remoteId: 'item/keep',
    title: 'Queued state', link: 'https://example.com/item'
  }]);
  store.updateEntriesRead(['local-item'], true);
  store.updateEntries(['local-item'], { starred: true });
  const service = new SyncAccountService({
    store,
    now: () => now,
    clientFactory: () => emptyClient({
      pull: async () => ({
        subscriptions: [
          { id: 'feed/keep', url: 'https://example.com/keep.xml', title: 'Stale title', categoryIds: ['user/-/label/Old'] },
          { id: 'feed/remove', url: 'https://example.com/remove.xml', title: 'Remove me' }
        ],
        categories: [{ id: 'user/-/label/Old', label: 'Old' }],
        items: [{
          id: 'item/keep', subscriptionId: 'feed/keep', title: 'Queued state',
          url: 'https://example.com/item', read: false, starred: false
        }]
      })
    })
  });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/keep', read: true });
  service.enqueue(input().id, 'entry.star', { remoteId: 'item/keep', starred: true });
  service.enqueue(input().id, 'subscription.update', {
    remoteId: 'feed/keep', title: 'Queued title', categoryId: 'Queued category',
    removeCategoryIds: ['user/-/label/Old', 'user/-/label/Archive']
  });
  service.enqueue(input().id, 'subscription.remove', { remoteId: 'feed/remove' });
  for (const mutation of store.getData().syncMutationQueue) mutation.nextAttemptAt = '2026-08-16T01:00:00.000Z';
  store.save();

  await service.syncNow(input().id);

  const entry = store.getData().entries.find((item) => item.remoteId === 'item/keep');
  const feed = store.getData().feeds.find((item) => item.remoteId === 'feed/keep');
  assert.equal(entry.read, true);
  assert.equal(entry.starred, true);
  assert.equal(feed.title, 'Queued title');
  assert.equal(store.getData().categories.find((item) => item.id === feed.categoryId).name, 'Queued category');
  assert.equal(store.getData().feeds.some((item) => item.remoteId === 'feed/remove'), false);
  assert.equal(store.getData().syncMutationQueue.length, 4);
});

test('a mutation completed during pull remains authoritative over that stale snapshot', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const feed = store.upsertFeed({
    accountId: input().id, provider: 'freshrss', remoteId: 'feed/race',
    xmlUrl: 'https://example.com/race.xml', title: 'Race feed'
  });
  const entryId = stableId(`sync-entry:${input().id}:item/race`);
  store.upsertEntries(feed.id, [{
    id: entryId, accountId: input().id, provider: 'freshrss', remoteId: 'item/race',
    title: 'Race item', link: 'https://example.com/race-item', read: false
  }]);
  const pullStarted = deferred();
  const releasePull = deferred();
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async () => {
        pullStarted.resolve();
        await releasePull.promise;
        return {
          subscriptions: [{ id: 'feed/race', url: 'https://example.com/race.xml', title: 'Race feed' }],
          categories: [],
          items: [{
            id: 'item/race', subscriptionId: 'feed/race', title: 'Race item',
            url: 'https://example.com/race-item', read: false, starred: false
          }]
        };
      }
    })
  });

  const sync = service.syncNow(input().id);
  await pullStarted.promise;
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/race', read: true });
  store.updateEntriesRead([entryId], true);
  await service.flush(input().id);
  assert.equal(store.getData().syncMutationQueue.length, 0);
  releasePull.resolve();
  await sync;

  assert.equal(store.getData().entries.filter((entry) => entry.remoteId === 'item/race').length, 1);
  assert.equal(store.getData().entries.find((entry) => entry.remoteId === 'item/race').read, true);
});

test('syncNow is single-flight per account and can retry after completion', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const gate = deferred();
  let pulls = 0;
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async () => { pulls += 1; if (pulls === 1) await gate.promise; return { subscriptions: [], categories: [], items: [] }; }
    })
  });

  const first = service.syncNow(input().id);
  const second = service.syncNow(input().id);
  assert.equal(first, second);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pulls, 1);
  gate.resolve();
  await first;
  await service.syncNow(input().id);
  assert.equal(pulls, 2);
});

test('flush is single-flight per account', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const gate = deferred();
  let pushes = 0;
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      applyMutation: async () => { pushes += 1; await gate.promise; }
    })
  });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/1', read: true });

  const first = service.flush(input().id);
  const second = service.flush(input().id);
  assert.equal(first, second);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pushes, 1);
  gate.resolve();
  await first;
  assert.equal(store.getData().syncMutationQueue.length, 0);
});

test('account connection cannot change while its mutation flush is active', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const gate = deferred();
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({ applyMutation: async () => gate.promise })
  });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/1', read: true });
  const flushing = service.flush(input().id);
  await new Promise((resolve) => setImmediate(resolve));

  await assert.rejects(
    service.updateAccount(input().id, { displayName: 'Changed while flushing' }),
    (error) => error.code === 'SYNC_ACCOUNT_BUSY'
  );

  gate.resolve();
  await flushing;
  assert.equal(service.listAccounts()[0].displayName, 'Home FreshRSS');
});

test('removing an account atomically removes its feeds, entries, and pending mutations', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const feed = store.upsertFeed({
    accountId: input().id, provider: 'freshrss', remoteId: 'feed/remove',
    xmlUrl: 'https://example.com/remove.xml', title: 'Remove'
  });
  store.upsertEntries(feed.id, [{
    id: 'entry/remove', accountId: input().id, provider: 'freshrss', remoteId: 'item/remove', title: 'Remove'
  }]);
  const localFeed = store.upsertFeed({
    xmlUrl: 'https://example.com/remove.xml', title: 'Keep local'
  });
  store.upsertEntries(localFeed.id, [{
    id: 'entry/keep-local', title: 'Keep local'
  }]);
  const orphan = {
    id: 'entry/orphan-account', feedId: 'missing-remote-feed', accountId: input().id,
    provider: 'freshrss', remoteId: 'item/orphan', title: 'Remove orphan'
  };
  store.getData().entries.push(orphan);
  store.entryStateDb.upsertEntries([orphan]);
  store.save();
  const migration = store.beginFeedMigration({
    id: 'migration:terminal-account-delete', accountId: input().id, provider: 'freshrss',
    feedIds: [localFeed.id]
  });
  store.updateFeedMigration(migration.id, { status: 'failed', errorCode: 'SYNC_MIGRATION_FAILED' });
  const backupPath = path.join(dir, 'sync-migration-backups', migration.backup.file);
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/remove', read: true });
  service.migrationPreviews.set('preview-for-removed-account', {
    accountId: input().id, feedIds: [localFeed.id], expiresAt: Date.now() + 60_000
  });
  let durableDeletes = 0;
  const withDurableEntryDelete = store.withDurableEntryDelete.bind(store);
  store.withDurableEntryDelete = async (remove) => {
    durableDeletes += 1;
    return withDurableEntryDelete(remove);
  };

  const removed = await service.removeAccount(input().id);

  assert.equal(durableDeletes, 1);
  assert.equal(removed.removedFeeds, 1);
  assert.equal(service.listAccounts().length, 0);
  assert.equal(store.getData().feeds.some((item) => item.id === feed.id), false);
  assert.equal(store.getData().entries.some((item) => item.feedId === feed.id), false);
  assert.equal(store.getData().entries.some((item) => item.id === orphan.id), false);
  assert.equal(store.getData().categories.some((item) => item.accountId === input().id), false);
  assert.equal(store.getData().syncMutationQueue.length, 0);
  assert.equal(store.getData().syncMigrations.some((item) => item.accountId === input().id), false);
  assert.equal(service.migrationPreviews.has('preview-for-removed-account'), false);
  assert.equal(fs.existsSync(backupPath), false);
  assert.equal(store.getData().feeds.some((item) => item.id === localFeed.id), true);
  assert.equal(store.getData().entries.some((item) => item.id === 'entry/keep-local'), true);
});

test('ENOSPC while deleting an account rolls back JSON memory and SQLite before restart', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const remote = store.upsertFeed({
    accountId: input().id, provider: 'freshrss', remoteId: 'feed/enospc',
    xmlUrl: 'https://example.com/shared.xml', title: 'Remote shared'
  });
  const local = store.upsertFeed({
    xmlUrl: 'https://example.com/shared.xml', title: 'Local shared'
  });
  store.upsertEntries(remote.id, [{
    id: 'entry/enospc-remote', accountId: input().id, provider: 'freshrss',
    remoteId: 'item/enospc', title: 'Remote entry'
  }]);
  store.upsertEntries(local.id, [{ id: 'entry/enospc-local', title: 'Local entry' }]);
  const originalWriteNow = store.writeNow.bind(store);
  store.writeNow = () => {
    const error = new Error('no space left on device');
    error.code = 'ENOSPC';
    throw error;
  };
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });

  await assert.rejects(service.removeAccount(input().id), (error) => error.code === 'ENOSPC');

  assert.equal(service.listAccounts().length, 1);
  assert.equal(store.getData().feeds.some((item) => item.id === remote.id), true);
  assert.equal(store.getData().feeds.some((item) => item.id === local.id), true);
  assert.equal(store.getData().entries.some((item) => item.id === 'entry/enospc-remote'), true);
  assert.equal(store.entryStateDb.db.prepare('SELECT COUNT(*) AS count FROM entries WHERE id = ?')
    .get('entry/enospc-remote').count, 1);

  store.writeNow = originalWriteNow;
  const reloaded = new JsonStore(dir);
  const data = reloaded.load();
  assert.equal(data.settings.sync.accounts.length, 1);
  assert.equal(data.feeds.some((item) => item.id === remote.id), true);
  assert.equal(data.feeds.some((item) => item.id === local.id), true);
  assert.equal(data.entries.some((item) => item.id === 'entry/enospc-remote'), true);
  assert.equal(data.entries.some((item) => item.id === 'entry/enospc-local'), true);
});

test('account deletion repairs SQLite if its commit fails after durable JSON persistence', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const remote = store.upsertFeed({
    accountId: input().id, provider: 'freshrss', remoteId: 'feed/commit-failure',
    xmlUrl: 'https://example.com/commit-failure.xml', title: 'Commit failure'
  });
  store.upsertEntries(remote.id, [{
    id: 'entry/commit-failure', accountId: input().id, provider: 'freshrss',
    remoteId: 'item/commit-failure', title: 'Commit failure entry'
  }]);
  const originalExec = store.entryStateDb.db.exec.bind(store.entryStateDb.db);
  let failCommit = true;
  store.entryStateDb.db.exec = (sql) => {
    if (failCommit && String(sql).trim().toUpperCase() === 'COMMIT') {
      failCommit = false;
      const error = new Error('injected commit failure');
      error.code = 'SQLITE_IOERR';
      throw error;
    }
    return originalExec(sql);
  };
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });

  const removed = await service.removeAccount(input().id);

  assert.equal(removed.removed, true);
  assert.equal(store.getData().settings.sync.accounts.length, 0);
  assert.equal(store.getData().entries.some((item) => item.id === 'entry/commit-failure'), false);
  assert.equal(store.entryStateDb.db.prepare('SELECT COUNT(*) AS count FROM entries WHERE id = ?')
    .get('entry/commit-failure').count, 0);
  const reloaded = new JsonStore(dir).load();
  assert.equal(reloaded.settings.sync.accounts.length, 0);
  assert.equal(reloaded.feeds.some((item) => item.id === remote.id), false);
  assert.equal(reloaded.entries.some((item) => item.id === 'entry/commit-failure'), false);
});

test('flush drains every due batch and honors a flush request arriving in flight', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const gate = deferred();
  let pushes = 0;
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      applyMutation: async () => {
        pushes += 1;
        if (pushes === 1) await gate.promise;
      }
    })
  });
  for (let index = 0; index < 201; index += 1) {
    service.enqueue(input().id, 'entry.read', { remoteId: `item/${index}`, read: true });
  }

  const first = service.flush(input().id);
  await new Promise((resolve) => setImmediate(resolve));
  service.enqueue(input().id, 'entry.star', { remoteId: 'late-item', starred: true });
  const second = service.flush(input().id);
  assert.equal(first, second);
  gate.resolve();
  const result = await first;

  assert.equal(pushes, 202);
  assert.equal(result.flushed, 202);
  assert.equal(result.pending, 0);
  assert.equal(store.getData().syncMutationQueue.length, 0);
});

test('an in-flight mutation cannot complete over a newer opposite intent for the same resource', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const gate = deferred();
  const sent = [];
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      applyMutation: async (mutation) => {
        sent.push(structuredClone(mutation.payload));
        if (sent.length === 1) await gate.promise;
      }
    })
  });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/1', read: true });
  const first = service.flush(input().id);
  await new Promise((resolve) => setImmediate(resolve));
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/1', read: false });
  const second = service.flush(input().id);
  gate.resolve();

  await first;
  await second;

  assert.deepEqual(sent, [
    { remoteId: 'item/1', read: true },
    { remoteId: 'item/1', read: false }
  ]);
  assert.equal(store.getData().syncMutationQueue.length, 0);
});

test('Retry-After is respected when it exceeds exponential backoff', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-08-15T12:00:00.000Z');
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const retryAfterMs = 72 * 60 * 60 * 1000;
  const service = new SyncAccountService({
    store,
    now: () => now,
    baseRetryMs: 1000,
    clientFactory: () => emptyClient({
      applyMutation: async () => { throw Object.assign(new Error('rate limit'), { code: 'FRESHRSS_RATE_LIMITED', retryAfterMs }); }
    })
  });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/1', read: true });

  await assert.rejects(service.flush(input().id), (error) => error.code === 'SYNC_RATE_LIMITED');
  assert.equal(store.getData().syncMutationQueue[0].nextAttemptAt, '2026-08-18T12:00:00.000Z');
});

test('update rejects server identity changes so queued mutations can never target another account', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), displayName: 'Old', credentials: { auth: 'auth' } });
  const service = new SyncAccountService({
    store,
    clientFactory: (account) => emptyClient({
      testConnection: async () => {
        if (account.serverUrl.includes('bad.example')) { const error = new Error('no'); error.code = 'ENOTFOUND'; throw error; }
        return { ok: true };
      }
    })
  });

  await assert.rejects(
    service.updateAccount(input().id, { serverUrl: 'https://bad.example/', displayName: 'New' }),
    (error) => error.code === 'SYNC_ACCOUNT_INVALID'
  );
  assert.equal(service.listAccounts()[0].displayName, 'Old');
  assert.equal(service.listAccounts()[0].serverUrl, 'https://rss.example/');
});

test('a mutation flushed immediately before pull remains authoritative over a stale snapshot', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const feed = store.upsertFeed({
    accountId: input().id, provider: 'freshrss', remoteId: 'feed/flushed',
    xmlUrl: 'https://example.com/flushed.xml', title: 'Flushed feed'
  });
  const entryId = stableId(`sync-entry:${input().id}:item/flushed`);
  store.upsertEntries(feed.id, [{
    id: entryId, accountId: input().id, provider: 'freshrss', remoteId: 'item/flushed',
    title: 'Flushed item', link: 'https://example.com/flushed-item', read: true
  }]);
  store.updateEntriesRead([entryId], true);
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      applyMutation: async () => ({ ok: true }),
      pull: async () => ({
        subscriptions: [{ id: 'feed/flushed', url: 'https://example.com/flushed.xml', title: 'Flushed feed' }],
        categories: [],
        items: [{
          id: 'item/flushed', subscriptionId: 'feed/flushed', title: 'Flushed item',
          url: 'https://example.com/flushed-item', read: false, starred: false
        }]
      })
    })
  });
  service.enqueue(input().id, 'entry.read', { remoteId: 'item/flushed', read: true });

  await service.syncNow(input().id);

  assert.equal(store.getData().syncMutationQueue.length, 0);
  assert.equal(store.getData().entries.find((entry) => entry.remoteId === 'item/flushed').read, true);
});

test('confirmed local migration uploads once, preserves matching private state, and removes local-only history', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const localFeed = store.upsertFeed({
    title: 'Local source', xmlUrl: 'https://example.com/migrate.xml', category: 'Tech',
    type: 'x', manualType: true, tags: ['private-tag']
  });
  store.upsertEntries(localFeed.id, [{
    id: 'local-match', feedId: localFeed.id, title: 'Matching article',
    link: 'https://example.com/article#local-position', read: true, starred: true,
    aiSummary: 'Private AI summary', translations: { 'zh-CN': '私有翻译' }
  }, {
    id: 'local-history-only', feedId: localFeed.id, title: 'Old local history',
    link: 'https://example.com/old', read: true
  }]);
  store.updateEntriesRead(['local-match', 'local-history-only'], true);
  store.updateEntries(['local-match'], { starred: true });
  let imported = false;
  let importCalls = 0;
  const pushed = [];
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      listSubscriptions: async () => imported ? [{
        id: 'feed/https://example.com/migrate.xml', url: 'https://example.com/migrate.xml', title: 'Remote source'
      }] : [],
      importSubscriptions: async (opml) => {
        importCalls += 1;
        assert.match(opml, /https:\/\/example\.com\/migrate\.xml/);
        imported = true;
        return true;
      },
      applyMutation: async (mutation) => { pushed.push(mutation); return { ok: true }; },
      pull: async () => ({
        subscriptions: [{
          id: 'feed/https://example.com/migrate.xml', url: 'https://example.com/migrate.xml', title: 'Remote source'
        }],
        categories: [],
        items: [{
          id: 'item/remote-match', subscriptionId: 'feed/https://example.com/migrate.xml',
          title: 'Matching article', url: 'https://example.com/article#remote-position', read: false, starred: false
        }]
      })
    })
  });

  const preview = await service.previewFeedMigration({
    feedIds: [localFeed.id], targetAccountId: input().id
  });
  const result = await service.migrateFeedsToAccount({
    feedIds: [localFeed.id], targetAccountId: input().id,
    confirmationToken: preview.confirmationToken
  });

  assert.equal(preview.summary.upload, 1);
  assert.equal(result.summary.migrated, 1);
  assert.equal(importCalls, 1);
  assert.equal(store.getData().feeds.some((feed) => feed.id === localFeed.id), false);
  const remoteFeed = store.getData().feeds.find((feed) => feed.accountId === input().id);
  assert.equal(remoteFeed.manualType, true);
  assert.equal(remoteFeed.type, 'x');
  assert.deepEqual(remoteFeed.tags, ['private-tag']);
  assert.equal(store.getData().entries.some((entry) => entry.id === 'local-history-only'), false);
  const remoteEntry = store.getData().entries.find((entry) => entry.remoteId === 'item/remote-match');
  assert.equal(remoteEntry.aiSummary, 'Private AI summary');
  assert.deepEqual(remoteEntry.translations, { 'zh-CN': '私有翻译' });
  assert.equal(remoteEntry.read, true);
  assert.equal(remoteEntry.starred, true);
  assert.deepEqual(pushed.map((mutation) => mutation.type).sort(), ['entry.read', 'entry.star']);
  assert.deepEqual(result.items[0].stats.entryMappings, [{
    localEntryId: 'local-match',
    remoteEntryId: remoteEntry.id,
    link: 'https://example.com/article#remote-position'
  }]);
  assert.equal(store.getFeedMigration(result.migrationId).status, 'reconciled');
  assert.equal(store.readFeedMigrationBackup(result.migrationId).entries.length, 2);
});

test('worker-backed FreshRSS migration reconciles private content without loading it into Main', async (t) => {
  const { store, worker } = await setupWorker(t);
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const feed = store.upsertFeed({ title: 'Local', xmlUrl: 'https://example.com/worker-migrate.xml' });
  store.upsertEntries(feed.id, [{
    id: 'worker-local', title: 'Shared article', link: 'https://example.com/shared#local',
    text: 'Complete local article', body: [{ t: 'p', zh: 'Complete local article' }],
    contentHtml: '<p>Complete local article</p>', fullTextStatus: 'full',
    aiSummary: 'Saved AI summary',
    translations: { English: { title: 'Saved translation' } }, read: true
  }]);
  store.updateEntriesRead(['worker-local'], true);
  let imported = false;
  let reconciliations = 0;
  const reconcile = store.reconcileFeedMigrationAsync.bind(store);
  store.reconcileFeedMigrationAsync = async (options) => {
    reconciliations += 1;
    return reconcile(options);
  };
  const remoteFeed = {
    id: 'feed/worker-migrate', url: 'https://example.com/worker-migrate.xml', title: 'Remote'
  };
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      listSubscriptions: async () => imported ? [remoteFeed] : [],
      importSubscriptions: async () => { imported = true; return true; },
      pull: async () => ({
        subscriptions: [remoteFeed], categories: [],
        items: [{
          id: 'item/worker-shared', subscriptionId: remoteFeed.id,
          title: 'Shared article', url: 'https://example.com/shared#remote',
          contentHtml: '<p>Remote excerpt</p>', read: false
        }]
      })
    })
  });
  const preview = await service.previewFeedMigration({
    feedIds: [feed.id], targetAccountId: input().id
  });
  const result = await service.migrateFeedsToAccount({
    feedIds: [feed.id], targetAccountId: input().id,
    confirmationToken: preview.confirmationToken
  });

  assert.equal(result.summary.migrated, 1);
  assert.equal(reconciliations, 1);
  const projection = store.getData().entries.find((entry) => entry.remoteId === 'item/worker-shared');
  assert.equal(projection.text, undefined);
  const persisted = await worker.queryEntryPayload(projection.id);
  assert.equal(persisted.text, 'Complete local article');
  assert.equal(persisted.aiSummary, 'Saved AI summary');
  assert.deepEqual(persisted.translations, { English: { title: 'Saved translation' } });
  assert.equal(persisted.read, true);
});

test('a multi-feed migration restores the whole verified backup when a later remote projection is missing', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const first = store.upsertFeed({ title: 'First local', xmlUrl: 'https://example.com/first.xml', category: 'Tech' });
  const second = store.upsertFeed({ title: 'Second local', xmlUrl: 'https://example.com/second.xml', category: 'Tech' });
  store.upsertEntries(first.id, [{ id: 'first-local-entry', title: 'First', link: 'https://example.com/first-entry' }]);
  store.upsertEntries(second.id, [{ id: 'second-local-entry', title: 'Second', link: 'https://example.com/second-entry' }]);
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      listSubscriptions: async () => [],
      importSubscriptions: async () => true,
      pull: async () => ({
        subscriptions: [{
          id: 'feed/https://example.com/first.xml',
          url: 'https://example.com/first.xml',
          title: 'First remote'
        }],
        categories: [],
        items: []
      })
    })
  });
  const preview = await service.previewFeedMigration({
    feedIds: [first.id, second.id], targetAccountId: input().id
  });

  const result = await service.migrateFeedsToAccount({
    feedIds: [first.id, second.id], targetAccountId: input().id,
    confirmationToken: preview.confirmationToken
  });

  assert.deepEqual(result.summary, { total: 2, migrated: 0, failed: 2 });
  assert.equal(result.items.every((item) => item.disposition === 'failed' && item.localKept === true), true);
  assert.equal(store.getData().feeds.some((feed) => feed.id === first.id), true);
  assert.equal(store.getData().feeds.some((feed) => feed.id === second.id), true);
  assert.equal(store.getData().entries.some((entry) => entry.id === 'first-local-entry'), true);
  assert.equal(store.getData().entries.some((entry) => entry.id === 'second-local-entry'), true);
  assert.equal(store.getData().feeds.some((feed) => feed.accountId === input().id
    && feed.xmlUrl === 'https://example.com/first.xml'), false);
  assert.deepEqual(store.getData().syncMutationQueue.map((mutation) => [mutation.type, mutation.payload.remoteId]), [
    ['subscription.remove', 'feed/https://example.com/first.xml'],
    ['subscription.remove', 'feed/https://example.com/second.xml']
  ]);
  const migration = store.getFeedMigration(result.migrationId);
  assert.equal(migration.status, 'failed');
  assert.equal(migration.errorCode, 'SYNC_MIGRATION_RESTORED');
  assert.equal(migration.error, 'SYNC_PULL_FAILED');
  assert.equal(migration.items.every((item) => item.status === 'failed'
    && item.errorCode === 'SYNC_MIGRATION_RESTORED'), true);
});

test('network shutdown after the first reconciliation still restores every local feed without network cleanup', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const first = store.upsertFeed({ title: 'First local', xmlUrl: 'https://example.com/local-first.xml' });
  const second = store.upsertFeed({ title: 'Second local', xmlUrl: 'https://example.com/local-second.xml' });
  const subscriptions = [first, second].map((feed) => ({
    id: `feed/${feed.xmlUrl}`,
    url: feed.xmlUrl,
    title: feed.title
  }));
  let service;
  service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      listSubscriptions: async () => [],
      importSubscriptions: async () => true,
      pull: async () => ({ subscriptions, categories: [], items: [] })
    })
  });
  const reconcile = store.reconcileFeedMigration.bind(store);
  let reconcileCalls = 0;
  store.reconcileFeedMigration = (options) => {
    const result = reconcile(options);
    reconcileCalls += 1;
    if (reconcileCalls === 1) service.setNetworkEnabled(false);
    return result;
  };
  const preview = await service.previewFeedMigration({
    feedIds: [first.id, second.id], targetAccountId: input().id
  });

  await assert.rejects(service.migrateFeedsToAccount({
    feedIds: [first.id, second.id], targetAccountId: input().id,
    confirmationToken: preview.confirmationToken
  }), (error) => error.code === 'SYNC_ACCOUNT_DISABLED');

  assert.equal(reconcileCalls, 1);
  assert.equal(store.getData().feeds.some((feed) => feed.id === first.id), true);
  assert.equal(store.getData().feeds.some((feed) => feed.id === second.id), true);
  assert.equal(store.getData().feeds.some((feed) => feed.accountId === input().id), false);
  assert.equal(store.getData().syncMutationQueue.filter((mutation) => mutation.type === 'subscription.remove').length, 2);
  const migration = store.listFeedMigrations()[0];
  assert.equal(migration.status, 'failed');
  assert.equal(migration.errorCode, 'SYNC_MIGRATION_RESTORED');
  assert.equal(migration.error, 'SYNC_ACCOUNT_DISABLED');
});

test('migration confirmation fails before remote writes when the target account was disabled', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth', password: 'api-password' } });
  const localFeed = store.upsertFeed({
    title: 'Local source', xmlUrl: 'https://example.com/disabled-migrate.xml', category: 'Tech'
  });
  let importCalls = 0;
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      listSubscriptions: async () => [],
      importSubscriptions: async () => { importCalls += 1; return true; }
    })
  });
  const preview = await service.previewFeedMigration({
    feedIds: [localFeed.id], targetAccountId: input().id
  });
  const account = store.getData().settings.sync.accounts.find((item) => item.id === input().id);
  store.upsertSyncAccount({ ...account, enabled: false, status: 'disabled' });

  await assert.rejects(service.migrateFeedsToAccount({
    feedIds: [localFeed.id], targetAccountId: input().id,
    confirmationToken: preview.confirmationToken
  }), (error) => error.code === 'SYNC_ACCOUNT_DISABLED');

  assert.equal(importCalls, 0);
  assert.equal(store.listFeedMigrations().length, 0);
  assert.equal(store.getData().feeds.some((feed) => feed.id === localFeed.id), true);
});

test('startup recovery restores an interrupted migration from its verified backup', (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const localFeed = store.upsertFeed({
    title: 'Crash source', xmlUrl: 'https://example.com/crash-migrate.xml', category: 'Tech'
  });
  store.upsertEntries(localFeed.id, [{
    id: 'crash-local-entry', title: 'Crash article', link: 'https://example.com/crash-article', read: true
  }]);
  const migration = store.beginFeedMigration({
    accountId: input().id,
    provider: 'freshrss',
    feedIds: [localFeed.id],
    preview: { items: [{ localFeedId: localFeed.id }] }
  });
  store.updateFeedMigration(migration.id, {
    item: { localFeedId: localFeed.id, status: 'remote-confirmed', remoteFeedId: 'feed/remote' }
  });
  store.removeFeed(localFeed.id);
  assert.equal(store.getData().feeds.some((feed) => feed.id === localFeed.id), false);
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });

  const recovered = service.recoverIncompleteMigrations();

  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.failed, 0);
  assert.equal(store.getData().feeds.some((feed) => feed.id === localFeed.id), true);
  assert.equal(store.getData().entries.some((entry) => entry.id === 'crash-local-entry'), true);
  assert.equal(store.getFeedMigration(migration.id).status, 'failed');
  assert.equal(store.listFeedMigrations({ statuses: ['pending', 'remote-confirmed', 'local-bound'] }).length, 0);
});

test('worker-backed startup recovery restores complete entries through the async backup path', async (t) => {
  const { store, worker } = await setupWorker(t);
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const feed = store.upsertFeed({ title: 'Local history', xmlUrl: 'https://example.com/worker-recover.xml' });
  store.upsertEntries(feed.id, [{
    id: 'worker-recover-entry', title: 'Saved article', link: 'https://example.com/saved',
    text: 'Complete saved article', body: [{ t: 'p', zh: 'Complete saved article' }],
    aiSummary: 'Private summary', translations: { English: { title: 'Private title' } }
  }]);
  const migration = await store.beginFeedMigrationAsync({
    accountId: input().id, provider: 'freshrss', feedIds: [feed.id],
    preview: { items: [{ localFeedId: feed.id }] }
  });
  store.updateFeedMigration(migration.id, {
    item: { localFeedId: feed.id, status: 'remote-confirmed', remoteFeedId: 'feed/remote' }
  });
  store.removeFeed(feed.id);
  await store.flushEntryPersistence();
  let asyncRestores = 0;
  const restore = store.restoreFeedMigrationBackupAsync.bind(store);
  store.restoreFeedMigrationBackupAsync = async (...args) => {
    asyncRestores += 1;
    return restore(...args);
  };
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });
  const result = service.recoverIncompleteMigrations();
  assert.equal(typeof result.then, 'function');
  assert.equal((await result).recovered, 1);
  assert.equal(asyncRestores, 1);
  assert.equal(store.getData().entries.find((entry) => entry.id === 'worker-recover-entry').text, undefined);
  const persisted = await worker.queryEntryPayload('worker-recover-entry');
  assert.equal(persisted.text, 'Complete saved article');
  assert.equal(persisted.aiSummary, 'Private summary');
  assert.deepEqual(persisted.translations, { English: { title: 'Private title' } });
});

test('startup recovery retries a transient restore failure when feed metadata survived but article rows did not', async (t) => {
  const { store, worker } = await setupWorker(t);
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const feed = store.upsertFeed({ title: 'Interrupted migration', xmlUrl: 'https://example.com/interrupted.xml' });
  store.upsertEntries(feed.id, [{
    id: 'interrupted-entry', title: 'Saved article', link: 'https://example.com/interrupted',
    text: 'Saved body', body: [{ t: 'p', zh: 'Saved body' }]
  }]);
  const migration = await store.beginFeedMigrationAsync({
    accountId: input().id, provider: 'freshrss', feedIds: [feed.id],
    preview: { items: [{ localFeedId: feed.id }] }
  });
  store.updateFeedMigration(migration.id, {
    item: { localFeedId: feed.id, status: 'remote-confirmed', remoteFeedId: 'feed/remote' }
  });
  await store.flushEntryPersistence();
  await worker.applyEntryCommands([{ method: 'removeFeedEntries', args: [[feed.id]] }]);
  assert.equal(await worker.queryEntryPayload('interrupted-entry'), null);
  assert.equal(store.getData().feeds.some((candidate) => candidate.id === feed.id), true);

  const restore = store.restoreFeedMigrationBackupAsync.bind(store);
  let attempts = 0;
  store.restoreFeedMigrationBackupAsync = async (...args) => {
    if (++attempts === 1) throw Object.assign(new Error('Temporary restore failure'), { code: 'EIO' });
    return restore(...args);
  };
  const service = new SyncAccountService({ store, clientFactory: () => emptyClient() });
  const first = await service.recoverIncompleteMigrations();
  assert.equal(first.failed, 1);
  assert.equal(store.getFeedMigration(migration.id).status, 'remote-confirmed');
  assert.equal(await worker.queryEntryPayload('interrupted-entry'), null);

  const second = await service.recoverIncompleteMigrations();
  assert.equal(second.recovered, 1);
  assert.equal(attempts, 2);
  assert.equal(store.getFeedMigration(migration.id).status, 'failed');
  assert.equal((await worker.queryEntryPayload('interrupted-entry')).text, 'Saved body');
});

test('authoritative ID state changes apply another client\'s unread and unstar actions to old local entries', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const feed = store.upsertFeed({
    accountId: input().id, provider: 'freshrss', remoteId: 'feed/state',
    xmlUrl: 'https://example.com/state.xml', title: 'State feed'
  });
  store.upsertEntries(feed.id, [{
    id: 'old-state-entry', accountId: input().id, provider: 'freshrss', remoteId: 'item/state',
    title: 'Old item', link: 'https://example.com/state-item',
    contentHtml: '<p>Server content</p>', read: true, starred: true
  }]);
  store.updateEntriesRead(['old-state-entry'], true);
  store.updateEntries(['old-state-entry'], { starred: true });
  const projected = store.getData().entries.find((entry) => entry.id === 'old-state-entry');
  delete projected.contentHtml;
  delete projected.text;
  delete projected.body;
  projected.__tidingsDeferredPayload = true;
  projected.__tidingsHasContent = true;
  let seenKnownItems = [];
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async (options) => {
        seenKnownItems = options.knownItems;
        return {
          subscriptions: [{ id: 'feed/state', url: 'https://example.com/state.xml', title: 'State feed' }],
          categories: [], items: [],
          stateSets: { all: ['item/state'], unread: ['item/state'], starred: [], complete: true },
          stateChanges: [{ remoteId: 'item/state', present: true, read: false, starred: false }]
        };
      }
    })
  });

  await service.syncNow(input().id);

  assert.deepEqual(seenKnownItems, [{
    remoteId: 'item/state', read: true, starred: true, publishedAt: ''
  }]);
  const entry = store.getData().entries.find((item) => item.id === 'old-state-entry');
  assert.equal(entry.read, false);
  assert.equal(entry.starred, false);
});

test('entries missing cached content are omitted from known items so FreshRSS rehydrates them', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'auth' } });
  const feed = store.upsertFeed({
    accountId: input().id, provider: 'freshrss', remoteId: 'feed/rehydrate',
    xmlUrl: 'https://example.com/rehydrate.xml', title: 'Rehydrate feed'
  });
  store.upsertEntries(feed.id, [{
    id: 'empty-remote-entry', accountId: input().id, provider: 'freshrss', remoteId: 'item/rehydrate',
    title: 'Needs server content', link: 'https://example.com/private-article'
  }]);
  store.getData().entries.find((entry) => entry.id === 'empty-remote-entry').__tidingsHasContent = false;
  let seenKnownItems = null;
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async (options) => {
        seenKnownItems = options.knownItems;
        return {
          subscriptions: [{ id: 'feed/rehydrate', url: 'https://example.com/rehydrate.xml', title: 'Rehydrate feed' }],
          categories: [],
          items: [{
            id: 'item/rehydrate', title: 'Needs server content',
            origin: { streamId: 'feed/rehydrate' },
            alternate: [{ href: 'https://example.com/private-article' }],
            content: { content: '<p>FreshRSS authenticated body</p>' }
          }]
        };
      }
    })
  });

  await service.syncNow(input().id);

  assert.deepEqual(seenKnownItems, []);
  assert.equal(store.getData().entries.find((entry) => entry.remoteId === 'item/rehydrate').contentHtml,
    '<p>FreshRSS authenticated body</p>');
});

test('update does not reconnect when submitted connection fields are unchanged', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({
    ...input(), displayName: 'Old', status: 'ok', lastSyncAt: '2026-08-20T08:00:00.000Z',
    lastAttemptAt: '2026-08-20T08:05:00.000Z',
    nextSyncAt: '2026-08-20T08:30:00.000Z',
    serverRetryAt: '2026-08-20T08:20:00.000Z',
    syncFailureCount: 2,
    credentials: { auth: 'auth', password: 'api-password' }
  });
  let tests = 0;
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({ testConnection: async () => { tests += 1; return { ok: true }; } })
  });

  const updated = await service.updateAccount(input().id, {
    provider: 'freshrss', serverUrl: 'https://rss.example/', username: 'reader', displayName: 'New'
  });

  assert.equal(updated.displayName, 'New');
  assert.equal(updated.status, 'ok');
  assert.equal(updated.lastSyncAt, '2026-08-20T08:00:00.000Z');
  assert.equal(updated.lastAttemptAt, '2026-08-20T08:05:00.000Z');
  assert.equal(updated.nextSyncAt, '2026-08-20T08:30:00.000Z');
  assert.equal(updated.serverRetryAt, '2026-08-20T08:20:00.000Z');
  assert.equal(updated.syncFailureCount, 2);
  assert.equal(tests, 0);
});

test('successful communication stays green, failure turns error, and the next success recovers', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({
    ...input(), status: 'ok', lastSyncAt: '2026-08-20T08:00:00.000Z', credentials: { auth: 'auth' }
  });
  let fail = true;
  const service = new SyncAccountService({
    store,
    now: () => Date.parse('2026-08-20T09:00:00.000Z'),
    clientFactory: () => emptyClient({
      pull: async () => {
        if (fail) throw Object.assign(new Error('offline'), { code: 'FRESHRSS_NETWORK_ERROR' });
        return { subscriptions: [], categories: [], items: [] };
      }
    })
  });

  await assert.rejects(service.syncNow(input().id), (error) => error.code === 'SYNC_NETWORK_ERROR');
  assert.equal(service.listAccounts()[0].status, 'error');
  assert.equal(service.listAccounts()[0].lastSyncAt, '2026-08-20T08:00:00.000Z');

  fail = false;
  await service.syncNow(input().id);
  assert.equal(service.listAccounts()[0].status, 'ok');
  assert.equal(service.listAccounts()[0].lastSyncAt, '2026-08-20T09:00:00.000Z');
});

test('remote sync persists exponential client backoff while manual retries can recover', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-08-20T09:00:00.000Z');
  let failuresRemaining = 2;
  store.upsertSyncAccount({ ...input(), lastSyncAt: '2026-08-20T08:00:00.000Z', credentials: { auth: 'auth' } });
  const service = new SyncAccountService({
    store,
    now: () => now,
    clientFactory: () => emptyClient({
      pull: async () => {
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw Object.assign(new Error('offline'), { code: 'FRESHRSS_NETWORK_ERROR' });
        }
        return { subscriptions: [], categories: [], items: [] };
      }
    })
  });

  await assert.rejects(service.syncNow(input().id), (error) => error.code === 'SYNC_NETWORK_ERROR');
  let account = service.listAccounts()[0];
  assert.equal(account.syncFailureCount, 1);
  assert.equal(account.lastAttemptAt, '2026-08-20T09:00:00.000Z');
  assert.equal(account.nextSyncAt, '2026-08-20T09:30:00.000Z');

  now += 1000;
  await assert.rejects(service.syncNow(input().id), (error) => error.code === 'SYNC_NETWORK_ERROR');
  account = service.listAccounts()[0];
  assert.equal(account.syncFailureCount, 2);
  assert.equal(account.nextSyncAt, '2026-08-20T10:00:01.000Z');

  now = Date.parse('2026-08-20T11:00:00.000Z');
  await service.syncNow(input().id);
  account = service.listAccounts()[0];
  assert.equal(account.syncFailureCount, 0);
  assert.equal(account.serverRetryAt, '');
  assert.equal(account.lastSyncAt, '2026-08-20T11:00:00.000Z');
  assert.equal(account.nextSyncAt, nextScheduledRefreshAt(account, { nowMs: now, intervalMs: 30 * 60 * 1000 }));
});

test('automatic remote sync respects due state while the default manual path bypasses client backoff', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-08-20T09:00:00.000Z');
  let pulls = 0;
  store.getData().settings.general.refreshIntervalMinutes = 1;
  store.upsertSyncAccount({
    ...input(),
    lastSyncAt: '2026-08-20T08:55:00.000Z',
    nextSyncAt: '2026-08-20T10:00:00.000Z',
    credentials: { auth: 'auth' }
  });
  const service = new SyncAccountService({
    store,
    now: () => now,
    clientFactory: () => emptyClient({
      pull: async () => {
        pulls += 1;
        return { subscriptions: [], categories: [], items: [] };
      }
    })
  });

  for (const source of ['startup', 'scheduled']) {
    const skipped = await service.syncNow(input().id, { source });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.account.nextSyncAt, '2026-08-20T10:00:00.000Z');
  }
  assert.equal(pulls, 0);

  const synced = await service.syncNow(input().id);
  assert.equal(synced.ok, true);
  assert.equal(pulls, 1);
  assert.equal(
    synced.account.nextSyncAt,
    nextScheduledRefreshAt(synced.account, { nowMs: now, intervalMs: 5 * 60 * 1000 })
  );

  now = Date.parse(synced.account.nextSyncAt);
  const scheduled = await service.syncNow(input().id, { source: 'scheduled' });
  assert.equal(scheduled.ok, true);
  assert.equal(scheduled.skipped, undefined);
  assert.equal(pulls, 2);
});

test('an in-flight remote sync schedules its next run with the latest refresh interval', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-08-20T09:00:00.000Z');
  const pullStarted = deferred();
  const releasePull = deferred();
  store.upsertSyncAccount({
    ...input(),
    lastSyncAt: '2026-08-20T08:00:00.000Z',
    credentials: { auth: 'auth' }
  });
  const service = new SyncAccountService({
    store,
    now: () => now,
    clientFactory: () => emptyClient({
      pull: async () => {
        pullStarted.resolve();
        await releasePull.promise;
        return { subscriptions: [], categories: [], items: [] };
      }
    })
  });

  const sync = service.syncNow(input().id);
  await pullStarted.promise;
  store.updateSettings({ general: { refreshIntervalMinutes: 5 } });
  releasePull.resolve();
  const result = await sync;

  assert.equal(result.account.nextSyncAt, nextScheduledRefreshAt(result.account, {
    nowMs: now,
    intervalMs: 5 * 60 * 1000
  }));
});

test('manual remote sync follows a concurrent automatic backoff skip', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-08-20T09:00:00.000Z');
  let pulls = 0;
  store.upsertSyncAccount({
    ...input(),
    lastSyncAt: '2026-08-20T08:55:00.000Z',
    nextSyncAt: '2026-08-20T10:00:00.000Z',
    credentials: { auth: 'auth' }
  });
  const service = new SyncAccountService({
    store,
    now: () => now,
    clientFactory: () => emptyClient({
      pull: async () => { pulls += 1; return { subscriptions: [], categories: [], items: [] }; }
    })
  });

  const scheduled = service.syncNow(input().id, { source: 'scheduled' });
  const manual = service.syncNow(input().id, { source: 'manual' });
  const [scheduledResult, manualResult] = await Promise.all([scheduled, manual]);

  assert.equal(scheduledResult.skipped, true);
  assert.equal(manualResult.skipped, undefined);
  assert.equal(manualResult.ok, true);
  assert.equal(pulls, 1);
});

test('remote sync anchors failure backoff at completion while preserving the full server Retry-After barrier', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-08-20T09:00:00.000Z');
  const startedAtMs = now;
  const requestDurationMs = 3 * 60 * 60 * 1000;
  const retryAfterMs = 72 * 60 * 60 * 1000;
  let pulls = 0;
  store.upsertSyncAccount({ ...input(), syncFailureCount: 2, credentials: { auth: 'auth' } });
  const service = new SyncAccountService({
    store,
    now: () => now,
    clientFactory: () => emptyClient({
      pull: async () => {
        pulls += 1;
        if (pulls === 1) {
          now += requestDurationMs;
          throw Object.assign(new Error('rate limit'), { code: 'FRESHRSS_RATE_LIMITED', retryAfterMs });
        }
        return { subscriptions: [], categories: [], items: [] };
      }
    })
  });

  await assert.rejects(service.syncNow(input().id), (error) => error.code === 'SYNC_RATE_LIMITED');
  let account = service.listAccounts()[0];
  const failedAtMs = startedAtMs + requestDurationMs;
  const expectedClientRetryAtMs = failedAtMs + (2 * 60 * 60 * 1000);
  const expectedServerRetryAtMs = failedAtMs + retryAfterMs;
  assert.equal(account.lastAttemptAt, new Date(startedAtMs).toISOString());
  assert.equal(account.nextSyncAt, new Date(expectedClientRetryAtMs).toISOString());
  assert.equal(account.serverRetryAt, new Date(expectedServerRetryAtMs).toISOString());
  assert.equal(account.syncFailureCount, 3);

  now = expectedClientRetryAtMs + 1234;
  await assert.rejects(service.syncNow(input().id), (error) => (
    error.code === 'SYNC_RATE_LIMITED' && error.retryAfterMs === expectedServerRetryAtMs - now
  ));
  assert.equal(pulls, 1);

  now = expectedServerRetryAtMs;
  await service.syncNow(input().id);
  account = service.listAccounts()[0];
  assert.equal(pulls, 2);
  assert.equal(account.serverRetryAt, '');
  assert.equal(account.syncFailureCount, 0);
});

test('updating an API password discards the old session and validates the new password', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), credentials: { auth: 'old-auth', password: 'old-password' } });
  const seen = [];
  const service = new SyncAccountService({
    store,
    clientFactory: (account, options) => emptyClient({
      testConnection: async () => {
        seen.push({ credentials: structuredClone(account.credentials), options });
        if (account.credentials.password === 'wrong-password') {
          throw Object.assign(new Error('bad password'), { code: 'FRESHRSS_AUTH_FAILED' });
        }
        return { ok: true, session: { auth: 'new-auth' } };
      }
    })
  });

  await assert.rejects(
    service.updateAccount(input().id, { password: 'wrong-password' }),
    (error) => error.code === 'SYNC_AUTH_FAILED'
  );
  assert.deepEqual(store.getData().settings.sync.accounts[0].credentials, {
    auth: 'old-auth', password: 'old-password'
  });

  await service.updateAccount(input().id, { password: 'new-password' });

  assert.equal(seen.every((item) => !item.credentials.auth && item.options.persistSession === false), true);
  assert.deepEqual(store.getData().settings.sync.accounts[0].credentials, {
    password: 'new-password', auth: 'new-auth'
  });
});

test('syncAll isolates account failures and exposes only stable codes', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount({ ...input(), id: 'good', credentials: { auth: 'a' } });
  store.upsertSyncAccount({ ...input(), id: 'bad', username: 'other', credentials: { auth: 'b' } });
  const service = new SyncAccountService({
    store,
    clientFactory: (account) => emptyClient({
      pull: async () => {
        if (account.id === 'bad') throw Object.assign(new Error('private'), { status: 401 });
        return { subscriptions: [], categories: [], items: [] };
      }
    })
  });

  const result = await service.syncAll();

  assert.equal(result.ok, false);
  assert.equal(result.results.find((item) => item.account?.id === 'good').ok, true);
  assert.deepEqual(result.results.find((item) => item.accountId === 'bad'), {
    accountId: 'bad', ok: false, errorCode: 'SYNC_AUTH_FAILED'
  });
});

test('syncAll bounds concurrent account network work', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (let index = 0; index < 10; index += 1) {
    store.upsertSyncAccount({
      ...input(), id: `account-${index}`, username: `reader-${index}`, credentials: { auth: `auth-${index}` }
    });
  }
  let active = 0;
  let peak = 0;
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      pull: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { subscriptions: [], categories: [], items: [] };
      }
    })
  });

  const result = await service.syncAll();

  assert.equal(result.ok, true);
  assert.equal(result.results.length, 10);
  assert.equal(peak, 4);
});

test('returns every remote import row and submits one URL per new subscription', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.upsertSyncAccount(input());
  const urls = ['https://example.com/new', 'https://example.com/old'];
  const subscriptions = urls.map((url) => ({ id: `feed/${url}`, url, title: url }));
  const posted = [];
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      listSubscriptions: async () => subscriptions.slice(1),
      importSubscriptions: async (opml) => posted.push(opml),
      pull: async () => ({ subscriptions, categories: [], items: [] })
    })
  });
  const result = await service.importSubscriptions(input().id,
    [urls[0], 'not a url', 'https://EXAMPLE.com:443/new', urls[1]].map((xmlUrl) => ({ xmlUrl })));
  assert.deepEqual([result.total, result.added, result.duplicates, result.abnormal], [4, 1, 2, 1]);
  assert.deepEqual(result.results.map((row) => row.disposition), ['added', 'abnormal', 'duplicate', 'duplicate']);
  assert.equal(result.results[2].duplicateOf, 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].match(/xmlUrl=/g).length, 1);
  const invalid = await service.importSubscriptions(input().id, [{ xmlUrl: 'file:///x' }]);
  assert.equal(invalid.abnormal, 1);
  assert.equal(posted.length, 1);
});

test('bulk flush preserves ordering across changes of tag, direction and the 200-row boundary', async (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const accountId = input().id;
  store.upsertSyncAccount(input());
  const sent = [];
  const service = new SyncAccountService({
    store,
    clientFactory: () => emptyClient({
      applyEntryStateBatch: async (rows) => sent.push(rows),
      applyMutation: async (row) => sent.push([row])
    })
  });
  const updates = Array.from({ length: 204 }, (_, i) => ({
    accountId, type: 'entry.read', payload: { remoteId: 'i' + i, read: i < 202 }
  }));
  updates.push(
    ...['i0', 'i1'].map((remoteId) => ({ accountId, type: 'entry.star', payload: { remoteId, starred: true } })),
    { accountId, type: 'entry.read', payload: { remoteId: 'last', read: true } }
  );
  const before = store.dataRevision;
  service.enqueueBatch(updates);
  assert.equal(store.dataRevision - before, 1);
  assert.deepEqual(await service.flush(accountId), { flushed: 207, pending: 0 });
  assert.deepEqual(sent.map((batch) => batch.length), [200, 2, 2, 2, 1]);
  assert.deepEqual(sent.flat().map((row) => row.payload), updates.map((row) => row.payload));
  assert.ok(store.dataRevision - before <= 7);
});

test('in-flight bulk completion preserves newer state, including on throttling and a later retry', async (t) => {
  for (const throttled of [false, true]) {
    const { dir, store } = setup();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const accountId = input().id;
    store.upsertSyncAccount(input());
    const gate = deferred();
    const started = deferred();
    const sent = [];
    let now = Date.parse('2026-08-15T12:00:00.000Z');
    const service = new SyncAccountService({
      store, now: () => now, baseRetryMs: 100,
      clientFactory: () => emptyClient({
        applyEntryStateBatch: async (rows) => {
          sent.push(rows);
          if (sent.length > 1) return;
          started.resolve();
          await gate.promise;
          if (throttled) throw Object.assign(new Error('rate limit'), { code: 'FRESHRSS_RATE_LIMITED', retryAfterMs: 60000 });
        },
        applyMutation: async (row) => sent.push([row])
      })
    });
    t.after(() => service.setNetworkEnabled(false));
    service.enqueueBatch(['one', 'two', 'three'].map((remoteId) => (
      { accountId, type: 'entry.read', payload: { remoteId, read: true } }
    )));
    const pending = service.flush(accountId);
    await started.promise;
    service.enqueue(accountId, 'entry.read', { remoteId: 'two', read: false });
    gate.resolve();
    if (throttled) {
      await assert.rejects(pending, { code: 'SYNC_RATE_LIMITED' });
      const queue = store.getData().syncMutationQueue;
      assert.deepEqual(queue.map((row) => row.attempts), [1, 0, 1]);
      for (const row of queue.filter((item) => item.attempts)) {
        assert.equal(Date.parse(row.nextAttemptAt), now + 60000);
      }
      now += 60001;
      await service.flush(accountId);
    } else {
      await pending;
    }
    assert.deepEqual(sent[1].map((row) => row.payload), [{ remoteId: 'two', read: false }]);
    if (throttled) assert.deepEqual(sent[2].map((row) => row.remoteId), ['one', 'three']);
    assert.equal(store.getData().syncMutationQueue.length, 0);
  }
});

test('invalid items in an outbox batch do not persist earlier rows or replace previous intent', (t) => {
  const { dir, store } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = store.enqueueSyncMutation({ idempotencyKey: 'one', payload: { read: true } });
  const revision = store.dataRevision;
  assert.throws(() => store.enqueueSyncMutations([
    { idempotencyKey: 'one', payload: { read: false } }, { idempotencyKey: 'two' }, {}
  ]), /idempotencyKey/);
  assert.equal(store.dataRevision, revision);
  assert.deepEqual(store.getData().syncMutationQueue, [original]);
});
