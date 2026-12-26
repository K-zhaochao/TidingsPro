const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  normalizeOpmlImportOptions,
  normalizeFeedMigrationInput,
  normalizeRefreshAllOptions,
  safeIpcError,
  buildIpcSnapshot,
  MAX_TEST_FULL_SNAPSHOT_ENTRIES
} = require('../../src/main/ipc');

function snapshotService(entryCount) {
  const calls = { full: 0, shell: 0, asyncShell: 0 };
  return {
    calls,
    data: { entries: Array.from({ length: entryCount }, () => ({})) },
    buildSnapshot() {
      calls.full += 1;
      return { kind: 'full' };
    },
    buildShellSnapshot() {
      calls.shell += 1;
      return { kind: 'shell' };
    },
    async buildShellSnapshotAsync() {
      calls.asyncShell += 1;
      return { kind: 'async-shell' };
    }
  };
}

test('production snapshot IPC always uses the bounded shell projection', async () => {
  const service = snapshotService(1);
  assert.deepEqual(await buildIpcSnapshot(service), { kind: 'async-shell' });
  assert.deepEqual(service.calls, { full: 0, shell: 0, asyncShell: 1 });
});

test('summary renderer consumes streamed content without rebuilding the shell snapshot', () => {
  const rendererSource = fs.readFileSync(path.resolve(__dirname, '../../renderer/app.js'), 'utf8');
  const start = rendererSource.indexOf('async function generateSummary');
  const end = rendererSource.indexOf('\nfunction assistantRoot', start);
  const summaryFlow = rendererSource.slice(start, end);
  assert.match(summaryFlow, /summaryTasks\.has\(entryId\)/);
  assert.match(summaryFlow, /api\.summarizeStream/);
  assert.doesNotMatch(summaryFlow, /loadSnapshot\(/);
});

test('test snapshot IPC preserves the full projection through the 2,000-entry baseline', async () => {
  const service = snapshotService(MAX_TEST_FULL_SNAPSHOT_ENTRIES);
  assert.deepEqual(await buildIpcSnapshot(service, { allowTestApi: true }), { kind: 'full' });
  assert.deepEqual(service.calls, { full: 1, shell: 0, asyncShell: 0 });
});

test('test snapshot IPC rejects an oversized full projection before building it', async () => {
  const service = snapshotService(MAX_TEST_FULL_SNAPSHOT_ENTRIES + 1);
  assert.deepEqual(await buildIpcSnapshot(service, { allowTestApi: true }), { kind: 'async-shell' });
  assert.deepEqual(service.calls, { full: 0, shell: 0, asyncShell: 1 });
});

test('exposes only bounded OPML reconciliation counts through IPC errors', () => {
  const error = Object.assign(new Error('raw remote detail'), {
    code: 'SYNC_IMPORT_PARTIAL', total: 6000, confirmed: 42.9, missing: -3, secret: 'must-not-pass'
  });
  const safe = safeIpcError(error);

  assert.equal(safe.code, 'SYNC_IMPORT_PARTIAL');
  assert.equal(safe.total, 5000);
  assert.equal(safe.confirmed, 42);
  assert.equal(safe.missing, 0);
  assert.equal(Object.hasOwn(safe, 'secret'), false);
  assert.doesNotMatch(JSON.stringify(safe), /must-not-pass/);
});

test('normalizes OPML import options to the explicit account target only', () => {
  assert.deepEqual(normalizeOpmlImportOptions(), { targetAccountId: '' });
  assert.deepEqual(normalizeOpmlImportOptions({
    targetAccountId: '  account-1  ',
    provider: 'forged-provider',
    remoteId: 'forged-remote-id'
  }), { targetAccountId: 'account-1' });
});

test('normalizes migration requests without exposing remote identity fields', () => {
  assert.deepEqual(normalizeFeedMigrationInput({
    feedIds: [' feed-1 ', 'feed-1', {}, '', 'feed-2'],
    targetAccountId: ' account-1 ',
    confirmationToken: 'must-not-pass-in-preview',
    provider: 'forged-provider',
    remoteId: 'forged-remote-id'
  }), {
    feedIds: ['feed-1', 'feed-2'],
    targetAccountId: 'account-1'
  });

  assert.deepEqual(normalizeFeedMigrationInput({
    feedIds: ['feed-1'],
    targetAccountId: 'account-1',
    confirmationToken: ' token ',
    provider: 'forged-provider',
    remoteId: 'forged-remote-id'
  }, { includeConfirmationToken: true }), {
    feedIds: ['feed-1'],
    targetAccountId: 'account-1',
    confirmationToken: 'token'
  });
});

test('normalizes refresh-all requests to the renderer-owned scope only', () => {
  assert.deepEqual(normalizeRefreshAllOptions({
    feedIds: [' feed-1 ', 'feed-1', {}, '', 'feed-2'],
    accountIds: [' account-1 ', 'account-1', null, 'account-2'],
    categoryId: 'category-1',
    accountId: 'account-3',
    source: 'scheduled',
    fetchSubtitles: true,
    fetchIcon: true,
    concurrency: 24,
    perHostConcurrency: 24,
    refreshOperationId: 'forged-operation'
  }), {
    feedIds: ['feed-1', 'feed-2'],
    accountIds: ['account-1', 'account-2'],
    categoryId: 'category-1',
    accountId: 'account-3'
  });
  assert.deepEqual(normalizeRefreshAllOptions(null), {});
  assert.deepEqual(normalizeRefreshAllOptions([]), {});
});

test('queryEntries IPC awaits the async worker-backed service path', async () => {
  const handlers = new Map();
  const electronPath = require.resolve('electron');
  const original = require.cache[electronPath];
  require.cache[electronPath] = {
    exports: {
      ipcMain: {
        handle: (name, fn) => handlers.set(name, fn),
        on: () => {}
      },
      BrowserWindow: {},
      clipboard: { writeText() {} },
      app: { isPackaged: false }
    }
  };
  delete require.cache[require.resolve('../../src/main/ipc')];
  const { registerIpc: registerIpcWithMock } = require('../../src/main/ipc');
  try {
    registerIpcWithMock({
      buildShellSnapshot: () => ({}),
      getEntryDetail: () => null,
      queryEntriesAsync: async (options) => ({ items: [{ id: 'async-item' }], nextCursor: 'cursor-1', total: Number(options.limit) || 0 }),
      searchLibrary: () => ({ items: [], total: 0 }),
      markQueryRead: () => ({ updated: 0 }),
      getAiProviderDisclosure: () => ({}),
      listSyncAccounts: () => [],
      refreshAll: async () => ({}),
      refreshFeed: async () => ({}),
      updateSettings: () => ({}),
      clearCache: () => ({}),
      openExternal: () => ({}),
      copyText: () => ({})
    }, {
      baseDir: path.resolve(__dirname, '..', '..'),
      logService: null
    });

    const handler = handlers.get('tidings:queryEntries');
    const sender = { isDestroyed: () => false };
    const frame = { url: `file://${path.resolve(__dirname, '..', '..', 'renderer', 'index.html')}` };
    sender.mainFrame = frame;
    const electron = require.cache[electronPath].exports;
    electron.BrowserWindow.fromWebContents = () => ({ isDestroyed: () => false });
    const result = await handler({ senderFrame: frame, sender }, { view: 'articles', limit: 7 });
    assert.deepEqual(result, { ok: true, data: { items: [{ id: 'async-item' }], nextCursor: 'cursor-1', total: 7 } });
  } finally {
    delete require.cache[require.resolve('../../src/main/ipc')];
    if (original) require.cache[electronPath] = original;
    else delete require.cache[electronPath];
  }
});

test('copyEntryDiagnostic IPC waits for a deferred article diagnostic before copying', async () => {
  const handlers = new Map();
  const copied = [];
  const electronPath = require.resolve('electron');
  const ipcPath = require.resolve('../../src/main/ipc');
  const originalElectron = require.cache[electronPath];
  require.cache[electronPath] = {
    exports: {
      ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
      BrowserWindow: {},
      clipboard: { writeText: (value) => copied.push(value) },
      app: { isPackaged: false }
    }
  };
  delete require.cache[ipcPath];
  try {
    const { registerIpc: registerIpcWithMock } = require('../../src/main/ipc');
    registerIpcWithMock({
      getEntryAttachmentDiagnostic: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        return 'attachment diagnostic';
      }
    }, { baseDir: path.resolve(__dirname, '..', '..') });
    require.cache[electronPath].exports.BrowserWindow.fromWebContents = () => ({ isDestroyed: () => false });
    const frame = { url: `file://${path.resolve(__dirname, '..', '..', 'renderer', 'index.html')}` };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const result = await handlers.get('tidings:copyEntryDiagnostic')(
      { senderFrame: frame, sender }, 'entry-1', 'image-1'
    );
    assert.deepEqual(result, { ok: true, data: { ok: true } });
    assert.deepEqual(copied, ['attachment diagnostic']);
  } finally {
    delete require.cache[ipcPath];
    if (originalElectron) require.cache[electronPath] = originalElectron;
    else delete require.cache[electronPath];
  }
});

