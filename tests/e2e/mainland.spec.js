const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');
const { ARTICLE_EXTRACT_VERSION } = require('../../src/main/app-service');
const { feeds } = require('../../src/shared/china-feeds');

async function launch(dir) {
  const app = await electron.launch({ args: ['.'], env: {
    ...process.env, TIDINGS_DATA_DIR: dir, TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_UI_LOCALE: 'zh-CN', TIDINGS_ENABLE_TEST_API: '1', TIDINGS_TEST_PLATFORM: 'win32'
  } });
  return { app, page: await app.firstWindow() };
}

function seed(dir, category) {
  const store = new JsonStore(dir);
  store.load();
  store.updateSettings({ general: { language: 'zh-CN' }, appearance: { theme: 'dark' } });
  const feed = store.upsertFeed({ title: '少数派', xmlUrl: 'https://sspai.com/feed', category });
  store.upsertEntries(feed.id, [{
    id: 'reading-cn', title: '重庆的早晨', type: 'articles', sourceTitle: feed.title,
    link: 'http://127.0.0.1:1/story', publishedAt: new Date().toISOString(),
    text: '清晨，城市醒来了。', body: [{ t: 'p', zh: '清晨，城市醒来了。' }],
    fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION
  }]);
  store.entryStateDb.close();
}

async function capture(page, name) {
  if (process.env.TIDINGS_TEST_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.TIDINGS_TEST_SCREENSHOTS, name + '.png') });
}

