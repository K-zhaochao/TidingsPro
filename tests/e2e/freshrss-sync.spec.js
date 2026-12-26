const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');

function launchEnv(dataDir, locale = 'zh-CN') {
  return {
    ...process.env,
    TIDINGS_DATA_DIR: dataDir,
    TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_ENABLE_TEST_API: '1',
    TIDINGS_UI_LOCALE: locale
  };
}

function seedAccountWorkspace(store, {
  accountId = 'sync:freshrss:home', enabled = false, showOnlyThisAccount = false
} = {}) {
  store.upsertSyncAccount({
    id: accountId,
    provider: 'freshrss',
    displayName: 'Home FreshRSS',
    serverUrl: 'https://rss.example.com/',
    username: 'alice',
    enabled,
    showOnlyThisAccount,
    status: enabled ? 'ok' : 'disabled',
    credentials: { auth: 'fixture-auth' }
  });
  const localFeed = store.upsertFeed({
    category: 'Local category',
    title: 'Local survivor',
    xmlUrl: 'https://example.com/local-survivor.xml',
    type: 'articles'
  });
  store.upsertEntries(localFeed.id, [{
    id: 'local-survivor-entry',
    title: 'Local article survives account deletion',
    link: 'https://example.com/local-survivor/article',
    publishedAt: '2026-08-19T01:00:00.000Z'
  }, {
    id: 'local-shared-entry',
    title: 'Shared canonical article keeps its Local copy',
    link: 'https://example.com/shared-canonical?utm_source=local',
    publishedAt: '2026-08-19T03:00:00.000Z'
  }]);
  const remoteCategory = store.upsertCategory('Remote category', {
    accountId,
    provider: 'freshrss',
    remoteId: 'user/-/label/Remote'
  });
  const remoteFeed = store.upsertFeed({
    category: remoteCategory.name,
    categoryId: remoteCategory.id,
    title: 'Remote fixture feed',
    xmlUrl: 'https://example.com/remote-fixture.xml',
    type: 'articles',
    accountId,
    provider: 'freshrss',
    remoteId: 'feed/remote-fixture'
  });
  store.upsertEntries(remoteFeed.id, [{
    id: 'remote-fixture-entry',
    title: 'Remote article is removed with its account',
    link: 'https://example.com/remote-fixture/article',
    publishedAt: '2026-08-19T02:00:00.000Z',
    accountId,
    provider: 'freshrss',
    remoteId: 'item/remote-fixture'
  }, {
    id: 'remote-shared-entry',
    title: 'Shared canonical article keeps its Local copy',
    link: 'https://example.com/shared-canonical?utm_source=remote',
    publishedAt: '2026-08-19T03:00:00.000Z',
    accountId,
    provider: 'freshrss',
    remoteId: 'item/remote-shared'
  }]);
  return { accountId, localFeed, remoteFeed };
}

async function captureVisual(page, name) {
  const outputDir = process.env.TIDINGS_VISUAL_DIR;
  if (!outputDir) return;
  fs.mkdirSync(outputDir, { recursive: true });
  await page.screenshot({ path: path.join(outputDir, name), fullPage: true });
}