test('validateWebviewTarget IPC preserves exact entry binding and distinct security errors', async () => {
  const handlers = new Map();
  const electronPath = require.resolve('electron');
  const ipcPath = require.resolve('../../src/main/ipc');
  const originalElectron = require.cache[electronPath];
  require.cache[electronPath] = {
    exports: {
      ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
      BrowserWindow: {},
      clipboard: { writeText() {} },
      app: { isPackaged: false }
    }
  };
  delete require.cache[ipcPath];
  const { registerIpc: registerIpcWithMock } = require('../../src/main/ipc');
  try {
    const duplicateUrl = 'https://93.184.216.34/article';
    registerIpcWithMock({
      data: {
        entries: [
          { id: 'newer-duplicate', link: duplicateUrl },
          { id: 'requested-entry', link: duplicateUrl },
          { id: 'private-entry', link: 'http://127.0.0.1/admin' }
        ]
      }
    }, { baseDir: path.resolve(__dirname, '..', '..') });
    const sender = { isDestroyed: () => false };
    const frame = { url: `file://${path.resolve(__dirname, '..', '..', 'renderer', 'index.html')}` };
    sender.mainFrame = frame;
    require.cache[electronPath].exports.BrowserWindow.fromWebContents = () => ({ isDestroyed: () => false });
    const invoke = (...args) => handlers.get('tidings:validateWebviewTarget')({ senderFrame: frame, sender }, ...args);

    assert.deepEqual(await invoke('requested-entry', 'original', duplicateUrl), {
      ok: true,
      data: { allowed: true, code: '' }
    });
    assert.deepEqual(await invoke('missing-entry', 'original', duplicateUrl), {
      ok: true,
      data: { allowed: false, code: 'WEBVIEW_TARGET_MISMATCH' }
    });
    assert.deepEqual(await invoke('private-entry', 'original', 'http://127.0.0.1/admin'), {
      ok: true,
      data: { allowed: true, code: '' }
    });
  } finally {
    delete require.cache[ipcPath];
    if (originalElectron) require.cache[electronPath] = originalElectron;
    else delete require.cache[electronPath];
  }
});

