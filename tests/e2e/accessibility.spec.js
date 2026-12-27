const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('fs');
const http = require('node:http');
const os = require('os');
const path = require('path');
const { JsonStore } = require('../../src/main/store');
const { ARTICLE_EXTRACT_VERSION } = require('../../src/main/app-service');
const { disclosureFor } = require('../../src/main/ai-consent');

function launchEnv(dataDir) {
  return {
    ...process.env,
    TIDINGS_DATA_DIR: dataDir,
    TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_ENABLE_TEST_API: '1',
  };
}

function seedArticles(dataDir, count = 20) {
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: 'Accessibility',
    title: 'Keyboard Feed',
    xmlUrl: 'https://example.com/keyboard.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, Array.from({ length: count }, (_, index) => ({
    id: `keyboard-${index}`,
    title: `Keyboard article ${index}`,
    type: 'articles',
    sourceTitle: 'Keyboard Feed',
    publishedAt: new Date(Date.UTC(2026, 6, 17, 10, 0, 0) - index * 60000).toISOString(),
    link: `https://example.com/keyboard-${index}`,
    text: `Keyboard body ${index}`,
    body: [{ t: 'p', zh: `Keyboard body ${index}` }],
    read: false,
    fullTextStatus: 'full'
  })));
}

function seedNarrowReader(dataDir) {
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: 'Accessibility',
    title: 'Narrow Reader Feed',
    xmlUrl: 'https://example.com/narrow-reader.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'narrow-reader-entry',
    title: 'Minimal Phone 2 全键盘手机公布：换用 3.92 英寸 OLED 面板、天玑 8300 处理器，599 美元起',
    type: 'articles',
    sourceTitle: 'Narrow Reader Feed',
    publishedAt: '2026-08-10T00:00:00.000Z',
    link: 'https://example.com/narrow-reader',
    text: 'Narrow reader body',
    fullTextStatus: 'full',
    body: [
      { t: 'h2', zh: 'Narrow reader section' },
      { t: 'p', zh: 'https://example.com/a-very-long-unbroken-article-address-that-must-wrap-inside-the-reader-content-without-horizontal-overflow' },
      { t: 'img', src: 'https://example.com/narrow-reader-image.jpg', alt: 'Responsive article image' },
      ...Array.from({ length: 48 }, (_, index) => ({
        t: 'p',
        zh: `Narrow reader paragraph ${index + 1}. This line keeps the article tall enough to expose reading progress and back to top.`
      }))
    ]
  }]);
}

function seedMedia(dataDir) {
  const store = new JsonStore(dataDir);
  store.load();
  const videoFeed = store.upsertFeed({
    category: 'Accessibility',
    title: 'Keyboard Video Feed',
    xmlUrl: 'https://example.com/keyboard-video.xml',
    type: 'videos'
  });
  const pictureFeed = store.upsertFeed({
    category: 'Accessibility',
    title: 'Keyboard Picture Feed',
    xmlUrl: 'https://example.com/keyboard-picture.xml',
    type: 'pictures'
  });
  store.upsertEntries(videoFeed.id, Array.from({ length: 20 }, (_, index) => ({
    id: `keyboard-video-${index}`,
    title: index === 0 ? 'Keyboard video card' : `Keyboard video filler ${index}`,
    type: 'videos',
    sourceTitle: 'Keyboard Video Feed',
    publishedAt: new Date(Date.UTC(2026, 6, 17, 10, 0, 0) - index * 60000).toISOString(),
    link: `https://example.com/keyboard-video-${index}`,
    videoUrl: `https://example.com/keyboard-video-${index}.mp4`,
    imageUrl: `https://example.com/keyboard-video-${index}.jpg`,
    read: false,
    body: []
  })));
  store.upsertEntries(pictureFeed.id, Array.from({ length: 20 }, (_, index) => ({
    id: `keyboard-picture-${index}`,
    title: index === 0 ? 'Keyboard picture card' : `Keyboard picture filler ${index}`,
    type: 'pictures',
    sourceTitle: 'Keyboard Picture Feed',
    publishedAt: new Date(Date.UTC(2026, 6, 17, 9, 0, 0) - index * 60000).toISOString(),
    link: `https://example.com/keyboard-picture-${index}`,
    imageUrl: `https://example.com/keyboard-picture-${index}.jpg`,
    read: false,
    body: []
  })));
}

