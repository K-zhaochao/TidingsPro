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

    await page.locator('#btnGlobalSearch').click();
    await input.evaluate((field) => {
      field.focus();
      field.value = '搜索 219';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      // A second edit in the same frame supersedes the submitted query.
      field.value = '搜索 218';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect(page.locator('#globalSearchResult-0')).toContainText('搜索 218');
    await expect(input).toBeVisible();
    await input.evaluate((field) => {
      field.value = '搜索 217';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await expect(input).toBeHidden();
    await expect(page.locator('#contentTitle')).toHaveText('搜索 217');
    await expect(page.locator('#contentBody')).toContainText('Body 217');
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

test('Windows reading sessions bound article memory, keep active details and reload evicted content', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-reading-memory-'));
  const store = new JsonStore(dir);
  store.load();
  store.updateSettings({ general: { markReadRule: 'manual' }, ai: { autoSummary: false } });
  const feed = store.upsertFeed({ title: 'Test', xmlUrl: 'http://127.0.0.1:1/reading.xml' });
  store.upsertEntries(feed.id, Array.from({ length: 80 }, (_, i) => ({
    id: 'memory-' + i, type: 'articles', title: 'Memory ' + i, link: 'http://127.0.0.1:1/' + i,
    publishedAt: new Date(1700000000000 - i * 60000).toISOString(),
    text: 'Body ' + i, contentHtml: '<p>Body ' + i + '</p>', body: [{ t: 'p', zh: 'Body ' + i }],
    fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION
  })));
  store.entryStateDb.close();
  const app = await electron.launch({ args: ['.'], env: {
    ...process.env, TIDINGS_DATA_DIR: dir, TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_UI_LOCALE: 'zh-CN', TIDINGS_ENABLE_TEST_API: '1', TIDINGS_TEST_PLATFORM: 'win32'
  } });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentBody')).toContainText('Body 0');
    const status = await page.evaluate(async () => {
      for (let i = 1; i < 80; i++) await loadEntryDetail('memory-' + i);
      return {
        active: state.activeArticle, body: appData.content[state.activeArticle].body[0].zh,
        raw: Object.hasOwn(appData.content['memory-79'], 'rawHtml'),
        stored: Object.keys(appData.content).filter((key) => key.startsWith('memory-')).length,
        evicted: !appData.content['memory-1']
      };
    });
    expect(status).toEqual({ active: 'memory-0', body: 'Body 0', raw: false, stored: 48, evicted: true });
    await page.locator('.art-item[data-entry-id="memory-1"]').click();
    await expect(page.locator('#contentTitle')).toHaveText('Memory 1');
    await expect(page.locator('#contentBody')).toContainText('Body 1');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a cross-view search jump uses its target feed and yields to a newer tab selection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-search-jump-'));
  const store = new JsonStore(dir);
  store.load();
  const feeds = {};
  for (const type of ['articles', 'x']) {
    const feed = store.upsertFeed({ type, title: type, xmlUrl: 'http://127.0.0.1:1/' + type + '.xml' });
    feeds[type] = feed.id;
    store.upsertEntries(feed.id, [{
      id: type + '-open', title: type + ' destination', type,
      link: 'http://127.0.0.1:1/' + type, publishedAt: new Date().toISOString(),
      text: type + ' body', body: [{ t: 'p', zh: type + ' body' }],
      fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION
    }]);
  }
  store.entryStateDb.close();
  const app = await electron.launch({ args: ['.'], env: {
    ...process.env, TIDINGS_DATA_DIR: dir, TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_UI_LOCALE: 'zh-CN', TIDINGS_ENABLE_TEST_API: '1', TIDINGS_TEST_PLATFORM: 'win32'
  } });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentBody')).toContainText('articles body');
    const navigation = await page.evaluate(async () => {
      state.globalSearchResults = (await tidings.searchLibrary({ type: 'articles', query: 'x destination' })).items;
      const first = openGlobalSearchResult(0);
      const initial = [state.view, state.activeFeedId];
      const last = switchView('articles');
      await Promise.all([first, last]);
      return { initial, final: [state.view, state.activeFeedId, state.activeArticle] };
    });
    expect(navigation).toEqual({ initial: ['x', feeds.x], final: ['articles', '', 'articles-open'] });
    await expect(page.locator('#listBody')).toHaveAttribute('aria-busy', 'false');
    await page.evaluate(() => openGlobalSearchResult(0));
    await expect(page.locator('#contentBody')).toContainText('x body');
    expect(await page.evaluate(() => [state.view, state.activeFeedId, state.activeArticle]))
      .toEqual(['x', feeds.x, 'x-open']);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed refresh preserves the reading selection and scroll while a successful refresh replaces the text', async () => {
  let full = false;
  let requests = 0;
  const server = require('node:http').createServer((request, response) => {
    if (request.url !== '/item') return response.writeHead(404).end();
    requests++;
    if (!full) return response.writeHead(503).end();
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end('<html><body><article><h1>Retrieved article</h1>' +
      '<p>Updated text with a long paragraph about reading and keeping track of the places we have visited.</p>'.repeat(48) +
      '</article></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-reading-preserve-'));
  let app;
  try {
    const store = new JsonStore(dir);
    store.load();
    const base = 'http://127.0.0.1:' + server.address().port;
    const feed = store.upsertFeed({ title: 'Reading', xmlUrl: base + '/feed.xml' });
    const blocks = Array.from({ length: 35 }, (_, index) => ({
      t: 'p', zh: 'Paragraph ' + index + ' is worth remembering when reading a longer article.'
    }));
    store.upsertEntries(feed.id, [{
      id: 'refresh-selection', title: 'Reading selection', type: 'articles',
      link: base + '/item', publishedAt: new Date().toISOString(), text: blocks.map(b => b.zh).join(' '),
      body: blocks, fullTextStatus: 'feed', fullTextVersion: ARTICLE_EXTRACT_VERSION
    }]);
    store.entryStateDb.close();
    app = await electron.launch({ args: ['.'], env: {
      ...process.env, TIDINGS_DATA_DIR: dir, TIDINGS_DISABLE_AUTO_REFRESH: '1', TIDINGS_UI_LOCALE: 'en-US'
    } });
    const page = await app.firstWindow();
    await expect(page.locator('[data-article-body] p')).toHaveCount(blocks.length);
    const result = await page.evaluate(async () => {
      const body = document.querySelector('#contentBody');
      const article = body.querySelector('[data-article-body]');
      const text = article.querySelectorAll('p')[10];
      const range = document.createRange();
      range.selectNodeContents(text);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      body.scrollTop = 300;
      const top = body.scrollTop;
      const attempt = enrichActiveArticle(state.activeArticle, { force: true });
      const busy = !!document.querySelector('[data-full-text-status]');
      await attempt;
      return { same: article.isConnected, busy, text: getSelection().toString(),
        scrolled: top > 0 && Math.abs(body.scrollTop - top) < 2, fetching: state.enriching.size };
    });
    expect(requests).toBeGreaterThan(0);
    expect(result).toEqual({ same: true, busy: true, text: blocks[10].zh, scrolled: true, fetching: 0 });
    full = true;
    await page.evaluate(() => enrichActiveArticle(state.activeArticle, { force: true }));
    await expect(page.locator('[data-article-body]')).toContainText('Updated text');
    await expect(page.locator('[data-full-text-status]')).toHaveClass(/\bok\b/);
  } finally {
    await app?.close();
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