test('refreshAll IPC pins manual safe defaults and forwards only normalized scope', async () => {
  const handlers = new Map();
  const electronPath = require.resolve('electron');
  const ipcPath = require.resolve('../../src/main/ipc');
  const originalElectron = require.cache[electronPath];
  require.cache[electronPath] = {
    exports: {
      ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
      BrowserWindow: {},
      clipboard: { writeText() {} },
      app: { isPackaged: false }
    }
  };
  delete require.cache[ipcPath];
  const { registerIpc: registerIpcWithMock } = require('../../src/main/ipc');
  const calls = [];
  try {
    const service = {
      store: { flushEntryPersistence: async () => {} },
      refreshAll: async (options) => { calls.push(options); return []; }
    };
    registerIpcWithMock(service, { baseDir: path.resolve(__dirname, '..', '..') });
    const sender = { isDestroyed: () => false };
    const frame = { url: `file://${path.resolve(__dirname, '..', '..', 'renderer', 'index.html')}` };
    sender.mainFrame = frame;
    require.cache[electronPath].exports.BrowserWindow.fromWebContents = () => ({ isDestroyed: () => false });

    const result = await handlers.get('tidings:refreshAll')({ senderFrame: frame, sender }, {
      feedIds: [' feed-1 ', 'feed-1', {}, ''],
      accountIds: [' account-1 ', 'account-1'],
      categoryId: 'category-1',
      accountId: 'account-2',
      source: 'scheduled',
      fetchSubtitles: true,
      fetchIcon: true,
      concurrency: 24,
      perHostConcurrency: 24,
      iconConcurrency: 8,
      automaticBatchSize: 5000,
      refreshOperationId: 'forged-operation',
      excludeFeedIds: ['feed-2'],
      excludeAccountIds: ['account-2']
    });

    assert.deepEqual(result, { ok: true, data: [] });
    assert.deepEqual(calls, [{
      feedIds: ['feed-1'],
      accountIds: ['account-1'],
      categoryId: 'category-1',
      accountId: 'account-2',
      fetchSubtitles: false,
      fetchIcon: false,
      source: 'manual'
    }]);
  } finally {
    delete require.cache[ipcPath];
    if (originalElectron) require.cache[electronPath] = originalElectron;
    else delete require.cache[electronPath];
  }
});