test('supports keyboard navigation and keeps virtualized row accessibility state in sync', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-a11y-list-'));
  seedArticles(dataDir);
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { markReadRule: 'scroll' } });
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toHaveAttribute('role', 'tablist');
    const articleTab = page.getByRole('tab', { name: '文章' });
    await expect(articleTab).toHaveAttribute('aria-selected', 'true');
    await expect(articleTab).toHaveAttribute('aria-current', 'page');

    const first = page.locator('#listBody .art-item[data-entry-id]').first();
    await expect(first).toHaveAttribute('role', 'option');
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await expect(first).toHaveAttribute('aria-label', /Keyboard article 0.*未读/);
    await first.focus();
    await page.keyboard.press('ArrowDown');
    const focusedId = await page.evaluate(() => document.activeElement?.dataset?.entryId || '');
    expect(focusedId).toBe('keyboard-1');
    await expect(page.locator('#listBody .art-item[data-entry-id="keyboard-1"]')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#listBody .art-item[data-entry-id="keyboard-0"]')).toHaveAttribute('aria-selected', 'false');

    await page.keyboard.press('Enter');
    await expect(page.locator('#contentTitle')).toContainText('Keyboard article 1');
  } finally {
    await app.close();
  }
});

test('traps focus, closes only the top dialog, and restores the opener', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-a11y-dialog-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const settingsButton = page.locator('#btnSettings');
    await settingsButton.focus();
    await settingsButton.click();
    await expect(page.locator('.settings[role="dialog"]')).toBeVisible();
    await expect(page.locator('#settingsClose')).toBeFocused();

    await page.evaluate(() => {
      window.__a11yConfirm = confirmDialog({ title: 'Confirm', message: 'Top dialog' });
    });
    await expect(page.locator('.confirm-dialog')).toBeVisible();
    await expect(page.locator('[data-confirm-cancel]')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('[data-confirm-ok]')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('.confirm-dialog')).toHaveCount(0);
    await expect(page.locator('#settingsModal')).toHaveClass(/open/);
    await expect(page.locator('#settingsClose')).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(page.locator('#settingsModal')).not.toHaveClass(/open/);
    await expect(settingsButton).toBeFocused();

    const addButton = page.locator('#btnAdd');
    await addButton.click();
    await expect(page.locator('#addInput')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#addPrivate')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#accessAddress')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('#accessForm')).toHaveCount(0);
    await expect(page.locator('#addPrivate')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#addByCatalog')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#addByAddress')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#addClose')).toBeFocused();
    await expect(page.locator('#addClose')).toHaveCSS('outline-style', 'solid');
    const addDialogLayout = await page.evaluate(() => {
      const modal = document.querySelector('#addModal .modal').getBoundingClientRect();
      const close = document.querySelector('#addClose').getBoundingClientRect();
      const title = document.querySelector('#addModalTitle').getBoundingClientRect();
      return {
        closeTopInset: close.top - modal.top,
        closeRightInset: modal.right - close.right,
        titleCenterDelta: Math.abs((title.left + title.width / 2) - (modal.left + modal.width / 2)),
        closeWidth: close.width,
        closeHeight: close.height
      };
    });
    expect(addDialogLayout.closeTopInset).toBeLessThanOrEqual(16);
    expect(addDialogLayout.closeRightInset).toBeLessThanOrEqual(16);
    expect(addDialogLayout.titleCenterDelta).toBeLessThanOrEqual(1);
    expect(addDialogLayout.closeWidth).toBeGreaterThanOrEqual(32);
    expect(addDialogLayout.closeHeight).toBeGreaterThanOrEqual(32);
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#importOpmlTool')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('#addModal')).not.toHaveClass(/open/);
    await expect(addButton).toBeFocused();
  } finally {
    await app.close();
  }
});