test('Chinese feed discovery is local, filterable, keyboard accessible and preserves the selected destination', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '订阅 源-'));
  const { app, page } = await launch(dir);
  try {
    await page.locator('#btnChinaFeeds').click();
    await expect(page.locator('#chinaFilter')).toBeFocused();
    await expect(page.locator('.china-source')).toHaveCount(feeds.length);
    await capture(page, 'directory');
    await page.locator('#chinaFilter').fill('ssp');
    await expect(page.locator('.china-source')).toHaveCount(1);
    await page.locator('.china-source input').press('Space');
    await page.locator('#chinaFilter').fill('');
    await page.locator('[data-group="podcasts"]').click();
    await page.locator('#chinaSelect').click();
    await expect(page.locator('#addSearch')).toContainText(String(1 + feeds.filter((item) => item.group === 'podcasts').length));
    await page.locator('#addByAddress').click();
    await page.locator('#addInput').fill('https://local.example/rss');
    await page.locator('#addByCatalog').click();
    await page.locator('#chinaClear').click();
    await expect(page.locator('#addSearch')).toBeDisabled();
    await page.locator('#chinaFeeds .china-source').first().click();
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('tidings:addFeeds');
      ipcMain.handle('tidings:addFeeds', (_event, _id, input) => {
        global.__directorySubmission = input;
        return { ok: true, data: { total: 1, added: 0, duplicates: 1, abnormal: 0, results: [] } };
      });
    });
    await page.locator('#addSearch').click();
    await expect(page.locator('#addModal')).toBeHidden();
    expect(await app.evaluate(() => global.__directorySubmission)).toMatchObject({
      catalog: 'china', urls: [feeds.find((item) => item.group === 'podcasts').url]
    });
    await page.locator('#btnAdd').click();
    await expect(page.locator('#addInput')).toBeFocused();
    await page.locator('#addByCatalog').click();
    await expect(page.locator('#addSearch')).toBeDisabled();
    await expect(page.locator('#chinaFeeds .china-source')).toHaveCount(feeds.length);
  } finally {
    await app.close();
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

test('pinyin, reading typography and mainland AI presets work in the desktop UI and persist on restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '中文 排版-'));
  seed(dir);
  let { app, page } = await launch(dir);
  try {
    await expect(page.locator('#contentTitle')).toHaveText('重庆的早晨');
    await page.locator('#btnAdd').click();
    await page.locator('#addByCatalog').click();
    await expect(page.locator('.china-source', { hasText: '少数派' }).locator('input')).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.locator('#btnGlobalSearch').click();
    await page.locator('input[name="globalSearchType"][value="feeds"]').check({ force: true });
    await page.locator('#globalSearchInput').fill('ssp');
    await expect(page.locator('#globalSearchResult-0')).toContainText('少数派');
    await page.locator('input[name="globalSearchType"][value="articles"]').check({ force: true });
    await page.locator('#globalSearchInput').fill('chongqing');
    await expect(page.locator('#globalSearchResult-0')).toContainText('重庆的早晨');
    await page.keyboard.press('Escape');
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="appearance"]').click();
    for (const [key, value] of [['readingFont', 'serif'], ['readingSize', '19'], ['readingSpacing', 'relaxed']]) {
      await page.locator(`[data-setting="appearance.${key}"]`).selectOption(value);
      await expect.poll(() => page.evaluate((name) => String(settings().appearance[name]), key)).toBe(value);
    }
    await expect(page.locator('.reading-type-preview')).toHaveCSS('font-size', '19px');
    await capture(page, 'type');
    await page.locator('[data-settings-tab="aiProviders"]').click();
    await page.locator('#btnAiProviderAdd').click();
    await page.locator('[data-provider-group="china"]').click();
    await expect(page.locator('[data-provider-preset]')).toHaveCount(7);
    await capture(page, 'providers');
    await page.locator('#providerCatalogSearch').fill('智谱');
    await expect(page.locator('[data-provider-preset="zhipu"]')).toBeVisible();
    await page.locator('#providerCatalogSearch').fill('字节跳动');
    await page.locator('[data-provider-preset="doubao"]').click();
    await expect(page.locator('[data-ai-provider-field="endpoint"]')).toHaveValue('https://ark.cn-beijing.volces.com/api/v3');
    await expect(page.locator('[data-ai-provider-field="model"]')).toHaveValue('');
    await expect(page.locator('#providerTypeTip')).toContainText('ep-');
    await page.locator('#settingsClose').click();
    await expect(page.locator('[data-article-body] p').first()).toHaveCSS('font-size', '19px');
    await app.close();
    ({ app, page } = await launch(dir));
    await expect(page.locator('html')).toHaveAttribute('data-reading-font', 'serif');
    await expect(page.locator('html')).toHaveAttribute('data-reading-spacing', 'relaxed');
    await expect(page.locator('[data-article-body] p').first()).toHaveCSS('font-size', '19px');
  } finally {
    await app.close();
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

test('late phonetic matches keep the selected literal row and cannot override a newer search', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '即时搜索-'));
  const { app, page } = await launch(dir);
  try {
    await expect(page.locator('#viewTabs')).toBeVisible();
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('tidings:searchLibrary');
      ipcMain.handle('tidings:searchLibrary', async (_event, request) => {
        const delayed = request.query === 'cq' || request.query === 'ss';
        const rows = delayed ? [request.query + ' 早报', request.query + ' 晚报'] : [request.query + ' 日报'];
        if (delayed && !request.progressive) {
          await new Promise((resolve) => { global.__finishSearch = resolve; });
          rows.push(request.query === 'cq' ? '重庆' : '时事');
        }
        return { ok: true, data: {
          revision: 'demo', total: rows.length, pinyinPending: delayed && request.progressive,
          items: rows.map((title, i) => ({ id: String(i), kind: 'feed', title }))
        } };
      });
    });
    await page.locator('#btnGlobalSearch').click();
    const input = page.locator('#globalSearchInput');
    const finish = async () => {
      await expect.poll(() => app.evaluate(() => !!global.__finishSearch)).toBe(true);
      await app.evaluate(() => { global.__finishSearch(); delete global.__finishSearch; });
    };
    await input.fill('cq');
    await expect(page.locator('#globalSearchCount')).toContainText('正在匹配拼音');
    await input.press('ArrowDown');
    await expect(page.locator('.global-search-row.active')).toContainText('cq 晚报');
    await finish();
    await expect(page.locator('#globalSearchResult-2')).toContainText('重庆');
    await expect(page.locator('.global-search-row.active')).toContainText('cq 晚报');
    await input.fill('ss');
    await expect(page.locator('#globalSearchResult-0')).toContainText('ss 早报');
    await input.fill('成都');
    await expect(page.locator('#globalSearchResult-0')).toContainText('成都 日报');
    await finish();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('.global-search-row')).toHaveCount(1);
    await expect(page.locator('#globalSearchResult-0')).toContainText('成都 日报');
  } finally {
    await app.close();
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

test('site sign-in runs in an isolated window and only uses the session after explicit confirmation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '站内登录-'));
  const { app, page } = await launch(dir);
  try {
    await expect(page.locator('#btnAdd')).toBeVisible();
    await app.evaluate(({ app, dialog }) => {
      const load = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/main.js');
      const { FeedAccess, credentialsFor } = load('./src/main/feed-access');
      const dns = load('node:dns').promises;
      const lookup = dns.lookup;
      dns.lookup = (host, ...args) => host === 'reader.test'
        ? Promise.resolve([{ address: '93.184.216.34', family: 4 }]) : lookup(host, ...args);
      app.on('session-created', isolated => {
        isolated.protocol.handle('https', () => new Response(
          '<html><body><h1>授权测试</h1><script>document.cookie="fixture=yes;Path=/;Secure"</script></body></html>',
          { headers: { 'content-type': 'text/html; charset=utf-8' } }
        ));
      });
      global.__signIn = { prompts: 0, authorized: 0 };
      dialog.showMessageBox = async (_win, options) => {
        if (options.buttons?.[2] !== '授权此订阅') throw new Error('Expected consent dialog');
        return { response: ++global.__signIn.prompts === 1 ? 0 : 2 };
      };
      FeedAccess.prototype.fetch = async (record, url) => {
        if (credentialsFor(record, url).Cookie !== 'fixture=yes') throw new Error('Missing session');
        global.__signIn.authorized++;
        return '<rss version="2.0"><channel><title>站内订阅</title><link>https://reader.test/</link></channel></rss>';
      };
    });
    await page.locator('#btnAdd').click();
    await page.locator('#addPrivate').click();
    await page.locator('#accessAddress').fill('https://reader.test/feed');
    for (let attempt = 0; attempt < 2; attempt++) {
      const opened = app.waitForEvent('window');
      await page.locator('#accessSubmit').click();
      const login = await opened;
      await expect(login.locator('h1')).toHaveText('授权测试');
      expect(await login.evaluate(() => typeof window.tidings + '/' + typeof window.require)).toBe('undefined/undefined');
      expect(await app.evaluate(({ session }) => session.defaultSession.cookies.get({ name: 'fixture' }))).toEqual([]);
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(win =>
        win.webContents.getURL() === 'https://reader.test/').close());
      if (!attempt) {
        await expect(page.locator('.access-result')).toHaveText('已取消授权');
        expect(await app.evaluate(() => global.__signIn.authorized)).toEqual(0);
      }
    }
    await expect(page.locator('#accessForm')).toHaveCount(0);
    expect(await app.evaluate(() => global.__signIn)).toEqual({ prompts: 2, authorized: 1 });
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('private subscriptions validate securely, mask addresses, handle expiry and retain articles on revoke', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '授权 测试-'));
  const { app, page } = await launch(dir);
  try {
    await expect(page.locator('#btnAdd')).toBeVisible();
    await app.evaluate(() => {
      const load = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/main.js');
      const { FeedAccess } = load('./src/main/feed-access');
      FeedAccess.prototype.fetch = async (record, url) => {
        if (url !== 'https://news.example.org/me?token=example-test-value' || record.mode !== 'private') {
          throw Object.assign(new Error('Denied'), { code: 'FEED_ACCESS_EXPIRED' });
        }
        return '<rss version="2.0"><channel><title>我的专栏</title><link>https://news.example.org/</link>'
          + '<item><title>会员文章</title><link>https://news.example.org/1</link></item></channel></rss>';
      };
    });
    await page.locator('#btnAdd').click();
    await expect(page.locator('#addPrivate')).toHaveText('私人订阅');
    await page.locator('#addPrivate').click();
    await expect(page.locator('#accessAddress')).toBeFocused();
    await expect(page.locator('#accessMode')).toHaveValue('site');
    await page.locator('#accessMode').selectOption('bearer');
    await expect(page.locator('#accessToken')).toHaveAttribute('type', 'password');
    await page.locator('#accessAddress').fill('https://news.example.org/rss');
    await page.locator('#accessToken').fill('expired-example');
    await page.locator('#accessSubmit').click();
    await expect(page.locator('.access-result')).toContainText('重新授权');
    await expect(page.locator('#accessToken')).toHaveValue('');
    await page.locator('#accessCancel').click();
    await page.locator('#addInput').fill('https://news.example.org/me?token=example-test-value');
    await page.locator('#addSearch').click();
    await expect(page.locator('#accessMode')).toHaveValue('private');
    await expect(page.locator('#accessAddress')).toHaveAttribute('type', 'password');
    await expect(page.locator('#addInput')).toHaveValue('');
    await capture(page, 'private-feed');
    await page.locator('#accessSubmit').click();
    await expect(page.locator('#accessForm')).toHaveCount(0);
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();
    const row = page.locator('.feed-table-row').filter({ hasText: '我的专栏' });
    await expect(row).toContainText('私人链接已隐藏');
    await expect(row).not.toContainText('example-test-value');
    await row.locator('[data-feed-access]').click();
    await expect(page.locator('.access-source')).toContainText('已收录 1 篇');
    await expect(page.locator('#accessAddress')).toHaveValue('');
    await page.locator('#accessRevoke').click();
    await expect(page.locator('#accessRevoke')).toHaveText('确认撤销');
    await page.locator('#accessRevoke').click();
    await expect(row.locator('[data-feed-access]')).toHaveText('重新授权');
    await row.locator('[data-feed-access]').click();
    await expect(page.locator('.access-source')).toContainText('已收录 1 篇');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows update controls require consent, distinguish routes, display progress and block a failed verification', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '更新 测试-'));
  const { app, page } = await launch(dir);
  try {
    await expect(page.locator('#viewTabs')).toBeVisible();
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('tidings:windowsUpdate');
      ipcMain.handle('tidings:windowsUpdate', (_event, action) => {
        const data = { check: { status: 'available', version: '3.0.0', total: 20000000, checkedAt: Date.now() },
          download: { status: 'downloading', bytes: 10000000, total: 20000000, version: '3.0.0' },
          cancel: { status: 'available', version: '3.0.0', total: 20000000 } };
        return { ok: true, data: data[action] || { status: 'idle' } };
      });
    });
    await page.reload();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="about"]').click();
    const mode = page.locator('[data-setting="windowsUpdates.mode"]');
    const route = page.locator('[data-setting="windowsUpdates.route"]');
    await expect(mode).toHaveValue('manual');
    await expect(route).toHaveValue('official');
    await mode.selectOption('install');
    await page.locator('[data-confirm-cancel]').click();
    await expect(mode).toHaveValue('manual');
    await route.selectOption('accelerated');
    await expect.poll(() => page.evaluate(() => settings().windowsUpdates.route)).toBe('accelerated');
    await mode.selectOption('install');
    await page.locator('[data-confirm-ok]').click();
    await expect.poll(() => page.evaluate(() => settings().windowsUpdates.mode)).toBe('install');
    await page.locator('[data-win-update="check"]').click();
    await expect(page.locator('#updatesStatus')).toContainText('3.0.0');
    await page.locator('[data-win-update="download"]').click();
    await expect(page.locator('#updatesStatus')).toContainText('50%');
    await expect(page.locator('#updatesProgress')).toBeVisible();
    await expect(route).toBeDisabled();
    await capture(page, 'updates');
    await page.locator('[data-win-update="cancel"]').click();
    await expect(route).toBeEnabled();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:windowsUpdate',
        { status: 'failed', code: 'UPDATE_VERIFY', version: '3.0.0' });
    });
    await expect(page.locator('#updatesStatus')).toContainText('已阻止安装');
    await expect(page.locator('[data-win-update="install"]')).toHaveCount(0);
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:windowsUpdate', { status: 'ready', version: '3.0.0' });
    });
    await expect(page.locator('[data-win-update="install"]')).toBeEnabled();
  } finally {
    await app.close();
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

test('mainland hub validates the base, handles a mobile share and fetches only the chosen local route', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '本机 服务-'));
  const paths = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url);
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<rss version="2.0"><channel><title>微博公开测试</title><item><title>今天的消息</title><guid>news</guid><description>测试消息正文</description></item></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/hub`;
  const { app, page } = await launch(dir);
  try {
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="general"]').click();
    const mode = page.locator('[data-setting="network.mainlandMode"]');
    await expect(mode).not.toBeChecked();
    await page.locator('.mainland-settings summary').click();
    await page.locator('#mainlandBase').fill('https://bad.example/?token=secret');
    await page.locator('#mainlandForm [type="submit"]').click();
    await expect(page.locator('#mainlandResult')).toContainText('请输入有效');
    await mode.press('Space');
    await expect(mode).not.toBeChecked();
    await expect(page.locator('#mainlandBase')).toBeFocused();
    expect(await page.evaluate(() => settings().network.mainlandMode)).toBe(false);
    await page.locator('#mainlandBase').fill(base);
    await mode.press('Space');
    await expect.poll(() => page.evaluate(() => settings().network.rsshubBase)).toBe(base);
    await expect(mode).toBeChecked();
    await expect(page.locator('#testMainlandNetwork')).toBeVisible();
    await capture(page, 'network');
    await page.locator('#settingsClose').click();
    await page.locator('#btnAdd').click();
    await page.locator('#addInput').fill('分享微博 https://m.weibo.cn/u/123456?from=share，打开客户端查看');
    await page.locator('#addSearch').click();
    await expect(page.locator('#addModal')).toBeHidden({ timeout: 12000 });
    expect(paths.filter((item) => item.includes('weibo'))).toEqual(['/hub/weibo/user/123456']);
    expect(await page.evaluate(() => appData.feedsRaw[0].xmlUrl)).toBe('https://rsshub.rssforever.com/weibo/user/123456');
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

test('existing English categories follow the UI language across navigation, settings and search without rewriting the library', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '已有分类-'));
  const original = '🤖 Artificial Intelligence';
  const translated = '🤖 人工智能';
  seed(dir, original);
  const store = new JsonStore(dir);
  store.load();
  const { categoryId } = store.getData().feeds[0];
  store.upsertFeed({ title: 'Security', xmlUrl: 'https://example.org/feed', category: 'Engineering & Technology' });
  store.entryStateDb.close();
  const { app, page } = await launch(dir);
  try {
    const group = page.locator(`.feed-group[data-category-id="${categoryId}"]`);
    await expect(group.locator('.fg-name')).toHaveText(translated);
    await expect(group.locator('.feed-group-toggle')).toHaveAccessibleName(/人工智能/);
    await expect(page.locator('.fg-name', { hasText: '工程与技术' })).toBeVisible();
    await group.locator('.feed-group-select').click();
    await expect(page.locator('#listTitle')).toHaveText(translated);
    await expect(page.locator('#contentTitle')).toHaveText('重庆的早晨');
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();
    const filter = page.locator('#feedCategoryFilter');
    await filter.selectOption({ label: translated });
    await expect(filter).toHaveValue(original);
    const rows = page.locator('.feed-table-row[data-feed-id]');
    await expect(rows).toHaveCount(1);
    await expect(rows.locator('.feed-category-select option:checked')).toHaveText(translated);
    await filter.selectOption('all');
    for (const query of ['人工智能', 'artificial intelligence']) {
      await page.locator('#feedSearchInput').fill(query);
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText('少数派');
    }
    await page.locator('#settingsManageCategories').click();
    const managed = page.locator(`[data-category-manager-id="${categoryId}"]`);
    await expect(managed.locator('strong')).toHaveText(translated);
    await managed.locator('[data-category-manager-rename]').click();
    await expect(page.locator('[data-category-rename-input]')).toHaveValue(original);
    await page.locator('[data-category-rename-input]').press('Escape');
    await expect(page.locator('[data-category-rename-input]')).toHaveCount(0);
    await page.locator('[data-settings-tab="general"]').click();
    const language = page.locator('[data-setting="general.language"]');
    for (const [locale, label] of [['en-US', original], ['zh-CN', translated]]) {
      await language.selectOption(locale);
      await expect(group.locator('.fg-name')).toHaveText(label);
      await expect(page.locator('#listTitle')).toHaveText(label);
    }
    const data = await page.evaluate(() => window.tidings.getShellSnapshot());
    expect(data.categories.find(item => item.id === categoryId).name).toBe(original);
    expect(data.feedsRaw.find(feed => feed.categoryId === categoryId).categoryName).toBe(original);
    expect(data.feedsRaw.some(feed => feed.title === 'Security')).toBe(true);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wide reading, directory visibility and expanded sidebars survive separate desktop restarts', async () => {
  test.setTimeout(60000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '布局记忆-'));
  seed(dir);
  let { app, page } = await launch(dir);
  async function restart() {
    await app.close();
    ({ app, page } = await launch(dir));
    await expect(page.locator('.cb-title')).toHaveText('重庆的早晨');
  }
  try {
    await expect(page.locator('#btnSidebar')).toHaveAccessibleName('收起侧栏');
    await page.locator('#btnSidebar').click();
    await expect(page.locator('#readerPanel')).toBeVisible();
    await restart();
    await expect(page.locator('#feeds')).toBeHidden();
    await expect(page.locator('#list')).toBeHidden();
    await expect(page.locator('#btnSidebar')).toHaveAccessibleName('展开侧栏');
    await expect(page.locator('#readerOutline')).toBeVisible();
    await expect(page.locator('#btnDirectory')).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(page.locator('#readerPanel')).toBeHidden();
    await restart();
    await expect(page.locator('#feeds')).toBeHidden();
    await expect(page.locator('#list')).toBeHidden();
    await expect(page.locator('#readerPanel')).toBeHidden();
    await expect(page.locator('#btnDirectory')).toHaveAttribute('aria-expanded', 'false');
    await page.locator('#btnSidebar').click();
    await expect(page.locator('#list')).toBeVisible();
    await restart();
    await expect(page.locator('#feeds')).toBeVisible();
    await expect(page.locator('#list')).toBeVisible();
    await expect(page.locator('#btnSidebar')).toHaveAccessibleName('收起侧栏');
    await expect(page.locator('#btnDirectory')).toBeHidden();
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('empty and media views keep navigation available without replacing the saved reading layout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '空列表布局-'));
  seed(dir);
  let { app, page } = await launch(dir);
  try {
    await expect(page.locator('.cb-title')).toBeVisible();
    await page.keyboard.press('Control+Enter');
    await expect(page.locator('#list')).toBeHidden();
    await page.evaluate(async () => {
      await window.tidings.markRead('reading-cn', true);
      await window.tidings.updateSettings({ general: { hideRead: true } });
    });
    await app.close();
    ({ app, page } = await launch(dir));
    await expect(page.locator('.reader-empty')).toBeVisible();
    await expect(page.locator('#feeds')).toBeVisible();
    await expect(page.locator('#btnSidebar')).toBeHidden();
    await page.locator('[data-view-key="pictures"]').click();
    await expect(page.locator('#app')).toHaveClass(/media/);
    await expect(page.locator('#feeds')).toBeVisible();
    await page.locator('[data-view-key="articles"]').click();
    await expect(page.locator('.reader-empty')).toBeVisible();
    await page.locator('#btnUnread').click();
    await expect(page.locator('.cb-title')).toHaveText('重庆的早晨');
    await expect(page.locator('#list')).toBeHidden();
    await expect(page.locator('#readerPanel')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.locator('#list')).toBeVisible();
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collapsing sidebars keeps the reading position and opens a navigable outline or article list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '宽屏阅读-'));
  seed(dir);
  const store = new JsonStore(dir);
  store.load();
  const feed = store.getData().feeds[0];
  store.upsertEntries(feed.id, [{
    id: 'long-cn', title: '从清晨到黄昏', type: 'articles', sourceTitle: feed.title,
    link: 'http://127.0.0.1:1/long', publishedAt: new Date(Date.now() + 60000).toISOString(),
    text: '长文测试', fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: Array.from({ length: 20 }, (_, i) => [
      { t: i % 2 ? 'h3' : 'h2', zh: `第${i + 1}节` },
      { t: 'p', zh: '从清晨到黄昏，读完一段再休息。'.repeat(32) }
    ]).flat()
  }]);
  store.entryStateDb.close();
  const { app, page } = await launch(dir);
  try {
    await page.setViewportSize({ width: 1280, height: 760 });
    await expect(page.locator('[data-reader-heading]')).toHaveCount(20);
    const heading = page.locator('[data-reader-heading]').nth(8);
    const offset = () => heading.evaluate(node => Math.round(node.getBoundingClientRect().top -
      document.querySelector('#contentBody').getBoundingClientRect().top));
    await heading.evaluate(node => node.scrollIntoView({ block: 'start' }));
    await expect.poll(offset).toBeLessThanOrEqual(20);
    const sidebar = page.locator('#btnSidebar');
    const panel = page.locator('#readerPanel');
    await expect(sidebar).toHaveAccessibleName('收起侧栏');
    await sidebar.press('Enter');
    await expect(page.locator('#showOutline')).toBeFocused();
    await expect(page.locator('#list')).toBeHidden();
    await expect(page.locator('#feeds')).toBeHidden();
    await expect(panel).toBeVisible();
    await expect(page.locator('#readerOutline button')).toHaveCount(21);
    await expect.poll(async () => Math.abs(await offset())).toBeLessThan(48);
    const rect = await panel.boundingBox();
    const body = await page.locator('#contentBody').boundingBox();
    expect(rect.x).toBeGreaterThanOrEqual(body.x + body.width - 1);
    expect(body.width).toBeGreaterThan(940);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#showArticles')).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('#showOutline')).toBeFocused();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-section="0"]')).toBeFocused();
    await expect(page.locator('.cb-title')).toHaveText('从清晨到黄昏');
    await page.locator('[data-section="12"]').press('Enter');
    await expect(page.locator('[data-section="12"]')).toHaveAttribute('aria-current', 'location');
    await expect(page.locator('#readerProgress span')).toHaveText(/^[5-7]\d%$/);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(sidebar).toHaveAccessibleName('展开侧栏');
    await page.locator('#btnDirectory').press('Enter');
    await expect(page.locator('#showOutline')).toBeFocused();
    await page.locator('[data-section="8"]').click();
    await expect.poll(offset).toBe(18);
    await sidebar.click();
    await expect(page.locator('#feeds')).toBeVisible();
    await expect.poll(async () => Math.abs(await offset() - 18)).toBeLessThan(48);
    await page.setViewportSize({ width: 820, height: 560 });
    await sidebar.click();
    await page.locator('[data-section="3"]').click();
    await expect(panel).toBeHidden();
    await page.locator('#btnDirectory').click();
    await page.locator('#showArticles').click();
    await page.locator('#readerArticles button', { hasText: '重庆的早晨' }).click();
    await expect(page.locator('.cb-title')).toHaveText('重庆的早晨');
    await expect(panel).toBeHidden();
    await page.locator('#btnDirectory').click();
    await page.locator('#showOutline').click();
    await expect(page.locator('#readerOutline')).toContainText('没有可跳转章节');
    await page.locator('#closeDirectory').click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.art-item.active')).toContainText('重庆的早晨');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Chinese settings search routes by label, respects composition and changes language live', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '设置搜索-'));
  seed(dir);
  const { app, page } = await launch(dir);
  try {
    await expect(page.locator('#viewTabs .vt-label').first()).toBeVisible();
    await page.locator('#btnSettings').click();
    const input = page.locator('#settingsSearch');
    await expect(page.locator('#settingsNav')).not.toContainText(/[A-Za-z]{3}/);
    await expect(page.locator('#settingsClose')).toBeFocused();
    await page.keyboard.press('ControlOrMeta+f');
    await expect(input).toBeFocused();
    await input.fill('阅读');
    await expect(page.locator('#settingsMatches [role="option"]')).toHaveCount(2);
    await input.press('ArrowDown');
    await expect(page.locator('#settingsMatches [aria-selected=true]')).toContainText('阅读模式');
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(input).toBeFocused();
    await input.press('Escape');
    await expect(page.locator('#settingsMatches')).toBeHidden();
    await input.fill('字号');
    await input.press('Enter');
    await expect(page.locator('[data-setting="appearance.readingSize"]')).toBeFocused();
    await input.fill('rsshub');
    await page.locator('#settingsMatches [role="option"]').click();
    await expect(page.locator('#mainlandBase')).toBeFocused();
    await input.fill('语言');
    await input.press('Enter');
    const language = page.locator('[data-setting="general.language"]');
    await expect(language).toBeFocused();
    await expect(language.locator('option')).toHaveText(['简体中文', '英语', '日语', '韩语', '法语', '德语', '西班牙语', '葡萄牙语（巴西）']);
    await language.selectOption('en-US');
    await expect(input).toHaveAttribute('placeholder', 'Search settings');
    await input.fill('Font');
    await page.locator('#settingsMatches [role="option"]').first().click();
    await expect(page.locator('[data-setting="appearance.readingFont"]')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('#btnSidebar')).toHaveAccessibleName('Collapse sidebars');
    await page.locator('#btnSidebar').click();
    await expect(page.locator('#showOutline')).toHaveText('Article outline');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