test('queryEntries IPC isolates latest-wins cancellation by renderer consumer', async () => {
  const handlers = new Map();
  const calls = [];
  const electronPath = require.resolve('electron');
  const original = require.cache[electronPath];
  require.cache[electronPath] = {
    exports: {
      ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
      BrowserWindow: {}, clipboard: { writeText() {} }, app: { isPackaged: false }
    }
  };
  delete require.cache[require.resolve('../../src/main/ipc')];
  const { registerIpc: registerIpcWithMock } = require('../../src/main/ipc');
  try {
    registerIpcWithMock({
      buildShellSnapshot: () => ({}), getEntryDetail: () => null,
      queryEntriesAsync: async (options) => { calls.push(options); return { items: [], nextCursor: null, total: 0 }; },
      searchLibrary: () => ({ items: [], total: 0 }), getAiProviderDisclosure: () => ({}),
      listSyncAccounts: () => []
    }, { baseDir: path.resolve(__dirname, '..', '..') });
    require.cache[electronPath].exports.BrowserWindow.fromWebContents = () => ({ isDestroyed: () => false });
    const frame = { url: `file://${path.resolve(__dirname, '..', '..', 'renderer', 'index.html')}` };
    const sender = { id: 41, mainFrame: frame, isDestroyed: () => false };
    const invoke = (options) => handlers.get('tidings:queryEntries')({ senderFrame: frame, sender }, options);
    await invoke({
      view: 'articles',
      cursor: 'cursor-1',
      limit: 25,
      feedIds: ['feed-1'],
      accountId: 'account-1',
      read: false,
      starred: true,
      consumer: 'article-list',
      consumerId: 'forged-consumer',
      consumerKey: 'forged-key',
      testDelayMs: 60_000,
      includeDiagnostics: true,
      includePayloadDiagnostics: true,
      arbitrary: 'forged-value'
    });
    await invoke({ view: 'videos', consumer: 'media-list' });
    await invoke({ view: 'articles', consumer: 'forged', consumerKey: 'forged-key' });
    const secondSender = { id: 42, mainFrame: frame, isDestroyed: () => false };
    await handlers.get('tidings:queryEntries')(
      { senderFrame: frame, sender: secondSender },
      { view: 'articles', consumer: 'article-list' }
    );

    assert.deepEqual(calls, [
      {
        view: 'articles',
        cursor: 'cursor-1',
        limit: 25,
        feedIds: ['feed-1'],
        accountId: 'account-1',
        read: false,
        starred: true,
        consumerKey: 'renderer:41:article-list'
      },
      { view: 'videos', consumerKey: 'renderer:41:media-list' },
      { view: 'articles', consumerKey: 'renderer:41:list' },
      { view: 'articles', consumerKey: 'renderer:42:article-list' }
    ]);
    assert.equal(calls.some((call) => Object.hasOwn(call, 'consumer')), false);
  } finally {
    delete require.cache[require.resolve('../../src/main/ipc')];
    if (original) require.cache[electronPath] = original;
    else delete require.cache[electronPath];
  }
});

test('renderer assigns independent consumers to article and media list queries', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', '..', 'renderer', 'app.js'), 'utf8');
  const articleStart = source.indexOf('async function loadArticleListPage');
  const articleEnd = source.indexOf('function mediaListQuerySpec');
  const mediaStart = source.indexOf('async function loadMediaListPage');
  const mediaEnd = source.indexOf('function maybeLoadNextArticlePage');
  assert.ok(articleStart >= 0 && articleEnd > articleStart);
  assert.ok(mediaStart >= 0 && mediaEnd > mediaStart);
  const articleLoader = source.slice(articleStart, articleEnd);
  const mediaLoader = source.slice(mediaStart, mediaEnd);

  assert.match(articleLoader, /api\.queryEntries\(\{ \.\.\.spec, cursor, limit: 200, consumer: 'article-list' \}\)/);
  assert.match(mediaLoader, /api\.queryEntries\(\{ \.\.\.spec, cursor, limit: 200, consumer: 'media-list' \}\)/);
});