test('keeps subscription actions visible across themes without weakening disabled semantics', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-a11y-subscription-actions-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const addButton = page.locator('#btnAdd');
    const expectedThemeBackgrounds = {
      light: 'rgb(255, 241, 234)',
      dark: 'rgb(58, 36, 24)'
    };

    for (const theme of ['light', 'dark']) {
      await page.mouse.move(640, 700);
      await page.evaluate((nextTheme) => { document.documentElement.dataset.theme = nextTheme; }, theme);
      await expect(addButton).toHaveCSS('color', 'rgb(255, 92, 0)');
      await expect(addButton).toHaveCSS('background-color', expectedThemeBackgrounds[theme]);
      await addButton.hover();
      await expect(addButton).not.toHaveCSS('background-color', expectedThemeBackgrounds[theme]);
      await addButton.focus();
      await expect(addButton).toHaveCSS('outline-style', 'solid');
    }

    await addButton.click();
    const input = page.locator('#addInput');
    const destination = page.locator('#addDestination');
    const submit = page.locator('#addSearch');
    const importOpml = page.locator('#importOpmlTool');

    for (const theme of ['light', 'dark']) {
      await input.hover();
      await page.evaluate((nextTheme) => { document.documentElement.dataset.theme = nextTheme; }, theme);
      await expect(submit).toHaveCSS('background-color', 'rgb(255, 92, 0)');
      await expect(submit).toHaveCSS('color', 'rgb(255, 255, 255)');
      await expect.poll(async () => {
        await submit.hover();
        const filter = await submit.evaluate((button) => getComputedStyle(button).filter);
        const brightness = Number(filter.match(/brightness\(([^)]+)\)/)?.[1] || 1);
        return filter !== 'none' && brightness < 1;
      }).toBe(true);
      await submit.evaluate((button) => { button.disabled = true; });
      await expect(submit).toHaveCSS('filter', 'none');
      await expect(submit).toHaveCSS('transform', 'none');
      await expect(submit).toHaveCSS('cursor', 'default');
      await expect(submit).toHaveCSS('background-color', 'rgb(255, 92, 0)');
      await submit.evaluate((button) => { button.disabled = false; });

      await expect(importOpml).toHaveCSS('color', 'rgb(255, 92, 0)');
      const opmlBackground = await importOpml.evaluate((button) => getComputedStyle(button).backgroundColor);
      await importOpml.hover();
      await expect(importOpml).not.toHaveCSS('background-color', opmlBackground);

      await expect(destination).toBeHidden();
      await input.focus();
      await page.keyboard.press('Tab');
      await expect(page.locator('.add-platform-help summary')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(submit).toBeFocused();
      await expect(submit).toHaveCSS('outline-style', 'solid');
      await page.keyboard.press('Tab');
      await expect(importOpml).toBeFocused();
      await expect(importOpml).toHaveCSS('outline-style', 'solid');
    }
  } finally {
    await app.close();
  }
});

