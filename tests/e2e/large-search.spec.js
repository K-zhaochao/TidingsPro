const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { JsonStore } = require('../../src/main/store');
const { ARTICLE_EXTRACT_VERSION } = require('../../src/main/app-service');

test('global search handles IME and opens a read article beyond page two in unread-only mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-search-'));
  const store = new JsonStore(dir);
  store.load();
  store.updateSettings({ general: { hideRead: true } });
  const feed = store.upsertFeed({ category: 'Daily', title: 'Articles', xmlUrl: 'https://example.org/daily.xml' });
  store.upsertEntries(feed.id, Array.from({ length: 221 }, (_, i) => ({
    id: 'page-' + i, title: '搜索 ' + i, type: 'articles', read: i === 220,
    link: 'https://example.org/page/' + i, publishedAt: new Date(1700000000000 - i * 60000).toISOString(),
    text: 'Body ' + i, body: [{ t: 'p', zh: 'Body ' + i }],
    fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION
  })));
  store.entryStateDb.close();
  const app = await electron.launch({ args: ['.'], env: {
    ...process.env, TIDINGS_DATA_DIR: dir, TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_UI_LOCALE: 'zh-CN', TIDINGS_ENABLE_TEST_API: '1', TIDINGS_TEST_PLATFORM: 'win32'
  } });
  try {
    const page = await app.firstWindow();
    await page.locator('#btnGlobalSearch').click();
    await page.locator('input[name="globalSearchType"][value="articles"]').check({ force: true });
    const input = page.locator('#globalSearchInput');
    await input.fill('搜索');
    await expect(page.locator('#globalSearchCount')).toContainText('221');
    await input.dispatchEvent('compositionstart');
    await input.press('Enter');
    await expect(input).toBeVisible();
    await input.dispatchEvent('compositionend');
    await expect(page.locator('#globalSearchResults')).toHaveAttribute('aria-busy', 'false');
    const scrollEnd = () => page.locator('#globalSearchResults').evaluate((node) => { node.scrollTop = node.scrollHeight; });
    for (const count of [200, 221]) {
      await scrollEnd();
      await expect.poll(() => page.evaluate(() => state.globalSearchResults.length)).toBe(count);
    }
    await scrollEnd();
    const last = page.locator('[data-search-index="220"]');
    await expect(last).toBeVisible();
    expect(await page.locator('.global-search-row').count()).toBeLessThan(25);
    await last.click();
    await expect(page.locator('#contentTitle')).toHaveText('搜索 220');
    await expect(page.locator('#contentBody')).toContainText('Body 220');
    await expect(page.locator('#listBody .art-item.active')).toHaveAttribute('data-entry-id', 'page-220');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows article find handles IME, inline markup and thousands of results without rebuilding the reader', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-find-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ title: 'Local', xmlUrl: 'http://127.0.0.1:1/test.xml' });
  store.upsertEntries(feed.id, [{
    id: 'find', title: 'Windows search', type: 'articles',
    link: 'http://127.0.0.1:1/item', publishedAt: new Date().toISOString(),
    text: 'Search Windows', body: [
      { t: 'p', zh: 'Search Windows', html: '<p>Search <b>Windows</b></p>' },
      { t: 'p', zh: '匹配 '.repeat(2000) }
    ],
    fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION
  }]);
  store.entryStateDb.close();
  const app = await electron.launch({ args: ['.'], env: {
    ...process.env, TIDINGS_DATA_DIR: dir, TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_UI_LOCALE: 'zh-CN', TIDINGS_ENABLE_TEST_API: '1', TIDINGS_TEST_PLATFORM: 'win32'
  } });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('[data-article-body]')).toContainText('Search Windows');
    await page.keyboard.press('Control+f');
    const input = page.locator('.article-find-input');
    await expect(input).toBeFocused();
    await input.fill('search Ｗindows');
    const count = page.locator('[data-article-find-count]');
    await expect(count).toHaveText('1/1');
    await input.fill('匹配');
    await expect(count).toHaveText('1/2000');
    expect(await page.evaluate(() => CSS.highlights.get('article-find-match').size)).toBeLessThanOrEqual(512);
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(count).toHaveText('1/2000');
    await input.press('Shift+Enter');
    await expect(count).toHaveText('2000/2000');
    expect(await page.evaluate(() => [...CSS.highlights.get('article-find-active')][0].toString())).toBe('匹配');
    await input.press('Escape');
    await expect(input).toHaveCount(0);
    expect(await page.evaluate(() => CSS.highlights.has('article-find-match'))).toBe(false);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