test('mutation IPC waits for entry persistence on success and failure', async () => {
  const handlers = new Map();
  const electronPath = require.resolve('electron');
  const original = require.cache[electronPath];
  require.cache[electronPath] = {
    exports: {
      ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
      BrowserWindow: {},
      clipboard: { writeText() {} },
      app: { isPackaged: false }
    }
  };
  delete require.cache[require.resolve('../../src/main/ipc')];
  const { registerIpc: registerIpcWithMock } = require('../../src/main/ipc');
  const order = [];
  const pendingFlushes = [];
  let persistedRead = false;
  const service = {
    store: {
      flushEntryPersistence() {
        return new Promise((resolve) => {
          pendingFlushes.push(() => {
            persistedRead = true;
            order.push('flush');
            resolve();
          });
        });
      }
    },
    buildShellSnapshot: () => ({}), getEntryDetail: () => null,
    queryEntriesAsync: async () => ({
      items: persistedRead ? [{ id: 'entry-1', read: true }] : [],
      nextCursor: null,
      total: persistedRead ? 1 : 0
    }),
    searchLibrary: () => ({ items: [], total: 0 }),
    markRead(entryId) { order.push(`mark:${entryId}`); return { id: entryId }; },
    toggleStar() { order.push('star:error'); throw Object.assign(new Error('failed'), { code: 'STAR_FAILED' }); },
    getAiProviderDisclosure: () => ({}), listSyncAccounts: () => []
  };
  try {
    registerIpcWithMock(service, { baseDir: path.resolve(__dirname, '..', '..') });
    const sender = { isDestroyed: () => false };
    const frame = { url: `file://${path.resolve(__dirname, '..', '..', 'renderer', 'index.html')}` };
    sender.mainFrame = frame;
    require.cache[electronPath].exports.BrowserWindow.fromWebContents = () => ({ isDestroyed: () => false });
    let mutationSettled = false;
    const mutation = handlers.get('tidings:markRead')({ senderFrame: frame, sender }, 'entry-1', true)
      .finally(() => { mutationSettled = true; });
    await Promise.resolve();
    assert.equal(mutationSettled, false);
    assert.equal(pendingFlushes.length, 1);
    pendingFlushes.shift()();
    assert.deepEqual(await mutation, { ok: true, data: { id: 'entry-1' } });
    assert.deepEqual(order, ['mark:entry-1', 'flush']);
    assert.deepEqual(
      await handlers.get('tidings:queryEntries')({ senderFrame: frame, sender }, { view: 'all' }),
      { ok: true, data: { items: [{ id: 'entry-1', read: true }], nextCursor: null, total: 1 } }
    );

    const failedMutation = handlers.get('tidings:toggleStar')({ senderFrame: frame, sender }, 'entry-1');
    await Promise.resolve();
    assert.equal(pendingFlushes.length, 1);
    pendingFlushes.shift()();
    const failed = await failedMutation;
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'STAR_FAILED');
    assert.deepEqual(order, ['mark:entry-1', 'flush', 'star:error', 'flush']);
  } finally {
    delete require.cache[require.resolve('../../src/main/ipc')];
    if (original) require.cache[electronPath] = original;
    else delete require.cache[electronPath];
  }
});

test('preload keeps OPML calls backward compatible and exposes migration calls through invoke', async () => {
  const calls = [];
  let api;
  const source = fs.readFileSync(path.resolve(__dirname, '..', '..', 'preload.js'), 'utf8');
  vm.runInNewContext(source, {
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: {
          exposeInMainWorld(name, value) {
            assert.equal(name, 'tidings');
            api = value;
          }
        },
        ipcRenderer: {
          invoke: async (...args) => {
            calls.push(args);
            return { ok: true, data: null };
          },
          on() {},
          removeListener() {},
          send() {}
        }
      };
    }
  });

  await api.importStarterFeeds({ targetAccountId: 'account-1', filePath: 'other.opml' });
  await api.importOpml();
  await api.importOpml({ targetAccountId: 'account-1' });
  await api.importOpmlPath('/tmp/subscriptions.opml');
  await api.importOpmlPath('/tmp/subscriptions.opml', { targetAccountId: 'account-1' });
  await api.previewFeedMigration({ feedIds: ['feed-1'], targetAccountId: 'account-1' });
  await api.migrateFeedsToSyncAccount({
    feedIds: ['feed-1'],
    targetAccountId: 'account-1',
    confirmationToken: 'token'
  });

  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['tidings:importStarterFeeds'],
    ['tidings:importOpmlDialog', {}],
    ['tidings:importOpmlDialog', { targetAccountId: 'account-1' }],
    ['tidings:importOpmlPath', '/tmp/subscriptions.opml', {}],
    ['tidings:importOpmlPath', '/tmp/subscriptions.opml', { targetAccountId: 'account-1' }],
    ['tidings:previewFeedMigration', { feedIds: ['feed-1'], targetAccountId: 'account-1' }],
    ['tidings:migrateFeedsToSyncAccount', {
      feedIds: ['feed-1'],
      targetAccountId: 'account-1',
      confirmationToken: 'token'
    }]
  ]);
});