async function installSyncFixture(app, initialAccounts = [], { notify = true } = {}) {
  await app.evaluate(({ ipcMain, BrowserWindow }, input) => {
    const { accounts, notifyInitialAccounts } = input;
    global.__tidingsSyncAccounts = structuredClone(accounts);
    global.__tidingsSyncCalls = [];
    const projection = (account) => ({
      id: account.id,
      provider: 'freshrss',
      displayName: account.displayName,
      serverUrl: account.serverUrl,
      username: account.username,
      enabled: account.enabled !== false,
      showOnlyThisAccount: account.showOnlyThisAccount === true,
      status: account.enabled === false ? 'disabled' : (account.status || 'idle'),
      lastSyncAt: account.lastSyncAt || '',
      lastErrorCode: account.lastErrorCode || '',
      hasCredentials: account.hasCredentials !== false,
      queuedMutations: account.queuedMutations || 0
    });
    const handle = (name, handler) => {
      ipcMain.removeHandler(`tidings:${name}`);
      ipcMain.handle(`tidings:${name}`, async (_event, ...args) => {
        try {
          return { ok: true, data: await handler(...args) };
        } catch (error) {
          const importDetails = Object.fromEntries(['total', 'confirmed', 'missing']
            .filter((key) => Number.isFinite(Number(error?.[key])))
            .map((key) => [key, Number(error[key])]));
          return {
            ok: false,
            code: error.code || 'SYNC_TEST_FAILED',
            error: error.message || String(error),
            ...importDetails
          };
        }
      });
    };
    handle('listSyncAccounts', () => global.__tidingsSyncAccounts.map(projection));
    handle('addSyncAccount', (input) => {
      global.__tidingsSyncCalls.push({ method: 'add', input: structuredClone(input) });
      if (global.__tidingsSyncFailNextAdd) {
        global.__tidingsSyncFailNextAdd = false;
        throw Object.assign(new Error('SYNC_AUTH_FAILED'), { code: 'SYNC_AUTH_FAILED' });
      }
      const account = {
        id: `sync:freshrss:${global.__tidingsSyncAccounts.length + 1}`,
        ...input,
        status: 'ok',
        lastSyncAt: '2026-08-15T12:00:00.000Z',
        hasCredentials: true
      };
      delete account.password;
      global.__tidingsSyncAccounts.push(account);
      return {
        ...projection(account),
        ...(global.__tidingsSyncCredentialStorageStatus
          ? { credentialStorageStatus: global.__tidingsSyncCredentialStorageStatus }
          : {})
      };
    });
    handle('updateSyncAccount', (accountId, patch) => {
      global.__tidingsSyncCalls.push({ method: 'update', accountId, patch: structuredClone(patch) });
      if (global.__tidingsSyncFailNextUpdate) {
        global.__tidingsSyncFailNextUpdate = false;
        throw Object.assign(new Error('SYNC_NETWORK_ERROR'), { code: 'SYNC_NETWORK_ERROR' });
      }
      const account = global.__tidingsSyncAccounts.find((item) => item.id === accountId);
      if (!account) throw Object.assign(new Error('SYNC_ACCOUNT_NOT_FOUND'), { code: 'SYNC_ACCOUNT_NOT_FOUND' });
      if (patch.showOnlyThisAccount === true) {
        for (const candidate of global.__tidingsSyncAccounts) candidate.showOnlyThisAccount = false;
      }
      const previousStatus = account.status;
      const previousError = account.lastErrorCode || '';
      Object.assign(account, patch);
      delete account.password;
      account.status = account.enabled === false ? 'disabled' : previousStatus;
      account.lastErrorCode = account.enabled === false ? previousError : (account.lastErrorCode || '');
      return {
        ...projection(account),
        ...(global.__tidingsSyncCredentialStorageStatus
          ? { credentialStorageStatus: global.__tidingsSyncCredentialStorageStatus }
          : {})
      };
    });
    handle('removeSyncAccount', (accountId) => {
      global.__tidingsSyncCalls.push({ method: 'remove', accountId });
      global.__tidingsSyncAccounts = global.__tidingsSyncAccounts.filter((item) => item.id !== accountId);
      return { removed: true, id: accountId };
    });
    handle('syncAccountNow', (accountId) => {
      global.__tidingsSyncCalls.push({ method: 'sync', accountId });
      const account = global.__tidingsSyncAccounts.find((item) => item.id === accountId);
      account.status = 'ok';
      account.lastSyncAt = '2026-08-15T12:34:00.000Z';
      account.queuedMutations = 0;
      return { account: projection(account), subscriptions: 3, items: 8 };
    });
    handle('refreshAll', (options = {}) => {
      global.__tidingsSyncCalls.push({ method: 'refreshAll', options: structuredClone(options) });
      const accountIds = Array.isArray(options.accountIds) ? options.accountIds : [];
      const accounts = accountIds.map((accountId) => global.__tidingsSyncAccounts.find((item) => item.id === accountId)).filter(Boolean);
      if (global.__tidingsSyncFailNextRefresh) {
        global.__tidingsSyncFailNextRefresh = false;
        for (const account of accounts) {
          account.status = 'error';
          account.lastErrorCode = 'SYNC_NETWORK_ERROR';
        }
        BrowserWindow.getAllWindows()[0].webContents.send('tidings:syncAccountsChanged', global.__tidingsSyncAccounts.map(projection));
        throw Object.assign(new Error('SYNC_NETWORK_ERROR'), { code: 'SYNC_NETWORK_ERROR' });
      }
      for (const account of accounts) {
        account.status = 'ok';
        account.lastErrorCode = '';
        account.lastSyncAt = '2026-08-20T12:34:00.000Z';
      }
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:syncAccountsChanged', global.__tidingsSyncAccounts.map(projection));
      return accounts.map((account) => ({ ok: true, remote: true, accountId: account.id, count: 1, inserted: 1 }));
    });
    handle('addFeeds', (_requestId, input) => {
      global.__tidingsSyncCalls.push({ method: 'addFeeds', input: structuredClone(input) });
      const total = String(input?.text || '').trim().split(/\s+/).filter(Boolean).length || 1;
      return { total, added: total, duplicates: 0, abnormal: 0, results: [] };
    });
    handle('importOpmlDialog', (options) => {
      global.__tidingsSyncCalls.push({ method: 'importOpml', options: structuredClone(options) });
      if (global.__tidingsSyncImportFailure) {
        const failure = global.__tidingsSyncImportFailure;
        global.__tidingsSyncImportFailure = null;
        throw Object.assign(new Error(failure.code), failure);
      }
      return { canceled: true };
    });
    handle('previewFeedMigration', (input) => {
      global.__tidingsSyncCalls.push({ method: 'previewMigration', input: structuredClone(input) });
      return {
        confirmationToken: 'migration-preview-token',
        summary: { total: input.feedIds.length, upload: input.feedIds.length, existing: 0, localEntriesAtRisk: 3 },
        items: input.feedIds.map((localFeedId) => ({ localFeedId, title: 'Local feed', xmlUrl: 'https://example.com/local.xml', category: 'Local category', disposition: 'upload' }))
      };
    });
    handle('migrateFeedsToSyncAccount', (input) => {
      global.__tidingsSyncCalls.push({ method: 'migrate', input: structuredClone(input) });
      return {
        summary: { total: input.feedIds.length, migrated: input.feedIds.length, existing: 0, localEntriesAtRisk: 3 },
        items: input.feedIds.map((localFeedId) => ({
          localFeedId, title: 'Local feed', disposition: 'migrated', ok: true,
          stats: { entryMappings: global.__tidingsMigrationEntryMapping ? [structuredClone(global.__tidingsMigrationEntryMapping)] : [] }
        }))
      };
    });
    if (notifyInitialAccounts) {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:syncAccountsChanged', global.__tidingsSyncAccounts.map(projection));
    }
  }, { accounts: initialAccounts, notifyInitialAccounts: notify });
}

async function installLocalOnlyFixture(app) {
  await app.evaluate(({ ipcMain }) => {
    global.__tidingsLocalOnlyCalls = [];
    const handle = (name, handler) => {
      ipcMain.removeHandler(`tidings:${name}`);
      ipcMain.handle(`tidings:${name}`, async (_event, ...args) => ({ ok: true, data: await handler(...args) }));
    };
    handle('addFeeds', (_requestId, input) => {
      global.__tidingsLocalOnlyCalls.push({ method: 'addFeeds', input: structuredClone(input) });
      const total = String(input?.text || '').trim().split(/\s+/).filter(Boolean).length || 1;
      return { total, added: total, duplicates: 0, abnormal: 0, results: [] };
    });
    handle('importOpmlDialog', (options) => {
      global.__tidingsLocalOnlyCalls.push({ method: 'importOpml', options: structuredClone(options) });
      return { canceled: true };
    });
  });
}