test('keeps reader progress outside narrow article text and preserves back-to-top access', async () => {
  test.setTimeout(60_000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-a11y-narrow-reader-'));
  seedNarrowReader(dataDir);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const visualDir = process.env.TIDINGS_VISUAL_DIR;
    if (visualDir) fs.mkdirSync(visualDir, { recursive: true });
    const capture = async (name) => {
      if (visualDir) await page.screenshot({ path: path.join(visualDir, `${name}.png`), fullPage: true });
    };
    const setWindowSize = async (width, height) => {
      await app.evaluate(({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows()[0].setContentSize(size.width, size.height);
      }, { width, height });
      await expect.poll(() => page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })))
        .toMatchObject({ width, height });
    };
    const assertRailClearOfArticle = async (expectedMode) => {
      await expect(page.locator('#readerRail')).toHaveAttribute('data-mode', expectedMode);
      const layout = await page.evaluate(() => {
        const article = document.querySelector('#contentBody .cb-wrap').getBoundingClientRect();
        const rail = document.querySelector('#readerRail').getBoundingClientRect();
        const progress = document.querySelector('.reader-progress').getBoundingClientRect();
        const intersects = (left, right) => !(left.right <= right.left || left.left >= right.right || left.bottom <= right.top || left.top >= right.bottom);
        return {
          mode: document.querySelector('#readerRail').dataset.mode,
          articleRight: article.right,
          articleTop: article.top,
          railLeft: rail.left,
          railBottom: rail.bottom,
          railOverlap: intersects(article, rail),
          progressOverlap: intersects(article, progress)
        };
      });
      expect(layout.mode).toBe(expectedMode);
      if (expectedMode === 'full') expect(layout.railLeft - layout.articleRight).toBeGreaterThanOrEqual(8);
      else expect(layout.railBottom).toBeLessThanOrEqual(layout.articleTop);
      expect(layout.railOverlap).toBe(false);
      expect(layout.progressOverlap).toBe(false);
    };
    const showAndUseBackTop = async (mode) => {
      const body = page.locator('#contentBody');
      await body.evaluate((node) => {
        node.scrollTop = Math.min(700, node.scrollHeight - node.clientHeight);
        node.dispatchEvent(new Event('scroll'));
      });
      const backTop = page.locator('[data-reader-back-top]');
      if (mode === 'compact') {
        await expect(backTop).toBeHidden();
        await body.evaluate((node) => { node.scrollTop = 0; });
        return;
      }
      await expect(backTop).toBeVisible();
      await backTop.click();
      await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBe(0);
    };

    await setWindowSize(1280, 700);
    await expect(page.locator('#readerRail')).toHaveClass(/visible/);
    const initialLayout = await page.evaluate(() => {
      const content = document.querySelector('#content').getBoundingClientRect();
      const article = document.querySelector('#contentBody .cb-wrap').getBoundingClientRect();
      return { contentWidth: content.width, articleWidth: article.width };
    });
    let narrowLayout;
    for (const width of [1180, 1040, 900, 1040, 1280]) {
      await setWindowSize(width, 700);
      const layout = await page.evaluate(() => {
        const body = document.querySelector('#contentBody');
        const content = document.querySelector('#content').getBoundingClientRect();
        const article = document.querySelector('#contentBody .cb-wrap').getBoundingClientRect();
        const title = document.querySelector('#contentBody .cb-title').getBoundingClientRect();
        const image = document.querySelector('#contentBody .article-image-frame').getBoundingClientRect();
        const within = (inner, outer) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1;
        return {
          bodyFits: body.scrollWidth <= body.clientWidth,
          contentWidth: content.width,
          articleWidth: article.width,
          articleFits: within(article, content),
          titleFits: within(title, article),
          imageFits: within(image, article)
        };
      });
      expect(layout.bodyFits).toBe(true);
      expect(layout.articleFits).toBe(true);
      expect(layout.titleFits).toBe(true);
      expect(layout.imageFits).toBe(true);
      if (width === 900) {
        narrowLayout = layout;
        expect(layout.articleWidth).toBeGreaterThanOrEqual(420);
      }
      if (width === 1280) {
        expect(layout.contentWidth).toBeCloseTo(initialLayout.contentWidth, 0);
        expect(layout.articleWidth).toBeCloseTo(initialLayout.articleWidth, 0);
      }
      await capture(`reader-normal-${width}-drag`);
    }
    expect(narrowLayout.articleWidth).toBeLessThan(initialLayout.articleWidth);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((nextTheme) => { document.documentElement.dataset.theme = nextTheme; }, theme);
      await assertRailClearOfArticle('compact');
      await capture(`reader-normal-1280-${theme}-compact`);
    }
    await showAndUseBackTop('compact');

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="appearance"]').click();
    await page.locator('[data-setting="appearance.readerProgressMode"]').selectOption('full');
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => snapshot.settings.appearance.readerProgressMode))).toBe('full');
    await page.locator('#settingsClose').click();
    await assertRailClearOfArticle('compact');

    await page.keyboard.press('Meta+Enter');
    await expect(page.locator('#app')).toHaveClass(/reading/);
    await setWindowSize(900, 700);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((nextTheme) => { document.documentElement.dataset.theme = nextTheme; }, theme);
      await assertRailClearOfArticle('compact');
      await capture(`reader-reading-900-${theme}-compact`);
    }
    await showAndUseBackTop('compact');

    await setWindowSize(1280, 700);
    await assertRailClearOfArticle('full');
    await capture('reader-reading-1280-dark-full');
    await showAndUseBackTop('full');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.locator('.reader-toc-popover')).toHaveCSS('transition-duration', '0s');
  } finally {
    await app.close();
  }
});

test('traps Radar dialog focus and restores its opener after cancel or completion', async () => {
  let responseTimer;
  const sockets = new Set();
  const aiServer = http.createServer((_request, response) => {
    responseTimer = setTimeout(() => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: '# delayed test response' } }] }));
    }, 5000);
  });
  aiServer.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => aiServer.listen(0, '127.0.0.1', resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-a11y-radar-dialog-'));
  seedArticles(dataDir, 2);
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    ai: {
      provider: 'ollama',
      endpoint: `http://127.0.0.1:${aiServer.address().port}/api/v3`,
      model: 'test-model'
    }
  });
  const disclosure = disclosureFor(store.getData().settings, 'brief');
  store.updateSettings({
    privacy: {
      aiProviderConsents: {
        [disclosure.fingerprint]: {
          version: disclosure.version,
          providerId: disclosure.providerId,
          endpointOrigin: disclosure.endpointOrigin,
          acceptedAt: '2026-07-17T00:00:00.000Z'
        }
      }
    }
  });
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const opener = page.locator('#btnUnreadBrief');

    await opener.focus();
    await opener.click();
    const dialog = page.locator('.radar-confirm-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-labelledby', /radar-dialog-title-/);
    await expect(page.locator('[data-confirm-cancel]')).toBeFocused();
    await page.locator('#radarFocusInput').focus();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('[data-brief-save-mode]')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();

    await opener.click();
    await expect(page.locator('[data-confirm-cancel]')).toBeFocused();
    await page.locator('[data-brief-save-mode]').click();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  } finally {
    await app.close();
    clearTimeout(responseTimer);
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => aiServer.close(resolve));
  }
});

