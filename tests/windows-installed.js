// Exercise the exact installed release, without enabling any app test APIs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron: electron, expect } = require('@playwright/test');
const { JsonStore } = require('../src/main/store');
const { ARTICLE_EXTRACT_VERSION } = require('../src/main/app-service');
const { version } = require('../package.json');

const [executablePath, dir, stage] = process.argv.slice(2);
const entryId = 'windows-regression';
const title = 'Windows 版本验证';
const thought = '重启和升级后保留笔记';

async function verifyInstalledFeed(page) {
  // Exercise the shipping HTTP, XML and database workers with a known feed.
  const server = require('node:http').createServer((req, res) => {
    if (req.url !== '/feed.xml') { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', 'application/rss+xml; charset=UTF-8');
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel>
      <title>Local RSS</title><item><title>打包后订阅测试</title>
      <link>http://127.0.0.1:${server.address().port}/item</link>
      <guid isPermaLink="false">packaged-item</guid>
      <description><![CDATA[<p>这是安装后读取的 <strong>Windows</strong> 富文本正文。</p>]]></description>
      </item></channel></rss>`);
  });
  server.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  try {
    const { feed, result } = await page.evaluate((xmlUrl) =>
      window.tidings.addFeed({ xmlUrl, title: 'Local RSS', category: '测试' }),
    `http://127.0.0.1:${server.address().port}/feed.xml`);
    assert.equal(result.ok, true, result.error);
    // Plain text skips the HTML parser. Verify its lazy dependencies resolve
    // inside app.asar before changing the feed to a different article type.
    const body = await page.evaluate(async (id) => {
      const { items } = await window.tidings.queryEntries({ view: 'articles', feedIds: [id] });
      const detail = await window.tidings.getEntryDetail(items[0].id);
      return detail.body.map((block) => block.zh).join('');
    }, feed.id);
    assert.match(body, /这是安装后读取的\s*Windows\s*富文本正文/);
    const pinyin = await page.evaluate(() => window.tidings.searchLibrary({
      type: 'articles', query: 'dabaoHouDingYue', pinyin: true
    }));
    assert.ok(pinyin.items.some((item) => item.title === '打包后订阅测试'), 'Pinyin dictionary missing in installed app');
    const move = await page.evaluate((id) => window.tidings.moveFeeds([id], { type: 'x' }), feed.id);
    assert.deepEqual(move, { updatedFeeds: 1, updatedEntries: 1 });
    await expect.poll(() => page.evaluate(async (id) => {
      const { items } = await window.tidings.queryEntries({ view: 'x', feedIds: [id] });
      return items.map((item) => item.title);
    }, feed.id)).toEqual(['打包后订阅测试']);
    console.log('Verified installed rich RSS, subscription move and entry workers');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function verifyDisplayChange(app) {
  // Simulate losing an external monitor using the packaged window and the
  // runner's actual available work area, without changing system settings.
  await app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const left = Math.min(...screen.getAllDisplays().map(({ bounds }) => bounds.x));
    win.setPosition(left - win.getBounds().width - 800, -2000);
    screen.emit('display-metrics-changed', {}, screen.getPrimaryDisplay(), ['workArea', 'scaleFactor']);
  });
  await expect.poll(() => app.evaluate(({ BrowserWindow, screen }) => {
    const frame = BrowserWindow.getAllWindows()[0].getBounds();
    const area = screen.getDisplayMatching(frame).workArea;
    // The invisible resize border can extend a few pixels past the work area.
    return frame.x >= area.x - 10 && frame.y >= area.y - 10
      && frame.x + frame.width <= area.x + area.width + 10
      && frame.y + frame.height <= area.y + area.height + 10;
  })).toBe(true);
  console.log('Verified recovery from off-screen window after display change');
}

async function main() {
  assert.equal(process.platform, 'win32');
  assert.ok(['seed', 'upgrade', 'restart'].includes(stage));
  const expectedVersion = (stage === 'seed' && process.env.UPGRADE_FROM) || version;
  const legacy = expectedVersion === '2.0.0';
  console.log('Starting installed app test', stage, expectedVersion);
  if (stage === 'seed') {
    fs.mkdirSync(dir);
    const store = new JsonStore(dir);
    store.load();
    const feed = store.upsertFeed({ title: 'Windows', xmlUrl: 'http://127.0.0.1:1/news.xml', category: '🤖 Artificial Intelligence' });
    store.upsertEntries(feed.id, [{
      id: entryId, title, type: 'articles', read: false, publishedAt: new Date().toISOString(),
      link: 'http://127.0.0.1:1/item', text: 'Hello Windows', body: [{ t: 'p', zh: 'Hello Windows' }],
      fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION
    }]);
    store.entryStateDb.close();
  }
  if (!legacy && stage === 'upgrade') {
    const { getCurrentFuseWire, FuseV1Options, FuseState } = await import('@electron/fuses');
    const fuses = await getCurrentFuseWire(executablePath);
    assert.equal(fuses[FuseV1Options.OnlyLoadAppFromAsar], FuseState.ENABLE);
    assert.equal(fuses[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], FuseState.ENABLE);
    assert.equal(fuses[FuseV1Options.RunAsNode], FuseState.DISABLE);
    assert.equal(fuses[FuseV1Options.EnableNodeOptionsEnvironmentVariable], FuseState.DISABLE);
    console.log('Verified installed ASAR integrity and launch restrictions');
  }
  const started = performance.now();
  const app = await electron.launch({
    executablePath, cwd: path.dirname(executablePath), timeout: 45000,
    env: { ...process.env, TIDINGS_DATA_DIR: dir, TIDINGS_UI_LOCALE: 'zh-CN', TIDINGS_DISABLE_AUTO_REFRESH: '1' }
  });
  try {
    const page = await app.firstWindow({ timeout: 30000 });
    await expect(page.locator('#contentTitle')).toHaveText(title, { timeout: 20000 });
    console.log(stage, 'time to article (ms)', Math.round(performance.now() - started));
    await expect(page.locator('#contentBody')).toContainText('Hello Windows');
    const metadata = await app.evaluate(({ app, BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const prefs = window.webContents.getLastWebPreferences();
      return { packaged: app.isPackaged, version: app.getVersion(), sandbox: prefs.sandbox, isolation: prefs.contextIsolation };
    });
    assert.deepEqual(metadata, { packaged: true, version: expectedVersion, sandbox: true, isolation: true });
    assert.equal(await page.evaluate(() => typeof window.tidings.resetTestPerformanceMetrics), 'undefined');
    if (!legacy) {
      assert.equal(path.basename(await app.evaluate(({ app }) => app.getAppPath())), 'app.asar');
      await expect(page).toHaveTitle('TidingsPro');
    }
    if (stage === 'seed') {
      await page.evaluate(async ({ entryId, thought }) => {
        await window.tidings.toggleStar(entryId);
        await window.tidings.saveNote({
          entryId, color: 'yellow', thought, anchor: { exact: 'Hello', prefix: '', suffix: ' Windows', start: 0 }
        });
        await window.tidings.updateSettings({ appearance: { theme: 'dark' } });
      }, { entryId, thought });
    } else {
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      if (stage === 'restart') {
        await expect(page.locator('#feeds')).toBeHidden();
        await expect(page.locator('#list')).toBeHidden();
        await expect(page.locator('#btnSidebar')).toHaveAccessibleName('展开侧栏');
        await expect(page.locator('#readerPanel')).toBeVisible();
        await page.locator('#btnSidebar').click();
        await expect(page.locator('#list')).toBeVisible();
        console.log('Verified wide reading and directory after restart');
      }
      await expect(page.locator('.feed-group .fg-name')).toHaveText('🤖 人工智能');
      const categoryName = await page.evaluate(async () => (await window.tidings.getShellSnapshot()).feedsRaw[0].categoryName);
      assert.equal(categoryName, '🤖 Artificial Intelligence');
      console.log('Verified localized existing category and original stored name');
      const search = await page.evaluate(() => window.tidings.searchLibrary({
        type: 'articles', query: 'ban ben yan zheng', pinyin: true
      }));
      assert.ok(search.items.some((item) => item.id === entryId), 'Installed worker cannot search Chinese titles');
      assert.equal((await page.evaluate(() => window.tidings.windowsUpdate('status'))).status, 'idle');
      const data = await page.evaluate(async (id) => ({
        star: (await window.tidings.getEntryDetail(id)).starred,
        notes: (await window.tidings.listNotes({ entryId: id })).items.map((note) => note.thought)
      }), entryId);
      assert.deepEqual(data, { star: true, notes: [thought] });
      const filtered = await page.evaluate(async () => ({
        matches: (await window.tidings.listNotes({ color: 'yellow', query: '升级后保留' })).items.length,
        other: (await window.tidings.listNotes({ color: 'blue', query: '升级后保留' })).items.length
      }));
      assert.deepEqual(filtered, { matches: 1, other: 0 });
      await page.keyboard.press('Control+f');
      await expect(page.locator('.article-find-input')).toBeFocused();
      await page.locator('.article-find-input').fill('Hello');
      await expect(page.locator('.article-find-count')).toHaveText('1/1');
      await page.keyboard.press('Escape');
      await expect(page.locator('#articleFind')).toHaveCount(0);
      await page.keyboard.press('Control+G');
      await expect(page.locator('#globalSearchInput')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.locator('#globalSearchModal')).toBeHidden();
      if (stage === 'upgrade') {
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 600));
        await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(900);
        const layout = await page.evaluate(() => {
          const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
          return {
            platform: document.documentElement.dataset.platform,
            oneLine: rect('#feedsTitle').height <= rect('.feeds-head').height,
            toolbar: rect('#btnMore').right <= innerWidth,
            sidebar: rect('#assistantBall').right <= rect('#list').left
          };
        });
        assert.deepEqual(layout, { platform: 'win32', oneLine: true, toolbar: true, sidebar: true });
        await expect(page.locator('#btnSidebar')).toHaveAccessibleName('收起侧栏');
        await page.locator('#btnSidebar').press('Enter');
        await expect(page.locator('#showOutline')).toBeFocused();
        await expect(page.locator('#readerPanel')).toBeVisible();
        await expect(page.locator('#feeds')).toBeHidden();
        await page.keyboard.press('ArrowRight');
        await expect(page.locator('#showArticles')).toBeFocused();
        await expect(page.locator('#readerArticles [aria-current="page"]')).toHaveText(title);
        await page.keyboard.press('Escape');
        await expect(page.locator('#readerPanel')).toBeHidden();
        await page.locator('#btnSidebar').click();
        await expect(page.locator('#list')).toBeVisible();
        await page.locator('#btnSettings').click();
        await expect(page.locator('#settingsModal')).toBeVisible();
        await expect(page.locator('#assistantBall')).toBeHidden();
        await expect(page.locator('#settingsNav')).not.toContainText(/[A-Za-z]{3}/);
        await page.locator('#settingsSearch').fill('下载线路');
        await page.locator('#settingsSearch').press('Enter');
        await expect(page.locator('[data-setting="windowsUpdates.route"]')).toBeFocused();
        console.log('Verified Chinese navigation, wide reading, article directory and settings search');
        await expect(page.locator('[data-setting="windowsUpdates.mode"]')).toHaveValue('manual');
        await expect(page.locator('[data-setting="windowsUpdates.route"]')).toHaveValue('official');
        await expect(page.locator('[data-win-update="check"]')).toBeEnabled();
        if (process.env.UPGRADE_FROM && process.env.GITHUB_REPOSITORY === 'K-zhaochao/TidingsPro') {
          const checked = await page.evaluate(() => window.tidings.windowsUpdate('check'));
          assert.ok(['current', 'available'].includes(checked.status), 'Official release check failed: ' + checked.code);
          console.log('Verified packaged GitHub update check', checked.status);
        }
        await page.locator('[data-settings-tab="appearance"]').click();
        await page.locator('[data-setting="appearance.readingFont"]').selectOption('serif');
        await expect(page.locator('html')).toHaveAttribute('data-reading-font', 'serif');
        await page.locator('[data-setting="appearance.readingSize"]').selectOption('18');
        await expect(page.locator('.reading-type-preview')).toHaveCSS('font-size', '18px');
        await page.keyboard.press('Escape');
        await page.locator('#btnAdd').click();
        await expect(page.locator('#addInput')).toBeFocused();
        await expect(page.locator('#addPrivate')).toHaveText('私人订阅');
        await page.locator('#addPrivate').click();
        await expect(page.locator('#accessTitle')).toHaveText('订阅授权');
        await page.locator('#accessMode').selectOption('private');
        await expect(page.locator('#accessAddress')).toHaveAttribute('type', 'password');
        await page.locator('#accessCancel').click();
        console.log('Verified packaged private feed dialog and masked input');
        await page.locator('#importOpmlTool').scrollIntoViewIfNeeded();
        await expect(page.locator('#importOpmlTool')).toBeInViewport({ ratio: 0.95 });
        await page.locator('#addByCatalog').click();
        await page.locator('#chinaFilter').fill('少数派');
        await expect(page.locator('#chinaFeeds .china-source')).toHaveCount(1);
        await expect(page.locator('#chinaFeeds')).toContainText('sspai.com');
        await page.locator('#chinaFeeds input').press('Space');
        await expect(page.locator('#addSearch')).toBeEnabled();
        console.log('Verified Chinese catalog, typography, Pinyin search and updater defaults');
        await page.keyboard.press('Escape');
        console.log('Verified native compact window and dialog layout');
        const pdf = path.join(dir, '导出 测试.pdf');
        await app.evaluate(({ dialog }, filePath) => {
          dialog.showSaveDialog = async () => ({ canceled: false, filePath });
        }, pdf);
        const exported = await page.evaluate((id) => window.tidings.exportEntryToPdf(id), entryId);
        assert.equal(exported.filePath, pdf);
        assert.equal(fs.readFileSync(pdf).subarray(0, 5).toString(), '%PDF-');
        console.log('Verified PDF export and filtered notes');
        const size = await app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          win.setSize(980, 655);
          return win.getNormalBounds();
        });
        fs.writeFileSync(path.join(dir, 'expected-size.json'), JSON.stringify(size));
        await page.locator('#btnSidebar').click();
        await expect(page.locator('#readerPanel')).toBeVisible();
        await expect(page.locator('#feeds')).toBeHidden();
      } else {
        await expect(page.locator('html')).toHaveAttribute('data-reading-font', 'serif');
        await expect(page.locator('[data-article-body] p').first()).toHaveCSS('font-size', '18px');
        const size = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getNormalBounds());
        const expected = JSON.parse(fs.readFileSync(path.join(dir, 'expected-size.json')));
        assert.ok(Math.abs(size.width - expected.width) <= 1 && Math.abs(size.height - expected.height) <= 1);
        await verifyDisplayChange(app);
        await verifyInstalledFeed(page);
      }
    }
  } finally {
    console.log('Closing installed app', stage);
    await app.close();
  }
  if (!legacy) assert.ok(fs.existsSync(path.join(dir, 'window-state.json')));
  if (stage === 'restart') {
    await require('./large-desktop').verifyLargeDesktop(executablePath);
    console.log('Verified installed list resizing and video pagination at 5K, 4K, QHD and HD');
  }
  console.log('Verified', stage);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