test('keeps the original flat local experience when FreshRSS is not configured', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-local-only-'));
  const store = new JsonStore(dataDir);
  store.load();
  const localFeed = store.upsertFeed({
    category: 'Local category',
    title: 'Local only feed',
    xmlUrl: 'https://example.com/local-only.xml',
    type: 'articles'
  });
  store.upsertEntries(localFeed.id, [{
    id: 'local-only-entry',
    title: 'Local only article',
    link: 'https://example.com/local-only/article',
    publishedAt: '2026-08-19T00:00:00.000Z'
  }]);
  store.upsertSyncAccount({
    id: 'sync:freshrss:disabled', provider: 'freshrss', displayName: 'Disabled FreshRSS',
    serverUrl: 'https://rss.example.com/', username: 'reader', enabled: false,
    status: 'disabled', credentials: { auth: 'fixture-auth' }
  });
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await installLocalOnlyFixture(app);

    await expect(page.locator('.feed-account')).toHaveCount(0);
    await expect(page.locator('.feed-group')).toHaveCount(1);
    await expect(page.locator('.feed-group')).toContainText('Local category');
    await page.locator('.feed-group-select').click();
    await expect(page.locator('.feed-group')).toHaveClass(/active/);
    if (await page.locator('.feed-group').evaluate((node) => node.classList.contains('collapsed'))) {
      await page.locator('.feed-group-toggle').click();
    }
    await page.locator(`[data-feed-id="${localFeed.id}"]`).click();
    await expect(page.locator(`[data-feed-id="${localFeed.id}"]`)).toHaveClass(/active/);

    await page.locator('#btnAdd').click();
    await expect(page.locator('.add-destination')).toBeHidden();
    await expect(page.locator('#addDestination option')).toHaveCount(1);
    await expect(page.locator('#addDestination')).toHaveValue('');
    await page.locator('#addInput').fill('https://example.com/new-local.xml');
    await page.locator('#addSearch').click();
    const localAdd = await app.evaluate(() => global.__tidingsLocalOnlyCalls.find((call) => call.method === 'addFeeds'));
    expect(localAdd.input).not.toHaveProperty('accountId');

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();
    await expect(page.locator('#feedAccountFilter')).toHaveCount(0);
    await expect(page.locator('.feed-account-badge')).toHaveCount(0);
    await page.locator('#settingsImportOpml').click();
    await expect(page.locator('.destination-dialog')).toHaveCount(0);
    const importCall = await app.evaluate(() => global.__tidingsLocalOnlyCalls.find((call) => call.method === 'importOpml'));
    expect(importCall.options).toEqual({ targetAccountId: '' });
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('remote-only mode flattens the FreshRSS tree and routes add, import and management to it', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-freshrss-direct-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { categoryDisplayMode: 'expanded' } });
  const { accountId, localFeed, remoteFeed } = seedAccountWorkspace(store, {
    enabled: true,
    showOnlyThisAccount: true
  });
  store.updateEntries(['local-survivor-entry', 'remote-fixture-entry'], { starred: true });
  const fixtureAccount = {
    id: accountId,
    displayName: 'Home FreshRSS',
    serverUrl: 'https://rss.example.com/',
    username: 'alice',
    enabled: true,
    showOnlyThisAccount: true,
    status: 'ok',
    hasCredentials: true
  };
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await installSyncFixture(app, [fixtureAccount], { notify: false });

    await expect(page.locator('.feed-account')).toHaveCount(0);
    await expect(page.locator('#feedsBody')).toContainText('Remote category');
    await expect(page.locator('#feedsBody')).not.toContainText('Local category');
    const remoteFeedRow = page.locator(`#feedsBody [data-feed-id="${remoteFeed.id}"]`);
    await expect(remoteFeedRow).toBeVisible();
    await expect(page.locator(`#feedsBody [data-feed-id="${localFeed.id}"]`)).toHaveCount(0);
    await expect(page.locator('#listBody')).toContainText('Remote article is removed with its account');
    await expect(page.locator('#listBody')).not.toContainText('Local article survives account deletion');
    await expect(page.locator('#remoteAccountStatus')).toBeVisible();
    await expect(page.locator('#remoteAccountStatus')).toContainText('Home FreshRSS');
    await expect(page.locator('#remoteAccountStatus .sync-account-dot.ok')).toBeVisible();
    await captureVisual(page, 'freshrss-remote-only-reader-zh-system.png');

    const favorites = page.locator('[data-feed-action="favorite"]');
    await expect(favorites.locator('.ffe-num')).toHaveText('1');
    await favorites.click();
    await expect(page.locator('#listBody')).toContainText('Remote article is removed with its account');
    await expect(page.locator('#listBody')).not.toContainText('Local article survives account deletion');

    await page.locator('#btnAdd').click();
    await expect(page.locator('.add-destination')).toBeHidden();
    await page.locator('#addInput').fill('https://example.com/private.xml');
    await page.locator('#addSearch').click();
    const addCall = await app.evaluate(() => global.__tidingsSyncCalls.find((call) => call.method === 'addFeeds'));
    expect(addCall.input.accountId).toBe(accountId);

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();
    await expect(page.locator('#feedAccountFilter')).toHaveCount(0);
    await expect(page.locator(`.feed-table-row[data-feed-id="${remoteFeed.id}"]`)).toBeVisible();
    await expect(page.locator(`.feed-table-row[data-feed-id="${localFeed.id}"]`)).toHaveCount(0);
    await page.locator('#settingsImportOpml').click();
    await expect(page.locator('.destination-dialog')).toHaveCount(0);
    const importCall = await app.evaluate(() => global.__tidingsSyncCalls.find((call) => call.method === 'importOpml'));
    expect(importCall.options).toEqual({ targetAccountId: accountId });

    await page.locator('[data-settings-tab="syncAccounts"]').click();
    await expect(page.locator('#syncAccountShowOnly')).toBeChecked();
    const showOnlyRow = page.locator('.export-setting-row').filter({ has: page.locator('#syncAccountShowOnly') });
    const showOnlyGeometry = await showOnlyRow.evaluate((row) => {
      const toggle = row.querySelector('.switch');
      const rowRect = row.getBoundingClientRect();
      const toggleRect = toggle.getBoundingClientRect();
      return {
        rowLeft: rowRect.left,
        rowRight: rowRect.right,
        toggleLeft: toggleRect.left,
        toggleRight: toggleRect.right
      };
    });
    expect(showOnlyGeometry.toggleLeft).toBeGreaterThanOrEqual(showOnlyGeometry.rowLeft);
    expect(showOnlyGeometry.toggleRight).toBeLessThanOrEqual(showOnlyGeometry.rowRight);
    await showOnlyRow.locator('.switch').click();
    await expect(page.locator('#syncAccountShowOnly')).not.toBeChecked();
    await page.locator('#btnSyncAccountSave').click();
    await expect(page.locator('#syncAccountShowOnly')).not.toBeChecked();
    await expect(page.locator('.feed-account')).toHaveCount(2);
    await page.locator('#syncAccountShowOnly').locator('..').click();
    await page.locator('#btnSyncAccountSave').click();
    await expect(page.locator('#syncAccountShowOnly')).toBeChecked();
    await expect(page.locator('.feed-account')).toHaveCount(0);
    await captureVisual(page, 'freshrss-remote-only-zh-system.png');
    await page.locator('[data-settings-tab="general"]').click();
    await page.locator('[data-setting="general.language"]').selectOption('en-US');
    await page.locator('[data-settings-tab="syncAccounts"]').click();
    await expect(page.locator('.export-setting-row').filter({ hasText: 'Show only this remote account' })).toBeVisible();
    await page.locator('#settingsClose').click();
    await expect(page.locator('#remoteAccountStatus')).toHaveAttribute('aria-label', /Home FreshRSS.*Sync healthy/);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('remote-only top refresh discovers an account with no projected feeds and keeps connection health stable', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-freshrss-empty-direct-refresh-'));
  const store = new JsonStore(dataDir);
  store.load();
  const accountId = 'sync:freshrss:empty-direct';
  store.upsertSyncAccount({
    id: accountId,
    provider: 'freshrss',
    displayName: 'Empty FreshRSS',
    serverUrl: 'https://rss.example.com/',
    username: 'alice',
    enabled: true,
    showOnlyThisAccount: true,
    status: 'ok',
    lastSyncAt: '2026-08-20T08:00:00.000Z',
    credentials: { auth: 'fixture-auth' }
  });
  const fixtureAccount = {
    id: accountId,
    displayName: 'Empty FreshRSS',
    serverUrl: 'https://rss.example.com/',
    username: 'alice',
    enabled: true,
    showOnlyThisAccount: true,
    status: 'ok',
    lastSyncAt: '2026-08-20T08:00:00.000Z',
    hasCredentials: true
  };
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await installSyncFixture(app, [fixtureAccount], { notify: true });
    await expect(page.locator('#remoteAccountStatus .sync-account-dot.ok')).toBeVisible();

    await page.locator('#btnRefresh').click();
    await expect.poll(() => app.evaluate(() => global.__tidingsSyncCalls.filter((call) => call.method === 'refreshAll').length)).toBe(1);
    const first = await app.evaluate(() => global.__tidingsSyncCalls.find((call) => call.method === 'refreshAll'));
    expect(first.options.feedIds).toEqual([]);
    expect(first.options.accountIds).toEqual([accountId]);
    await expect(page.locator('#remoteAccountStatus .sync-account-dot.ok')).toBeVisible();

    await app.evaluate(() => { global.__tidingsSyncFailNextRefresh = true; });
    await page.locator('#btnRefresh').click();
    await expect(page.locator('#remoteAccountStatus .sync-account-dot.error')).toBeVisible();
    await expect.poll(() => page.locator('#remoteAccountStatus .sync-account-dot.error').evaluate((node) => getComputedStyle(node).backgroundColor))
      .toBe('rgb(255, 92, 0)');

    await page.locator('#btnRefresh').click();
    await expect(page.locator('#remoteAccountStatus .sync-account-dot.ok')).toBeVisible();
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('FreshRSS server content images start through the bounded streaming protocol without local extraction', async () => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');
  let imageRequests = 0;
  let imageUserAgent = '';
  let otherPrivateRequests = 0;
  const otherPrivateServer = require('node:http').createServer((_req, res) => {
    otherPrivateRequests += 1;
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(image);
  });
  await new Promise((resolve) => otherPrivateServer.listen(0, '127.0.0.1', resolve));
  const otherPrivatePort = otherPrivateServer.address().port;
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/slow.png') {
      imageRequests += 1;
      imageUserAgent = String(req.headers['user-agent'] || '');
      if (!imageUserAgent.startsWith('Mozilla/5.0') || !imageUserAgent.includes('Electron/')) {
        res.writeHead(403, { 'content-type': 'text/html' });
        res.end('<html>browser user agent required</html>');
        return;
      }
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(image.length),
        'cache-control': 'public, max-age=31536000, immutable'
      });
      res.write(image.subarray(0, 16));
      setTimeout(() => res.end(image.subarray(16)), 900);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not available to Tidings');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-freshrss-stream-image-'));
  const store = new JsonStore(dataDir);
  store.load();
  const accountId = 'sync:freshrss:stream-image';
  store.upsertSyncAccount({
    id: accountId, provider: 'freshrss', displayName: 'Image FreshRSS',
    serverUrl: `http://127.0.0.1:${port}/`, username: 'reader', enabled: true,
    showOnlyThisAccount: true, status: 'ok', lastSyncAt: '2026-08-20T08:00:00.000Z',
    credentials: { auth: 'fixture-auth' }
  });
  const feed = store.upsertFeed({
    title: 'Authenticated server feed', xmlUrl: 'https://unavailable-origin.example/feed.xml',
    accountId, provider: 'freshrss', remoteId: 'feed/server-image', type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'freshrss-stream-image-placeholder', feedId: feed.id, accountId, provider: 'freshrss',
    remoteId: 'item/server-placeholder', title: 'Open streamed image next', sourceTitle: 'Authenticated server feed',
    link: `http://127.0.0.1:${port}/placeholder`, publishedAt: '2026-08-20T09:00:00.000Z',
    contentHtml: '<p>Placeholder</p>', text: 'Placeholder', body: []
  }, {
    id: 'freshrss-stream-image-entry', feedId: feed.id, accountId, provider: 'freshrss',
    remoteId: 'item/server-image', title: 'FreshRSS streamed image', sourceTitle: 'Authenticated server feed',
    link: 'https://unavailable-origin.example/private-article', publishedAt: '2026-08-20T08:00:00.000Z',
    contentHtml: `<p>FreshRSS authenticated sentinel</p><img src="http://127.0.0.1:${port}/slow.png"><img src="http://127.0.0.1:${otherPrivatePort}/forged.png">`,
    text: 'FreshRSS authenticated sentinel', body: []
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#listBody')).toContainText('FreshRSS streamed image');
    await expect(page.locator('#remoteAccountStatus .sync-account-dot.ok')).toBeVisible();
    await expect.poll(() => page.locator('#remoteAccountStatus .sync-account-dot.ok').evaluate((node) => getComputedStyle(node).backgroundColor))
      .toBe('rgb(34, 160, 107)');
    await page.locator('.art-item', { hasText: 'FreshRSS streamed image' }).click();
    const streamedImage = page.locator('.article-image').first();
    await expect(streamedImage).toHaveAttribute('data-proxy-request-url', /^tidings-media:\/\/image\//, { timeout: 1000 });
    await expect(page.locator('.cb-body')).toContainText('FreshRSS authenticated sentinel');
    await expect.poll(() => imageRequests, { timeout: 1500 }).toBe(1);
    expect(imageUserAgent).toMatch(/^Mozilla\/5\.0.*Electron\//);
    await expect(page.locator('.article-image-frame').first()).toHaveClass(/is-loaded/, { timeout: 4000 });
    await expect(streamedImage).toHaveAttribute('src', /^blob:/);
    await expect(page.locator('.article-image-frame.is-error')).toHaveCount(1, { timeout: 4000 });
    expect(otherPrivateRequests).toBe(0);
    await captureVisual(page, 'freshrss-stream-image-light.png');

    await page.locator('.art-item', { hasText: 'Open streamed image next' }).click();
    await page.locator('.art-item', { hasText: 'FreshRSS streamed image' }).click();
    await expect(page.locator('.article-image-frame').first()).toHaveClass(/is-loaded/, { timeout: 1000 });
    expect(imageRequests).toBe(1);

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('.article-image-frame').first()).toHaveClass(/is-loaded/, { timeout: 1500 });
    await captureVisual(page, 'freshrss-stream-image-dark.png');
  } finally {
    await app.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    otherPrivateServer.closeAllConnections?.();
    await new Promise((resolve) => otherPrivateServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('removes deleted account data and restores the flat Local sidebar without stale scope', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-freshrss-delete-scope-'));
  const store = new JsonStore(dataDir);
  store.load();
  const { accountId, localFeed } = seedAccountWorkspace(store);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await expect(page.locator('.feed-account')).toHaveCount(2);
    await page.locator(`.feed-account[data-account-id="${accountId}"] .feed-account-select`).click();
    await expect(page.locator('#listBody')).toContainText('Remote article is removed with its account');
    await expect(page.locator('#listBody')).toContainText('Shared canonical article keeps its Local copy');
    const sharedBeforeDelete = await page.evaluate(async () => {
      const result = await window.tidings.queryEntries({ view: 'articles', cursor: 0, limit: 20 });
      return result.items.find((item) => item.title === 'Shared canonical article keeps its Local copy');
    });
    expect(sharedBeforeDelete.feedIds).toContain(localFeed.id);
    expect(sharedBeforeDelete.feedIds).toHaveLength(2);
    expect(sharedBeforeDelete.duplicateIds).toEqual(expect.arrayContaining(['local-shared-entry', 'remote-shared-entry']));
    expect(sharedBeforeDelete.copies).toEqual(expect.arrayContaining([
      { id: 'local-shared-entry', feedId: localFeed.id, accountId: '' },
      expect.objectContaining({ id: 'remote-shared-entry', accountId })
    ]));

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="syncAccounts"]').click();
    await app.evaluate(({ ipcMain }) => {
      for (const channel of ['shellSnapshot', 'listSyncAccounts']) {
        ipcMain.removeHandler(`tidings:${channel}`);
        ipcMain.handle(`tidings:${channel}`, async () => ({
          ok: false, code: 'SYNC_TEST_RELOAD_FAILED', error: 'SYNC_TEST_RELOAD_FAILED'
        }));
      }
    });
    await page.locator('#btnSyncAccountDelete').click();
    await page.locator('[data-confirm-ok]').click();
    await expect(page.locator('.sync-account-card')).toHaveCount(0);
    await page.locator('#settingsClose').click();

    await expect(page.locator('.feed-account')).toHaveCount(0);
    await expect(page.locator('#listBody')).toContainText('Shared canonical article keeps its Local copy');
    await expect(page.locator('#listBody')).not.toContainText('Remote article is removed with its account');
    await expect(page.locator('.feed-group')).toHaveCount(1);
    await expect(page.locator('.feed-group')).toContainText('Local category');
    if (await page.locator('.feed-group').evaluate((node) => node.classList.contains('collapsed'))) {
      await page.locator('.feed-group-toggle').click();
    }
    await page.locator(`[data-feed-id="${localFeed.id}"]`).click();
    await expect(page.locator('#listBody')).toContainText('Local article survives account deletion');
    await expect(page.locator('#listBody')).toContainText('Shared canonical article keeps its Local copy');
    await expect(page.locator('#listBody')).not.toContainText('Remote article is removed with its account');

    await page.locator('#btnAdd').click();
    await expect(page.locator('.add-destination')).toBeHidden();
    await page.locator('#addClose').click();
    await installLocalOnlyFixture(app);
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();
    await expect(page.locator('#feedAccountFilter')).toHaveCount(0);
    await expect(page.locator('.feed-account-badge')).toHaveCount(0);
    await expect(page.locator('[data-feed-migration-target]')).toHaveCount(0);
    await page.locator('#settingsImportOpml').click();
    await expect(page.locator('.destination-dialog')).toHaveCount(0);
    const importCall = await app.evaluate(() => global.__tidingsLocalOnlyCalls.find((call) => call.method === 'importOpml'));
    expect(importCall.options).toEqual({ targetAccountId: '' });
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});


test('manages a FreshRSS account without exposing its API password', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-freshrss-settings-'));
  const store = new JsonStore(dataDir);
  store.load();
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await installSyncFixture(app);

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="syncAccounts"]').click();
    await expect(page.locator('.sync-account-empty')).toContainText('尚未连接 FreshRSS');
    await page.locator('#btnSyncAccountAdd').click();
    await expect(page.locator('[data-sync-account-field="displayName"]')).toBeFocused();
    await page.locator('#btnSyncAccountSave').click();
    await expect(page.locator('#toast')).toContainText('请输入账户名称');
    await page.locator('[data-sync-account-field="displayName"]').fill('Home FreshRSS');
    await page.locator('[data-sync-account-field="serverUrl"]').fill('http://rss.example.com');
    await page.locator('[data-sync-account-field="username"]').fill('alice');
    await page.locator('[data-sync-account-field="password"]').fill('draft-api-password');
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:syncAccountsChanged', []);
    });
    await expect(page.locator('[data-sync-account-field="displayName"]')).toHaveValue('Home FreshRSS');
    await expect(page.locator('[data-sync-account-field="password"]')).toHaveValue('draft-api-password');
    await page.locator('#btnSyncAccountSave').click();
    await expect(page.locator('#toast')).toContainText('请输入有效的 FreshRSS');
    await page.locator('[data-sync-account-field="serverUrl"]').fill('file:///tmp/not-a-server');
    await page.locator('#btnSyncAccountSave').click();
    await expect(page.locator('#toast')).toContainText('请输入有效的 FreshRSS');

    await page.locator('[data-sync-account-field="serverUrl"]').fill('http://127.0.0.1:18080');
    await page.locator('[data-sync-account-field="username"]').fill('alice');
    await page.locator('[data-sync-account-field="password"]').fill('wrong-api-password');
    await app.evaluate(() => { global.__tidingsSyncFailNextAdd = true; });
    await page.locator('#btnSyncAccountSave').click();
    await expect(page.locator('#toast')).toContainText('FreshRSS 认证失败');
    await expect(page.locator('.sync-account-card')).toHaveCount(0);
    expect(await page.locator('body').evaluate((body) => body.innerHTML.includes('wrong-api-password'))).toBe(false);

    await page.locator('[data-sync-account-field="password"]').fill('fixture-api-password');
    await expect(page.locator('[data-sync-account-field="password"]')).toHaveAttribute('type', 'password');
    await page.locator('#btnSyncAccountSave').click();

    await expect(page.locator('.sync-account-card')).toHaveCount(1);
    await expect(page.locator('.sync-account-card')).toContainText('Home FreshRSS');
    await expect(page.locator('.sync-account-status')).toContainText('同步正常');
    await expect(page.locator('[data-sync-account-field="password"]')).toHaveValue('');
    await expect(page.locator('[data-sync-account-field="password"]')).toHaveAttribute('placeholder', /留空则保留/);
    await expect(page.locator('#btnSyncAccountNow')).toHaveClass(/brand-outline-action/);
    await expect(page.locator('#btnSyncAccountNow')).toHaveCSS('color', 'rgb(255, 92, 0)');
    expect(await page.locator('body').evaluate((body) => body.innerHTML.includes('fixture-api-password'))).toBe(false);
    expect(await page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => JSON.stringify(snapshot)))).not.toContain('fixture-api-password');
    await captureVisual(page, 'freshrss-sync-settings-zh-light.png');

    await page.locator('[data-sync-account-field="displayName"]').fill('Personal FreshRSS');
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:syncAccountsChanged', global.__tidingsSyncAccounts.map((account) => ({
        ...account,
        hasCredentials: true
      })));
    });
    await expect(page.locator('[data-sync-account-field="displayName"]')).toHaveValue('Personal FreshRSS');
    await page.locator('#btnSyncAccountSave').click();
    await expect(page.locator('.sync-account-card')).toContainText('Personal FreshRSS');
    const updateCall = await app.evaluate(() => global.__tidingsSyncCalls.filter((call) => call.method === 'update')[0]);
    expect(updateCall.patch).not.toHaveProperty('password');

    await page.locator('[data-sync-account-field="displayName"]').fill('Retry FreshRSS');
    await page.locator('[data-sync-account-field="password"]').fill('rotated-api-password');
    await app.evaluate(() => { global.__tidingsSyncFailNextUpdate = true; });
    await page.locator('#btnSyncAccountSave').click();
    await expect(page.locator('#toast')).toContainText('无法连接 FreshRSS');
    await expect(page.locator('[data-sync-account-field="displayName"]')).toHaveValue('Retry FreshRSS');
    await expect(page.locator('[data-sync-account-field="password"]')).toHaveValue('rotated-api-password');
    await page.locator('#btnSyncAccountSave').click();
    await expect(page.locator('.sync-account-card')).toContainText('Retry FreshRSS');
    await expect(page.locator('[data-sync-account-field="password"]')).toHaveValue('');

    await app.evaluate(() => { global.__tidingsSyncCredentialStorageStatus = 'session'; });
    await page.locator('[data-sync-account-field="displayName"]').fill('Session-only FreshRSS');
    await page.locator('#btnSyncAccountSave').click();
    await expect(page.locator('#toast')).toContainText('仅在本次运行中有效');
    await expect(page.locator('.credential-storage-note.session')).toContainText('系统钥匙串暂时不可用');

    await page.locator('.sync-account-detail-head .switch').click();
    await expect(page.locator('.sync-account-status')).toContainText('已停用');
    await expect(page.locator('#btnSyncAccountNow')).toBeDisabled();
    await page.locator('.sync-account-detail-head .switch').click();
    await page.locator('#btnSyncAccountNow').click();
    await expect(page.locator('#toast')).toContainText('FreshRSS 双向同步完成');
    await expect(page.locator('.sync-account-status')).toContainText('2026');

    const deleteButton = page.locator('#btnSyncAccountDelete');
    await deleteButton.focus();
    await deleteButton.click();
    await expect(page.locator('.confirm-dialog')).toContainText('删除 FreshRSS 账户');
    await expect(page.locator('.confirm-dialog')).toContainText('本机同步的订阅、文章和待同步变更');
    await page.locator('[data-confirm-cancel]').click();
    await expect(deleteButton).toBeFocused();
    await deleteButton.click();
    await page.locator('[data-confirm-ok]').click();
    await expect(page.locator('.sync-account-empty')).toContainText('尚未连接 FreshRSS');

    const calls = await app.evaluate(() => global.__tidingsSyncCalls);
    expect(calls.map((call) => call.method)).toEqual(expect.arrayContaining(['add', 'update', 'sync', 'remove']));
    expect(calls.filter((call) => call.method === 'add').at(-1).input.password).toBe('fixture-api-password');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('reloads FreshRSS unread projection once after manual and background sync completion', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-freshrss-read-projection-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ appearance: { theme: 'dark' } });
  const { accountId, remoteFeed } = seedAccountWorkspace(store, { enabled: true });
  const fixtureAccount = {
    id: accountId,
    displayName: 'Home FreshRSS',
    serverUrl: 'https://rss.example.com/',
    username: 'alice',
    enabled: true,
    status: 'ok',
    lastSyncAt: '2026-08-15T12:00:00.000Z',
    hasCredentials: true
  };
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await installSyncFixture(app, [fixtureAccount], { notify: false });
    const initialShell = await page.evaluate(() => window.tidings.getShellSnapshot());
    await app.evaluate(({ ipcMain }, { shell, feedId }) => {
      global.__tidingsRemoteFeedRead = false;
      global.__tidingsProjectionShell = structuredClone(shell);
      global.__tidingsProjectionShellCalls = 0;
      global.__tidingsProjectionDelayMs = 0;
      ipcMain.removeHandler('tidings:shellSnapshot');
      ipcMain.handle('tidings:shellSnapshot', async () => {
        global.__tidingsProjectionShellCalls += 1;
        if (global.__tidingsProjectionDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, global.__tidingsProjectionDelayMs));
        }
        const projected = structuredClone(global.__tidingsProjectionShell);
        for (const rows of Object.values(projected.feeds || {})) {
          const row = rows.find((item) => item.id === feedId);
          if (!row) continue;
          row.num = global.__tidingsRemoteFeedRead ? 0 : 2;
          row.read = !!global.__tidingsRemoteFeedRead;
        }
        return { ok: true, data: projected };
      });
    }, { shell: initialShell, feedId: remoteFeed.id });

    const accountCount = page.locator(`.feed-account[data-account-id="${accountId}"] .feed-account-count`);
    await expect(accountCount).toHaveText('2');
    await app.evaluate(() => { global.__tidingsRemoteFeedRead = true; });
    await expect(accountCount).toHaveText('2');

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="syncAccounts"]').click();
    await captureVisual(page, 'freshrss-sync-settings-zh-dark.png');
    await app.evaluate(() => { global.__tidingsProjectionShellCalls = 0; });
    await page.locator('#btnSyncAccountNow').click();
    await expect(page.locator('#toast')).toContainText('FreshRSS 双向同步完成');
    await expect(accountCount).toHaveText('');
    expect(await app.evaluate(() => global.__tidingsProjectionShellCalls)).toBe(1);

    await page.locator('[data-sync-account-field="displayName"]').fill('Unsaved background draft');
    await page.locator('[data-sync-account-field="serverUrl"]').fill('https://draft.example.com/');
    await page.locator('[data-sync-account-field="username"]').fill('draft-user');
    const passwordInput = page.locator('[data-sync-account-field="password"]');
    await passwordInput.fill('draft-password');
    await passwordInput.focus();
    await passwordInput.evaluate((input) => input.setSelectionRange(2, 8));
    await app.evaluate(() => {
      global.__tidingsRemoteFeedRead = false;
      global.__tidingsProjectionDelayMs = 100;
    });
    await expect(accountCount).toHaveText('');
    await app.evaluate(({ BrowserWindow }) => {
      const account = global.__tidingsSyncAccounts[0];
      account.lastSyncAt = '2026-08-15T12:35:00.000Z';
      const projection = [{
        ...account,
        provider: 'freshrss',
        hasCredentials: true,
        queuedMutations: 0
      }];
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.send('tidings:syncAccountsChanged', projection);
      window.webContents.send('tidings:syncAccountsChanged', projection);
    });
    await expect(accountCount).toHaveText('2');
    expect(await app.evaluate(() => global.__tidingsProjectionShellCalls)).toBe(2);
    await expect(page.locator('[data-sync-account-field="displayName"]')).toHaveValue('Unsaved background draft');
    await expect(page.locator('[data-sync-account-field="serverUrl"]')).toHaveValue('https://draft.example.com/');
    await expect(page.locator('[data-sync-account-field="username"]')).toHaveValue('draft-user');
    await expect(passwordInput).toHaveValue('draft-password');
    await expect(passwordInput).toBeFocused();
    expect(await passwordInput.evaluate((input) => [input.selectionStart, input.selectionEnd])).toEqual([2, 8]);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('uses an explicit account destination for single and batch feed additions', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-freshrss-add-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { language: 'en-US' }, appearance: { theme: 'dark' } });
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir, 'en-US') });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await installSyncFixture(app, [{
      id: 'sync:freshrss:home',
      displayName: 'Home FreshRSS',
      serverUrl: 'http://127.0.0.1:18080/',
      username: 'alice',
      enabled: true,
      status: 'ok',
      lastSyncAt: '2026-08-15T12:00:00.000Z',
      hasCredentials: true
    }]);

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="syncAccounts"]').click();
    await expect(page.locator('#settingsPane .set-section-title')).toContainText('Sync Accounts');
    await expect(page.locator('.sync-account-status')).toContainText('Sync healthy');
    const colors = await page.locator('.sync-account-detail').evaluate((node) => ({
      background: getComputedStyle(node).backgroundColor,
      color: getComputedStyle(node).color
    }));
    expect(colors.background).not.toBe('rgb(255, 255, 255)');
    expect(colors.background).not.toBe(colors.color);
    await page.setViewportSize({ width: 820, height: 720 });
    await expect.poll(() => page.locator('.sync-account-workspace').evaluate((node) => getComputedStyle(node).gridTemplateColumns.split(' ').length)).toBe(1);
    await captureVisual(page, 'freshrss-sync-settings-en-dark-narrow.png');
    await page.locator('#settingsClose').click();

    await page.locator('#btnAdd').click();
    await page.locator('#addInput').fill('https://example.com/feed.xml');
    await expect(page.locator('#addDestination option')).toHaveCount(2);
    await page.locator('#addInput').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('.add-platform-help summary')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#addDestination')).toBeFocused();
    await page.locator('#addDestination').selectOption('sync:freshrss:home');
    await page.locator('#addSearch').click();
    await expect(page.locator('#addModal')).not.toHaveClass(/open/);
    const singleCall = await app.evaluate(() => global.__tidingsSyncCalls.filter((call) => call.method === 'addFeeds').at(-1));
    expect(singleCall.input.accountId).toBe('sync:freshrss:home');
    expect(singleCall.input).not.toHaveProperty('category');

    await page.locator('#btnAdd').click();
    await page.locator('#addInput').fill('https://example.com/one.xml\nhttps://example.com/two.xml');
    await expect(page.locator('#addDestinationHint')).toContainText('selected account');
    await expect(page.locator('#addDestination')).toHaveValue('');
    await expect(page.locator('#addDestination option[value="sync:freshrss:home"]')).toBeEnabled();
    await page.locator('#addDestination').selectOption('sync:freshrss:home');
    await page.locator('#addSearch').click();
    const batchCall = await app.evaluate(() => global.__tidingsSyncCalls.filter((call) => call.method === 'addFeeds').at(-1));
    expect(batchCall.input.accountId).toBe('sync:freshrss:home');
    // The batch report remains open. Changing modes must keep its destination.
    await page.locator('#addByCatalog').click();
    await expect(page.locator('#addDestination')).toHaveValue('sync:freshrss:home');
    await page.locator('.china-source', { hasText: '少数派' }).click();
    await page.locator('#addSearch').click();
    await expect(page.locator('#addModal')).not.toHaveClass(/open/);
    const catalogCall = await app.evaluate(() => global.__tidingsSyncCalls.filter((call) => call.method === 'addFeeds').at(-1));
    expect(catalogCall.input).toEqual({ catalog: 'china', urls: ['https://sspai.com/feed'], accountId: 'sync:freshrss:home' });
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('explains uncertain FreshRSS OPML imports without exposing technical codes or resubmitting', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-freshrss-import-uncertain-'));
  const store = new JsonStore(dataDir);
  store.load();
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await installSyncFixture(app, [{
      id: 'sync:freshrss:home',
      displayName: 'Home FreshRSS',
      serverUrl: 'http://127.0.0.1:18080/',
      username: 'alice',
      enabled: true,
      status: 'ok',
      hasCredentials: true
    }]);

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();
    await app.evaluate(() => {
      global.__tidingsSyncImportFailure = {
        code: 'SYNC_IMPORT_PARTIAL', total: 12, confirmed: 7, missing: 5
      };
    });
    await page.locator('#settingsImportOpml').click();
    await page.locator('[data-destination-account]').selectOption('sync:freshrss:home');
    await page.locator('[data-destination-confirm]').click();
    await expect(page.locator('#toast')).toContainText('FreshRSS 仅确认导入 7/12 个订阅源');
    await expect(page.locator('#toast')).toContainText('未重复提交');
    await expect(page.locator('#toast')).not.toContainText('SYNC_IMPORT_PARTIAL');

    await app.evaluate(() => {
      global.__tidingsSyncImportFailure = {
        code: 'SYNC_IMPORT_TIMEOUT', total: 12, confirmed: 0, missing: 12
      };
    });
    await page.locator('#settingsImportOpml').click();
    await page.locator('[data-destination-account]').selectOption('sync:freshrss:home');
    await page.locator('[data-destination-confirm]').click();
    await expect(page.locator('#toast')).toContainText('等待 FreshRSS 确认导入结果超时');
    await expect(page.locator('#toast')).toContainText('未重复提交');
    await expect(page.locator('#toast')).not.toContainText('SYNC_IMPORT_TIMEOUT');

    const calls = await app.evaluate(() => global.__tidingsSyncCalls.filter((call) => call.method === 'importOpml'));
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.options.targetAccountId === 'sync:freshrss:home')).toBe(true);
    const english = await page.evaluate(() => window.TIDINGS_I18N.t('en-US', 'error.syncImportPartial', {
      total: 12, confirmed: 7, missing: 5
    }));
    expect(english).toContain('confirmed only 7/12 feeds');
    expect(english).toContain('did not submit the import again');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('previews option A and migrates selected local feeds to FreshRSS', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-freshrss-migration-'));
  const store = new JsonStore(dataDir);
  store.load();
  const localFeed = store.upsertFeed({
    category: 'Local category',
    title: 'Local feed',
    xmlUrl: 'https://example.com/local.xml',
    type: 'articles'
  });
  const localEntryId = 'migration-local-entry';
  store.upsertEntries(localFeed.id, [{
    id: localEntryId,
    title: 'Migration reading checkpoint',
    link: 'https://example.com/local.xml/article',
    publishedAt: '2026-08-19T00:00:00.000Z',
    read: false,
    body: Array.from({ length: 90 }, (_, index) => ({ t: 'p', zh: `Migration paragraph ${index + 1}. Reading progress must remain stable after the account switch.` }))
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await installSyncFixture(app, [{
      id: 'sync:freshrss:home',
      displayName: 'Home FreshRSS',
      serverUrl: 'http://127.0.0.1:18080/',
      username: 'alice',
      enabled: true,
      status: 'ok',
      hasCredentials: true
    }]);

    await expect(page.locator('.cb-title-main')).toContainText('Migration reading checkpoint');
    await expect(page.locator('[data-article-body] p')).toHaveCount(90);
    const fixture = await page.evaluate(async ({ localEntryId: entryId, localFeedId }) => {
      const shell = await window.tidings.getShellSnapshot();
      const query = await window.tidings.queryEntries({ view: 'articles', cursor: 0, limit: 200 });
      const detail = await window.tidings.getEntryDetail(entryId);
      const remoteFeedId = 'remote-migration-feed';
      const remoteEntryId = 'remote-migration-entry';
      const nextShell = structuredClone(shell);
      nextShell.feedsRaw = nextShell.feedsRaw.map((feed) => feed.id === localFeedId
        ? { ...feed, id: remoteFeedId, accountId: 'sync:freshrss:home', provider: 'freshrss', remoteId: 'feed/migrated' }
        : feed);
      nextShell.categories = nextShell.categories.map((category) => (
        category.id === nextShell.feedsRaw.find((feed) => feed.id === remoteFeedId)?.categoryId
          ? { ...category, accountId: 'sync:freshrss:home' }
          : category
      ));
      for (const rows of Object.values(nextShell.feeds || {})) {
        for (const row of rows) {
          if (row.id === localFeedId) row.id = remoteFeedId;
        }
      }
      const item = { ...(query.items.find((entry) => entry.id === entryId) || query.items[0]), id: remoteEntryId, feedId: remoteFeedId, feedIds: [remoteFeedId], duplicateIds: [remoteEntryId], accountId: 'sync:freshrss:home', remoteId: 'item/migrated' };
      return {
        shell: nextShell,
        item,
        detail: { ...detail, id: remoteEntryId, feedId: remoteFeedId, accountId: 'sync:freshrss:home', remoteId: 'item/migrated' },
        mapping: { localEntryId: entryId, remoteEntryId, link: detail.link }
      };
    }, { localEntryId, localFeedId: localFeed.id });
    await app.evaluate(({ ipcMain }, migrationFixture) => {
      global.__tidingsMigrationEntryMapping = structuredClone(migrationFixture.mapping);
      const handle = (name, handler) => {
        ipcMain.removeHandler(`tidings:${name}`);
        ipcMain.handle(`tidings:${name}`, async (_event, ...args) => ({ ok: true, data: await handler(...args) }));
      };
      handle('shellSnapshot', () => structuredClone(migrationFixture.shell));
      handle('queryEntries', () => ({ items: [structuredClone(migrationFixture.item)], nextCursor: null, total: 1 }));
      handle('entryDetail', (requestedId) => requestedId === migrationFixture.detail.id ? structuredClone(migrationFixture.detail) : null);
    }, fixture);
    const beforeScroll = await page.locator('#contentBody').evaluate((body) => {
      const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
      body.scrollTop = maxScroll * 0.62;
      return { scrollTop: body.scrollTop, ratio: maxScroll ? body.scrollTop / maxScroll : 0 };
    });
    expect(beforeScroll.scrollTop).toBeGreaterThan(300);

    await expect(page.locator('.feed-account')).toHaveCount(2);
    await expect(page.locator('.feed-account').first()).toContainText('本地');
    await expect(page.locator('.feed-account').nth(1)).toContainText('Home FreshRSS');
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();
    await page.locator(`[data-feed-select][value="${localFeed.id}"]`).check();
    await page.locator('[data-feed-migration-target]').selectOption('sync:freshrss:home');
    await expect(page.locator('.feed-migration-dialog')).toContainText('本地独有');
    await expect(page.locator('.migration-summary')).toContainText('3');
    await captureVisual(page, 'freshrss-migration-preview-zh-light.png');
    await page.locator('[data-migration-confirm]').click();
    await expect(page.locator('.feed-migration-dialog')).toContainText('订阅迁移结果');
    await expect(page.locator('.migration-item.migrated')).toContainText('已迁移');
    await page.locator('[data-migration-close]').click();
    await expect(page.locator(`#listBody .art-item[data-entry-id="remote-migration-entry"]`)).toHaveClass(/active/);
    await expect(page.locator('.cb-title-main')).toContainText('Migration reading checkpoint');
    await expect.poll(() => page.locator('#contentBody').evaluate((body) => {
      const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
      return maxScroll ? body.scrollTop / maxScroll : 0;
    })).toBeGreaterThan(beforeScroll.ratio - 0.12);

    const calls = await app.evaluate(() => global.__tidingsSyncCalls);
    expect(calls.find((call) => call.method === 'previewMigration').input).toEqual({
      feedIds: [localFeed.id],
      targetAccountId: 'sync:freshrss:home'
    });
    expect(calls.find((call) => call.method === 'migrate').input.confirmationToken).toBe('migration-preview-token');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps 2,000 sync accounts bounded until the user requests more', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-freshrss-bounded-'));
  const store = new JsonStore(dataDir);
  store.load();
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await installSyncFixture(app, Array.from({ length: 2000 }, (_, index) => ({
      id: `sync:freshrss:${index + 1}`,
      displayName: `FreshRSS ${index + 1}`,
      serverUrl: `http://127.0.0.1:${18080 + index}/`,
      username: `user-${index + 1}`,
      enabled: true,
      status: 'idle',
      hasCredentials: true
    })));

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="syncAccounts"]').click();
    await expect(page.locator('.sync-account-card')).toHaveCount(10);
    await expect(page.locator('#btnSyncAccountMore')).toContainText('再显示 1990 个账户');
    await page.locator('#btnSyncAccountMore').click();
    await expect(page.locator('.sync-account-card')).toHaveCount(20);
    await page.locator('#settingsClose').click();

    await page.locator('#btnAdd').click();
    await expect(page.locator('#addDestination option')).toHaveCount(12);
    await page.locator('#addDestination').selectOption('__more_sync_accounts__');
    await expect(page.locator('#addDestination option')).toHaveCount(22);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