test('opens video and picture media cards with Enter and Space', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-a11y-media-'));
  seedMedia(dataDir);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.getByRole('tab', { name: '视频' }).click();
    if (await page.locator('#videoClose').isVisible().catch(() => false)) await page.locator('#videoClose').click();
    const video = page.locator('.video-card').first();
    await expect(video).toHaveAttribute('role', 'button');
    await expect(video).toHaveAttribute('tabindex', '0');
    await expect(video).toHaveAttribute('aria-label', /Keyboard video/);
    const videoLabel = await video.getAttribute('aria-label');
    await video.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.video-watch')).toContainText(videoLabel);

    await page.getByRole('tab', { name: '图片' }).click();
    const picture = page.locator('.pic-card').first();
    await expect(picture).toHaveAttribute('role', 'button');
    await expect(picture).toHaveAttribute('tabindex', '0');
    await expect(picture).toHaveAttribute('aria-label', /Keyboard picture/);
    const pictureLabel = await picture.getAttribute('aria-label');
    await picture.focus();
    await page.keyboard.press('Space');
    await expect(page.locator('.pic-detail')).toContainText(pictureLabel);
  } finally {
    await app.close();
  }
});

test('announces localized toasts without leaking another locale', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-a11y-errors-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { language: 'en-US' } });
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('#btnUnreadBrief').click();
    const toastNode = page.locator('#toast');
    await expect(toastNode).toHaveAttribute('role', 'alert');
    await expect(toastNode).toHaveAttribute('aria-live', 'assertive');
    await expect(toastNode).toHaveAttribute('aria-atomic', 'true');
    await expect(toastNode).toContainText('There are no unread items in Articles. AI Radar needs unread items.');
    expect(await toastNode.innerText()).not.toMatch(/[\u3400-\u9fff]/u);
  } finally {
    await app.close();
  }
});

test('a long reading outline skips empty headings and updates only the sections crossed', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-outline-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ title: 'Long reads', xmlUrl: 'http://127.0.0.1:9/reads.xml' });
  store.upsertEntries(feed.id, [{
    id: 'outline-entry', title: 'Long reading outline', type: 'articles',
    link: 'http://127.0.0.1:9/outline', publishedAt: '2026-10-01T10:00:00Z',
    fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: 'Long reading outline',
    body: [
      { t: 'h2', zh: '   ' },
      ...Array.from({ length: 100 }, (_, index) => [
        { t: 'h2', zh: 'Heading ' + index },
        { t: 'p', zh: 'A long section for scrolling in either direction. '.repeat(24) }
      ]).flat()
    ]
  }]);
  store.entryStateDb.close();
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const rows = page.locator('.reader-toc-row');
    await expect(rows).toHaveCount(100);
    await expect(rows.first()).toHaveAttribute('data-toc-index', '0');
    const jump = async (index) => {
      await rows.nth(index).evaluate((row) => row.click());
      await expect.poll(() => page.evaluate((n) => {
        const heading = [...document.querySelectorAll('[data-reader-heading]')]
          .find((node) => node.textContent.trim() === 'Heading ' + n);
        const body = document.querySelector('#contentBody');
        return Math.abs(heading.getBoundingClientRect().top - body.getBoundingClientRect().top - 18);
      }, index)).toBeLessThanOrEqual(1);
      await expect(rows.nth(index)).toHaveAttribute('aria-current', 'location');
      await expect(page.locator('.reader-toc-bar.done')).toHaveCount(index);
    };
    await jump(50);
    await page.evaluate(() => {
      window.changedSections = new Set();
      window.outlineObserver = new MutationObserver((changes) => {
        for (const change of changes) window.changedSections.add(change.target.dataset.tocIndex);
      });
      window.outlineObserver.observe(document.querySelector('[data-reader-toc]'), { attributes: true, subtree: true });
    });
    await jump(48);
    const changed = await page.evaluate(() => {
      window.outlineObserver.disconnect();
      return [...window.changedSections].sort();
    });
    expect(changed).toEqual(['48', '49', '50']);
    await jump(90);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