test('preload sends visible feed scope through a one-way channel', () => {
  const sends = [];
  let api;
  const source = fs.readFileSync(path.resolve(__dirname, '..', '..', 'preload.js'), 'utf8');
  vm.runInNewContext(source, {
    require() {
      return {
        contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
        ipcRenderer: {
          invoke: async () => ({ ok: true, data: null }),
          on() {},
          removeListener() {},
          send: (...args) => sends.push(args)
        }
      };
    }
  });

  assert.equal(api.signalVisibleFeeds(['feed-1', 'feed-2']), undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(sends)), [
    ['tidings:visibleFeeds', ['feed-1', 'feed-2']]
  ]);
});

test('visible feed scope IPC accepts only the trusted top-level renderer', () => {
  const listeners = new Map();
  const electronPath = require.resolve('electron');
  const ipcPath = require.resolve('../../src/main/ipc');
  const originalElectron = require.cache[electronPath];
  require.cache[electronPath] = {
    exports: {
      ipcMain: { handle() {}, on: (name, fn) => listeners.set(name, fn) },
      BrowserWindow: {},
      clipboard: { writeText() {} },
      app: { isPackaged: false }
    }
  };
  delete require.cache[ipcPath];
  const { registerIpc: registerIpcWithMock } = require('../../src/main/ipc');
  const calls = [];
  try {
    registerIpcWithMock({ signalVisibleFeeds: (feedIds) => calls.push(feedIds) }, {
      baseDir: path.resolve(__dirname, '..', '..')
    });
    const listener = listeners.get('tidings:visibleFeeds');
    assert.equal(typeof listener, 'function');
    const sender = { isDestroyed: () => false };
    const frame = { url: `file://${path.resolve(__dirname, '..', '..', 'renderer', 'index.html')}` };
    sender.mainFrame = frame;
    require.cache[electronPath].exports.BrowserWindow.fromWebContents = () => ({ isDestroyed: () => false });

    listener({ sender, senderFrame: frame }, ['feed-1']);
    listener({ sender, senderFrame: { url: frame.url } }, ['forged']);

    assert.deepEqual(calls, [['feed-1']]);
  } finally {
    delete require.cache[ipcPath];
    if (originalElectron) require.cache[electronPath] = originalElectron;
    else delete require.cache[electronPath];
  }
});

test('preload preserves bounded OPML reconciliation counts on the thrown error', async () => {
  let api;
  const source = fs.readFileSync(path.resolve(__dirname, '..', '..', 'preload.js'), 'utf8');
  vm.runInNewContext(source, {
    require() {
      return {
        contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
        ipcRenderer: {
          invoke: async () => ({
            ok: false, error: 'SYNC_IMPORT_PARTIAL', code: 'SYNC_IMPORT_PARTIAL',
            diagnostic: 'safe diagnostic', total: 10, confirmed: 7, missing: 3
          }),
          on() {}, removeListener() {}, send() {}
        }
      };
    }
  });

  await assert.rejects(
    () => api.importOpml({ targetAccountId: 'account-1' }),
    (error) => error.code === 'SYNC_IMPORT_PARTIAL'
      && error.total === 10
      && error.confirmed === 7
      && error.missing === 3
      && error.message === 'SYNC_IMPORT_PARTIAL\n{"total":10,"confirmed":7,"missing":3}'
  );
});

