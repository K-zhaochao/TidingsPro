const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');
const { ARTICLE_EXTRACT_VERSION } = require('../../src/main/app-service');

for (const language of ['zh-CN', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'pt-BR']) {
  test(`compact Windows layouts keep dialogs, status and all customized actions usable in ${language}`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-compact-'));
    const store = new JsonStore(dir);
    store.load();
    const { articleQuick, articleMore } = store.getData().settings.toolbar;
    store.updateSettings({
      general: { language, markReadRule: 'manual' },
      toolbar: { articleQuick: [...articleQuick, ...articleMore], articleMore: [] }
    });
    const feed = store.upsertFeed({ title: 'Reading', xmlUrl: 'http://127.0.0.1:1/windows.xml' });
    store.upsertEntries(feed.id, [{
      id: 'compact', title: 'The long road to the hills', type: 'articles',
      sourceTitle: feed.title, link: 'http://127.0.0.1:1/article', publishedAt: new Date().toISOString(),
      text: 'Reading', body: [{ t: 'p', zh: 'Reading' }],
      fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION
    }]);
    store.entryStateDb.close();
    const app = await electron.launch({ args: ['.'], env: {
      ...process.env, TIDINGS_DATA_DIR: dir, TIDINGS_DISABLE_AUTO_REFRESH: '1',
      TIDINGS_UI_LOCALE: language, TIDINGS_ENABLE_TEST_API: '1', TIDINGS_TEST_PLATFORM: 'win32'
    } });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#contentTitle')).toHaveText('The long road to the hills');
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      const size = async (width, height) => {
        await app.evaluate(({ BrowserWindow }, [w, h]) => {
          const win = BrowserWindow.getAllWindows()[0];
          win.setMinimumSize(640, 400);
          win.setContentSize(w, h);
        }, [width, height]);
        await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height]);
      };
      for (const [width, height] of [[1152, 720], [900, 565], [768, 480]]) {
        await size(width, height);
        const layout = await page.evaluate(() => {
          const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
          return {
            clipped: rect('#viewTabs .view-tab.active .vt-badge').top < 0,
            wrapped: rect('#feedsTitle').height > rect('.feeds-head').height,
            more: rect('#btnMore').right <= window.innerWidth && rect('#btnMore').left > rect('#list').right,
            clear: innerWidth > 1024 || rect('#assistantBall').right < rect('#list').left
          };
        });
        expect(layout).toEqual({ clipped: false, wrapped: false, more: true, clear: true });
      }
      await expect(page.locator('[data-article-action="exportPdf"]')).toBeHidden();
      await page.locator('#btnMore').click();
      await expect(page.locator('.context-menu')).toContainText('PDF');
      await page.keyboard.press('Escape');
      await page.locator('#btnSettings').click();
      await expect(page.locator('#settingsModal')).toBeVisible();
      await expect(page.locator('#assistantBall')).toBeHidden();
      await page.keyboard.press('Escape');
      await page.locator('#btnAdd').click();
      await expect(page.locator('#addInput')).toBeFocused();
      await expect(page.locator('#assistantBall')).toBeHidden();
      await page.locator('#importOpmlTool').scrollIntoViewIfNeeded();
      await expect(page.locator('#importOpmlTool')).toBeInViewport({ ratio: 0.95 });
      await page.keyboard.press('Escape');
      await page.locator('#btnGlobalSearch').click();
      await expect(page.locator('#globalSearchInput')).toBeFocused();
      await expect(page.locator('.global-search-dialog')).toBeInViewport({ ratio: 0.99 });
      await page.keyboard.press('Escape');
      await expect(page.locator('#assistantBall')).toBeVisible();
      await size(1280, 720);
      await expect(page.locator('[data-article-action="exportPdf"]')).toBeVisible();
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