test('preload exposes performance metrics only in an unpackaged test process', async () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', '..', 'preload.js'), 'utf8');
  const loadApi = (runtimeProcess) => {
    const calls = [];
    let api;
    vm.runInNewContext(source, {
      process: runtimeProcess,
      require() {
        return {
          contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
          ipcRenderer: {
            invoke: async (...args) => {
              calls.push(args);
              return { ok: true, data: args[0].includes('reset') ? { reset: true } : { mainEventLoopDelay: {} } };
            },
            on() {}, removeListener() {}, send() {}
          }
        };
      }
    });
    return { api, calls };
  };

  const testContext = loadApi({
    argv: ['electron', '--tidings-test-api=enabled']
  });
  assert.equal(typeof testContext.api.resetTestPerformanceMetrics, 'function');
  assert.equal(typeof testContext.api.getTestPerformanceMetrics, 'function');
  await testContext.api.resetTestPerformanceMetrics();
  await testContext.api.getTestPerformanceMetrics();
  assert.deepEqual(JSON.parse(JSON.stringify(testContext.calls)), [
    ['tidings:resetTestPerformanceMetrics'],
    ['tidings:getTestPerformanceMetrics']
  ]);

  for (const runtimeProcess of [
    { argv: ['electron'], env: { TIDINGS_ENABLE_TEST_API: '1' } },
    { argv: ['electron', '--tidings-test-api=enabled', '--tidings-test-api=disabled'] },
    { argv: ['electron'] }
  ]) {
    const { api } = loadApi(runtimeProcess);
    assert.equal(Object.hasOwn(api, 'resetTestPerformanceMetrics'), false);
    assert.equal(Object.hasOwn(api, 'getTestPerformanceMetrics'), false);
  }
});

test('performance metrics IPC is test-only and still rejects untrusted senders', async () => {
  const handlers = new Map();
  const electronPath = require.resolve('electron');
  const ipcPath = require.resolve('../../src/main/ipc');
  const originalElectron = require.cache[electronPath];
  const originalEnableTestApi = process.env.TIDINGS_ENABLE_TEST_API;
  const originalNodeEnv = process.env.NODE_ENV;
  const loadIpc = (isPackaged) => {
    handlers.clear();
    require.cache[electronPath] = {
      exports: {
        ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
        BrowserWindow: {},
        clipboard: { writeText() {} },
        app: { isPackaged }
      }
    };
    delete require.cache[ipcPath];
    return require('../../src/main/ipc');
  };

  try {
    process.env.TIDINGS_ENABLE_TEST_API = '1';
    process.env.NODE_ENV = 'test';
    const { registerIpc: registerTestIpc } = loadIpc(false);
    let resetCalls = 0;
    let readCalls = 0;
    let storageResetCalls = 0;
    let storageReadCalls = 0;
    const service = {
      useEntryStorageWorker: true,
      store: { deferEntryStateDb: true, entryPersistence: {}, entryStateDb: null },
      entryQueryWorker: {
        resetDiagnostics: async () => {
          await new Promise((resolve) => setImmediate(resolve));
          storageResetCalls += 1;
          return { threadId: 9, callCount: 0, upsertEntryCount: 0 };
        },
        readDiagnostics: async () => {
          await new Promise((resolve) => setImmediate(resolve));
          storageReadCalls += 1;
          return { threadId: 9, callCount: 4, upsertEntryCount: 25 };
        }
      }
    };
    registerTestIpc(service, {
      baseDir: path.resolve(__dirname, '..', '..'),
      performanceMonitor: {
        reset: () => { resetCalls += 1; return { reset: true }; },
        read: () => { readCalls += 1; return { mainEventLoopDelay: { p95Ms: 12, maxMs: 20 } }; }
      }
    });

    const resetHandler = handlers.get('tidings:resetTestPerformanceMetrics');
    const readHandler = handlers.get('tidings:getTestPerformanceMetrics');
    assert.equal(typeof resetHandler, 'function');
    assert.equal(typeof readHandler, 'function');

    const sender = { isDestroyed: () => false };
    const frame = { url: `file://${path.resolve(__dirname, '..', '..', 'renderer', 'index.html')}` };
    sender.mainFrame = frame;
    require.cache[electronPath].exports.BrowserWindow.fromWebContents = () => ({ isDestroyed: () => false });
    assert.deepEqual(await resetHandler({ sender, senderFrame: frame }), {
      ok: true,
      data: {
        reset: true,
        storage: {
          workerEnabled: true, adapterAttached: true, mainDatabaseClosed: true,
          threadId: 9, callCount: 0, upsertEntryCount: 0
        }
      }
    });
    assert.deepEqual(await readHandler({ sender, senderFrame: frame }), {
      ok: true,
      data: {
        mainEventLoopDelay: { p95Ms: 12, maxMs: 20 },
        storage: {
          workerEnabled: true, adapterAttached: true, mainDatabaseClosed: true,
          threadId: 9, callCount: 4, upsertEntryCount: 25
        }
      }
    });
    assert.equal(resetCalls, 1);
    assert.equal(readCalls, 1);
    assert.equal(storageResetCalls, 1);
    assert.equal(storageReadCalls, 1);

    assert.deepEqual(await resetHandler({ sender, senderFrame: frame }, { includeStorage: false }), {
      ok: true,
      data: { reset: true }
    });
    assert.deepEqual(await readHandler({ sender, senderFrame: frame }, { includeStorage: false }), {
      ok: true,
      data: { mainEventLoopDelay: { p95Ms: 12, maxMs: 20 } }
    });
    assert.equal(resetCalls, 2);
    assert.equal(readCalls, 2);
    assert.equal(storageResetCalls, 1);
    assert.equal(storageReadCalls, 1);

    const rejected = await readHandler({ sender, senderFrame: { url: frame.url } });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'IPC_UNTRUSTED_SENDER');
    assert.equal(readCalls, 2);

    registerTestIpc({}, {
      baseDir: path.resolve(__dirname, '..', '..'),
      performanceMonitor: { reset: () => ({ reset: true }), read: () => ({ mainEventLoopDelay: {} }) }
    });
    const unavailable = await handlers.get('tidings:getTestPerformanceMetrics')({ sender, senderFrame: frame });
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.code, 'TEST_STORAGE_DIAGNOSTICS_UNAVAILABLE');

    const { registerIpc: registerPackagedIpc } = loadIpc(true);
    registerPackagedIpc({}, { performanceMonitor: { reset() {}, read() {} } });
    assert.equal(handlers.has('tidings:resetTestPerformanceMetrics'), false);
    assert.equal(handlers.has('tidings:getTestPerformanceMetrics'), false);

    process.env.NODE_ENV = 'production';
    const { registerIpc: registerProductionIpc } = loadIpc(false);
    registerProductionIpc({}, { performanceMonitor: { reset() {}, read() {} } });
    assert.equal(handlers.has('tidings:resetTestPerformanceMetrics'), false);
    assert.equal(handlers.has('tidings:getTestPerformanceMetrics'), false);
  } finally {
    delete require.cache[ipcPath];
    if (originalElectron) require.cache[electronPath] = originalElectron;
    else delete require.cache[electronPath];
    if (originalEnableTestApi === undefined) delete process.env.TIDINGS_ENABLE_TEST_API;
    else process.env.TIDINGS_ENABLE_TEST_API = originalEnableTestApi;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
});

test('enrichment sends only status or comments, and progress stops at the original window', async (t) => {
  const handlers = new Map();
  const electronPath = require.resolve('electron');
  const ipcPath = require.resolve('../../src/main/ipc');
  const priorElectron = require.cache[electronPath];
  const priorIpc = require.cache[ipcPath];
  t.after(() => {
    require.cache[ipcPath] = priorIpc;
    if (priorElectron) require.cache[electronPath] = priorElectron;
    else delete require.cache[electronPath];
  });
  require.cache[electronPath] = { exports: {
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
    BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
    clipboard: {}, app: { isPackaged: true }
  } };
  delete require.cache[ipcPath];
  const baseDir = path.resolve(__dirname, '../..');
  const frame = { url: require('node:url').pathToFileURL(path.join(baseDir, 'renderer/index.html')).href };
  const sent = [];
  let closed = false;
  const sender = { mainFrame: frame, isDestroyed: () => closed, send: (...args) => sent.push(args) };
  const invoke = (name, ...args) => handlers.get('tidings:' + name)({ senderFrame: frame, sender }, ...args);
  const entry = { id: 'article', fullTextStatus: 'feed', fullTextError: '', contentHtml: 'raw',
    body: [{ zh: 'body' }], translations: { en: {} }, attachments: { forumComments: { status: 'empty' } } };
  require('../../src/main/ipc').registerIpc({
    enrichEntry: async () => entry, enrichEntryComments: async () => entry,
    addFeeds: async (_input, { onProgress }) => {
      onProgress({ phase: 'start' });
      sender.mainFrame = { ...frame };
      onProgress({ phase: 'item-done' });
      sender.mainFrame = frame;
      closed = true;
      onProgress({ phase: 'done' });
      return 'saved';
    }
  }, { baseDir });
  assert.deepEqual(await invoke('enrichEntry', entry.id), {
    ok: true, data: { id: entry.id, fullTextStatus: 'feed', fullTextError: '' }
  });
  assert.deepEqual(await invoke('enrichEntryComments', entry.id), {
    ok: true, data: { id: entry.id, attachments: entry.attachments }
  });
  assert.deepEqual(await invoke('addFeeds', 9, {}), { ok: true, data: 'saved' });
  assert.deepEqual(sent, [['tidings:addFeedsProgress', { requestId: 9, phase: 'start' }]]);
});
