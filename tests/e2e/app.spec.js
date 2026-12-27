const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('fs');
const iconv = require('iconv-lite');
const os = require('os');
const path = require('path');
const { JsonStore, stableId } = require('../../src/main/store');
const { ARTICLE_EXTRACT_VERSION, FORUM_COMMENT_VERSION } = require('../../src/main/app-service');
const { disclosureFor } = require('../../src/main/ai-consent');
const { classifyAiEndpoint } = require('../../src/shared/ai-endpoint-policy');

const RASTER_IMAGE_FIXTURES = {
  png: {
    contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAKAQMAAACHcEzfAAAAA1BMVEX/XAAP7BtvAAAAC0lEQVQI12NgwAcAAB4AAW6FRzIAAAAASUVORK5CYII=', 'base64')
  },
  jpg: {
    contentType: 'image/jpeg',
    body: Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBAUEBAYFBQUGBgYHCQ4JCQgICRINDQoOFRIWFhUSFBQXGiEcFxgfGRQUHScdHyIjJSUlFhwpLCgkKyEkJST/2wBDAQYGBgkICREJCREkGBQYJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCT/wAARCAAKABADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCUAWgHf//Z', 'base64')
  },
  webp: {
    contentType: 'image/webp',
    body: Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoQAAoAAUAiJaACdLoAA5gA/upl/61UKngD3/2tD/1aH/q0P6GAAA==', 'base64')
  }
};

function launchEnv(dataDir, extra = {}) {
  const preserveCategoryDisplayMode = extra.TIDINGS_E2E_PRESERVE_CATEGORY_DISPLAY_MODE === '1';
  const environment = { ...extra };
  delete environment.TIDINGS_E2E_PRESERVE_CATEGORY_DISPLAY_MODE;
  const dataPath = path.join(dataDir, 'tidings-data.json');
  if (!preserveCategoryDisplayMode && fs.existsSync(dataPath)) {
    const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    data.settings = data.settings || {};
    data.settings.general = { ...(data.settings.general || {}), categoryDisplayMode: 'expanded' };
    fs.writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`);
  }
  return {
    ...process.env,
    TIDINGS_DATA_DIR: dataDir,
    TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_ENABLE_TEST_API: '1',
    TIDINGS_UI_LOCALE: 'zh-CN',
    ...environment
  };
}


function authorizeAiStore(store, scene = 'chat') {
  const data = store.getData();
  const disclosure = disclosureFor(data.settings, scene);
  const consents = data.settings.privacy?.aiProviderConsents || {};
  store.updateSettings({
    privacy: {
      aiProviderConsents: {
        ...consents,
        [disclosure.fingerprint]: {
          version: disclosure.version,
          providerId: disclosure.providerId,
          endpointOrigin: disclosure.endpointOrigin,
          acceptedAt: '2026-07-14T00:00:00.000Z'
        }
      }
    }
  });
}

async function expectFastTooltip(page, selector) {
  const target = page.locator(selector).first();
  await target.waitFor({ state: 'visible' });
  await expect(target).toHaveAttribute('data-tooltip', /.+/);
  await page.mouse.move(2, 2);
  await page.mouse.move(4, 4);
  await expect.poll(() => page.locator('html').evaluate((node) => node.classList.contains('tooltips-suppressed'))).toBe(false);
  await target.hover();
  await target.focus();
  await page.waitForTimeout(50);
  await expect.poll(
    async () => {
      await target.hover();
      await target.focus();
      return target.evaluate((node) => Number(getComputedStyle(node, '::after').opacity));
    },
    { timeout: 5000, intervals: [50, 100, 150] }
  ).toBeGreaterThan(0.75);
}

async function expectVisibleProtocolImagesDecoded(page, imageSelector, ownerSelector, ownerDataKey, sourceDataKey) {
  await expect.poll(() => page.locator(imageSelector).evaluateAll((images, expected) => {
    const candidates = images.filter((image) => {
      const rect = image.getBoundingClientRect();
      const viewport = image.closest('#listBody, #contentBody')?.getBoundingClientRect()
        || { top: 0, right: window.innerWidth, bottom: window.innerHeight, left: 0 };
      const visibleWidth = Math.min(rect.right, viewport.right, window.innerWidth)
        - Math.max(rect.left, viewport.left, 0);
      const visibleHeight = Math.min(rect.bottom, viewport.bottom, window.innerHeight)
        - Math.max(rect.top, viewport.top, 0);
      return visibleWidth > 1 && visibleHeight > 1;
    });
    return candidates.length > 0 && candidates.every((image) => {
      const src = image.getAttribute('src') || '';
      const owner = image.closest(expected.ownerSelector);
      return src.startsWith('blob:')
        && image.dataset.proxyLoadedEntryId === owner?.dataset?.[expected.ownerDataKey]
        && image.dataset.proxyLoadedSource === image.dataset?.[expected.sourceDataKey]
        && image.complete
        && image.naturalWidth > 0
        && image.naturalHeight > 0
        && getComputedStyle(image).visibility !== 'hidden';
    });
  }, { ownerSelector, ownerDataKey, sourceDataKey }), { timeout: 10000, intervals: [50, 100, 200] }).toBe(true);
}

test('scopes the top refresh action to the selected feed, category, or all feeds', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-refresh-scope-'));
  const store = new JsonStore(dataDir);
  store.load();
  const first = store.upsertFeed({ category: 'Scope A', title: 'Scope Feed One', xmlUrl: 'https://example.com/scope-one.xml', type: 'articles' });
  const second = store.upsertFeed({ category: 'Scope A', title: 'Scope Feed Two', xmlUrl: 'https://example.com/scope-two.xml', type: 'articles' });
  const third = store.upsertFeed({ category: 'Scope B', title: 'Scope Feed Three', xmlUrl: 'https://example.com/scope-three.xml', type: 'articles' });
  const allFeedIds = [first.id, second.id, third.id];

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await app.evaluate(({ ipcMain }, feedIds) => {
      global.__tidingsRefreshScopeCalls = [];
      global.__tidingsRefreshScopeAllFeedIds = feedIds;
      ipcMain.removeHandler('tidings:refreshAll');
      ipcMain.handle('tidings:refreshAll', async (_event, options = {}) => {
        global.__tidingsRefreshScopeCalls.push(options);
        const selected = Array.isArray(options.feedIds) ? options.feedIds : global.__tidingsRefreshScopeAllFeedIds;
        return { ok: true, data: selected.map((feedId) => ({ feedId, ok: true })) };
      });
    }, allFeedIds);

    await page.locator(`.feed-item[data-feed-id="${first.id}"]`).click();
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-label', '刷新当前订阅源：Scope Feed One');
    await page.locator('#btnRefresh').hover();
    await expect.poll(() => page.locator('#btnRefresh').evaluate((node) => {
      const style = getComputedStyle(node, '::after');
      return {
        maxWidth: style.maxWidth,
        whiteSpace: style.whiteSpace,
        overflowWrap: style.overflowWrap
      };
    })).toEqual({ maxWidth: '180px', whiteSpace: 'normal', overflowWrap: 'anywhere' });
    await page.locator('#btnRefresh').click();
    await expect(page.locator('#toast')).toContainText('订阅源“Scope Feed One”刷新完成');

    await page.locator('.feed-group[data-category-id] .feed-group-select', { hasText: 'Scope A' }).click();
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-label', '刷新当前分类：Scope A');
    await page.locator('#btnRefresh').click();
    await expect(page.locator('#toast')).toContainText('分类“Scope A”刷新完成');

    await page.locator('#feedsTitle').click();
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-label', '刷新全量订阅源');
    await page.locator('#btnRefresh').click();
    await expect(page.locator('#toast')).toContainText('刷新完成：3 个可用，0 个异常');

    await page.locator('.feed-fav-entry', { hasText: '收藏' }).click();
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-label', '刷新全量订阅源');
    await page.locator('#btnRefresh').click();

    await page.locator('.feed-fav-entry', { hasText: '信息雷达' }).click();
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-label', '刷新全量订阅源');
    await page.locator('#btnRefresh').click();

    await expect.poll(() => app.evaluate(() => global.__tidingsRefreshScopeCalls || [])).toHaveLength(5);
    const calls = await app.evaluate(() => global.__tidingsRefreshScopeCalls);
    expect(calls[0].feedIds).toEqual([first.id]);
    expect(calls[1].feedIds).toEqual([first.id, second.id]);
    expect(calls[2]).not.toHaveProperty('feedIds');
    expect(calls[3]).not.toHaveProperty('feedIds');
    expect(calls[4]).not.toHaveProperty('feedIds');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('opens an operable settings shell within the first frame while refresh is active', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-refresh-settings-frame-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.upsertFeed({
    category: '刷新设置测试',
    title: 'Refresh Settings Feed',
    xmlUrl: 'https://example.com/refresh-settings.xml',
    type: 'articles'
  });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await expect(page.locator('#settingsModal')).toHaveClass(/prepared/);
    await expect(page.locator('#settingsModal')).toHaveAttribute('inert', '');
    await expect(page.locator('#settingsModal')).toHaveAttribute('aria-hidden', 'true');
    const hidden = await page.locator('#settingsModal').evaluate((modal) => {
      const shell = modal.querySelector('.settings[role="dialog"]');
      const settingsButton = document.querySelector('#btnSettings');
      const closeButton = document.querySelector('#settingsClose');
      const style = getComputedStyle(modal);
      const bounds = shell.getBoundingClientRect();
      const navKeys = [...modal.querySelectorAll('[data-settings-tab]')].map((item) => item.dataset.settingsTab);
      settingsButton.focus();
      closeButton.focus();
      const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
      return {
        display: style.display,
        visibility: style.visibility,
        opacity: style.opacity,
        pointerEvents: style.pointerEvents,
        hasLayout: bounds.width > 0 && bounds.height > 0,
        focusBlocked: document.activeElement === settingsButton,
        hitInsideModal: modal.contains(hit),
        navKeys,
        activeTab: modal.querySelector('.set-nav-item.active')?.dataset.settingsTab || '',
        title: modal.querySelector('#settingsPane .set-section-title')?.textContent || '',
        featureCards: modal.querySelectorAll('#settingsPane .ai-feature-card').length,
        providerAction: !!modal.querySelector('#settingsPane [data-open-ai-providers]')
      };
    });
    expect(hidden).toMatchObject({
      display: 'flex',
      visibility: 'hidden',
      opacity: '0',
      pointerEvents: 'none',
      hasLayout: true,
      focusBlocked: true,
      hitInsideModal: false,
      activeTab: 'ai',
      title: 'AI 功能',
      featureCards: 4,
      providerAction: true
    });
    expect(new Set(hidden.navKeys).size).toBe(hidden.navKeys.length);
    expect(hidden.navKeys).toEqual(expect.arrayContaining([
      'general', 'appearance', 'aiProviders', 'ai', 'syncAccounts', 'data', 'shortcut', 'feeds', 'about'
    ]));
    expect(hidden.navKeys.indexOf('aiProviders')).toBeLessThan(hidden.navKeys.indexOf('ai'));
    expect(hidden.navKeys.indexOf('syncAccounts') + 1).toBe(hidden.navKeys.indexOf('data'));
    await expect(page.locator('#settingsModal')).not.toHaveClass(/open/);
    await app.evaluate(({ ipcMain }) => {
      global.__tidingsRefreshSettingsStarted = 0;
      global.__tidingsResolveRefreshSettings = null;
      ipcMain.removeHandler('tidings:refreshAll');
      ipcMain.handle('tidings:refreshAll', () => new Promise((resolve) => {
        global.__tidingsRefreshSettingsStarted += 1;
        global.__tidingsResolveRefreshSettings = () => resolve({ ok: true, data: [] });
      }));
    });

    await page.locator('#btnRefresh').click();
    await expect.poll(() => app.evaluate(() => global.__tidingsRefreshSettingsStarted)).toBe(1);
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-busy', 'true');

    const phases = await page.locator('#btnSettings').evaluate(async (button) => {
      const modal = document.querySelector('#settingsModal');
      const shell = modal.querySelector('.settings[role="dialog"]');
      const nav = document.querySelector('#settingsNav');
      const pane = document.querySelector('#settingsPane');
      const navFirstChild = nav.firstElementChild;
      const paneFirstChild = pane.firstElementChild;
      const startedAt = performance.now();
      const sample = () => {
        const bounds = shell.getBoundingClientRect();
        const style = getComputedStyle(modal);
        return {
          elapsedMs: performance.now() - startedAt,
          open: modal.classList.contains('open'),
          visible: style.display === 'flex' && style.visibility === 'visible' && style.opacity === '1'
            && style.pointerEvents === 'auto' && bounds.width > 0 && bounds.height > 0,
          inert: modal.hasAttribute('inert'),
          ariaHidden: modal.getAttribute('aria-hidden'),
          focusedClose: document.activeElement === document.querySelector('#settingsClose'),
          navItems: nav.querySelectorAll('[data-settings-tab]').length,
          paneChildren: pane.childElementCount,
          activeTab: nav.querySelector('.set-nav-item.active')?.dataset.settingsTab || '',
          title: pane.querySelector('.set-section-title')?.textContent || '',
          featureCards: pane.querySelectorAll('.ai-feature-card').length,
          providerAction: !!pane.querySelector('[data-open-ai-providers]'),
          navStable: nav.firstElementChild === navFirstChild,
          paneStable: pane.firstElementChild === paneFirstChild
        };
      };
      button.focus();
      button.click();
      const sync = sample();
      const firstFrame = await new Promise((resolve) => requestAnimationFrame(() => resolve(sample())));
      const secondFrame = await new Promise((resolve) => requestAnimationFrame(() => resolve(sample())));
      return { sync, firstFrame, secondFrame };
    });

    expect(phases.sync.open).toBe(true);
    expect(phases.sync.visible).toBe(true);
    expect(phases.sync.inert).toBe(false);
    expect(phases.sync.ariaHidden).toBe('false');
    expect(phases.sync.navItems).toBeGreaterThan(0);
    expect(phases.sync.paneChildren).toBeGreaterThan(0);
    expect(phases.sync.activeTab).toBe('ai');
    expect(phases.sync.title).toBe('AI 功能');
    expect(phases.sync.featureCards).toBe(4);
    expect(phases.sync.providerAction).toBe(true);
    expect(phases.sync.navStable).toBe(true);
    expect(phases.sync.paneStable).toBe(true);
    expect(phases.sync.elapsedMs).toBeLessThan(50);
    expect(phases.firstFrame.open).toBe(true);
    expect(phases.firstFrame.visible).toBe(true);
    expect(phases.firstFrame.focusedClose).toBe(true);
    expect(phases.firstFrame.navItems).toBeGreaterThan(0);
    expect(phases.firstFrame.paneChildren).toBeGreaterThan(0);
    expect(phases.secondFrame.paneChildren).toBeGreaterThan(0);
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-busy', 'true');

    await page.locator('[data-settings-tab="appearance"]').click();
    await expect(page.locator('[data-settings-tab="appearance"]')).toHaveClass(/active/);
    await expect(page.locator('#settingsPane .set-section-title')).toHaveText('外观');
    await expect(page.locator('[data-setting="appearance.theme"]')).toBeVisible();
    await expect(page.locator('[data-setting="appearance.readerProgressMode"]')).toBeVisible();
    await page.locator('#settingsClose').click();
    await expect(page.locator('#settingsModal')).not.toHaveClass(/open/);
    await expect(page.locator('#settingsModal')).toHaveClass(/prepared/);
    await expect(page.locator('#settingsModal')).toHaveAttribute('inert', '');
    await expect(page.locator('#settingsModal')).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('#settingsModal')).toHaveCSS('display', 'flex');
    await expect(page.locator('#settingsModal')).toHaveCSS('visibility', 'hidden');
    await expect(page.locator('#settingsModal')).toHaveCSS('opacity', '0');
    await expect(page.locator('#settingsModal')).toHaveCSS('pointer-events', 'none');
    await expect(page.locator('#btnSettings')).toBeFocused();
    await page.locator('#settingsClose').evaluate((button) => button.focus());
    await expect(page.locator('#btnSettings')).toBeFocused();
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-busy', 'true');
    await page.locator('#btnSettings').click();
    await expect(page.locator('#settingsModal')).toHaveClass(/open/);
    await expect(page.locator('[data-settings-tab="appearance"]')).toHaveClass(/active/);
    await expect(page.locator('#settingsPane .set-section-title')).toHaveText('外观');
    await expect(page.locator('[data-setting="appearance.theme"]')).toBeVisible();
    await expect(page.locator('[data-setting="appearance.readerProgressMode"]')).toBeVisible();
    await page.locator('#settingsClose').click();

    await app.evaluate(() => global.__tidingsResolveRefreshSettings?.());
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-busy', 'false');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps settings hidden until a dirty hidden projection is rebuilt', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-settings-early-open-'));
  const store = new JsonStore(dataDir);
  store.load();
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, { TIDINGS_TEST_QUERY_ENTRIES_DELAY_MS: '500' })
  });
  try {
    const page = await app.firstWindow();
    // Wait for the renderer to attach listeners, but not for the deliberately
    // delayed article query or for the settings projection to finish.
    await page.waitForLoadState('domcontentloaded');
    await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'true');
    const immediate = await page.locator('#btnSettings').evaluate((button) => {
      button.focus();
      button.click();
      const modal = document.querySelector('#settingsModal');
      const style = getComputedStyle(modal);
      return {
        open: modal.classList.contains('open'),
        visible: style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0',
        navItems: document.querySelectorAll('#settingsNav [data-settings-tab]').length,
        paneChildren: document.querySelector('#settingsPane').childElementCount
      };
    });
    expect(immediate.open).toBe(false);
    expect(immediate.visible).toBe(false);

    await expect(page.locator('#settingsModal')).toHaveClass(/open/, { timeout: 5000 });
    await expect(page.locator('#settingsModal')).not.toHaveAttribute('inert');
    await expect(page.locator('#settingsModal')).toHaveAttribute('aria-hidden', 'false');
    await expect(page.locator('#settingsModal')).toHaveCSS('visibility', 'visible');
    await expect(page.locator('#settingsModal')).toHaveCSS('opacity', '1');
    await expect(page.locator('#settingsModal')).toHaveCSS('pointer-events', 'auto');
    await expect(page.locator('#settingsClose')).toBeFocused();
    await expect(page.locator('[data-settings-tab="ai"]')).toHaveClass(/active/);
    await expect(page.locator('#settingsPane .set-section-title').first()).toHaveText('AI 功能');
    await expect(page.locator('#settingsPane .ai-feature-card')).toHaveCount(4);
    await expect(page.locator('#settingsPane [data-open-ai-providers]')).toBeVisible();
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps the latest category request when categories are switched rapidly', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-latest-category-'));
  const store = new JsonStore(dataDir);
  store.load();
  const categories = [];
  for (const label of ['A', 'B', 'C']) {
    const feed = store.upsertFeed({
      category: `Rapid ${label}`,
      title: `Rapid Feed ${label}`,
      xmlUrl: `https://example.com/rapid-${label.toLowerCase()}.xml`,
      type: 'articles'
    });
    store.upsertEntries(feed.id, [{
      id: `rapid-entry-${label.toLowerCase()}`,
      title: `Rapid Entry ${label}`,
      link: `https://example.com/rapid-${label.toLowerCase()}/entry`,
      publishedAt: `2026-08-16T00:0${categories.length}:00.000Z`,
      type: 'articles',
      body: []
    }]);
    categories.push(feed.categoryId);
  }

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, { TIDINGS_TEST_QUERY_ENTRIES_DELAY_MS: '250' })
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await expect(page.locator('#app')).not.toHaveAttribute('inert');
    await page.evaluate((categoryIds) => {
      for (const categoryId of categoryIds) {
        document.querySelector(`.feed-group[data-category-id="${CSS.escape(categoryId)}"] .feed-group-select`)?.click();
      }
    }, categories);
    await expect(page.locator(`.feed-group[data-category-id="${categories[2]}"]`)).toHaveClass(/active/);
    await expect(page.locator('#listBody')).toContainText('Rapid Entry C');
    await expect(page.locator('#listBody')).not.toContainText('Rapid Entry A');
    await expect(page.locator('#listBody')).not.toContainText('Rapid Entry B');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps only the latest list across rapid asynchronous view and scope queries', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-latest-view-scope-'));
  const store = new JsonStore(dataDir);
  store.load();
  const categoryIds = {};
  store.withSaveBatchSync(() => {
    for (const label of ['A', 'B', 'C']) {
      for (const type of ['articles', 'pictures', 'videos']) {
        const feed = store.upsertFeed({
          category: `Latest ${label}`,
          title: `Latest ${label} ${type}`,
          xmlUrl: `https://example.com/latest-${label.toLowerCase()}-${type}.xml`,
          type
        });
        categoryIds[label] = feed.categoryId;
        store.upsertEntries(feed.id, [{
          id: `latest-${label.toLowerCase()}-${type}`,
          title: `Latest ${label} ${type} sentinel`,
          link: `https://example.com/latest-${label.toLowerCase()}-${type}/entry`,
          imageUrl: `https://example.com/latest-${label.toLowerCase()}-${type}.jpg`,
          videoUrl: type === 'videos' ? `https://example.com/latest-${label.toLowerCase()}.mp4` : '',
          publishedAt: `2026-08-23T0${label.charCodeAt(0) - 64}:00:00.000Z`,
          type,
          fullTextStatus: 'full',
          fullTextVersion: ARTICLE_EXTRACT_VERSION,
          body: [{ t: 'p', zh: `Latest ${label} ${type} body` }]
        }]);
      }
    }
  });

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, { TIDINGS_TEST_QUERY_ENTRIES_DELAY_MS: '180' })
  });
  try {
    const page = await app.firstWindow();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await expect(page.locator('#listBody')).toContainText('Latest C articles sentinel');

    const feedback = await page.locator('[data-view-key="videos"]').evaluate(async (tab) => {
      tab.click();
      await new Promise(requestAnimationFrame);
      return [tab.isConnected, tab.getAttribute('aria-selected'), document.querySelector('#listBody').getAttribute('aria-busy')];
    });
    expect(feedback).toEqual([true, 'true', 'true']);
    await page.locator('[data-view-key="articles"]').click();
    await expect(page.locator('#listBody')).toHaveAttribute('aria-busy', 'false');

    await page.evaluate((ids) => {
      const click = (selector) => document.querySelector(selector)?.click();
      click(`.feed-group[data-category-id="${CSS.escape(ids.A)}"] .feed-group-select`);
      click('[data-view-key="pictures"]');
      click(`.feed-group[data-category-id="${CSS.escape(ids.B)}"] .feed-group-select`);
      click('[data-view-key="videos"]');
      click(`.feed-group[data-category-id="${CSS.escape(ids.A)}"] .feed-group-select`);
      click('[data-view-key="articles"]');
      click(`.feed-group[data-category-id="${CSS.escape(ids.C)}"] .feed-group-select`);
    }, categoryIds);

    await expect(page.locator('[data-view-key="articles"]')).toHaveClass(/active/);
    await expect(page.locator(`.feed-group[data-category-id="${categoryIds.C}"]`)).toHaveClass(/active/);
    await expect(page.locator('#listBody .art-item')).toHaveCount(1);
    await expect(page.locator('#listBody')).toContainText('Latest C articles sentinel');
    await page.waitForTimeout(500);
    await expect(page.locator('#listBody')).not.toContainText(/Latest [AB] (articles|pictures|videos) sentinel/);
    await expect(page.locator('#listBody')).toHaveAttribute('aria-busy', 'false');

    await page.evaluate((ids) => {
      const click = (selector) => document.querySelector(selector)?.click();
      click(`.feed-group[data-category-id="${CSS.escape(ids.A)}"] .feed-group-select`);
      click('[data-view-key="videos"]');
      click(`.feed-group[data-category-id="${CSS.escape(ids.C)}"] .feed-group-select`);
      click('[data-view-key="articles"]');
      click(`.feed-group[data-category-id="${CSS.escape(ids.A)}"] .feed-group-select`);
      click('[data-view-key="pictures"]');
      click(`.feed-group[data-category-id="${CSS.escape(ids.B)}"] .feed-group-select`);
    }, categoryIds);

    await expect(page.locator('[data-view-key="pictures"]')).toHaveClass(/active/);
    await expect(page.locator(`.feed-group[data-category-id="${categoryIds.B}"]`)).toHaveClass(/active/);
    await expect(page.locator('.pic-card')).toHaveCount(1);
    await expect(page.locator('.pic-card[data-picture-id="latest-b-pictures"]')).toContainText('Latest B pictures sentinel');
    await page.waitForTimeout(500);
    await expect(page.locator('#contentBody')).not.toContainText(/Latest [AC] (articles|pictures|videos) sentinel/);
    expect(pageErrors).toEqual([]);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('shows cross-view feedback before a delayed list query and avoids duplicate content rendering', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-low-view-switch-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { performanceMode: 'low', markReadRule: 'scroll' } });
  const articleFeed = store.upsertFeed({
    category: 'Low switch',
    title: 'Low article feed',
    xmlUrl: 'https://example.com/low-article.xml',
    type: 'articles'
  });
  const communityFeed = store.upsertFeed({
    category: 'Low switch',
    title: 'Low community feed',
    xmlUrl: 'https://example.com/low-community.xml',
    type: 'x',
    manualType: true
  });
  store.upsertEntries(articleFeed.id, [{
    id: 'low-switch-article',
    title: 'Low switch article entry',
    link: 'https://example.com/low-article/entry',
    publishedAt: '2026-08-17T08:00:00.000Z',
    type: 'articles',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: 'Article body' }]
  }]);
  store.upsertEntries(communityFeed.id, [{
    id: 'low-switch-community',
    title: 'Low switch community entry',
    link: 'https://example.com/low-community/entry',
    publishedAt: '2026-08-17T08:01:00.000Z',
    type: 'x',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: 'Community body' }]
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, { TIDINGS_TEST_QUERY_ENTRIES_DELAY_MS: '250' })
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await expect(page.locator('#app')).not.toHaveAttribute('inert');
    await expect(page.locator('[aria-label="社区"]')).toBeVisible();

    const immediateCommunityMs = await page.locator('[aria-label="社区"]').evaluate(async (tab) => {
      const started = performance.now();
      tab.click();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (!document.querySelector('[aria-label="社区"]')?.classList.contains('active')) return Infinity;
      return performance.now() - started;
    });
    expect(immediateCommunityMs).toBeLessThan(100);
    await expect(page.locator('#listBody')).toContainText('Low switch community entry');

    const immediateArticleMs = await page.locator('[aria-label="文章"]').evaluate(async (tab) => {
      const started = performance.now();
      tab.click();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (!document.querySelector('[aria-label="文章"]')?.classList.contains('active')) return Infinity;
      return performance.now() - started;
    });
    expect(immediateArticleMs).toBeLessThan(100);
    await expect(page.locator('#listBody')).toContainText('Low switch article entry');
    await expect.poll(() => page.locator('#listBody').getAttribute('aria-busy')).toBe('false');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps settings draft focused across background projections and reconciles after blur', async () => {
  test.setTimeout(60000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-settings-refresh-draft-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: 'Settings refresh',
    title: 'Settings refresh feed',
    xmlUrl: 'https://example.com/settings-refresh.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'settings-refresh-entry',
    title: 'Settings refresh article',
    link: 'https://example.com/settings-refresh-article',
    publishedAt: '2026-08-25T08:00:00.000Z',
    type: 'articles',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: 'Settings refresh body' }]
  }]);
  store.upsertSyncAccount({
    id: 'sync:freshrss:settings-draft',
    provider: 'freshrss',
    displayName: 'Saved account',
    serverUrl: 'https://rss.example.com/',
    username: 'saved-user',
    enabled: true,
    status: 'ok',
    credentials: { auth: 'fixture-auth' }
  });
  store.updateSettings({
    ai: {
      activeProviderId: 'provider:settings-draft',
      providers: [{
        id: 'provider:settings-draft',
        name: 'Saved provider',
        provider: 'openai-compatible',
        enabled: true,
        endpoint: 'https://api.example.com/v1',
        apiKey: '',
        model: 'saved-model',
        temperature: 0.2,
        providerOptions: {}
      }]
    }
  });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('#btnSettings').click();
    await expect(page.locator('#settingsModal')).toHaveClass(/open/);
    await page.locator('[data-settings-tab="feeds"]').click();
    const input = page.locator('#feedSearchInput');
    await input.fill('Draft while refresh');
    await expect(input).toBeFocused();
    await input.evaluate((node) => { window.__tidingsSettingsDraftInput = node; });

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:refreshProgress', {
        active: false,
        total: 1,
        completed: 1,
        ok: 1,
        failed: 0,
        inFlight: 0,
        lastCompletedSource: 'scheduled'
      });
    });

    await page.waitForTimeout(400);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('Draft while refresh');
    expect(await page.evaluate(() => document.querySelector('#feedSearchInput') === window.__tidingsSettingsDraftInput)).toBe(true);

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:radarChanged', { reason: 'settings-reconcile-e2e' });
    });
    await page.waitForTimeout(400);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('Draft while refresh');
    expect(await page.evaluate(() => document.querySelector('#feedSearchInput') === window.__tidingsSettingsDraftInput)).toBe(true);

    await page.locator('#settingsClose').focus();
    await expect.poll(() => page.evaluate(() => window.__tidingsSettingsDraftInput?.isConnected)).toBe(false);
    await expect(page.locator('#feedSearchInput')).toHaveValue('Draft while refresh');

    await page.locator('[data-settings-tab="syncAccounts"]').click();
    await page.locator('#btnSyncAccountAdd').click();
    const accountDraft = page.locator('[data-sync-account-field="displayName"]');
    await accountDraft.fill('Unsaved account draft');
    await page.locator('[data-sync-account-field="password"]').fill('unsaved-secret');
    await accountDraft.evaluate((node) => { window.__tidingsSyncAccountDraftInput = node; });
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:radarChanged', { reason: 'dirty-new-account' });
    });
    await page.waitForTimeout(400);
    await expect(page.locator('[data-sync-account-field="password"]')).toBeFocused();
    await expect(accountDraft).toHaveValue('Unsaved account draft');
    expect(await page.evaluate(() => document.querySelector('[data-sync-account-field="displayName"]') === window.__tidingsSyncAccountDraftInput)).toBe(true);

    await page.locator('#settingsClose').focus();
    await page.waitForTimeout(400);
    await expect.poll(() => page.evaluate(() => window.__tidingsSyncAccountDraftInput?.isConnected)).toBe(true);
    await expect(page.locator('[data-sync-account-field="displayName"]')).toHaveValue('Unsaved account draft');
    await expect(page.locator('[data-sync-account-field="password"]')).toHaveValue('unsaved-secret');

    await page.locator('[data-sync-account-select="sync:freshrss:settings-draft"]').click();
    await page.locator('[data-sync-account-field="displayName"]').fill('Edited saved account');
    await page.locator('[data-sync-account-field="serverUrl"]').fill('https://edited.example.com/');
    await page.locator('[data-sync-account-field="username"]').fill('edited-user');
    await page.locator('[data-sync-account-field="password"]').fill('edited-secret');
    await page.locator('#settingsClose').focus();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:radarChanged', { reason: 'dirty-saved-account' });
    });
    await page.waitForTimeout(400);
    await expect(page.locator('[data-sync-account-field="displayName"]')).toHaveValue('Edited saved account');
    await expect(page.locator('[data-sync-account-field="serverUrl"]')).toHaveValue('https://edited.example.com/');
    await expect(page.locator('[data-sync-account-field="username"]')).toHaveValue('edited-user');
    await expect(page.locator('[data-sync-account-field="password"]')).toHaveValue('edited-secret');

    await page.locator('[data-settings-tab="aiProviders"]').click();
    await page.locator('[data-ai-provider-field="name"]').fill('Edited saved provider');
    await page.locator('[data-ai-provider-field="model"]').fill('edited-model');
    await page.locator('[data-ai-provider-field="endpoint"]').fill('https://edited-ai.example/v1');
    await page.locator('[data-ai-provider-field="apiKey"]').fill('edited-ai-secret');
    await page.locator('#aiProviderOptions').fill('{invalid json');
    await page.locator('#settingsClose').focus();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:radarChanged', { reason: 'dirty-provider' });
    });
    await page.waitForTimeout(400);
    await expect(page.locator('[data-ai-provider-field="name"]')).toHaveValue('Edited saved provider');
    await expect(page.locator('[data-ai-provider-field="model"]')).toHaveValue('edited-model');
    await expect(page.locator('[data-ai-provider-field="endpoint"]')).toHaveValue('https://edited-ai.example/v1');
    await expect(page.locator('[data-ai-provider-field="apiKey"]')).toHaveValue('edited-ai-secret');
    await expect(page.locator('#aiProviderOptions')).toHaveValue('{invalid json');

    await page.locator('[data-settings-tab="feeds"]').click();
    const draftInput = page.locator('#feedSearchInput');
    await draftInput.focus();
    await draftInput.evaluate((node) => { window.__tidingsSettingsDraftInput = node; });

    await page.waitForTimeout(400);
    await expect(draftInput).toBeFocused();
    await expect(draftInput).toHaveValue('Draft while refresh');
    expect(await page.evaluate(() => document.querySelector('#feedSearchInput') === window.__tidingsSettingsDraftInput)).toBe(true);

    await page.locator('#settingsClose').focus();
    await expect.poll(() => page.evaluate(() => window.__tidingsSettingsDraftInput?.isConnected)).toBe(false);
    await expect(page.locator('#settingsClose')).toBeFocused();
    await expect(page.locator('#feedSearchInput')).toHaveValue('Draft while refresh');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('ignores in-flight media list pages after leaving media views', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-media-leave-inflight-'));
  const store = new JsonStore(dataDir);
  store.load();
  const articleFeed = store.upsertFeed({
    category: 'Leave inflight',
    title: 'Leave inflight articles',
    xmlUrl: 'https://example.com/leave-inflight-articles.xml',
    type: 'articles'
  });
  const pictureFeed = store.upsertFeed({
    category: 'Leave inflight',
    title: 'Leave inflight pictures',
    xmlUrl: 'https://example.com/leave-inflight-pictures.xml',
    type: 'pictures'
  });
  const videoFeed = store.upsertFeed({
    category: 'Leave inflight',
    title: 'Leave inflight videos',
    xmlUrl: 'https://example.com/leave-inflight-videos.xml',
    type: 'videos'
  });
  store.upsertEntries(articleFeed.id, [{
    id: 'leave-inflight-article',
    title: 'Leave inflight article',
    link: 'https://example.com/leave-inflight-article',
    publishedAt: '2026-08-25T08:00:00.000Z',
    type: 'articles',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: 'Article body' }]
  }]);
  store.upsertEntries(pictureFeed.id, [{
    id: 'leave-inflight-picture',
    title: 'Leave inflight picture',
    link: 'https://example.com/leave-inflight-picture',
    publishedAt: '2026-08-25T07:59:00.000Z',
    type: 'pictures',
    imageUrl: 'https://example.com/leave-inflight-picture.jpg',
    body: []
  }]);
  store.upsertEntries(videoFeed.id, [{
    id: 'leave-inflight-video',
    title: 'Leave inflight video',
    link: 'https://example.com/leave-inflight-video',
    publishedAt: '2026-08-25T07:58:00.000Z',
    type: 'videos',
    imageUrl: 'https://example.com/leave-inflight-video.jpg',
    videoUrl: 'https://example.com/leave-inflight-video.mp4',
    body: []
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, { TIDINGS_TEST_QUERY_ENTRIES_DELAY_MS: '250' })
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#listBody')).toContainText('Leave inflight article');

    await page.locator('[data-view-key="pictures"]').click();
    await page.locator('[data-view-key="articles"]').click();
    await expect(page.locator('[data-view-key="articles"]')).toHaveClass(/active/);
    await expect(page.locator('#listBody')).toContainText('Leave inflight article');
    await page.waitForTimeout(350);
    await expect(page.locator('#listBody')).toContainText('Leave inflight article');
    await expect(page.locator('#listBody')).not.toContainText('Leave inflight picture');
    await expect(page.locator('.pic-card')).toHaveCount(0);

    await page.locator('[data-view-key="pictures"]').click();
    await expect(page.locator('.pic-card')).toHaveCount(1);
    await expect(page.locator('.pic-card')).toContainText('Leave inflight picture');
    await expect(page.locator('.pic-card')).not.toContainText('Leave inflight article');

    await page.locator('[data-view-key="videos"]').click();
    await page.locator('[data-view-key="articles"]').click();
    await expect(page.locator('[data-view-key="articles"]')).toHaveClass(/active/);
    await expect(page.locator('#listBody')).toContainText('Leave inflight article');
    await page.waitForTimeout(350);
    await expect(page.locator('#listBody')).not.toContainText('Leave inflight video');
    await expect(page.locator('.video-card')).toHaveCount(0);

    await page.locator('[data-view-key="videos"]').click();
    await expect(page.locator('.video-card')).toHaveCount(1);
    await expect(page.locator('.video-card')).toContainText('Leave inflight video');
    await expect(page.locator('.video-card')).not.toContainText('Leave inflight article');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('stops article list pagination when switching into media views', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-article-leave-inflight-'));
  const store = new JsonStore(dataDir);
  store.load();
  const articleFeed = store.upsertFeed({
    category: 'Article leave inflight',
    title: 'Article leave inflight feed',
    xmlUrl: 'https://example.com/article-leave-inflight.xml',
    type: 'articles'
  });
  const pictureFeed = store.upsertFeed({
    category: 'Article leave inflight',
    title: 'Article leave inflight pictures',
    xmlUrl: 'https://example.com/article-leave-inflight-pictures.xml',
    type: 'pictures'
  });
  store.upsertEntries(articleFeed.id, Array.from({ length: 240 }, (_, index) => ({
    id: `article-leave-inflight-${index}`,
    title: `Article leave inflight ${index}`,
    type: 'articles',
    sourceTitle: 'Article leave inflight feed',
    publishedAt: new Date(Date.UTC(2026, 7, 25, 8, 0, 0) - index * 60000).toISOString(),
    link: `https://example.com/article-leave-inflight-${index}`,
    body: [{ t: 'p', zh: `Article leave inflight body ${index}` }],
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION
  })));
  store.upsertEntries(pictureFeed.id, [{
    id: 'article-leave-inflight-picture',
    title: 'Article leave inflight picture',
    link: 'https://example.com/article-leave-inflight-picture',
    publishedAt: '2026-08-25T07:59:00.000Z',
    type: 'pictures',
    imageUrl: 'https://example.com/article-leave-inflight-picture.jpg',
    body: []
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, { TIDINGS_TEST_QUERY_ENTRIES_DELAY_MS: '250' })
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#listBody')).toHaveClass(/is-virtual/);
    await page.locator('#listBody').evaluate((body) => {
      body.scrollTop = body.scrollHeight;
      body.dispatchEvent(new Event('scroll'));
    });
    await page.locator('[data-view-key="pictures"]').click();
    await expect(page.locator('[data-view-key="pictures"]')).toHaveClass(/active/);
    await page.waitForTimeout(350);
    await expect(page.locator('.pic-card')).toHaveCount(1);
    await expect(page.locator('.pic-card')).toContainText('Article leave inflight picture');
    await expect(page.locator('.pic-card')).not.toContainText('Article leave inflight 0');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps a 718-source expanded subscription tree DOM bounded', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-feed-tree-window-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.withSaveBatchSync(() => {
    for (let index = 0; index < 718; index += 1) {
      store.upsertFeed({
        category: `Scale Category ${Math.floor(index / 52) + 1}`,
        title: `Scale Feed ${String(index).padStart(3, '0')}`,
        xmlUrl: `https://example.com/scale-${index}.xml`,
        type: 'articles'
      });
    }
  });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#app')).not.toHaveAttribute('inert');
    await expect(page.locator('#feedsBody')).toHaveClass(/is-virtual/);
    const initialDomRows = await page.locator('#feedsBody .feed-group, #feedsBody .feed-item, #feedsBody .feed-fav-entry').count();
    expect(initialDomRows).toBeLessThanOrEqual(100);
    await page.locator('#feedsBody').evaluate(async (body) => {
      body.scrollTop = body.scrollHeight;
      body.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await expect(page.locator('#feedsBody .feed-item', { hasText: 'Scale Feed 717' })).toBeVisible();
    const finalDomRows = await page.locator('#feedsBody .feed-group, #feedsBody .feed-item, #feedsBody .feed-fav-entry').count();
    expect(finalDomRows).toBeLessThanOrEqual(100);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps an empty abnormal feed selected after a failed scoped refresh', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-empty-feed-refresh-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '异常订阅',
    title: 'Empty abnormal feed',
    xmlUrl: 'https://example.com/empty-abnormal.xml',
    type: 'articles'
  });
  store.setFeedError(feed.id, 'HTTP 503', 'HTTP_503');
  store.saveBrief({
    id: 'brief:must-not-open-after-feed-refresh',
    view: 'articles',
    outputLanguage: '简体中文',
    title: '不应自动展开的信息雷达',
    markdown: '## 核心动向\n\n- 该日报只能由用户主动打开。',
    references: [],
    read: false,
    createdAt: new Date().toISOString()
  });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('tidings:refreshAll');
      ipcMain.handle('tidings:refreshAll', async () => ({
        ok: true,
        data: [{ feedId: 'empty-abnormal', ok: false, error: 'HTTP 503', errorCode: 'HTTP_503' }]
      }));
    });
    await page.locator(`.feed-item[data-feed-id="${feed.id}"]`).click();
    await expect(page.locator('#app')).not.toHaveClass(/brief-detail/);
    await expect(page.locator('#contentBody')).toContainText('选择一篇文章开始阅读');

    await page.locator('#btnRefresh').click();
    await expect(page.locator('#toast')).toContainText('1 个异常');
    await expect(page.locator(`.feed-item[data-feed-id="${feed.id}"]`)).toHaveClass(/active/);
    await expect(page.locator('#app')).not.toHaveClass(/brief-detail/);
    await expect(page.locator('#contentTitle')).toHaveText('');
    await expect(page.locator('#contentBody')).toContainText('选择一篇文章开始阅读');
    await expect(page.locator('#contentBody')).not.toContainText('不应自动展开的信息雷达');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('offers RSSHub public alternatives without silently replacing the original feed', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-rsshub-fallback-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await app.evaluate(({ ipcMain, shell }) => {
      global.__tidingsRssHubFallbackMode = 'available';
      global.__tidingsRssHubReplacementCalls = [];
      global.__tidingsRssHubOpenedUrls = [];
      shell.openExternal = async (url) => {
        global.__tidingsRssHubOpenedUrls.push(url);
      };
      ipcMain.removeHandler('tidings:addFeeds');
      ipcMain.handle('tidings:addFeeds', async (event, requestId, input) => {
        const sourceUrl = String(input?.text || '').trim();
        const feed = { id: `rsshub-${global.__tidingsRssHubFallbackMode}`, title: 'RSSHub Hot Search', xmlUrl: sourceUrl, status: 'error' };
        const result = { ok: false, feedId: feed.id, xmlUrl: sourceUrl, error: 'Forbidden', errorCode: 'HTTP_403' };
        const rssHubFallback = global.__tidingsRssHubFallbackMode === 'unavailable'
          ? { status: 'unavailable', docsUrl: 'https://docs.rsshub.app/guide/instances', checked: 18 }
          : {
              status: 'available',
              candidateUrl: 'https://rsshub.rssforever.com/weibo/search/hot',
              candidateHost: 'rsshub.rssforever.com',
              docsUrl: 'https://docs.rsshub.app/guide/instances',
              checked: 1
            };
        const item = { index: 0, input: sourceUrl, feed, disposition: 'abnormal', result, rssHubFallback };
        event.sender.send('tidings:addFeedsProgress', { requestId, phase: 'item-done', total: 1, ...item });
        return { ok: true, data: { total: 1, added: 0, duplicates: 0, abnormal: 1, ok: 0, failed: 1, results: [item] } };
      });
      ipcMain.removeHandler('tidings:replaceRssHubFeed');
      ipcMain.handle('tidings:replaceRssHubFeed', async (_event, feedId, candidateUrl) => {
        global.__tidingsRssHubReplacementCalls.push({ feedId, candidateUrl });
        return {
          ok: true,
          data: {
            ok: true,
            removedFeedId: feedId,
            feed: { id: 'rsshub-replacement', title: candidateUrl, text: candidateUrl, xmlUrl: candidateUrl, status: 'ok' },
            result: { ok: true }
          }
        };
      });
    });

    const submitRssHub = async () => {
      await page.locator('#btnAdd').click();
      await page.locator('#addInput').fill('https://rsshub.app/weibo/search/hot');
      await page.locator('#addSearch').click();
    };

    await submitRssHub();
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog).toContainText('RSSHub 官方文档收录的公共备用实例');
    await expect(dialog).toContainText('rsshub.rssforever.com');
    await expect(dialog).toContainText('https://rsshub.rssforever.com/weibo/search/hot');
    await expect(dialog.locator('pre')).toHaveAttribute('aria-label', '备用订阅地址');
    await dialog.locator('[data-confirm-ok]').click();
    await expect(page.locator('#addModal')).not.toHaveClass(/open/);
    await expect(page.locator('#toast')).toContainText('已切换到公共备用实例 rsshub.rssforever.com');
    await expect.poll(() => app.evaluate(() => global.__tidingsRssHubReplacementCalls)).toEqual([{
      feedId: 'rsshub-available',
      candidateUrl: 'https://rsshub.rssforever.com/weibo/search/hot'
    }]);

    await submitRssHub();
    await expect(dialog).toBeVisible();
    await dialog.locator('[data-confirm-cancel]').click();
    await expect(page.locator('#addModal')).toHaveClass(/open/);
    await expect(page.locator('#addProgress')).toContainText('该订阅源拒绝访问');
    await expect(page.locator('#toast')).toContainText('原异常订阅源仍保留在订阅列表中');
    await expect.poll(() => app.evaluate(() => global.__tidingsRssHubReplacementCalls)).toHaveLength(1);
    await page.locator('#addClose').click();

    await app.evaluate(() => { global.__tidingsRssHubFallbackMode = 'unavailable'; });
    await submitRssHub();
    await expect(page.locator('.confirm-dialog')).toHaveCount(0);
    await expect(page.locator('#toast')).toContainText('公共备用实例目前也不可用');
    await page.locator('#toast .toast-action').click();
    await expect.poll(() => app.evaluate(() => global.__tidingsRssHubOpenedUrls)).toEqual([
      'https://docs.rsshub.app/guide/instances'
    ]);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('refreshes only the selected feed and copies a sanitized diagnostic without blocking cached feeds', async () => {
  test.setTimeout(60000);
  const requests = new Map();
  const server = require('node:http').createServer((req, res) => {
    requests.set(req.url, (requests.get(req.url) || 0) + 1);
    if (req.url.startsWith('/bad.xml')) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('temporarily unavailable');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Good Feed</title><link>https://example.com</link><description>Good</description><item><guid>good-new</guid><title>New article from one feed</title><link>https://example.com/new</link><pubDate>Tue, 11 Aug 2026 08:00:00 GMT</pubDate><description>new body</description></item></channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const cachedIcon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-single-refresh-'));
  const store = new JsonStore(dataDir);
  store.load();
  const good = store.upsertFeed({ category: '单源刷新', title: 'Good Feed', xmlUrl: `${root}/good.xml`, iconUrl: cachedIcon, type: 'articles' });
  const bad = store.upsertFeed({ category: '单源刷新', title: 'Bad Feed', xmlUrl: `${root}/bad.xml?token=diagnostic-secret&channel=one`, iconUrl: cachedIcon, type: 'articles' });
  store.upsertEntries(good.id, [{ id: 'good-old', title: 'Good cached article', link: 'https://example.com/good-old', body: [{ t: 'p', zh: 'cached good' }] }]);
  store.upsertEntries(bad.id, [{ id: 'bad-old', title: 'Bad cached article stays readable', link: 'https://example.com/bad-old', body: [{ t: 'p', zh: 'cached bad' }] }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const goodFeed = page.locator('.feed-item', { hasText: 'Good Feed' }).first();
    await goodFeed.click({ button: 'right' });
    await expect(page.locator('.context-menu')).toContainText('刷新此订阅');
    await page.locator('.context-menu button', { hasText: '刷新此订阅' }).click();
    await expect(page.locator('#toast')).toContainText('Good Feed', { timeout: 10000 });
    await expect.poll(() => [...requests.entries()].filter(([url]) => url.startsWith('/good.xml')).reduce((total, [, count]) => total + count, 0)).toBeGreaterThan(0);
    const goodRequestCount = [...requests.entries()].filter(([url]) => url.startsWith('/good.xml')).reduce((total, [, count]) => total + count, 0);
    expect([...requests.entries()].filter(([url]) => url.startsWith('/bad.xml')).reduce((total, [, count]) => total + count, 0)).toBe(0);
    await expect.poll(() => page.evaluate((feedId) => window.tidings.queryEntries({ view: 'articles', feedIds: [feedId] }).then((result) => result.items.some((item) => item.title === 'New article from one feed')), good.id)).toBe(true);

    const badFeed = page.locator('.feed-item', { hasText: 'Bad Feed' }).first();
    await badFeed.click({ button: 'right' });
    await page.locator('.context-menu button', { hasText: '刷新此订阅' }).click();
    await expect(page.locator('#toast')).toContainText('原有内容已保留', { timeout: 10000 });
    await expect(page.locator('#toast')).not.toContainText('。。');
    await expect.poll(() => [...requests.entries()].filter(([url]) => url.startsWith('/bad.xml')).reduce((total, [, count]) => total + count, 0)).toBeGreaterThan(0);
    expect([...requests.entries()].filter(([url]) => url.startsWith('/good.xml')).reduce((total, [, count]) => total + count, 0)).toBe(goodRequestCount);
    await expect.poll(() => page.evaluate((feedId) => window.tidings.queryEntries({ view: 'articles', feedIds: [feedId] }).then((result) => result.items.map((item) => item.title)), bad.id)).toContain('Bad cached article stays readable');

    await badFeed.click({ button: 'right' });
    await expect(page.locator('.context-menu')).toContainText('复制错误诊断');
    await page.locator('.context-menu button', { hasText: '复制错误诊断' }).click();
    await expect(page.locator('#toast')).toContainText('脱敏错误诊断已复制');
    const diagnostic = await app.evaluate(({ clipboard }) => clipboard.readText());
    expect(diagnostic).toContain('feed-refresh');
    expect(diagnostic).toContain('HTTP_503');
    expect(diagnostic).toContain('channel=one');
    expect(diagnostic).not.toContain('diagnostic-secret');
  } finally {
    await app.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('renders long article images at their natural aspect ratio without clipping', async () => {
  const server = require('node:http').createServer((req, res) => {
    res.setHeader('content-type', 'image/svg+xml');
    if (req.url === '/tall.svg') {
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="960"><rect width="240" height="960" fill="#ff5c00"/></svg>');
      return;
    }
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="200"><rect width="800" height="200" fill="#fff"/><rect width="80" height="80" fill="#e33"/><rect x="720" width="80" height="80" fill="#3a3"/><rect y="120" width="80" height="80" fill="#36c"/><rect x="720" y="120" width="80" height="80" fill="#fc0"/><path d="M400 0v200M0 100h800" stroke="#111" stroke-width="4"/></svg>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-long-image-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { language: 'en-US' }, appearance: { theme: 'dark' } });
  const feed = store.upsertFeed({ category: '长图测试', title: 'Adaptive Images', xmlUrl: `${root}/rss.xml`, type: 'articles' });
  store.upsertEntries(feed.id, [{
    id: 'adaptive-image-entry',
    title: '正文长图完整展示',
    link: `${root}/article`,
    publishedAt: '2026-08-11T08:31:21.000Z',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [
      { t: 'p', zh: '图片前正文' },
      { t: 'img', src: `${root}/tall.svg`, width: 1600, height: 900 },
      { t: 'img', src: `${root}/wide.svg` },
      { t: 'p', zh: '图片后正文' }
    ]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const frames = page.locator('.article-image-frame');
    await expect(frames).toHaveCount(2);
    await expect(frames.nth(0)).toHaveClass(/is-loaded/, { timeout: 10000 });
    await expect(frames.nth(1)).toHaveClass(/is-loaded/, { timeout: 10000 });
    await page.evaluate(() => {
      window.__tidingsViewerLongTasks = [];
      window.__tidingsViewerObserver = new PerformanceObserver((list) => {
        window.__tidingsViewerLongTasks.push(...list.getEntries().map((entry) => entry.duration));
      });
      window.__tidingsViewerObserver.observe({ entryTypes: ['longtask'] });
    });
    const targetFrame = frames.nth(1);
    await expect(targetFrame).toHaveAttribute('role', 'button');
    await expect(targetFrame).toHaveAttribute('aria-label', 'Click to enlarge image');

    await targetFrame.focus();
    await expect.poll(() => targetFrame.locator('.article-image-zoom').evaluate((node) => getComputedStyle(node).opacity)).toBe('1');
    await targetFrame.click();
    const viewer = page.locator('.image-viewer');
    await expect(viewer).toBeVisible();
    await expect(viewer.locator('[role="dialog"]')).toHaveAttribute('aria-modal', 'true');
    await expect(viewer.locator('.image-viewer-close')).toHaveAttribute('aria-label', 'Close');
    await expect(viewer.locator('.image-viewer-image')).toHaveAttribute('src', /^blob:/);
    const viewerLayout = await viewer.evaluate((node) => {
      const overlay = node.getBoundingClientRect();
      const stage = node.querySelector('.image-viewer-stage').getBoundingClientRect();
      const imageNode = node.querySelector('.image-viewer-image');
      const image = imageNode.getBoundingClientRect();
      return {
        overlay: { x: overlay.x, y: overlay.y, width: overlay.width, height: overlay.height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        stage: { x: stage.x, y: stage.y, width: stage.width, height: stage.height },
        image: { x: image.x, y: image.y, width: image.width, height: image.height },
        natural: { width: imageNode.naturalWidth, height: imageNode.naturalHeight },
        background: getComputedStyle(node).backgroundColor
      };
    });
    expect(viewerLayout.overlay).toEqual({ x: 0, y: 0, width: viewerLayout.viewport.width, height: viewerLayout.viewport.height });
    expect(viewerLayout.stage).toEqual(viewerLayout.overlay);
    expect(Math.abs((viewerLayout.image.x + (viewerLayout.image.width / 2)) - (viewerLayout.stage.x + (viewerLayout.stage.width / 2)))).toBeLessThan(1);
    expect(Math.abs((viewerLayout.image.y + (viewerLayout.image.height / 2)) - (viewerLayout.stage.y + (viewerLayout.stage.height / 2)))).toBeLessThan(1);
    expect(viewerLayout.image.width / viewerLayout.image.height).toBeCloseTo(viewerLayout.natural.width / viewerLayout.natural.height, 2);
    expect(Math.abs(viewerLayout.image.width - viewerLayout.stage.width)).toBeLessThan(1);
    expect(viewerLayout.image.height).toBeLessThanOrEqual(viewerLayout.stage.height);
    expect(viewerLayout.background).not.toBe('rgba(0, 0, 0, 0)');

    await expect(viewer.locator('.image-viewer-zoom')).toHaveText('100%');
    await viewer.locator('[data-image-zoom-in]').click();
    await expect(viewer.locator('.image-viewer-zoom')).toHaveText('125%');
    const centeredAfterButtonZoom = await viewer.evaluate((node) => {
      const overlay = node.getBoundingClientRect();
      const image = node.querySelector('.image-viewer-image').getBoundingClientRect();
      return {
        x: (image.x + (image.width / 2)) - (overlay.x + (overlay.width / 2)),
        y: (image.y + (image.height / 2)) - (overlay.y + (overlay.height / 2))
      };
    });
    expect(Math.abs(centeredAfterButtonZoom.x)).toBeLessThan(1);
    expect(Math.abs(centeredAfterButtonZoom.y)).toBeLessThan(1);
    for (let i = 0; i < 7; i += 1) await viewer.locator('[data-image-zoom-in]').click();
    await expect(viewer.locator('.image-viewer-zoom')).toHaveText('300%');
    const viewport = viewerLayout.viewport;
    await page.mouse.move(1, 1);
    await page.mouse.down();
    await page.mouse.move(viewport.width - 1, viewport.height - 1, { steps: 8 });
    await page.mouse.up();
    const imageAtTopLeftLimit = await viewer.locator('.image-viewer-image').boundingBox();
    expect(Math.abs(imageAtTopLeftLimit.x)).toBeLessThan(3);
    expect(Math.abs(imageAtTopLeftLimit.y)).toBeLessThan(3);
    await viewer.locator('[data-image-fit]').click();
    await expect(viewer.locator('.image-viewer-zoom')).toHaveText('100%');
    const imageBeforeWheel = await viewer.locator('.image-viewer-image').boundingBox();
    await viewer.locator('.image-viewer-image').hover();
    await page.mouse.wheel(0, -600);
    await expect.poll(() => viewer.locator('.image-viewer-zoom').textContent()).not.toBe('125%');
    await expect(viewer).toHaveClass(/is-pannable/);
    const imageAfterWheel = await viewer.locator('.image-viewer-image').boundingBox();
    expect(imageAfterWheel.width).toBeGreaterThan(imageBeforeWheel.width);
    const startX = imageAfterWheel.x + (imageAfterWheel.width / 2);
    const startY = imageAfterWheel.y + (imageAfterWheel.height / 2);
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 90, startY + 70, { steps: 5 });
    await page.mouse.up();
    const imageAfterDrag = await viewer.locator('.image-viewer-image').boundingBox();
    expect(imageAfterDrag.x).toBeGreaterThan(imageAfterWheel.x + 60);
    expect(imageAfterDrag.y).toBeGreaterThan(imageAfterWheel.y + 40);
    await viewer.locator('[data-image-fit]').click();
    await expect(viewer.locator('.image-viewer-zoom')).toHaveText('100%');
    const imageAfterFit = await viewer.locator('.image-viewer-image').boundingBox();
    expect(Math.abs((imageAfterFit.x + (imageAfterFit.width / 2)) - (viewerLayout.stage.x + (viewerLayout.stage.width / 2)))).toBeLessThan(1);
    expect(Math.abs((imageAfterFit.y + (imageAfterFit.height / 2)) - (viewerLayout.stage.y + (viewerLayout.stage.height / 2)))).toBeLessThan(1);
    await viewer.locator('.image-viewer-image').dblclick();
    await expect(viewer.locator('.image-viewer-zoom')).toHaveText('200%');
    await viewer.locator('.image-viewer-image').dblclick();
    await expect(viewer.locator('.image-viewer-zoom')).toHaveText('100%');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1500, 900));
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1500);
    const resizedViewer = await viewer.evaluate((node) => {
      const overlay = node.getBoundingClientRect();
      const stage = node.querySelector('.image-viewer-stage').getBoundingClientRect();
      const image = node.querySelector('.image-viewer-image').getBoundingClientRect();
      return {
        overlay: { x: overlay.x, y: overlay.y, width: overlay.width, height: overlay.height },
        stage: { x: stage.x, y: stage.y, width: stage.width, height: stage.height },
        stageCenter: { x: stage.x + (stage.width / 2), y: stage.y + (stage.height / 2) },
        imageCenter: { x: image.x + (image.width / 2), y: image.y + (image.height / 2) }
      };
    });
    expect(resizedViewer.stage).toEqual(resizedViewer.overlay);
    expect(Math.abs(resizedViewer.imageCenter.x - resizedViewer.stageCenter.x)).toBeLessThan(1);
    expect(Math.abs(resizedViewer.imageCenter.y - resizedViewer.stageCenter.y)).toBeLessThan(1);
    expect(await page.evaluate(() => Math.max(0, ...window.__tidingsViewerLongTasks))).toBeLessThanOrEqual(50);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(targetFrame).toBeFocused();

    await targetFrame.press('Enter');
    await expect(page.locator('.image-viewer')).toBeVisible();
    await page.locator('.image-viewer-stage').click({ position: { x: 5, y: 5 } });
    await expect(page.locator('.image-viewer')).toHaveCount(0);
    await targetFrame.press('Space');
    const hotZoneViewer = page.locator('.image-viewer');
    const hotZoneClose = hotZoneViewer.locator('.image-viewer-close');
    await expect(hotZoneViewer).toBeVisible();
    for (let i = 0; i < 8; i += 1) await hotZoneViewer.locator('[data-image-zoom-in]').click();
    await expect(hotZoneViewer.locator('.image-viewer-zoom')).toHaveText('300%');
    const hotZone = await hotZoneClose.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const image = document.querySelector('.image-viewer-image').getBoundingClientRect();
      return {
        appRegion: getComputedStyle(document.querySelector('.image-viewer')).webkitAppRegion,
        centerX: rect.x + (rect.width / 2),
        centerY: rect.y + (rect.height / 2),
        radius: Math.min(rect.width, rect.height) / 2,
        image: { left: image.left, top: image.top, right: image.right, bottom: image.bottom }
      };
    });
    expect(hotZone.appRegion).toBe('no-drag');
    expect(hotZone.image.left).toBeLessThan(hotZone.centerX);
    expect(hotZone.image.top).toBeLessThan(hotZone.centerY);
    expect(hotZone.image.right).toBeGreaterThan(hotZone.centerX);
    expect(hotZone.image.bottom).toBeGreaterThan(hotZone.centerY);
    const sampleRadius = hotZone.radius - 4;
    const diagonal = sampleRadius / Math.sqrt(2);
    const hotZoneOffsets = [
      [0, 0],
      [sampleRadius, 0], [-sampleRadius, 0], [0, sampleRadius], [0, -sampleRadius],
      [diagonal, diagonal], [diagonal, -diagonal], [-diagonal, diagonal], [-diagonal, -diagonal]
    ];
    for (const [offsetX, offsetY] of hotZoneOffsets) {
      await page.mouse.move(hotZone.centerX - hotZone.radius - 12, hotZone.centerY + hotZone.radius + 12);
      await page.mouse.move(hotZone.centerX + offsetX, hotZone.centerY + offsetY, { steps: 4 });
      expect(await page.evaluate(({ x, y }) => {
        return Boolean(document.elementFromPoint(x, y)?.closest('.image-viewer-close'));
      }, { x: hotZone.centerX + offsetX, y: hotZone.centerY + offsetY })).toBe(true);
      await expect.poll(() => hotZoneClose.evaluate((node) => node.matches(':hover')), { timeout: 500 }).toBe(true);
    }
    for (let step = 0; step <= 12; step += 1) {
      const y = hotZone.centerY + sampleRadius - ((sampleRadius * 2 * step) / 12);
      await page.mouse.move(hotZone.centerX, y, { steps: 2 });
      await expect.poll(() => hotZoneClose.evaluate((node) => node.matches(':hover')), { timeout: 500 }).toBe(true);
      expect(await page.evaluate(({ x, y: pointY }) => {
        const target = document.elementFromPoint(x, pointY);
        return {
          close: Boolean(target?.closest('.image-viewer-close')),
          cursor: getComputedStyle(target).cursor
        };
      }, { x: hotZone.centerX, y })).toEqual({ close: true, cursor: 'pointer' });
    }
    const edgeX = hotZone.centerX + sampleRadius;
    const edgeY = hotZone.centerY;
    await page.mouse.move(edgeX, edgeY);
    await page.mouse.down();
    await expect(page.locator('.image-viewer')).toHaveCount(0);
    await page.mouse.up();
    for (const verticalRatio of [-0.72, 0, 0.72]) {
      await targetFrame.press('Space');
      const reopenedViewer = page.locator('.image-viewer');
      const reopenedClose = reopenedViewer.locator('.image-viewer-close');
      await expect(reopenedViewer).toBeVisible();
      const point = await reopenedClose.evaluate((node, ratio) => {
        const rect = node.getBoundingClientRect();
        return {
          x: rect.x + (rect.width / 2),
          y: rect.y + (rect.height / 2) + ((rect.height / 2 - 4) * ratio),
          entryY: rect.bottom + 12
        };
      }, verticalRatio);
      await page.mouse.move(point.x, point.entryY);
      await page.mouse.move(point.x, point.y, { steps: 6 });
      await expect.poll(() => reopenedClose.evaluate((node) => node.matches(':hover')), { timeout: 500 }).toBe(true);
      await page.mouse.down();
      await expect(reopenedViewer).toHaveCount(0);
      await page.mouse.up();
    }

    const assertNaturalLayout = async () => {
      const layout = await frames.evaluateAll((nodes) => nodes.map((frame) => {
        const image = frame.querySelector('img');
        const frameRect = frame.getBoundingClientRect();
        const imageRect = image.getBoundingClientRect();
        return {
          inlineAspectRatio: frame.style.aspectRatio,
          frameWidth: frameRect.width,
          frameHeight: frameRect.height,
          imageWidth: imageRect.width,
          imageHeight: imageRect.height,
          naturalWidth: image.naturalWidth,
          naturalHeight: image.naturalHeight,
          overflowY: imageRect.bottom - frameRect.bottom
        };
      }));
      expect(layout[0].inlineAspectRatio).toBe('');
      expect(layout[0].naturalWidth).toBe(240);
      expect(layout[0].naturalHeight).toBe(960);
      expect(layout[0].frameHeight / layout[0].frameWidth).toBeGreaterThan(3.9);
      expect(Math.abs(layout[0].frameHeight - layout[0].imageHeight)).toBeLessThan(1);
      expect(Math.abs(layout[0].overflowY)).toBeLessThan(1);
      expect(layout[1].inlineAspectRatio).toBe('');
      expect(layout[1].naturalWidth).toBe(800);
      expect(layout[1].naturalHeight).toBe(200);
      expect(layout[1].frameHeight / layout[1].frameWidth).toBeLessThan(0.3);
      expect(Math.abs(layout[1].frameHeight - layout[1].imageHeight)).toBeLessThan(1);
      expect(Math.abs(layout[1].overflowY)).toBeLessThan(1);
    };

    await assertNaturalLayout();
    await assertNaturalLayout();
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('renders only the active theme image and suppresses adjacent visual duplicates with different URLs', async () => {
  test.setTimeout(60000);
  const requests = [];
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><defs><linearGradient id="g"><stop stop-color="#ff5c00"/><stop offset="1" stop-color="#5020ff"/></linearGradient></defs><rect width="640" height="360" fill="url(#g)"/><circle cx="180" cy="180" r="90" fill="#fff"/><path d="M320 110h230v140H320z" fill="#111"/></svg>';
  const server = require('node:http').createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end(req.url === '/same-b.svg' ? svg.replace('<svg ', '<svg data-variant="b" ') : svg);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-image-dedup-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: '图片去重', title: 'Image Dedup', xmlUrl: `${root}/feed.xml`, type: 'articles', manualType: true });
  store.upsertEntries(feed.id, [{
    id: 'image-dedup-entry',
    title: 'Theme and visual duplicate images',
    type: 'articles',
    sourceTitle: 'Image Dedup',
    link: `${root}/article`,
    publishedAt: '2026-08-11T08:00:00.000Z',
    text: '正文分隔，用于验证正文图片去重时仍然保持文章视图分类。'.repeat(8),
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [
      { t: 'img', src: `${root}/badge-dark.svg`, theme: 'dark' },
      { t: 'img', src: `${root}/badge-light.svg`, theme: 'light' },
      { t: 'p', zh: '正文分隔，用于验证正文图片去重时仍然保持文章视图分类。'.repeat(8) },
      { t: 'img', src: `${root}/same-a.svg` },
      { t: 'img', src: `${root}/same-b.svg` }
    ]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('.feed-item', { hasText: 'Image Dedup' }).click();
    await page.locator('.art-item', { hasText: 'Theme and visual duplicate images' }).click();
    await expect(page.locator('#contentBody')).toContainText('正文分隔');
    await expect(page.locator('.article-image-frame.is-loaded')).toHaveCount(2, { timeout: 10000 });
    await expect(page.locator('.article-image[data-src$="/badge-dark.svg"]')).toHaveCount(0);
    await expect(page.locator('.article-image[data-src$="/badge-light.svg"]')).toHaveCount(1);
    await page.locator('.article-image[data-src$="/same-b.svg"]').scrollIntoViewIfNeeded();
    await expect(page.locator('.article-image[data-src$="/same-a.svg"], .article-image[data-src$="/same-b.svg"]')).toHaveCount(1, { timeout: 10000 });
    expect(requests.some((url) => url === '/badge-dark.svg')).toBe(false);
  } finally {
    await app.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('low usage raises focused image capacity and preempts background thumbnails', async () => {
  test.setTimeout(30000);
  let coverStarts = 0;
  let coverCloses = 0;
  const coverUserAgents = [];
  let foregroundStartedAt = 0;
  const foregroundStarts = [];
  let foregroundActive = 0;
  let maxForegroundActive = 0;
  const server = require('node:http').createServer((req, res) => {
    if (req.url.startsWith('/cover-')) {
      coverStarts += 1;
      coverUserAgents.push(String(req.headers['user-agent'] || ''));
      if (!coverUserAgents.at(-1).includes('Electron/')) {
        res.statusCode = 403;
        res.end('browser user agent required');
        return;
      }
      let completed = false;
      res.on('close', () => {
        if (!completed) coverCloses += 1;
      });
      setTimeout(() => {
        if (res.destroyed) return;
        completed = true;
        res.setHeader('content-type', 'image/svg+xml');
        res.end('<svg xmlns="http://www.w3.org/2000/svg" width="144" height="112"><rect width="144" height="112" fill="#888"/></svg>');
      }, 15000);
      return;
    }
    if (req.url.startsWith('/foreground-')) {
      const index = Number(req.url.match(/foreground-(\d+)/)?.[1]);
      const colors = ['#ff5c00', '#005cff', '#00aa44', '#aa00ff', '#ffd000', '#00caca', '#222222'];
      foregroundStarts.push(index);
      if (index === 0) foregroundStartedAt = Date.now();
      foregroundActive += 1;
      maxForegroundActive = Math.max(maxForegroundActive, foregroundActive);
      setTimeout(() => {
        foregroundActive -= 1;
        if (res.destroyed) return;
        res.setHeader('content-type', 'image/svg+xml');
        res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="${colors[index]}"/></svg>`);
      }, 1200);
      return;
    }
    res.setHeader('content-type', 'application/rss+xml');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>Priority</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-image-priority-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { performanceMode: 'low' } });
  const feed = store.upsertFeed({ category: '性能测试', title: 'Priority Queue', xmlUrl: `${root}/rss.xml`, type: 'articles' });
  store.upsertEntries(feed.id, [
    ...Array.from({ length: 4 }, (_, index) => ({
      id: `cover-entry-${index}`,
      title: `Background cover ${index}`,
      link: `${root}/article-${index}`,
      imageUrl: `${root}/cover-${index}.svg`,
      images: [`${root}/cover-${index}.svg`],
      publishedAt: `2026-08-11T08:3${9 - index}:00.000Z`,
      fullTextStatus: 'full',
      fullTextVersion: ARTICLE_EXTRACT_VERSION,
      body: [{ t: 'p', zh: `Background article ${index} with enough cached content to avoid full text refresh.` }]
    })),
    {
      id: 'foreground-entry',
      title: 'Selected foreground article',
      link: `${root}/foreground-article`,
      publishedAt: '2026-08-11T08:30:00.000Z',
      fullTextStatus: 'full',
      fullTextVersion: ARTICLE_EXTRACT_VERSION,
      body: [
        { t: 'p', zh: 'The selected article image must preempt thumbnails that started earlier.' },
        ...Array.from({ length: 7 }, (_, index) => ({ t: 'img', src: `${root}/foreground-${index}.svg` }))
      ]
    }
  ]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('.art-item')).toHaveCount(5, { timeout: 10000 });
    await expect(page.locator('.art-thumb')).toHaveCount(4);
    await expect.poll(() => coverStarts, { timeout: 5000 }).toBe(4);
    expect(coverUserAgents.every((userAgent) => /^Mozilla\/5\.0.*Electron\//.test(userAgent))).toBeTruthy();
    const coverStartsBeforeSelection = coverStarts;
    const selectedAt = Date.now();
    await page.locator('.art-item', { hasText: 'Selected foreground article' }).click();
    await expect(page.locator('.article-image-frame')).toHaveCount(7);
    await expect(page.locator('.article-image').nth(2)).toHaveAttribute('data-priority', 'foreground');
    await expect(page.locator('.article-image').nth(2)).toHaveAttribute('loading', 'lazy');
    for (let index = 0; index < 7; index += 1) {
      await page.locator('.article-image-frame').nth(index).scrollIntoViewIfNeeded();
    }
    await expect.poll(() => page.locator('.article-image').evaluateAll((images) => images.map((image) => image.loading))).toEqual(Array(7).fill('eager'));
    await expect(page.locator('.article-image-frame').first()).toHaveClass(/is-loaded/, { timeout: 6000 });
    await expect.poll(() => foregroundStartedAt, { timeout: 3000 }).toBeGreaterThanOrEqual(selectedAt);
    expect(foregroundStartedAt - selectedAt).toBeLessThan(1000);
    await expect.poll(() => foregroundStarts.slice(0, 3), { timeout: 3000 }).toEqual([0, 1, 2]);
    const expectedForegroundLimit = 3;
    await expect.poll(() => maxForegroundActive, { timeout: 3000 }).toBe(expectedForegroundLimit);
    expect(maxForegroundActive).toBeLessThanOrEqual(expectedForegroundLimit);
    expect(coverCloses).toBe(0);
    expect(coverStarts).toBe(coverStartsBeforeSelection);
    await expect.poll(() => page.locator('.article-image-frame.is-loaded').count(), { timeout: 8000 }).toBe(7);
    expect(foregroundStarts).toContain(2);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps decoded list covers when article detail rerenders the list', async () => {
  test.setTimeout(30000);
  const requestCounts = new Map();
  const server = require('node:http').createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    requestCounts.set(pathname, (requestCounts.get(pathname) || 0) + 1);
    res.writeHead(200, {
      'content-type': RASTER_IMAGE_FIXTURES.png.contentType,
      'content-length': String(RASTER_IMAGE_FIXTURES.png.body.length),
      'cache-control': 'no-store'
    });
    res.end(RASTER_IMAGE_FIXTURES.png.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-cover-return-cache-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '封面缓存',
    title: 'Cover Return Cache',
    xmlUrl: `${root}/rss.xml`,
    type: 'articles'
  });
  store.upsertEntries(feed.id, Array.from({ length: 16 }, (_, index) => ({
    id: `cover-return-${index}`,
    title: `Cover return article ${index}`,
    link: `${root}/article/${index}`,
    imageUrl: `${root}/cover-${index}.png`,
    images: [`${root}/cover-${index}.png`],
    publishedAt: new Date(Date.UTC(2026, 7, 26, 8, 0, 0) - index * 60000).toISOString(),
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: `Cached article ${index}`,
    body: [{ t: 'p', zh: `Cached article ${index}` }]
  })));

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expectVisibleProtocolImagesDecoded(page, '#listBody .art-thumb', '.art-item', 'entryId', 'src');
    const visibleSources = await page.locator('#listBody .art-thumb').evaluateAll((images) => images
      .filter((image) => image.complete && image.naturalWidth > 0)
      .map((image) => new URL(image.dataset.src).pathname));
    expect(visibleSources.length).toBeGreaterThan(1);
    const countsBefore = new Map(visibleSources.map((source) => [source, requestCounts.get(source) || 0]));

    await page.locator('.art-item[data-entry-id="cover-return-0"]').click();
    for (const actionId of [
      'btnTranslate', 'btnOriginal', 'btnRefreshArticle', 'btnOpenExternal',
      'btnStar', 'btnReadMode', 'btnShare', 'btnMore'
    ]) {
      await expect(page.locator(`#${actionId}`)).toBeVisible();
    }
    const readerGeometry = await page.evaluate(() => {
      const content = document.querySelector('#contentBody').getBoundingClientRect();
      const article = document.querySelector('.cb-wrap').getBoundingClientRect();
      return {
        content: { left: content.left, right: content.right },
        article: { left: article.left, right: article.right, width: article.width },
        centerOffset: Math.abs(((article.left + article.right) / 2) - ((content.left + content.right) / 2))
      };
    });
    expect(readerGeometry.article.left).toBeGreaterThanOrEqual(readerGeometry.content.left);
    expect(readerGeometry.article.right).toBeLessThanOrEqual(readerGeometry.content.right);
    expect(readerGeometry.article.width).toBeLessThanOrEqual(680);
    expect(readerGeometry.centerOffset).toBeLessThan(24);
    const rebuiltAt = Date.now();
    await page.evaluate(() => renderList());
    await expectVisibleProtocolImagesDecoded(page, '#listBody .art-thumb', '.art-item', 'entryId', 'src');
    expect(Date.now() - rebuiltAt).toBeLessThan(500);
    for (const [source, count] of countsBefore) expect(requestCounts.get(source) || 0).toBe(count);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('releases stale foreground image slots when switching articles', async () => {
  test.setTimeout(30000);
  let staleStarts = 0;
  let staleCloses = 0;
  let currentStartedAt = 0;
  const server = require('node:http').createServer((req, res) => {
    if (req.url.startsWith('/stale-')) {
      staleStarts += 1;
      res.on('close', () => { staleCloses += 1; });
      return;
    }
    if (req.url === '/current.png') {
      currentStartedAt = Date.now();
      res.setHeader('content-type', RASTER_IMAGE_FIXTURES.png.contentType);
      res.end(RASTER_IMAGE_FIXTURES.png.body);
      return;
    }
    res.setHeader('content-type', 'application/rss+xml');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>Switch</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-image-switch-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: '性能测试', title: 'Switch Queue', xmlUrl: `${root}/rss.xml`, type: 'articles' });
  store.upsertEntries(feed.id, [
    {
      id: 'stale-image-entry',
      title: 'Stale image article',
      link: `${root}/stale-article`,
      publishedAt: '2026-08-11T09:00:00.000Z',
      fullTextStatus: 'full',
      fullTextVersion: ARTICLE_EXTRACT_VERSION,
      body: Array.from({ length: 7 }, (_, index) => ({ t: 'img', src: `${root}/stale-${index}.svg` }))
    },
    {
      id: 'current-image-entry',
      title: 'Current image article',
      link: `${root}/current-article`,
      publishedAt: '2026-08-11T08:59:00.000Z',
      fullTextStatus: 'full',
      fullTextVersion: ARTICLE_EXTRACT_VERSION,
      body: [{ t: 'img', src: `${root}/current.png` }]
    }
  ]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('.art-item', { hasText: 'Stale image article' }).click();
    await expect(page.locator('.article-image-frame')).toHaveCount(7);
    for (let index = 0; index < 7; index += 1) {
      await page.locator('.article-image-frame').nth(index).scrollIntoViewIfNeeded();
    }
    await expect.poll(() => staleStarts, { timeout: 3000 }).toBeGreaterThanOrEqual(2);
    const selectedAt = Date.now();
    await page.locator('.art-item', { hasText: 'Current image article' }).click();
    await expect(page.locator('.article-image-frame')).toHaveCount(1);
    await expect(page.locator('.article-image-frame')).toHaveClass(/is-loaded/, { timeout: 5000 });
    expect(currentStartedAt - selectedAt).toBeLessThan(1000);
    await expect.poll(() => staleCloses, { timeout: 3000 }).toBeGreaterThanOrEqual(1);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('releases a pending thumbnail lane before reusing its virtual article row', async () => {
  test.setTimeout(30000);
  let pendingStarts = 0;
  const readyStarts = [];
  const server = require('node:http').createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/pending-first.png') {
      pendingStarts += 1;
      return;
    }
    if (pathname.startsWith('/ready-')) {
      readyStarts.push(pathname);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(RASTER_IMAGE_FIXTURES.png.body);
      return;
    }
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>Virtual lane</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-virtual-image-lane-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { performanceMode: 'low' } });
  const feed = store.upsertFeed({
    category: '性能测试',
    title: 'Virtual image lane',
    xmlUrl: `${root}/rss.xml`,
    type: 'articles'
  });
  store.upsertEntries(feed.id, Array.from({ length: 160 }, (_, index) => ({
    id: `virtual-lane-${index}`,
    title: `Virtual lane article ${index}`,
    link: `${root}/article-${index}`,
    imageUrl: index < 8 ? '' : (index === 8 ? `${root}/pending-first.png` : `${root}/ready-${index}.png`),
    publishedAt: new Date(Date.UTC(2026, 7, 24, 12) - index * 60000).toISOString(),
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: `Virtual lane body ${index}` }]
  })));

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    // Put exactly the first thumbnail in the viewport, independent of the
    // native menu/title bar height on Linux and Windows.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 840));
    await expect(page.locator('.list-virtual-window')).toBeVisible();
    await expect.poll(() => pendingStarts, { timeout: 5000 }).toBe(1);
    expect(readyStarts).toHaveLength(0);
    await page.locator('.art-item[data-entry-id="virtual-lane-8"]').evaluate((row) => {
      row.dataset.testPoolSlot = 'pending';
      const image = row.querySelector('.art-thumb');
      window.__tidingsVirtualLaneSrcClears = 0;
      const removeAttribute = image.removeAttribute.bind(image);
      image.removeAttribute = (name) => {
        if (name === 'src') window.__tidingsVirtualLaneSrcClears += 1;
        return removeAttribute(name);
      };
    });

    const reboundAt = Date.now();
    await page.locator('#listBody').evaluate(async (body) => {
      body.scrollTop = 120 * 92;
      body.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });

    await expect.poll(() => page.evaluate(() => {
      const row = document.querySelector('[data-test-pool-slot="pending"]');
      const image = row?.querySelector('.art-thumb');
      const index = row?.dataset.entryId?.match(/^virtual-lane-(\d+)$/)?.[1] || '';
      if (!index || index === '8' || !image) return false;
      const source = image.dataset.src || '';
      const current = image.getAttribute('src') || '';
      return source.endsWith(`/ready-${index}.png`)
        && current.startsWith('blob:')
        && image.dataset.proxyLoadedSource === source
        && image.complete
        && image.naturalWidth > 0;
    }), { timeout: 5000 }).toBe(true);
    expect(Date.now() - reboundAt).toBeLessThan(2000);
    expect(readyStarts.length).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.__tidingsVirtualLaneSrcClears)).toBeGreaterThanOrEqual(1);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('streams real list and media thumbnails without stale requests or unbounded DOM', async () => {
  test.setTimeout(60000);
  const requestCounts = new Map();
  const canceledRequests = [];
  const slowTimers = new Set();
  const busyTimers = new Set();
  const server = require('node:http').createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const extension = pathname.split('.').pop();
    const fixture = RASTER_IMAGE_FIXTURES[extension];
    if (!fixture) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('missing fixture');
      return;
    }
    const count = (requestCounts.get(pathname) || 0) + 1;
    requestCounts.set(pathname, count);
    let completed = false;
    res.on('close', () => {
      if (!completed) canceledRequests.push(pathname);
    });
    const respond = () => {
      completed = true;
      if (res.destroyed) return;
      res.writeHead(200, {
        'content-type': fixture.contentType,
        'content-length': String(fixture.body.length),
        'cache-control': 'no-store'
      });
      res.end(fixture.body);
    };
    if (pathname.startsWith('/busy/') && count <= 2) {
      completed = true;
      res.writeHead(503, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end('temporarily busy');
      return;
    }
    if (pathname.startsWith('/busy-late/')) {
      const timer = setTimeout(() => {
        busyTimers.delete(timer);
        respond();
      }, 900);
      busyTimers.add(timer);
      return;
    }
    if (pathname.startsWith('/slow/') && count === 1) {
      const timer = setTimeout(() => {
        slowTimers.delete(timer);
        respond();
      }, 5000);
      slowTimers.add(timer);
      return;
    }
    respond();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-raster-thumbnails-'));
  const store = new JsonStore(dataDir);
  store.load();
  const remoteAccountId = 'sync:freshrss:raster-visible-scope';
  store.upsertSyncAccount({
    id: remoteAccountId,
    provider: 'freshrss',
    displayName: 'Raster Remote',
    serverUrl: 'https://rss.example.com/',
    username: 'raster',
    enabled: true,
    status: 'ok',
    credentials: { auth: 'fixture-auth' }
  });
  const articleFeed = store.upsertFeed({
    category: 'Raster thumbnails',
    title: 'Raster Articles',
    xmlUrl: `${root}/articles.xml`,
    type: 'articles'
  });
  const accountArticleFeed = store.upsertFeed({
    category: 'Raster thumbnails',
    title: 'Raster Account Articles',
    xmlUrl: `${root}/account-articles.xml`,
    type: 'articles',
    accountId: remoteAccountId,
    provider: 'freshrss',
    remoteId: 'feed/raster-account-articles'
  });
  const pictureFeed = store.upsertFeed({
    category: 'Raster thumbnails',
    title: 'Raster Pictures',
    xmlUrl: `${root}/pictures.xml`,
    type: 'pictures'
  });
  const videoFeed = store.upsertFeed({
    category: 'Raster thumbnails',
    title: 'Raster Videos',
    xmlUrl: `${root}/videos.xml`,
    type: 'videos'
  });
  const interleavedPictureFeeds = Array.from({ length: 20 }, (_, index) => store.upsertFeed({
    category: 'Raster thumbnails',
    title: `Interleaved Pictures ${index}`,
    xmlUrl: `${root}/pictures-${index}.xml`,
    type: 'pictures'
  }));
  const publishedBase = Date.UTC(2026, 7, 23, 12);
  store.withSaveBatchSync(() => {
    interleavedPictureFeeds.forEach((feed, index) => {
      store.upsertEntries(feed.id, [{
        id: `raster-interleaved-picture-${index}`,
        title: `Raster Interleaved Picture ${index}`,
        type: 'pictures',
        sourceTitle: feed.title,
        publishedAt: new Date(publishedBase - index * 60000 - 30000).toISOString(),
        link: `${root}/picture-interleaved/${index}`,
        imageUrl: `${root}/fast/interleaved-picture-${index}.jpg`,
        body: []
      }]);
    });
    store.upsertEntries(accountArticleFeed.id, [{
      id: 'raster-account-article-0',
      title: 'Raster Account Article 0',
      type: 'articles',
      sourceTitle: 'Raster Account Articles',
      publishedAt: new Date(publishedBase + 60000).toISOString(),
      link: `${root}/account-article/0`,
      text: 'Raster account article body 0',
      body: [{ t: 'p', zh: 'Raster account article body 0' }],
      fullTextStatus: 'full',
      fullTextVersion: ARTICLE_EXTRACT_VERSION,
      accountId: remoteAccountId,
      provider: 'freshrss',
      remoteId: 'item/raster-account-article-0'
    }]);
    store.upsertEntries(articleFeed.id, Array.from({ length: 240 }, (_, index) => ({
      id: `raster-article-${index}`,
      title: `Raster Article ${index}`,
      type: 'articles',
      sourceTitle: 'Raster Articles',
      publishedAt: new Date(publishedBase - index * 60000).toISOString(),
      link: `${root}/article/${index}`,
      imageUrl: `${root}/${index === 0 ? 'slow' : 'fast'}/article-${index}.png`,
      text: `Raster article body ${index}`,
      body: [{ t: 'p', zh: `Raster article body ${index}` }],
      fullTextStatus: 'full',
      fullTextVersion: ARTICLE_EXTRACT_VERSION
    })));
    store.upsertEntries(pictureFeed.id, Array.from({ length: 240 }, (_, index) => ({
      id: `raster-picture-${index}`,
      title: `Raster Picture ${index}`,
      type: 'pictures',
      sourceTitle: 'Raster Pictures',
      publishedAt: new Date(publishedBase - index * 60000).toISOString(),
      link: `${root}/picture/${index}`,
      imageUrl: `${root}/${index === 0 ? 'slow' : (index === 1 ? 'busy' : (index === 2 ? 'busy-late' : 'fast'))}/picture-${index}.jpg`,
      body: []
    })));
    store.upsertEntries(videoFeed.id, Array.from({ length: 240 }, (_, index) => ({
      id: `raster-video-${index}`,
      title: `Raster Video ${index}`,
      type: 'videos',
      sourceTitle: 'Raster Videos',
      publishedAt: new Date(publishedBase - index * 60000).toISOString(),
      link: `${root}/video/${index}`,
      videoUrl: `${root}/video/${index}.mp4`,
      imageUrl: `${root}/fast/video-${index}.webp`,
      body: []
    })));
  });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await app.evaluate(({ ipcMain }) => {
      global.__tidingsVisibleFeedScopes = [];
      ipcMain.on('tidings:visibleFeeds', (_event, feedIds) => {
        global.__tidingsVisibleFeedScopes.push(Array.isArray(feedIds) ? [...feedIds] : []);
      });
    });
    const globalArticleScope = [accountArticleFeed.id, articleFeed.id];
    await expect(page.locator('#listBody')).toHaveClass(/is-virtual/);
    await expect.poll(() => [...requestCounts.keys()].filter((url) => url.startsWith('/slow/article-')).length, { timeout: 5000 }).toBeGreaterThan(0);
    expect(await page.evaluate(() => typeof window.tidings.fetchThumbnail)).toBe('undefined');
    await expect.poll(() => app.evaluate(() => global.__tidingsVisibleFeedScopes.at(-1) || [])).toEqual(globalArticleScope);

    await page.locator(`.feed-account[data-account-id="${remoteAccountId}"] .feed-account-select`).click();
    await expect(page.locator('#listBody .art-item')).toHaveCount(1);
    await expect.poll(() => app.evaluate(() => global.__tidingsVisibleFeedScopes.at(-1) || [])).toEqual([accountArticleFeed.id]);

    await page.locator('#feedsTitle').click();
    await expect(page.locator('#listBody')).toHaveClass(/is-virtual/);
    await expect.poll(() => app.evaluate(() => global.__tidingsVisibleFeedScopes.at(-1) || [])).toEqual(globalArticleScope);

    await page.locator('[data-view-key="pictures"]').click();
    await expect(page.locator('#contentBody')).toHaveClass(/is-media-virtual/);
    await expect(page.locator('.pic-card')).toHaveCount(60);
    await expect.poll(() => app.evaluate(() => (global.__tidingsVisibleFeedScopes.at(-1) || []).length)).toBeGreaterThan(1);
    await expect.poll(() => app.evaluate(() => (global.__tidingsVisibleFeedScopes.at(-1) || []).length)).toBeLessThan(60);
    const visiblePictureScope = await app.evaluate(() => global.__tidingsVisibleFeedScopes.at(-1) || []);
    const visiblePictureLimit = await page.locator('#contentBody').evaluate((body) => {
      const windowNode = body.querySelector('.media-virtual-window');
      const style = getComputedStyle(windowNode);
      const columns = Number(style.getPropertyValue('--media-columns')) || 1;
      const rowHeight = Number.parseFloat(style.getPropertyValue('--media-row-height')) || 1;
      return (Math.ceil(body.clientHeight / rowHeight) + 4) * columns;
    });
    expect(visiblePictureScope.length).toBeLessThanOrEqual(visiblePictureLimit);
    expect(visiblePictureScope.every((feedId) => (
      feedId === pictureFeed.id || interleavedPictureFeeds.some((feed) => feed.id === feedId)
    ))).toBe(true);
    await expect.poll(() => [...requestCounts.keys()].filter((url) => url.startsWith('/slow/picture-')).length, { timeout: 5000 }).toBeGreaterThan(0);
    await expect.poll(() => requestCounts.get('/busy/picture-1.jpg') || 0).toBe(3);
    await expect.poll(() => requestCounts.get('/busy-late/picture-2.jpg') || 0).toBe(1);
    await page.locator('[data-view-key="videos"]').click();
    await expect(page.locator('.video-card')).toHaveCount(60);
    await expect.poll(() => app.evaluate(() => global.__tidingsVisibleFeedScopes.at(-1) || ['sentinel'])).toEqual([videoFeed.id]);
    await page.waitForTimeout(1200);
    expect(requestCounts.get('/busy-late/picture-2.jpg') || 0).toBe(1);

    await expect(page.locator('#contentBody')).toHaveClass(/is-media-virtual/);
    await expect(page.locator('.video-card')).toHaveCount(60);
    await expectVisibleProtocolImagesDecoded(page, '.video-card img', '.video-card', 'videoId', 'proxySrc');
    await page.locator('#contentBody').evaluate(async (body) => {
      body.scrollTop = Math.floor((body.scrollHeight - body.clientHeight) * 0.7);
      body.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await expectVisibleProtocolImagesDecoded(page, '.video-card img', '.video-card', 'videoId', 'proxySrc');
    await expect(page.locator('.video-card')).toHaveCount(60);
    await page.waitForTimeout(650);
    expect(requestCounts.get('/busy/picture-1.jpg')).toBe(3);

    await expect.poll(() => canceledRequests.some((url) => url.startsWith('/slow/article-')), { timeout: 5000 }).toBe(true);
    await expect.poll(() => canceledRequests.some((url) => url.startsWith('/slow/picture-')), { timeout: 5000 }).toBe(true);

    await page.locator('[data-view-key="articles"]').click();
    await expectVisibleProtocolImagesDecoded(page, '#listBody .art-thumb', '.art-item', 'entryId', 'src');
    await expect.poll(() => app.evaluate(() => global.__tidingsVisibleFeedScopes.at(-1) || [])).toEqual(globalArticleScope);
    const articleDomLimit = await page.locator('#listBody').evaluate((body) => Math.ceil(body.clientHeight / 92) + 16);
    expect(await page.locator('#listBody .art-item[data-entry-id]').count()).toBeLessThanOrEqual(articleDomLimit);
    await page.locator('#listBody').evaluate(async (body) => {
      body.scrollTop = Math.floor((body.scrollHeight - body.clientHeight) * 0.7);
      body.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await expectVisibleProtocolImagesDecoded(page, '#listBody .art-thumb', '.art-item', 'entryId', 'src');
    await expect.poll(() => app.evaluate(() => global.__tidingsVisibleFeedScopes.at(-1) || [])).toEqual([articleFeed.id]);
    expect(await page.locator('#listBody .art-item[data-entry-id]').count()).toBeLessThanOrEqual(articleDomLimit);

    await page.locator('[data-view-key="pictures"]').click();
    await expectVisibleProtocolImagesDecoded(page, '.pic-card img', '.pic-card', 'pictureId', 'proxySrc');
    await expect.poll(() => app.evaluate(() => (global.__tidingsVisibleFeedScopes.at(-1) || []).length)).toBeGreaterThan(1);
    await expect.poll(() => app.evaluate(() => (global.__tidingsVisibleFeedScopes.at(-1) || []).length)).toBeLessThan(60);
    await expect.poll(() => requestCounts.get('/busy/picture-1.jpg') || 0, { timeout: 5000 }).toBe(3);
    await page.locator('#contentBody').evaluate(async (body) => {
      body.scrollTop = Math.floor((body.scrollHeight - body.clientHeight) * 0.7);
      body.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await expectVisibleProtocolImagesDecoded(page, '.pic-card img', '.pic-card', 'pictureId', 'proxySrc');
    await expect(page.locator('.pic-card')).toHaveCount(60);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const timer of busyTimers) clearTimeout(timer);
    for (const timer of slowTimers) clearTimeout(timer);
    await app.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('launches Tidings and renders core reader surfaces', async () => {
  test.setTimeout(60000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-'));
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  const page = await app.firstWindow();
  await expect(page).toHaveTitle(process.platform === 'win32' ? 'TidingsPro' : 'Tidings');
  await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('#app')).not.toHaveAttribute('inert', '');
  await expect(page.locator('#viewTabs')).toBeVisible();
  await expect(page.locator('#feedsBody')).toBeVisible();
  await expect(page.locator('#contentBody')).toBeVisible();
  await expect(page.locator('.mascot')).toHaveCount(0);
  await expect(page.locator('#btnUnread')).toHaveAttribute('aria-label', '只看未读');
  await expectFastTooltip(page, '#btnUnread');
  await expectFastTooltip(page, '#btnMarkAllRead');
  const tabColor = (label) => page.locator(`[aria-label="${label}"]`).evaluate((node) => getComputedStyle(node).color);
  await expect.poll(() => tabColor('视频')).not.toBe('rgb(255, 59, 48)');
  await expectFastTooltip(page, '[aria-label="视频"]');
  await page.locator('[aria-label="视频"]').click();
  await expect.poll(() => tabColor('视频')).toBe('rgb(255, 59, 48)');
  await page.locator('[aria-label="社区"]').click();
  await expect.poll(() => tabColor('社区')).toBe('rgb(29, 155, 240)');
  await page.locator('[aria-label="视频"]').click();
  await expect(page.locator('.media-tip-btn')).toHaveAttribute('data-tooltip', /自动收集可直接播放的视频/);
  await expectFastTooltip(page, '.media-tip-btn');
  await page.locator('[aria-label="文章"]').click();
  await page.locator('#btnUnread').click();
  await expect(page.locator('#btnUnread')).toHaveAttribute('aria-label', '显示全部');
  await expect.poll(async () => {
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    return snapshot.settings.general.hideRead;
  }).toBe(true);
  await page.locator('#btnUnread').click();
  await expect(page.locator('#btnUnread')).toHaveAttribute('aria-label', '只看未读');
  await page.locator('#btnSettings').click();
  await expect(page.locator('#settingsModal')).toHaveClass(/open/);
  const navKeys = await page.locator('[data-settings-tab]').evaluateAll((items) => items.map((item) => item.dataset.settingsTab));
  expect(navKeys.indexOf('integrations')).toBeGreaterThanOrEqual(0);
  expect(navKeys.indexOf('export')).toBe(-1);
  expect(navKeys.indexOf('aiProviders')).toBeGreaterThanOrEqual(0);
  expect(navKeys.indexOf('ai')).toBeGreaterThanOrEqual(0);
  expect(navKeys.indexOf('data')).toBeGreaterThanOrEqual(0);
  expect(navKeys.indexOf('aiProviders')).toBeLessThan(navKeys.indexOf('ai'));
  await page.locator('[data-settings-tab="ai"]').click();
  await expect(page.locator('#settingsPane .set-section-title', { hasText: 'AI 功能' })).toBeVisible();
  await expect(page.locator('.ai-provider-guide')).toContainText('先配置 AI 提供商');
  await expect(page.locator('.ai-feature-card', { hasText: 'AI 翻译' }).locator('[data-ai-scene="translate"]')).toBeVisible();
  await page.locator('[data-open-ai-providers]').click();
  await expect(page.locator('#settingsPane .set-section-title', { hasText: 'AI 提供商' })).toBeVisible();
  await expect(page.locator('.ai-provider-card')).toHaveCount(0);
  await expect(page.locator('.ai-provider-empty')).toContainText('尚未配置 AI 提供商');
  await page.locator('#btnAiProviderAdd').click();
  await page.locator('[data-provider-preset="openai-compatible"]').click();
  await expect(page.locator('.provider-form-grid')).toContainText('回复随机性');
  await expect(page.locator('[data-ai-provider-field="name"]')).toHaveValue('');
  await expect(page.locator('[data-ai-provider-field="name"]')).toHaveAttribute('placeholder', /本地别名/);
  await page.locator('[data-ai-provider-field="name"]').fill('Primary Provider');
  await page.locator('#btnAiProviderSave').click();
  await expect(page.locator('.provider-name-text').first()).toContainText('Primary Provider');
  await page.locator('#btnAiProviderAdd').click();
  await expect(page.locator('.provider-catalog-grid')).toBeVisible();
  await expect(page.locator('.provider-catalog-item')).toHaveCount(10);
  await expect(page.locator('.provider-catalog-item', { hasText: 'Anthropic 兼容协议' })).toBeVisible();
  await expect(page.locator('.provider-catalog-item', { hasText: 'LM Studio' }).locator('img')).toBeVisible();
  await expect(page.locator('.provider-catalog-item', { hasText: 'Google Gemini' }).locator('img')).toBeVisible();
  await page.locator('.provider-catalog-item', { hasText: 'DeepSeek' }).count().then(async (count) => {
    if (!count) await page.locator('[data-provider-group="asia"]').click();
  });
  await page.locator('.provider-catalog-item', { hasText: 'DeepSeek' }).click();
  await expect(page.locator('[data-ai-provider-field="name"]')).toHaveValue('');
  await expect(page.locator('[data-ai-provider-field="endpoint"]')).toHaveValue('https://api.deepseek.com');
  await page.locator('[data-ai-provider-field="name"]').fill('Example Test');
  await page.locator('[data-ai-provider-field="model"]').fill('fixture-seed-test');
  await page.locator('[data-ai-provider-field="apiKey"]').fill('test-provider-key');
  await page.locator('#aiProviderOptions').fill('{"thinking":{"type":"disabled"}}');
  await page.locator('#btnAiProviderSave').click();
  await expect(page.locator('[data-ai-provider-field="apiKey"]')).toHaveValue('');
  await expect(page.locator('[data-ai-provider-field="apiKey"]')).toHaveAttribute('placeholder', /•/);
  await expect(page.locator('[data-ai-key-toggle]')).toHaveCount(0);
  expect(await page.locator('body').innerHTML()).not.toContain('test-provider-key');
  const providerCard = page.locator('.ai-provider-card', { hasText: 'Example Test' });
  await expect(providerCard.locator('.provider-icon img')).toBeVisible();
  await expect(providerCard.locator('.provider-list-switch')).toBeVisible();
  await providerCard.locator('.provider-list-switch').click();
  await expect.poll(async () => {
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    return snapshot.settings.ai.providers.find((item) => item.name === 'Example Test')?.enabled;
  }).toBe(false);
  await providerCard.locator('.provider-list-switch').click();
  await expect.poll(async () => {
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    return snapshot.settings.ai.providers.find((item) => item.name === 'Example Test')?.enabled;
  }).toBe(true);
  const providerCountBeforeCopy = await page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => snapshot.settings.ai.providers.length));
  await page.locator('#btnAiProviderCopy').click();
  await expect(page.locator('.ai-provider-card', { hasText: 'Example Test 副本' })).toContainText('草稿');
  await expect(page.locator('[data-ai-provider-field="apiKey"]')).toHaveValue('');
  await page.locator('[data-ai-provider-field="apiKey"]').fill('test-provider-copy-key');
  await page.locator('[data-ai-provider-field="model"]').fill('fixture-copy-test');
  await expect.poll(async () => {
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    return snapshot.settings.ai.providers.length;
  }).toBe(providerCountBeforeCopy);
  await page.locator('#btnAiProviderSave').click();
  await expect.poll(async () => {
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    return snapshot.settings.ai.providers.some((item) => item.name === 'Example Test 副本' && item.model === 'fixture-copy-test');
  }).toBe(true);
  expect(await page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => JSON.stringify(snapshot.settings.ai)))).not.toContain('test-provider-copy-key');
  await page.locator('[data-settings-tab="ai"]').click();
  await page.locator('.ai-feature-card', { hasText: 'AI 翻译' }).locator('[data-ai-scene="translate"]').selectOption({ label: 'Example Test' });
  await expect.poll(async () => {
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    const provider = snapshot.settings.ai.providers.find((item) => item.name === 'Example Test');
    return `${snapshot.settings.ai.providers.length >= 2}|${provider?.provider}|${provider?.endpoint}|${provider?.model}|${provider?.providerOptions?.thinking?.type}|${snapshot.settings.ai.sceneProviders.translate === provider?.id}`;
  }).toBe('true|deepseek|https://api.deepseek.com/|fixture-seed-test|disabled|true');
  await expect.poll(() => fs.readFileSync(path.join(dataDir, 'tidings-data.json'), 'utf8')).not.toContain('test-provider-key');
  await page.locator('[data-settings-tab="data"]').click();
  await expect(page.locator('#settingsPane .set-section-title', { hasText: '数据控制' })).toBeVisible();
  await expect(page.locator('#settingsPane')).toContainText('导出配置备份');
  await expect(page.locator('#btnExportConfig')).toBeVisible();
  await expect(page.locator('#btnImportConfig')).toBeVisible();
  await app.evaluate(({ ipcMain }) => {
    global.__tidingsShowLogsFolderCalls = 0;
    ipcMain.removeHandler('tidings:getRecentLogs');
    ipcMain.handle('tidings:getRecentLogs', async () => ({
      ok: true,
      data: { text: '[2026-08-12T08:00:00.000Z] INFO safe log line', fileCount: 2, retentionDays: 3 }
    }));
    ipcMain.removeHandler('tidings:showLogsInFolder');
    ipcMain.handle('tidings:showLogsInFolder', async () => {
      global.__tidingsShowLogsFolderCalls += 1;
      return { ok: true, data: { opened: true } };
    });
  });
  await expect(page.locator('.export-setting-row', { hasText: '日志文件' })).toContainText('日志仅保留近 3 天');
  await page.locator('#btnToggleLogs').click();
  await expect(page.locator('.data-log-viewer')).toContainText('safe log line');
  await expect(page.locator('.data-log-viewer')).toContainText('近 3 天 · 2 个日志文件');
  await page.locator('#btnShowLogsFolder').click();
  await expect.poll(() => app.evaluate(() => global.__tidingsShowLogsFolderCalls)).toBe(1);
  await page.locator('#btnToggleLogs').click();
  await expect(page.locator('.data-log-viewer')).toHaveCount(0);
  await expect(page.locator('[data-setting="data.cacheLimitMb"]')).toHaveValue('800');
  await page.locator('[data-setting="data.cacheLimitMb"]').fill('650');
  await page.keyboard.press('Tab');
  await expect.poll(async () => {
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    return snapshot.settings.data.cacheLimitMb;
  }).toBe(650);
  await expect(page.locator('[data-setting="data.radarHistoryLimit"]')).toHaveValue('50');
  await page.locator('[data-setting="data.radarHistoryLimit"]').fill('75');
  await page.keyboard.press('Tab');
  await expect.poll(async () => {
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    return snapshot.settings.data.radarHistoryLimit;
  }).toBe(75);
  await page.locator('#btnClearCache').click();
  await expect(page.locator('#toast')).toContainText('已清理');
  await page.locator('[data-settings-tab="integrations"]').click();
  await expect(page.locator('#settingsPane .set-section-title')).toContainText('第三方集成');
  await expect(page.locator('#settingsPane')).toContainText('连接外部知识库，将文章和笔记保存到你指定的位置');
  await expect(page.locator('.integration-card')).toContainText('Obsidian');
  await expect(page.locator('[data-setting="integrations.obsidian.path"]')).toHaveAttribute('placeholder', '~/笔记');
  await expect(page.locator('[data-directory-setting="integrations.obsidian.path"]')).toContainText('选择…');
  await expect(page.locator('[data-setting="integrations.obsidian.enabled"]')).toBeChecked();
  await expect(page.locator('[data-setting="integrations.obsidian.aiDescription"]')).toBeEnabled();
  const integrationLayout = await page.locator('.integration-setting-list .export-setting-row').first().evaluate((row) => {
    const main = row.querySelector('.sr-main').getBoundingClientRect();
    const control = row.querySelector('.export-setting-control').getBoundingClientRect();
    return {
      mainWidth: main.width,
      controlWidth: control.width
    };
  });
  expect(integrationLayout.mainWidth).toBeGreaterThan(180);
  expect(integrationLayout.controlWidth).toBeGreaterThan(300);
  await page.locator('[data-settings-tab="about"]').click();
  await page.locator('[data-settings-tab="general"]').click();
  await page.locator('[data-setting="general.language"]').selectOption('en-US');
  await expect(page.locator('#settingsPane .set-section-title')).toHaveText('General');
  await page.locator('[data-settings-tab="about"]').click();
  await page.locator('[data-settings-tab="general"]').click();
  await page.locator('[data-setting="general.language"]').selectOption('zh-CN');
  await expect(page.locator('#settingsPane .set-section-title')).toHaveText('通用');
  await expect(page.locator('#settingsClose')).toBeVisible();
  await page.locator('#settingsClose').click();
  await expect(page.locator('#settingsModal')).not.toHaveClass(/open/);
  await page.locator('[aria-label="文章"]').click();
  await expect(page.locator('#feedsBody .feed-item')).toHaveCount(0);
  await expect(page.locator('#feedsBody')).not.toContainText('阮一峰的网络日志');
  await expect(page.locator('#feedsBody')).not.toContainText('Hacker News');
  await expect(page.locator('#listBody')).toContainText('从你的订阅开始');
  await expect(page.locator('.list-empty-onboarding')).toContainText('Tidings RSS 精选的 200 个订阅源');
  await expect(page.locator('#btnStarterFeeds')).toHaveText('一键导入精选 200');
  await expect(page.locator('#btnEmptyAddFeed')).toBeVisible();
  await expect(page.locator('#btnEmptyImportOpml')).toBeVisible();
  await expect.poll(async () => {
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    return `${snapshot.feedsRaw.length}|${snapshot.categories.length}`;
  }).toBe('0|0');
  await page.locator('[aria-label="视频"]').click();
  await expect(page.locator('#feedsBody .feed-item')).toHaveCount(0);
  await expect(page.locator('#feedsBody')).not.toContainText('Bilibili 全站热门');
  await page.locator('[aria-label="社区"]').click();
  await expect(page.locator('#feedsBody')).not.toContainText('Twitter @歸藏(guizang.ai)');
  await page.locator('[aria-label="图片"]').click();
  await expect(page.locator('#feedsBody')).not.toContainText('Magnum Photos');
  await app.close();
});

test('clean first launch follows the host locale before the user chooses a language', async () => {
  const cases = [
    { hostLocale: 'en-GB', expectedLocale: 'en-US', title: 'Start with your own feeds', add: 'Add feed' },
    { hostLocale: 'zh-CN', expectedLocale: 'zh-CN', title: '从你的订阅开始', add: '添加订阅' },
    { hostLocale: 'ar-SA', expectedLocale: 'en-US', title: 'Start with your own feeds', add: 'Add feed' }
  ];

  for (const item of cases) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-first-locale-'));
    const app = await electron.launch({
      args: ['.'],
      env: launchEnv(dataDir, { TIDINGS_UI_LOCALE: item.hostLocale })
    });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'false');
      await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe(item.expectedLocale);
      await expect(page.locator('.list-empty-onboarding h2')).toHaveText(item.title);
      await expect(page.locator('#btnAdd')).toHaveAttribute('aria-label', item.add);
    } finally {
      await app.close();
    }
  }
});

test('configures the local daily Radar time and marks a scheduled Radar read when opened', async () => {
  test.setTimeout(60000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-radar-schedule-ui-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    general: { hideRead: true },
    brief: { autoGenerateEnabled: true, dailyTime: '09:00' }
  });
  store.saveBrief({
    id: 'brief:scheduled-ui',
    view: 'articles',
    outputLanguage: '简体中文',
    title: '定时信息雷达',
    markdown: '## 核心动向\n\n- 今日定时雷达。',
    references: [],
    generationTrigger: 'scheduled',
    scheduledForDate: new Date().toISOString().slice(0, 10),
    read: false,
    createdAt: new Date().toISOString()
  });

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="ai"]').click();

    const autoGenerate = page.locator('[data-setting="brief.autoGenerateEnabled"]');
    const dailyTime = page.locator('[data-setting="brief.dailyTime"]');
    await expect(autoGenerate).toBeChecked();
    await expect(autoGenerate).toHaveAttribute('aria-label', '每日自动生成');
    await expect(dailyTime).toHaveValue('09:00');
    await expect(dailyTime).toHaveAttribute('type', 'time');
    await expect(dailyTime).toHaveAttribute('aria-label', '每日生成时间');
    const scheduleTranslations = await page.evaluate(() => window.TIDINGS_I18N.LOCALES.map(({ value }) => ({
      value,
      title: window.TIDINGS_I18N.t(value, 'ai.radarPrefs.autoGenerate.title'),
      time: window.TIDINGS_I18N.t(value, 'ai.radarPrefs.dailyTime.title')
    })));
    expect(scheduleTranslations.every((item) => item.title && item.time && !item.title.startsWith('ai.') && !item.time.startsWith('ai.'))).toBe(true);

    await autoGenerate.locator('..').click();
    await expect(dailyTime).toBeDisabled();
    await expect.poll(async () => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => snapshot.settings.brief.autoGenerateEnabled))).toBe(false);

    await autoGenerate.locator('..').click();
    await expect(dailyTime).toBeEnabled();
    await dailyTime.fill('10:15');
    await page.keyboard.press('Tab');
    await expect.poll(async () => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => snapshot.settings.brief.dailyTime))).toBe('10:15');

    await page.setViewportSize({ width: 820, height: 700 });
    const compactLayout = await dailyTime.evaluate((input) => {
      const control = input.closest('.brief-setting-control').getBoundingClientRect();
      const rect = input.getBoundingClientRect();
      return { left: rect.left, right: rect.right, controlLeft: control.left, controlRight: control.right };
    });
    expect(compactLayout.left).toBeGreaterThanOrEqual(compactLayout.controlLeft - 1);
    expect(compactLayout.right).toBeLessThanOrEqual(compactLayout.controlRight + 1);
    const timeThemeBackgrounds = [];
    for (const theme of ['light', 'dark']) {
      timeThemeBackgrounds.push(await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
        return getComputedStyle(document.querySelector('[data-setting="brief.dailyTime"]')).backgroundColor;
      }, theme));
    }
    expect(timeThemeBackgrounds[0]).not.toBe(timeThemeBackgrounds[1]);
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });

    await page.setViewportSize({ width: 1600, height: 800 });
    await page.locator('#settingsClose').click();
    await page.locator('#btnBriefHistory').click();
    const radarItem = page.locator('.art-item.brief-item', { hasText: '信息雷达' }).first();
    await expect(radarItem).toBeVisible();
    await expect(radarItem.locator('.art-dot')).toHaveCount(1);
    await expect(radarItem).not.toHaveClass(/is-read/);
    await radarItem.click();
    await expect(radarItem.locator('.art-dot')).toHaveCount(0);
    await expect(radarItem).toHaveClass(/is-read/);
    await expect.poll(async () => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => snapshot.briefs.find((brief) => brief.id === 'brief:scheduled-ui')?.read))).toBe(true);
    await expect(page.locator('.list')).toBeHidden();

    await page.locator('[aria-label="社区"]').click();
    await page.locator('[aria-label="文章"]').click();
    await expect(page.locator('.art-item[data-entry-id="brief:scheduled-ui"]')).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test('blocks Chromium private media requests and forged public webviews', async () => {
  let privateRequests = 0;
  let privateWebSocketUpgrades = 0;
  const server = require('node:http').createServer((_req, res) => {
    privateRequests += 1;
    res.setHeader('content-type', 'image/png');
    res.end(Buffer.from('89504e470d0a1a0a', 'hex'));
  });
  server.on('upgrade', (_req, socket) => {
    privateWebSocketUpgrades += 1;
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-renderer-ssrf-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const beforeGuests = await app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .filter((contents) => contents.getType() === 'webview').length);
    await page.evaluate(({ privateImageUrl, privateWebSocketUrl }) => {
      const img = document.createElement('img');
      img.id = 'forged-private-image';
      img.src = privateImageUrl;
      document.body.appendChild(img);
      const webview = document.createElement('webview');
      webview.id = 'forged-public-webview';
      webview.src = 'https://attacker.example/collect?from=renderer';
      document.body.appendChild(webview);
      const socket = new WebSocket(privateWebSocketUrl);
      socket.addEventListener('error', () => {});
    }, {
      privateImageUrl: `http://127.0.0.1:${server.address().port}/metadata.png`,
      privateWebSocketUrl: `ws://127.0.0.1:${server.address().port}/socket`
    });
    await page.waitForTimeout(500);
    expect(privateRequests).toBe(0);
    expect(privateWebSocketUpgrades).toBe(0);
    const afterGuests = await app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .filter((contents) => contents.getType() === 'webview').length);
    expect(afterGuests).toBe(beforeGuests);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('keeps direct video playback on the entry-bound streaming proxy with Range support', async () => {
  const mediaBody = Buffer.alloc(4096, 0);
  const requests = [];
  const server = require('node:http').createServer((req, res) => {
    requests.push({
      url: req.url,
      range: req.headers.range || '',
      userAgent: req.headers['user-agent'] || '',
      referer: req.headers.referer || ''
    });
    if (!String(req.headers['user-agent'] || '').includes('Electron/')) {
      res.statusCode = 403;
      res.end('browser user agent required');
      return;
    }
    const match = String(req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
    const start = match?.[1] ? Number(match[1]) : 0;
    const end = match?.[2] ? Math.min(Number(match[2]), mediaBody.length - 1) : mediaBody.length - 1;
    res.statusCode = match ? 206 : 200;
    res.setHeader('content-type', 'video/mp4');
    res.setHeader('accept-ranges', 'bytes');
    res.setHeader('content-length', String(end - start + 1));
    if (match) res.setHeader('content-range', `bytes ${start}-${end}/${mediaBody.length}`);
    res.end(mediaBody.subarray(start, end + 1));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-media-proxy-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '视频测试',
    title: 'Direct Media Feed',
    xmlUrl: `http://127.0.0.1:${port}/feed.xml`,
    type: 'videos'
  });
  const source = `http://127.0.0.1:${port}/movie.mp4`;
  store.upsertEntries(feed.id, [{
    id: 'direct-media-entry',
    title: 'Direct media entry',
    type: 'videos',
    sourceTitle: 'Direct Media Feed',
    publishedAt: '2026-07-18T00:00:00.000Z',
    link: source,
    videoUrl: source,
    body: []
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('[aria-label="视频"]').click();
    await page.locator('.video-card', { hasText: 'Direct media entry' }).click();
    const video = page.locator('.player-frame video');
    await expect(video).toBeVisible();
    expect(await video.evaluate((node) => node.controls)).toBe(true);
    await expect(video).toHaveAttribute('src', /^tidings-media:\/\/stream\/direct-media-entry\?/);
    await expect.poll(() => requests.filter((item) => item.url === '/movie.mp4').length).toBeGreaterThan(0);
    expect(requests.some((item) => item.url === '/movie.mp4' && /^bytes=\d*-\d*$/.test(item.range))).toBe(true);
    expect(requests.every((item) => item.url !== '/movie.mp4' || item.userAgent.includes('Electron/'))).toBe(true);
    expect(requests.every((item) => item.url !== '/movie.mp4' || item.referer === source)).toBe(true);
    await page.evaluate(({ port }) => {
      const forged = document.createElement('video');
      forged.src = `tidings-media://stream/direct-media-entry?url=${encodeURIComponent(`http://127.0.0.1:${port}/admin.mp4`)}`;
      document.body.appendChild(forged);
      forged.load();
    }, { port });
    await page.waitForTimeout(300);
    expect(requests.some((item) => item.url === '/admin.mp4')).toBe(false);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('opens only the exact stored public original URL in a webview', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-public-original-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '原文测试',
    title: 'Public Original Feed',
    xmlUrl: 'https://feeds.example.com/public.xml',
    type: 'articles'
  });
  const originalUrl = 'https://example.com/article?id=stored-entry';
  store.upsertEntries(feed.id, [{
    id: 'public-original-entry',
    title: 'Public original entry',
    type: 'articles',
    sourceTitle: 'Public Original Feed',
    publishedAt: '2026-07-18T00:00:00.000Z',
    link: originalUrl,
    text: 'Public original body',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: 'Public original body' }]
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentTitle')).toHaveAttribute('title', 'Public original entry');
    await page.locator('#btnOriginal').click();
    await expect(page.locator('webview.original-webview')).toHaveAttribute('src', originalUrl);
    await expect(page.locator('#btnOriginal')).toHaveClass(/(^|\s)on(\s|$)/);
  } finally {
    await app.close();
  }
});

test('opens an exact stored private original in the built-in view without external fallback', async () => {
  let requestCount = 0;
  const server = require('node:http').createServer((_req, res) => {
    requestCount += 1;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html><body><main>Private original loaded in Tidings</main></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const originalUrl = `http://127.0.0.1:${server.address().port}/article`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-private-original-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '原文测试',
    title: 'Private Original Feed',
    xmlUrl: 'https://feeds.example.com/private-original.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'private-original-entry',
    title: 'Private original entry',
    type: 'articles',
    sourceTitle: 'Private Original Feed',
    publishedAt: '2026-07-18T00:00:00.000Z',
    link: originalUrl,
    text: 'Private original body',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: 'Private original body' }]
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    await app.evaluate(({ shell }) => {
      global.__tidingsOpenedExternalUrls = [];
      shell.openExternal = async (url) => { global.__tidingsOpenedExternalUrls.push(url); };
    });
    const page = await app.firstWindow();
    await page.locator('#btnOriginal').click();
    await expect(page.locator('webview.original-webview')).toHaveAttribute('src', originalUrl);
    await expect.poll(() => requestCount).toBeGreaterThan(0);
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || [])).toEqual([]);
    await expect(page.locator('#toast')).toHaveCount(0);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('opens the requested entry when duplicate articles share one original URL', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-duplicate-public-original-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '原文测试',
    title: 'Duplicate Original Feed',
    xmlUrl: 'https://feeds.example.com/duplicate-public.xml',
    type: 'articles'
  });
  const originalUrl = 'https://example.com/shared-article?id=duplicate';
  store.upsertEntries(feed.id, [{
    id: 'duplicate-original-newer',
    title: 'Newer duplicate original',
    publishedAt: '2026-08-26T08:00:00.000Z',
    link: originalUrl,
    text: 'Newer body',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: 'Newer body' }]
  }, {
    id: 'duplicate-original-requested',
    title: 'Requested duplicate original',
    publishedAt: '2026-08-25T08:00:00.000Z',
    link: originalUrl,
    text: 'Requested body',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: 'Requested body' }]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('.art-item[data-entry-id="duplicate-original-requested"]').click();
    await page.locator('#btnOriginal').click();
    await expect(page.locator('webview.original-webview')).toHaveAttribute('src', originalUrl);
    await expect(page.locator('#toast')).not.toContainText('本机或私有网络');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('hides unsupported Wechat2RSS launch links while keeping normal article links', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-wechat-launch-link-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '微信测试',
    title: 'Wechat2RSS Feed',
    xmlUrl: 'https://rss.example.com/feed.xml',
    type: 'articles'
  });
  const articleUrl = 'https://mp.weixin.qq.com/s?__biz=example&mid=1&idx=1&sn=abc';
  const proxyUrl = `https://rss.example.com/link-proxy?k=12345678&r=1&u=${encodeURIComponent(articleUrl)}`;
  store.upsertEntries(feed.id, [{
    id: 'wechat-launch-link-entry',
    title: '微信文章',
    type: 'articles',
    sourceTitle: 'Wechat2RSS Feed',
    publishedAt: '2026-08-12T00:00:00.000Z',
    link: articleUrl,
    text: '正文',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [
      { t: 'p', zh: '正文' },
      { t: 'p', zh: '更多阅读', html: '<a href="https://example.com/more">更多阅读</a>' },
      { t: 'p', zh: '跳转微信打开', html: `<a href="${proxyUrl}">跳转微信打开</a>` }
    ]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentTitle')).toHaveAttribute('title', '微信文章');
    await expect(page.locator('.cb-body')).toContainText('正文');
    await expect(page.locator('.cb-body a', { hasText: '更多阅读' })).toHaveCount(1);
    await expect(page.locator('.cb-body', { hasText: '跳转微信打开' })).toHaveCount(0);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('falls back immediately when WeChat requires browser verification', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-wechat-original-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: 'Original verification',
    title: 'WeChat Original Feed',
    xmlUrl: 'https://feeds.example.com/wechat.xml',
    type: 'articles'
  });
  const originalUrl = 'https://mp.weixin.qq.com/s/test-wechat-original';
  store.upsertEntries(feed.id, [{
    id: 'wechat-original-entry',
    title: 'WeChat original entry',
    type: 'articles',
    sourceTitle: 'WeChat Original Feed',
    publishedAt: '2026-08-12T00:00:00.000Z',
    link: originalUrl,
    text: 'WeChat original body',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: 'WeChat original body' }]
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    await app.evaluate(({ shell }) => {
      global.__tidingsOpenedExternalUrls = [];
      shell.openExternal = async (url) => { global.__tidingsOpenedExternalUrls.push(url); };
    });
    const page = await app.firstWindow();
    await page.locator('#btnOriginal').click();
    const webview = page.locator('webview.original-webview');
    await expect(webview).toHaveAttribute('src', originalUrl);
    await app.evaluate(({ BrowserWindow }, entryId) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:originalViewFailed', {
        entryId,
        reason: 'verification',
        detail: 'wechat'
      });
    }, 'wechat-original-entry');
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || [])).toEqual([originalUrl]);
    await expect(page.locator('webview.original-webview')).toHaveCount(0);
    await expect(page.locator('#toast')).toContainText('已改用系统浏览器');
  } finally {
    await app.close();
  }
});

test('keeps a fake-IP public original inside the built-in view when the system proxy can load it', async () => {
  const proxyRequests = [];
  const proxyServer = require('node:http').createServer((req, res) => {
    proxyRequests.push(req.url);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html><body><main>Fake-IP built-in original loaded</main></body></html>');
  });
  await new Promise((resolve) => proxyServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-fake-ip-original-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '原文测试',
    title: 'Fake-IP Original Feed',
    xmlUrl: 'https://feeds.example.com/fake-ip.xml',
    type: 'articles'
  });
  const originalUrl = 'http://fake-original.example/article';
  store.upsertEntries(feed.id, [{
    id: 'fake-ip-original-entry',
    title: 'Fake-IP original entry',
    type: 'articles',
    sourceTitle: 'Fake-IP Original Feed',
    publishedAt: '2026-08-11T00:00:00.000Z',
    link: originalUrl,
    text: 'Fake-IP original body',
    fullTextStatus: 'full',
    body: [{ t: 'p', zh: 'Fake-IP original body' }]
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await app.evaluate(async ({ session, shell }, { port }) => {
      const dns = process.getBuiltinModule('node:dns');
      global.__tidingsFakeIpOriginalDnsLookup = dns.promises.lookup;
      dns.promises.lookup = async (hostname, options) => {
        if (hostname === 'fake-original.example') {
          return options?.all
            ? [{ address: '198.18.0.42', family: 4 }]
            : { address: '198.18.0.42', family: 4 };
        }
        return global.__tidingsFakeIpOriginalDnsLookup(hostname, options);
      };
      global.__tidingsOpenedExternalUrls = [];
      global.__tidingsFakeIpOriginalText = '';
      shell.openExternal = async (url) => { global.__tidingsOpenedExternalUrls.push(url); };
      await session.fromPartition('persist:tidings-original-view').setProxy({
        proxyRules: `http=127.0.0.1:${port}`
      });
    }, { port: proxyServer.address().port });
    const mainWindow = await app.browserWindow(page);
    await mainWindow.evaluate((window) => {
      window.webContents.on('did-attach-webview', (_event, guestContents) => {
        global.__tidingsFakeIpOriginalGuest = guestContents;
        guestContents.on('did-finish-load', async () => {
          global.__tidingsFakeIpOriginalText = await guestContents.executeJavaScript('document.body.innerText');
        });
      });
    });
    await mainWindow.dispose();
    await page.locator('#btnOriginal').click();
    await expect.poll(() => app.evaluate(() => global.__tidingsFakeIpOriginalText || '')).toContain('Fake-IP built-in original loaded');
    expect(proxyRequests).toContain(originalUrl);
    await expect(page.locator('webview.original-webview')).toHaveAttribute('src', originalUrl);
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || [])).toEqual([]);
    await expect(page.locator('#toast')).toHaveCount(0);
    await app.evaluate(() => {
      global.__tidingsFakeIpOriginalGuest.focus();
      for (const keyCode of ['b', 'm']) {
        global.__tidingsFakeIpOriginalGuest.sendInputEvent({ type: 'keyDown', keyCode });
        global.__tidingsFakeIpOriginalGuest.sendInputEvent({ type: 'keyUp', keyCode });
      }
      global.__tidingsFakeIpOriginalGuest.sendInputEvent({ type: 'keyDown', keyCode: 'd', modifiers: ['meta'] });
      global.__tidingsFakeIpOriginalGuest.sendInputEvent({ type: 'keyUp', keyCode: 'd', modifiers: ['meta'] });
    });
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || [])).toEqual([originalUrl]);
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('fake-ip-original-entry').then((entry) => entry.starred))).toBe(true);
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('fake-ip-original-entry').then((entry) => entry.read))).toBe(true);
  } finally {
    await app.evaluate(() => {
      if (!global.__tidingsFakeIpOriginalDnsLookup) return;
      process.getBuiltinModule('node:dns').promises.lookup = global.__tidingsFakeIpOriginalDnsLookup;
      delete global.__tidingsFakeIpOriginalDnsLookup;
      delete global.__tidingsFakeIpOriginalGuest;
    }).catch(() => {});
    await app.close();
    const proxyClosed = new Promise((resolve) => proxyServer.close(resolve));
    proxyServer.closeAllConnections?.();
    await proxyClosed;
  }
});

test('keeps a slow successful original in one built-in webview after the main document responds', async () => {
  const proxyServer = require('node:http').createServer((req, res) => {
    if (req.url.includes('/slow-script.js')) {
      setTimeout(() => {
        res.setHeader('content-type', 'application/javascript; charset=utf-8');
        res.end('document.documentElement.dataset.slowOriginalReady = "1";');
      }, 5200);
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head><script src="/slow-script.js"></script></head>
      <body><main>Slow successful built-in original loaded</main></body></html>`);
  });
  await new Promise((resolve) => proxyServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-slow-original-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '原文测试',
    title: 'Slow Original Feed',
    xmlUrl: 'https://feeds.example.com/slow.xml',
    type: 'articles'
  });
  const originalUrl = 'http://slow-original.example/article';
  store.upsertEntries(feed.id, [{
    id: 'slow-original-entry',
    title: 'Slow original entry',
    type: 'articles',
    sourceTitle: 'Slow Original Feed',
    publishedAt: '2026-08-13T00:00:00.000Z',
    link: originalUrl,
    text: 'Slow original fallback body',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: 'Slow original fallback body' }]
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await app.evaluate(async ({ session, shell }, { port }) => {
      const dns = process.getBuiltinModule('node:dns');
      global.__tidingsSlowOriginalDnsLookup = dns.promises.lookup;
      dns.promises.lookup = async (hostname, options) => {
        if (hostname === 'slow-original.example') {
          return options?.all
            ? [{ address: '198.18.0.42', family: 4 }]
            : { address: '198.18.0.42', family: 4 };
        }
        return global.__tidingsSlowOriginalDnsLookup(hostname, options);
      };
      global.__tidingsSlowOriginalAttachments = 0;
      global.__tidingsSlowOriginalText = '';
      global.__tidingsOpenedExternalUrls = [];
      shell.openExternal = async (url) => { global.__tidingsOpenedExternalUrls.push(url); };
      await session.fromPartition('persist:tidings-original-view').setProxy({
        proxyRules: `http=127.0.0.1:${port}`
      });
    }, { port: proxyServer.address().port });
    const mainWindow = await app.browserWindow(page);
    await mainWindow.evaluate((window) => {
      window.webContents.on('did-attach-webview', (_event, guestContents) => {
        global.__tidingsSlowOriginalAttachments += 1;
        guestContents.on('did-finish-load', async () => {
          global.__tidingsSlowOriginalText = await guestContents.executeJavaScript('document.body.innerText');
        });
      });
    });
    await mainWindow.dispose();
    await page.locator('#btnOriginal').click();
    await expect.poll(() => app.evaluate(() => global.__tidingsSlowOriginalAttachments || 0)).toBe(1);

    await page.evaluate(() => renderContent());
    await page.waitForTimeout(4500);
    await expect(page.locator('webview.original-webview')).toHaveCount(1);
    await expect.poll(() => app.evaluate(() => global.__tidingsSlowOriginalAttachments || 0)).toBe(1);
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || [])).toEqual([]);
    await expect.poll(() => app.evaluate(() => global.__tidingsSlowOriginalText || ''), {
      timeout: 4000
    }).toContain('Slow successful built-in original loaded');
    await expect(page.locator('#toast')).toHaveCount(0);
  } finally {
    await app.evaluate(() => {
      if (!global.__tidingsSlowOriginalDnsLookup) return;
      process.getBuiltinModule('node:dns').promises.lookup = global.__tidingsSlowOriginalDnsLookup;
      delete global.__tidingsSlowOriginalDnsLookup;
    }).catch(() => {});
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    const proxyClosed = new Promise((resolve) => proxyServer.close(resolve));
    proxyServer.closeAllConnections?.();
    await proxyClosed;
  }
});

test('falls back quickly when a public original is blank or returns an HTTP error', async () => {
  test.setTimeout(20000);
  const proxyServer = require('node:http').createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url.includes('/http-error')) {
      res.statusCode = 503;
      res.end('<!doctype html><html><body>Unavailable</body></html>');
      return;
    }
    res.end('<!doctype html><html><body><svg style="display:none"></svg></body></html>');
  });
  await new Promise((resolve) => proxyServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-blank-original-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: 'Original fallback',
    title: 'Blank Original Feed',
    xmlUrl: 'https://feeds.example.com/blank.xml',
    type: 'articles'
  });
  const originalUrl = 'http://blank-original.example/article';
  const httpErrorUrl = 'http://blank-original.example/http-error';
  store.upsertEntries(feed.id, [{
    id: 'blank-original-entry',
    title: 'Blank original entry',
    type: 'articles',
    sourceTitle: 'Blank Original Feed',
    publishedAt: '2026-08-12T00:00:00.000Z',
    link: originalUrl,
    text: 'Fallback body',
    fullTextStatus: 'full',
    body: [{ t: 'p', zh: 'Fallback body' }]
  }, {
    id: 'http-error-original-entry',
    title: 'HTTP error original entry',
    type: 'articles',
    sourceTitle: 'Blank Original Feed',
    publishedAt: '2026-08-11T00:00:00.000Z',
    link: httpErrorUrl,
    text: 'HTTP error fallback body',
    fullTextStatus: 'full',
    body: [{ t: 'p', zh: 'HTTP error fallback body' }]
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    await app.evaluate(async ({ session, shell }, { port }) => {
      const dns = process.getBuiltinModule('node:dns');
      global.__tidingsBlankOriginalDnsLookup = dns.promises.lookup;
      dns.promises.lookup = async (hostname, options) => {
        if (hostname === 'blank-original.example') {
          return options?.all
            ? [{ address: '198.18.0.42', family: 4 }]
            : { address: '198.18.0.42', family: 4 };
        }
        return global.__tidingsBlankOriginalDnsLookup(hostname, options);
      };
      global.__tidingsOpenedExternalUrls = [];
      shell.openExternal = async (url) => { global.__tidingsOpenedExternalUrls.push(url); };
      await session.fromPartition('persist:tidings-original-view').setProxy({
        proxyRules: `http=127.0.0.1:${port}`
      });
    }, { port: proxyServer.address().port });
    const page = await app.firstWindow();
    const startedAt = Date.now();
    await page.locator('#btnOriginal').click();
    await expect(page.locator('[data-original-loading]')).toBeVisible();
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || []), {
      timeout: 7000
    }).toEqual([originalUrl]);
    expect(Date.now() - startedAt).toBeLessThan(5500);
    await expect(page.locator('webview.original-webview')).toHaveCount(0);
    await expect(page.locator('#toast')).toContainText('已改用系统浏览器');

    await page.getByText('HTTP error original entry', { exact: true }).click();
    const httpStartedAt = Date.now();
    await page.locator('#btnOriginal').click();
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || []), {
      timeout: 3000
    }).toEqual([originalUrl, httpErrorUrl]);
    expect(Date.now() - httpStartedAt).toBeLessThan(2500);
    await expect(page.locator('webview.original-webview')).toHaveCount(0);
  } finally {
    await app.evaluate(() => {
      if (!global.__tidingsBlankOriginalDnsLookup) return;
      process.getBuiltinModule('node:dns').promises.lookup = global.__tidingsBlankOriginalDnsLookup;
      delete global.__tidingsBlankOriginalDnsLookup;
    }).catch(() => {});
    await app.close();
    const proxyClosed = new Promise((resolve) => proxyServer.close(resolve));
    proxyServer.closeAllConnections?.();
    await proxyClosed;
  }
});

test('tries a stored public original in the built-in view before falling back to the system browser', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-original-fallback-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: 'Original fallback',
    title: 'Original Fallback Feed',
    xmlUrl: 'https://feeds.example.com/fallback.xml',
    type: 'articles'
  });
  const originalUrl = 'https://original-fallback.invalid/article';
  store.upsertEntries(feed.id, [{
    id: 'original-fallback-entry',
    title: 'Original fallback entry',
    type: 'articles',
    sourceTitle: 'Original Fallback Feed',
    publishedAt: '2026-08-11T00:00:00.000Z',
    link: originalUrl,
    text: 'Fallback body',
    fullTextStatus: 'full',
    body: [{ t: 'p', zh: 'Fallback body' }]
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ shell }) => {
      global.__tidingsOpenedExternalUrls = [];
      global.__tidingsOriginalWebviewAttachments = 0;
      shell.openExternal = async (url) => { global.__tidingsOpenedExternalUrls.push(url); };
    });
    await app.evaluate(async ({ session }) => {
      const dns = process.getBuiltinModule('node:dns');
      global.__tidingsOriginalDnsLookup = dns.promises.lookup;
      dns.promises.lookup = async (hostname, options) => {
        if (hostname === 'original-fallback.invalid') {
          return options?.all
            ? [{ address: '198.18.0.42', family: 4 }]
            : { address: '198.18.0.42', family: 4 };
        }
        return global.__tidingsOriginalDnsLookup(hostname, options);
      };
      await session.fromPartition('persist:tidings-original-view').setProxy({
        mode: 'fixed_servers',
        proxyRules: 'http://127.0.0.1:9'
      });
    });
    const mainWindow = await app.browserWindow(page);
    await mainWindow.evaluate((window) => {
      window.webContents.on('did-attach-webview', () => {
        global.__tidingsOriginalWebviewAttachments += 1;
      });
    });
    await mainWindow.dispose();
    await page.locator('#btnOriginal').click();
    await expect.poll(() => app.evaluate(() => global.__tidingsOriginalWebviewAttachments || 0)).toBe(1);
    await expect(page.locator('#toast')).toContainText('已改用系统浏览器');
    await expect(page.locator('#toast')).not.toHaveClass(/error/);
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || [])).toEqual([originalUrl]);
    await expect(page.locator('webview.original-webview')).toHaveCount(0);
  } finally {
    await app.evaluate(() => {
      if (!global.__tidingsOriginalDnsLookup) return;
      process.getBuiltinModule('node:dns').promises.lookup = global.__tidingsOriginalDnsLookup;
      delete global.__tidingsOriginalDnsLookup;
    }).catch(() => {});
    await app.close();
  }
});

test('keeps the main process alive while 627 imported feeds fail on unreachable IPv6 connections', async () => {
  test.setTimeout(60000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-opml-627-ipv6-'));
  const opmlPath = path.join(dataDir, 'tidings-all.opml');
  const outlines = Array.from({ length: 627 }, (_, index) => (
    `<outline text="Feed ${index}" type="rss" xmlUrl="https://feed-${index}.invalid/rss.xml" />`
  )).join('\n');
  fs.writeFileSync(opmlPath, `<?xml version="1.0" encoding="UTF-8"?>
    <opml version="2.0"><head><title>Tidings All</title></head><body>
      <outline text="All">${outlines}</outline>
    </body></opml>`);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    await app.evaluate(() => {
      const dns = process.getBuiltinModule('node:dns');
      const https = process.getBuiltinModule('node:https');
      const { EventEmitter } = process.getBuiltinModule('node:events');
      global.__tidingsOriginalDnsLookup = dns.promises.lookup;
      global.__tidingsOriginalHttpsRequest = https.request;
      dns.promises.lookup = async (_hostname, options) => options?.all
        ? [{ address: '2001:48c8:13:5::52', family: 6 }]
        : { address: '2001:48c8:13:5::52', family: 6 };
      https.request = (_target, options) => {
        const request = new EventEmitter();
        request.end = () => {};
        request.destroy = () => {};
        options.lookup('feed.invalid', { all: true }, () => {
          const error = Object.assign(new Error('connect EHOSTUNREACH 2001:48c8:13:5::52:443'), {
            code: 'EHOSTUNREACH'
          });
          request.emit('error', error);
        });
        return request;
      };
    });
    const page = await app.firstWindow();
    const result = await page.evaluate((filePath) => window.tidings.importOpmlPath(filePath), opmlPath);
    expect(result.imported).toBe(627);
    expect(result.failed).toBe(627);
    expect(result.results).toHaveLength(627);
    await expect(page.locator('#app')).toBeVisible();
    expect(await app.windows()).toHaveLength(1);
  } finally {
    await app.evaluate(() => {
      const dns = process.getBuiltinModule('node:dns');
      const https = process.getBuiltinModule('node:https');
      if (global.__tidingsOriginalDnsLookup) dns.promises.lookup = global.__tidingsOriginalDnsLookup;
      if (global.__tidingsOriginalHttpsRequest) https.request = global.__tidingsOriginalHttpsRequest;
    }).catch(() => {});
    await app.close();
  }
});

test('switches UI language, tips, tooltips, and dark theme surfaces', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-i18n-dark-'));
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="general"]').click();
    await page.locator('[data-setting="general.language"]').selectOption('en-US');
    await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe('en-US');
    await expect(page.locator('#btnAdd')).toHaveAttribute('aria-label', 'Add feed');
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-label', 'Refresh all feeds');
    await expect(page.locator('#settingsPane .set-section-title')).toHaveText('General');
    await expect(page.locator('[data-setting="general.language"] option[value="ja-JP"]')).toHaveText('日本語');
    await expect(page.locator('[data-setting="general.performanceMode"] option')).toHaveText(['Low usage', 'Balanced', 'Performance']);
    await expect(page.locator('[data-setting="general.performanceMode"]').locator('xpath=ancestor::div[contains(@class, "set-row")]').locator('.sr-desc')).toContainText('the current feed, article, and visible images always load first');

    await page.locator('[data-settings-tab="feeds"]').click();
    await expect(page.locator('.feed-manager-heading p')).toContainText('including one-click abnormal cleanup');
    await expect(page.locator('#feedSelectAbnormal')).toContainText('Select abnormal');
    await expect(page.locator('.feed-table-row.head')).toContainText('Title');

    await page.locator('[data-settings-tab="aiProviders"]').click();
    await expect(page.locator('.ai-provider-empty')).toContainText('No AI Provider configured');

    await page.locator('[data-settings-tab="appearance"]').click();
    await expect(page.locator('#settingsPane .set-section-title')).toHaveText('Appearance');
    await expect(page.locator('[data-setting="appearance.readerProgressMode"]')).toHaveValue('auto');
    await expect(page.locator('[data-setting="appearance.readerProgressMode"] option')).toHaveText(['Auto', 'Compact', 'Full sections']);
    await page.locator('[data-setting="appearance.theme"]').selectOption('dark');
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    await page.locator('[data-settings-tab="feeds"]').click();

    const colors = await page.evaluate(() => {
      const sample = (selector, prop = 'backgroundColor') => {
        const node = document.querySelector(selector);
        return node ? getComputedStyle(node)[prop] : '';
      };
      return {
        app: sample('#app'),
        settings: sample('#settingsModal .settings'),
        feedHead: sample('.feed-table-row.head'),
        input: sample('#feedSearchInput'),
        activeNav: sample('.set-nav-item.active'),
        text: sample('#settingsPane', 'color')
      };
    });
    expect(colors.app).not.toBe('rgb(255, 255, 255)');
    expect(colors.settings).not.toBe('rgb(255, 255, 255)');
    expect(colors.feedHead).not.toBe('rgb(255, 255, 255)');
    expect(colors.input).not.toBe('rgb(255, 255, 255)');
    expect(colors.activeNav).not.toBe('rgb(238, 242, 255)');
    expect(colors.text).not.toBe('rgb(31, 31, 31)');

    const badgeContrast = await page.evaluate(() => {
      const parse = (rgb) => rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
      const luminance = ([r, g, b]) => {
        const channels = [r, g, b].map((value) => {
          const normalized = value / 255;
          return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
        });
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      };
      const contrast = (node) => {
        const style = getComputedStyle(node);
        const fgLum = luminance(parse(style.color));
        const bgLum = luminance(parse(style.backgroundColor));
        return {
          bg: style.backgroundColor,
          ratio: (Math.max(fgLum, bgLum) + 0.05) / (Math.min(fgLum, bgLum) + 0.05)
        };
      };
      return {
        active: contrast(document.querySelector('.view-tab.active .vt-badge')),
        inactive: contrast(document.querySelector('.view-tab:not(.active) .vt-badge'))
      };
    });
    expect(badgeContrast.inactive.bg).not.toBe('rgb(208, 208, 208)');
    expect(badgeContrast.inactive.ratio).toBeGreaterThan(4.5);
    expect(badgeContrast.active.ratio).toBeGreaterThan(3);

    await page.locator('[data-settings-tab="ai"]').click();
    const warnContrast = await page.locator('.ai-feature-provider span.warn').first().evaluate((node) => {
      const parse = (rgb) => rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
      const luminance = ([r, g, b]) => {
        const channels = [r, g, b].map((value) => {
          const normalized = value / 255;
          return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
        });
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      };
      const style = getComputedStyle(node);
      const bg = getComputedStyle(node.closest('.ai-feature-card')).backgroundColor;
      const fgLum = luminance(parse(style.color));
      const bgLum = luminance(parse(bg));
      return (Math.max(fgLum, bgLum) + 0.05) / (Math.min(fgLum, bgLum) + 0.05);
    });
    expect(warnContrast).toBeGreaterThan(4.5);
  } finally {
    await app.close();
  }
});

test('uses the system color scheme by default and keeps explicit overrides', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-system-theme-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    if (process.env.TIDINGS_VISUAL_DIR) {
      fs.mkdirSync(process.env.TIDINGS_VISUAL_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'system-theme-dark.png'), fullPage: true });
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="appearance"]').click();
    const theme = page.locator('[data-setting="appearance.theme"]');
    await expect(theme).toHaveValue('system');
    await expect(theme.locator('option')).toHaveText(['跟随系统', '浅色主题', '深色主题']);
    await theme.selectOption('dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    await theme.selectOption('system');
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('optionally hides only normal zero-unread feeds while preserving unread and abnormal sources', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-hide-empty-unread-'));
  const store = new JsonStore(dataDir);
  store.load();
  const one = store.upsertFeed({ category: 'Unread mix', title: 'One unread', xmlUrl: 'https://example.com/one-unread.xml' });
  const two = store.upsertFeed({ category: 'Unread mix', title: 'Two unread', xmlUrl: 'https://example.com/two-unread.xml' });
  const zero = store.upsertFeed({ category: 'Unread mix', title: 'Zero unread', xmlUrl: 'https://example.com/zero-unread.xml' });
  const empty = store.upsertFeed({ category: 'Empty group', title: 'Empty feed', xmlUrl: 'https://example.com/empty.xml' });
  const abnormal = store.upsertFeed({ category: 'Abnormal group', title: 'Broken feed', xmlUrl: 'https://example.com/broken.xml' });
  store.upsertEntries(one.id, [{ id: 'one-unread-entry', title: 'One', link: 'https://example.com/one', read: false }]);
  store.upsertEntries(two.id, [
    { id: 'two-unread-a', title: 'Two A', link: 'https://example.com/two-a', read: false },
    { id: 'two-unread-b', title: 'Two B', link: 'https://example.com/two-b', read: false }
  ]);
  store.upsertEntries(zero.id, [{ id: 'zero-read-entry', title: 'Zero', link: 'https://example.com/zero', read: true }]);
  store.upsertEntries(empty.id, [{ id: 'empty-read-entry', title: 'Empty', link: 'https://example.com/empty-item', read: true }]);
  store.updateEntriesRead(['zero-read-entry', 'empty-read-entry'], true);
  store.updateFeed(abnormal.id, { status: 'error', error: 'HTTP 403' });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="appearance"]').click();
    const hideEmpty = page.locator('[data-setting="appearance.hideEmptyUnreadFeeds"]');
    await expect(hideEmpty).not.toBeChecked();
    await hideEmpty.locator('..').click();
    await expect(hideEmpty).toBeChecked();
    await expect.poll(() => page.evaluate(async () => (await window.tidings.getSnapshot()).settings.appearance.hideEmptyUnreadFeeds)).toBe(true);
    await page.locator('#settingsClose').click();
    await page.locator('#btnUnread').click();
    await expect.poll(() => page.evaluate(async () => (await window.tidings.getSnapshot()).settings.general.hideRead)).toBe(true);
    await expect(page.locator(`#feedsBody [data-feed-id="${one.id}"]`)).toBeVisible();
    await expect(page.locator(`#feedsBody [data-feed-id="${two.id}"]`)).toBeVisible();
    await expect(page.locator(`#feedsBody [data-feed-id="${zero.id}"]`)).toHaveCount(0);
    await expect(page.locator(`#feedsBody [data-feed-id="${empty.id}"]`)).toHaveCount(0);
    await expect(page.locator('#feedsBody')).not.toContainText('Empty group');
    await expect(page.locator(`#feedsBody [data-feed-id="${abnormal.id}"]`)).toBeVisible();
    await expect(page.locator('#feedsBody')).toContainText('Abnormal group');
    if (process.env.TIDINGS_VISUAL_DIR) {
      fs.mkdirSync(process.env.TIDINGS_VISUAL_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'unread-empty-filter-light.png'), fullPage: true });
    }
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps reader unread styling unchanged while applying Dock unread strategies', async () => {
  test.setTimeout(60000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-unread-display-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { markReadRule: 'scroll' } });
  const feed = store.upsertFeed({ category: 'Unread display', title: 'Unread feed', xmlUrl: 'https://example.com/unread.xml' });
  store.upsertEntries(feed.id, Array.from({ length: 125 }, (_, index) => ({
    id: `unread-display-${index}`,
    title: `Unread ${index}`,
    link: `https://example.com/unread-${index}`,
    type: 'articles',
    body: [],
    read: false
  })));

  let app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const feedRow = page.locator(`.feed-item[data-feed-id="${feed.id}"]`);
    const categoryRow = page.locator('.feed-group', { hasText: 'Unread display' });
    const articleDots = page.locator('.art-item .art-dot');
    await expect(feedRow.locator('.feed-num')).toHaveText('125');
    await expect(categoryRow.locator('.fg-num')).toHaveText('125');
    await expect(articleDots.first()).toBeVisible();
    const initialArticleDotCount = await articleDots.count();
    if (process.platform !== 'darwin') {
      await page.locator('#btnSettings').click();
      await page.locator('[data-settings-tab="appearance"]').click();
      await expect(page.locator('[data-setting="appearance.dockUnread"]')).toHaveCount(0);
      await expect(page.locator('[data-setting="appearance.unreadDisplayMode"]')).toHaveCount(0);
      await page.locator('#settingsClose').click();
      await expect(feedRow.locator('.feed-num')).toHaveText('125');
      await expect(articleDots).toHaveCount(initialArticleDotCount);
      return;
    }
    await expect.poll(() => app.evaluate(({ app: electronApp }) => electronApp.dock.getBadge())).toBe('99+');
    const settingsIcon = page.locator('#btnSettings svg[viewBox="0 0 1024 1024"]');
    await expect(settingsIcon.locator('path')).toHaveCount(1);
    await expect(settingsIcon.locator('circle')).toHaveAttribute('cx', '512');
    await expect(settingsIcon.locator('circle')).toHaveAttribute('cy', '502');
    await expect(settingsIcon.locator('circle')).toHaveAttribute('fill', 'none');
    if (process.env.TIDINGS_VISUAL_DIR) {
      fs.mkdirSync(process.env.TIDINGS_VISUAL_DIR, { recursive: true });
      await page.locator('#btnSettings').screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'settings-entry-icon-light.png') });
    }

    await app.evaluate(({ app: electronApp }) => {
      const originalSetIcon = electronApp.dock.setIcon.bind(electronApp.dock);
      globalThis.__tidingsDockIconCalls = [];
      electronApp.dock.setIcon = (icon) => {
        globalThis.__tidingsDockIconCalls.push({ size: icon.getSize(), bytes: icon.toPNG().length });
        return originalSetIcon(icon);
      };
    });

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="appearance"]').click();
    const mode = page.locator('[data-setting="appearance.unreadDisplayMode"]');
    await expect(page.locator('[data-setting="appearance.showUnreadCount"]')).toHaveCount(0);
    await expect(mode).toHaveValue('compact');
    await expect(mode.locator('option')).toHaveText(['精简数字', '精确数字', '仅显示小红点']);
    if (process.env.TIDINGS_VISUAL_DIR) {
      fs.mkdirSync(process.env.TIDINGS_VISUAL_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'unread-settings-light-zh.png') });
    }

    await mode.selectOption('exact');
    await expect(feedRow.locator('.feed-num')).toHaveText('125');
    await expect(categoryRow.locator('.fg-num')).toHaveText('125');
    await expect(articleDots).toHaveCount(initialArticleDotCount);
    await expect.poll(() => app.evaluate(({ app: electronApp }) => electronApp.dock.getBadge())).toBe('125');

    await mode.selectOption('dot');
    await expect(feedRow.locator('.feed-num')).toHaveText('125');
    await expect(categoryRow.locator('.fg-num')).toHaveText('125');
    await expect(page.locator('[data-unread-indicator]')).toHaveCount(0);
    await expect(articleDots).toHaveCount(initialArticleDotCount);
    await expect.poll(() => app.evaluate(({ app: electronApp }) => electronApp.dock.getBadge())).toBe('');
    await expect.poll(() => app.evaluate(() => globalThis.__tidingsDockIconCalls)).toEqual([
      { size: { width: 512, height: 512 }, bytes: expect.any(Number) }
    ]);
    await page.locator('[data-setting="appearance.theme"]').selectOption('dark');
    await expect(articleDots.first()).toHaveCSS('background-color', 'rgb(255, 92, 0)');
    if (process.env.TIDINGS_VISUAL_DIR) {
      await page.screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'unread-settings-dark-zh.png') });
      await page.locator('#settingsClose').click();
      await page.locator('#btnSettings').screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'settings-entry-icon-dark.png') });
      await page.locator('#btnSettings').click();
      await page.locator('[data-settings-tab="appearance"]').click();
    }

    await page.locator('[data-settings-tab="general"]').click();
    await page.locator('[data-setting="general.language"]').selectOption('en-US');
    await page.locator('[data-settings-tab="appearance"]').click();
    await expect(page.locator('[data-setting="appearance.unreadDisplayMode"] option')).toHaveText(['Compact count', 'Exact count', 'Red dot only']);

    await page.locator('[data-setting="appearance.dockUnread"]').locator('..').click();
    await expect(mode).toBeDisabled();
    await expect.poll(() => app.evaluate(({ app: electronApp }) => electronApp.dock.getBadge())).toBe('');
    await expect.poll(() => app.evaluate(() => globalThis.__tidingsDockIconCalls.length)).toBe(2);

    await page.locator('[data-setting="appearance.dockUnread"]').locator('..').click();
    await expect(mode).toBeEnabled();
    await expect(mode).toHaveValue('dot');
    await expect.poll(() => app.evaluate(() => globalThis.__tidingsDockIconCalls.length)).toBe(3);

    await app.close();
    app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
    const restartedPage = await app.firstWindow();
    await expect(restartedPage.locator(`.feed-item[data-feed-id="${feed.id}"] .feed-num`)).toHaveText('125');
    await expect(restartedPage.locator('.feed-group', { hasText: 'Unread display' }).locator('.fg-num')).toHaveText('125');
    await expect(restartedPage.locator('.art-item .art-dot').first()).toBeVisible();
    await expect.poll(() => app.evaluate(({ app: electronApp }) => electronApp.dock.getBadge())).toBe('');
    await restartedPage.locator('#btnSettings').click();
    await restartedPage.locator('[data-settings-tab="appearance"]').click();
    await expect(restartedPage.locator('[data-setting="appearance.unreadDisplayMode"]')).toHaveValue('dot');
  } finally {
    await app?.close();
  }
});

test('selects visible abnormal feeds in one click for bulk deletion', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-abnormal-select-'));
  const store = new JsonStore(dataDir);
  store.load();
  const targets = [
    store.upsertFeed({ category: '异常测试', title: 'Abnormal A', xmlUrl: 'https://example.com/abnormal-a.xml' }),
    store.upsertFeed({ category: '异常测试', title: 'Abnormal B', xmlUrl: 'https://example.com/abnormal-b.xml' })
  ];
  const normal = store.upsertFeed({ category: '异常测试', title: 'Normal Feed', xmlUrl: 'https://example.com/normal.xml' });
  targets.forEach((feed, index) => {
    store.updateFeed(feed.id, {
      status: 'error',
      error: `E2E abnormal feed ${index + 1}`
    });
  });

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();
    await expect(page.locator('.feed-table-row.bad[data-feed-id]')).toHaveCount(2);
    await expect(page.locator('#feedSelectAbnormal')).toContainText('2 个异常');
    await expect(page.locator('#feedSelectAbnormal')).toHaveClass(/has-abnormal/);
    const feedLayout = await page.locator('.feed-table-row[data-feed-id]').first().evaluate((row) => {
      const action = row.querySelector('.feed-row-actions');
      const button = row.querySelector('.feed-delete-action');
      const actionRect = action.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      return {
        columns: getComputedStyle(row).gridTemplateColumns,
        centerDelta: Math.abs((actionRect.left + actionRect.width / 2) - (buttonRect.left + buttonRect.width / 2)),
        abnormalColor: getComputedStyle(document.querySelector('#feedSelectAbnormal span')).color
      };
    });
    expect(feedLayout.columns.trim().endsWith('44px')).toBe(true);
    expect(feedLayout.centerDelta).toBeLessThan(1);
    expect(feedLayout.abnormalColor).toBe('rgb(255, 92, 0)');
    await page.locator('#feedSelectAbnormal').click();
    await expect(page.locator('.feed-selection-bar')).toContainText('2 项已选中');
    await expect(page.locator('.feed-table-row.bad.selected[data-feed-id]')).toHaveCount(2);
    await expect(page.locator('.feed-table-row.selected[data-feed-id]')).toHaveCount(2);
    await page.locator('[data-feed-bulk-delete]').click();
    await expect(page.locator('.confirm-dialog')).toContainText('删除选中的订阅源');
    await page.locator('[data-confirm-ok]').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return [
        targets.every((feed) => !snapshot.feedsRaw.some((item) => item.id === feed.id)),
        snapshot.feedsRaw.some((item) => item.id === normal.id)
      ].join('|');
    }).toBe('true|true');
  } finally {
    await app.close();
  }
});

test('renders feed icons and clears media unread indicators on open', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-media-read-'));
  const file = path.join(dataDir, 'tidings-data.json');
  const articleCategoryId = stableId('cat:文章测试');
  const forumCategoryId = stableId('cat:社区测试');
  const videoCategoryId = stableId('cat:视频测试');
  const pictureCategoryId = stableId('cat:图片测试');
  const articleFeedId = stableId('feed:https://example.com/article-icon.xml');
  const forumFeedId = stableId('feed:https://example.com/forum-icon.xml');
  const videoFeedId = stableId('feed:https://example.com/video-icon.xml');
  const pictureFeedId = stableId('feed:https://example.com/picture-icon.xml');
  const feedIcon = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="8" fill="#ff5c00"/><text x="10" y="22" fill="white" font-size="16" font-family="Arial">F</text></svg>').toString('base64')}`;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    createdAt: '2026-07-03T00:00:00.000Z',
    updatedAt: '2026-07-03T00:00:00.000Z',
    settings: {},
    categories: [
      { id: articleCategoryId, name: '文章测试', order: 0 },
      { id: forumCategoryId, name: '社区测试', order: 1 },
      { id: videoCategoryId, name: '视频测试', order: 2 },
      { id: pictureCategoryId, name: '图片测试', order: 3 }
    ],
    feeds: [
      {
        id: articleFeedId,
        categoryId: articleCategoryId,
        title: 'Article Icon Feed',
        text: 'Article Icon Feed',
        xmlUrl: 'https://example.com/article-icon.xml',
        htmlUrl: 'https://example.com/article',
        iconUrl: feedIcon,
        status: 'ok',
        error: '',
        type: 'articles',
        unreadCount: 1,
        itemCount: 1,
        lastFetchedAt: ''
      },
      {
        id: forumFeedId,
        categoryId: forumCategoryId,
        title: 'Forum Icon Feed',
        text: 'Forum Icon Feed',
        xmlUrl: 'https://example.com/forum-icon.xml',
        htmlUrl: 'https://example.com/forum',
        iconUrl: feedIcon,
        status: 'ok',
        error: '',
        type: 'x',
        unreadCount: 1,
        itemCount: 1,
        lastFetchedAt: ''
      },
      {
        id: videoFeedId,
        categoryId: videoCategoryId,
        title: 'Video Icon Feed',
        text: 'Video Icon Feed',
        xmlUrl: 'https://example.com/video-icon.xml',
        htmlUrl: 'https://example.com/video',
        iconUrl: feedIcon,
        status: 'ok',
        error: '',
        type: 'videos',
        unreadCount: 1,
        itemCount: 1,
        lastFetchedAt: ''
      },
      {
        id: pictureFeedId,
        categoryId: pictureCategoryId,
        title: 'Picture Icon Feed',
        text: 'Picture Icon Feed',
        xmlUrl: 'https://example.com/picture-icon.xml',
        htmlUrl: 'https://example.com/picture',
        iconUrl: feedIcon,
        status: 'ok',
        error: '',
        type: 'pictures',
        unreadCount: 1,
        itemCount: 1,
        lastFetchedAt: ''
      }
    ],
    entries: [
      {
        id: 'e2e-article-unread',
        feedId: articleFeedId,
        title: 'Unread Article',
        type: 'articles',
        sourceTitle: 'Article Icon Feed',
        publishedAt: '2026-07-03T07:40:00.000Z',
        read: false,
        link: 'https://example.com/article',
        summary: 'Unread article summary',
        text: 'Unread article text',
        body: [{ t: 'p', zh: 'Unread article text', en: '' }]
      },
      {
        id: 'e2e-forum-unread',
        feedId: forumFeedId,
        title: 'Unread Forum',
        type: 'x',
        sourceTitle: 'Forum Icon Feed',
        publishedAt: '2026-07-03T07:50:00.000Z',
        read: false,
        link: 'https://example.com/forum',
        summary: 'Unread forum summary',
        text: 'Unread forum text',
        body: [{ t: 'p', zh: 'Unread forum text', en: '' }]
      },
      {
        id: 'e2e-video-unread',
        feedId: videoFeedId,
        title: 'Unread Video',
        type: 'videos',
        sourceTitle: 'Video Icon Feed',
        publishedAt: '2026-07-03T08:00:00.000Z',
        read: false,
        link: 'https://www.youtube.com/watch?v=testVideo01',
        videoUrl: 'https://www.youtube.com/watch?v=testVideo01',
        embedUrl: 'https://www.youtube-nocookie.com/embed/testVideo01?rel=0',
        imageUrl: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI2NDAiIGhlaWdodD0iMzYwIj48cmVjdCB3aWR0aD0iNjQwIiBoZWlnaHQ9IjM2MCIgZmlsbD0iI2ZmNWMwMCIvPjx0ZXh0IHg9IjIyMCIgeT0iMTkwIiBmaWxsPSJ3aGl0ZSIgZm9udC1zaXplPSI0OCI+VmlkZW88L3RleHQ+PC9zdmc+',
        body: []
      },
      {
        id: 'e2e-picture-unread',
        feedId: pictureFeedId,
        title: 'Unread Picture',
        type: 'pictures',
        sourceTitle: 'Picture Icon Feed',
        publishedAt: '2026-07-03T08:10:00.000Z',
        read: false,
        link: 'https://example.com/picture',
        imageUrl: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI2NDAiIGhlaWdodD0iNDgwIj48cmVjdCB3aWR0aD0iNjQwIiBoZWlnaHQ9IjQ4MCIgZmlsbD0iIzI1NjNlYiIvPjx0ZXh0IHg9IjIxMCIgeT0iMjUwIiBmaWxsPSJ3aGl0ZSIgZm9udC1zaXplPSI0OCI+UGljdHVyZTwvdGV4dD48L3N2Zz4=',
        body: []
      }
    ],
    briefs: [],
    smokeReports: []
  }));

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    const viewBadge = (label) => page.locator(`#viewTabs [aria-label="${label}"] .vt-badge`);

    await expect(viewBadge('全部')).toHaveText('4');
    await expect(viewBadge('文章')).toHaveText('1');
    await expect(viewBadge('社区')).toHaveText('1');
    await expect(viewBadge('视频')).toHaveText('1');
    await expect(viewBadge('图片')).toHaveText('1');

    await page.locator('[aria-label="文章"]').click();
    await page.locator('.art-item', { hasText: 'Unread Article' }).first().click();
    await expect(viewBadge('文章')).toHaveText('0');
    await expect(viewBadge('全部')).toHaveText('3');

    await page.locator('[aria-label="社区"]').click();
    await page.locator('.art-item', { hasText: 'Unread Forum' }).first().click();
    await expect(viewBadge('社区')).toHaveText('0');
    await expect(viewBadge('全部')).toHaveText('2');

    await page.locator('[aria-label="视频"]').click();
    const videoFeed = page.locator('#feedsBody .feed-item', { hasText: 'Video Icon Feed' }).first();
    await expect(videoFeed.locator('.feed-fav.has-icon img')).toBeVisible();
    await expect(videoFeed.locator('.feed-num')).toHaveText('1');
    const videoCard = page.locator('.video-card', { hasText: 'Unread Video' }).first();
    await expect(videoCard.locator('.media-unread-dot')).toBeVisible();
    await videoCard.click();
    await expect(page.locator('.video-watch')).toBeVisible();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.find((feed) => feed.id === videoFeedId)?.unreadCount;
    }).toBe(0);
    await expect(viewBadge('视频')).toHaveText('0');
    await expect(viewBadge('全部')).toHaveText('1');
    await page.locator('#videoClose').click();
    await expect(page.locator('.video-card', { hasText: 'Unread Video' }).locator('.media-unread-dot')).toHaveCount(0);

    await page.locator('[aria-label="图片"]').click();
    const pictureFeed = page.locator('#feedsBody .feed-item', { hasText: 'Picture Icon Feed' }).first();
    await expect(pictureFeed.locator('.feed-fav.has-icon img')).toBeVisible();
    await expect(pictureFeed.locator('.feed-num')).toHaveText('1');
    const pictureCard = page.locator('.pic-card', { hasText: 'Unread Picture' }).first();
    await expect(pictureCard.locator('.media-unread-dot')).toBeVisible();
    await pictureCard.click();
    await expect(page.locator('.pic-detail')).toContainText('Unread Picture');
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.find((feed) => feed.id === pictureFeedId)?.unreadCount;
    }).toBe(0);
    await expect(viewBadge('图片')).toHaveText('0');
    await expect(viewBadge('全部')).toHaveText('0');
    await page.locator('#btnPictureBack').click();
    await expect(page.locator('.pic-card', { hasText: 'Unread Picture' }).locator('.media-unread-dot')).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test('shows refresh busy state and prevents duplicate refresh clicks', async () => {
  let port = 0;
  let refreshRequests = 0;
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/slow.xml') refreshRequests += 1;
    setTimeout(() => {
      const baseUrl = `http://127.0.0.1:${port}`;
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>Slow Refresh Feed</title><link>${baseUrl}/site</link>
          <item><title>Slow refresh item</title><link>${baseUrl}/item</link><guid>slow-refresh-item</guid></item>
        </channel></rss>`);
    }, 350);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-refresh-state-'));
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await page.evaluate(async (url) => {
      const snapshot = await window.tidings.getSnapshot();
      await window.tidings.removeFeeds(snapshot.feedsRaw.map((feed) => feed.id));
      await window.tidings.addFeed({
        category: '刷新状态测试',
        title: 'Slow Refresh Feed',
        text: 'Slow Refresh Feed',
        xmlUrl: url,
        type: 'articles'
      });
    }, `http://127.0.0.1:${port}/slow.xml`);
    refreshRequests = 0;

    const refresh = page.locator('#btnRefresh');
    await refresh.click();
    await expect(refresh).toBeDisabled();
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    await expect(refresh).toHaveClass(/refreshing/);
    await refresh.click({ force: true });
    await page.waitForTimeout(100);
    expect(refreshRequests).toBe(1);
    await expect(page.locator('#toast')).toContainText('刷新完成：1 个可用，0 个异常');
    await expect(refresh).not.toBeDisabled();
    await expect(refresh).toHaveAttribute('aria-busy', 'false');
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('batch adds feed URLs from the discovery modal and shows per-item results', async () => {
  let port = 0;
  let okRequests = 0;
  const server = require('node:http').createServer((req, res) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (req.url === '/ok.xml') {
      okRequests += 1;
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>E2E Batch OK</title>
          <item><title>E2E Batch Item</title><link>${baseUrl}/item</link><guid>e2e-batch-item</guid></item>
        </channel></rss>`);
      return;
    }
    if (req.url === '/zhihu/people/activities/demoreader') {
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>DemoReader 的知乎动态</title>
          <item><title>Zhihu item</title><link>https://www.zhihu.com/people/demoreader</link><guid>zhihu-item</guid></item>
        </channel></rss>`);
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<html>not a feed</html>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-add-batch-'));
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, { TIDINGS_RSSHUB_BASE_URL: `http://127.0.0.1:${port}` })
  });
  try {
    const page = await app.firstWindow();
    const okUrl = `http://127.0.0.1:${port}/ok.xml`;
    const badUrl = `http://127.0.0.1:${port}/bad.html`;
    const zhihuUrl = 'https://www.zhihu.com/people/demoreader';
    await page.locator('#btnAdd').click();
    await expect(page.locator('.seg-btn')).toHaveCount(0);
    await expect(page.locator('#addModal')).not.toContainText('HTML 转 RSS');
    await expect(page.locator('#addModal')).not.toContainText('收件箱');
    await expect(page.locator('#addModal')).not.toContainText('关注用户');
    await expect(page.locator('#importOpmlTool')).toBeVisible();
    await expect(page.locator('.modal-tip-list')).toContainText('批量：每行一个地址');
    await page.locator('#addInput').fill(`${okUrl}\n${okUrl}#duplicate\n${zhihuUrl}\n${badUrl}`);
    await page.locator('#addSearch').click();
    await expect(page.locator('.add-progress-row.ok')).toHaveCount(2, { timeout: 20000 });
    await expect(page.locator('.add-progress-row.duplicate')).toContainText('已跳过重复');
    await expect(page.locator('.add-progress-row.ok', { hasText: '知乎' })).toBeVisible();
    await expect(page.locator('.add-progress-row.error')).toContainText('异常');
    await expect(page.locator('.add-progress-row.error')).toContainText('响应不是可解析');

    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    const okFeed = snapshot.feedsRaw.find((feed) => feed.xmlUrl === okUrl);
    const zhihuFeed = snapshot.feedsRaw.find((feed) => feed.xmlUrl === `http://127.0.0.1:${port}/zhihu/people/activities/demoreader`);
    const badFeed = snapshot.feedsRaw.find((feed) => feed.xmlUrl === badUrl);
    expect(okFeed.status).toBe('ok');
    expect(zhihuFeed.status).toBe('ok');
    expect(zhihuFeed.title).toBe('DemoReader 的知乎动态');
    expect(badFeed.status).toBe('error');
    expect(okRequests).toBe(1);
    await expect(page.locator('#toast')).toContainText('新增 2 个');
    await expect(page.locator('#toast')).toContainText('跳过重复 1 个');
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('discovers a relative feed from an HTML homepage', async () => {
  let port = 0;
  const server = require('node:http').createServer((req, res) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (req.url === '/site/index.html') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<head><link rel="alternate" type="application/rss+xml" href="./feed.xml"></head>');
      return;
    }
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>E2E Discovered Feed</title>
        <item><title>E2E Discovered Article</title><link>${baseUrl}/site/article</link><guid>e2e-discovered-article</guid></item>
      </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-feed-discovery-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const homepageUrl = `http://127.0.0.1:${port}/site/index.html`;
    const feedUrl = `http://127.0.0.1:${port}/site/feed.xml`;
    await page.locator('#btnAdd').click();
    await page.locator('#addInput').fill(homepageUrl);
    await page.locator('#addSearch').click();
    await expect(page.locator('#addModal')).not.toHaveClass(/open/, { timeout: 10000 });
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.map((feed) => ({ xmlUrl: feed.xmlUrl, status: feed.status, title: feed.title }));
    }).toEqual([{ xmlUrl: feedUrl, status: 'ok', title: 'E2E Discovered Feed' }]);
    await expect(page.locator('#feedsBody .feed-item')).toHaveCount(1);
    await expect(page.locator('#feedsBody .feed-item')).toContainText('E2E Discovered Feed');
    await expect(page.locator('#feedsBody .feed-item.feed-error')).toHaveCount(0);
    await expect(page.locator('.art-item', { hasText: 'E2E Discovered Article' })).toBeVisible();
    await expect(page.locator('#toast')).not.toContainText('响应不是可解析');
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('renders a GB2312 Feed without mojibake', async () => {
  const xml = `<?xml version="1.0" encoding="GB2312"?><rss version="2.0"><channel><title>金融投资</title>
    <item><title>快捷支付发力</title><link>http://example.com/article</link><description>经济观察网记者报道</description></item>
  </channel></rss>`;
  const server = require('node:http').createServer((_req, res) => {
    const body = iconv.encode(xml, 'gb2312');
    res.writeHead(200, { 'content-type': 'text/xml', 'content-length': body.length });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-gb2312-feed-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('#btnAdd').click();
    await page.locator('#addInput').fill(`http://127.0.0.1:${server.address().port}/finance/rss.xml`);
    await page.locator('#addSearch').click();
    await expect(page.locator('#addModal')).not.toHaveClass(/open/, { timeout: 10000 });
    await expect(page.locator('#feedsBody .feed-item')).toContainText('金融投资');
    await expect(page.locator('.art-item', { hasText: '快捷支付发力' })).toBeVisible();
    await expect(page.locator('#contentBody')).toContainText('经济观察网记者报道');
    await expect(page.locator('#app')).not.toContainText('�');
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('keeps abnormal subscriptions at the bottom of their category', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-feed-priority-'));
  const store = new JsonStore(dataDir);
  store.load();
  const add = (title, status) => {
    const feed = store.upsertFeed({
      category: '导入分类',
      title,
      xmlUrl: `https://example.com/${title}.xml`,
      type: 'articles'
    });
    store.updateFeed(feed.id, { status, error: status === 'error' ? 'HTTP 404' : '' });
  };
  add('异常一', 'error');
  add('正常', 'ok');
  add('异常二', 'error');
  add('正常二', 'ok');

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#feedsBody .feed-item')).toHaveCount(4);
    await expect(page.locator('#feedsBody .feed-item .feed-name')).toHaveText([
      '正常',
      '正常二',
      '异常一',
      '异常二'
    ]);
    await expect(page.locator('#feedsBody .feed-item.feed-error')).toHaveCount(2);
  } finally {
    await app.close();
  }
});

test('keeps each top-level view scoped to its own feed sources', async () => {
  const imageServer = require('node:http').createServer((req, res) => {
    if (req.url !== '/forum-comment.svg') {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.setHeader('content-type', 'image/svg+xml');
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#ff5c00"/></svg>');
  });
  await new Promise((resolve) => imageServer.listen(0, '127.0.0.1', resolve));
  const imageRoot = `http://127.0.0.1:${imageServer.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-view-scope-'));
  const file = path.join(dataDir, 'tidings-data.json');
  const articleCategoryId = stableId('cat:文章测试');
  const forumCategoryId = stableId('cat:论坛 / 社区');
  const articleFeedId = stableId('feed:https://example.com/articles.xml');
  const forumFeedId = stableId(`feed:${imageRoot}/v2ex-tech.xml`);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    settings: {},
    categories: [
      { id: articleCategoryId, name: '文章测试', order: 0 },
      { id: forumCategoryId, name: '论坛 / 社区', order: 1 }
    ],
    feeds: [
      {
        id: articleFeedId,
        categoryId: articleCategoryId,
        title: 'Article Scoped Feed',
        text: 'Article Scoped Feed',
        xmlUrl: 'https://example.com/articles.xml',
        htmlUrl: '',
        status: 'ok',
        error: '',
        type: 'articles',
        unreadCount: 1,
        itemCount: 1,
        lastFetchedAt: ''
      },
      {
        id: forumFeedId,
        categoryId: forumCategoryId,
        title: 'Legacy Forum Feed',
        text: 'Legacy Forum Feed',
        xmlUrl: `${imageRoot}/v2ex-tech.xml`,
        htmlUrl: 'https://www.v2ex.com/',
        status: 'ok',
        error: '',
        type: 'articles',
        unreadCount: 1,
        itemCount: 1,
        lastFetchedAt: ''
      }
    ],
    entries: [
      {
        id: 'article-scoped-entry',
        feedId: articleFeedId,
        title: 'Article Scoped Entry',
        type: 'articles',
        sourceTitle: 'Article Scoped Feed',
        publishedAt: '2026-07-01T08:00:00.000Z',
        read: false,
        body: []
      },
      {
        id: 'forum-scoped-entry',
        feedId: forumFeedId,
        title: 'Forum Scoped Entry',
        type: 'articles',
        sourceTitle: 'Legacy Forum Feed',
        publishedAt: '2026-07-01T09:00:00.000Z',
        read: false,
        body: [{ t: 'p', zh: '论坛正文' }],
        attachments: {
          forumComments: {
            type: 'forum-comments',
            status: 'ok',
            version: FORUM_COMMENT_VERSION,
            comments: [{
              floor: 1,
              author: 'alice',
              publishedAt: '1 分钟前',
              text: '第一条回复\n第二行',
              body: [
                { t: 'p', zh: '第一条回复\n第二行' },
                { t: 'p', zh: '行内表情仍在句子中', html: `行内表情 <img src="${imageRoot}/forum-comment.svg" class="emoji" alt=":smile:" width="20" height="20"> 仍在句子中` },
                { t: 'img', src: `${imageRoot}/forum-comment.svg` }
              ]
            }]
          }
        }
      }
    ],
    smokeReports: []
  }, null, 2));
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await page.locator('[aria-label="文章"]').click();
    await expect(page.locator('#feedsBody')).toContainText('Article Scoped Feed');
    await expect(page.locator('#feedsBody')).not.toContainText('Legacy Forum Feed');
    await expect(page.locator('#listBody')).toContainText('Article Scoped Entry');
    await expect(page.locator('#listBody')).not.toContainText('Forum Scoped Entry');
    await page.locator('[aria-label="社区"]').click();
    await expect(page.locator('#feedsBody')).toContainText('Legacy Forum Feed');
    await expect(page.locator('#listBody')).toContainText('Forum Scoped Entry');
    await page.locator('.art-item', { hasText: 'Forum Scoped Entry' }).click();
    await expect(page.locator('#contentBody')).toContainText('回帖 1');
    await expect(page.locator('#contentBody')).toContainText('第一条回复');
    await expect(page.locator('#contentBody')).toContainText('第二行');
    const inlineEmoji = page.locator('.forum-comment .article-inline-emoji');
    await expect(inlineEmoji).toHaveCount(1);
    await expect(inlineEmoji).not.toHaveClass(/article-image-frame/);
    await expect.poll(() => inlineEmoji.evaluate((node) => ({
      display: getComputedStyle(node).display,
      width: node.getBoundingClientRect().width,
      height: node.getBoundingClientRect().height
    }))).toMatchObject({ display: 'inline-block' });
    const emojiSize = await inlineEmoji.evaluate((node) => node.getBoundingClientRect());
    expect(emojiSize.width).toBeLessThanOrEqual(24);
    expect(emojiSize.height).toBeLessThanOrEqual(24);
    await inlineEmoji.click();
    await expect(page.locator('.image-viewer')).toHaveCount(0);
    const commentImage = page.locator('.forum-comment .article-image-frame .article-image');
    await expect(commentImage).toHaveAttribute('data-entry-id', 'forum-scoped-entry');
    await expect(commentImage).toHaveAttribute('loading', 'eager');
    await expect(commentImage).toHaveAttribute('fetchpriority', 'auto');
    await expect(commentImage.locator('xpath=..')).toHaveClass(/is-loaded/, { timeout: 8000 });
    await expect(commentImage).toHaveAttribute('src', /^blob:/);
  } finally {
    await app.close();
    await new Promise((resolve) => imageServer.close(resolve));
  }
});

test('edits subscription metadata and refresh interval in settings', async () => {
  test.setTimeout(60000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-feed-manager-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    ai: {
      activeProviderId: 'provider:style-test',
      providers: [{
        id: 'provider:style-test',
        name: 'Style Test Provider',
        provider: 'openai-compatible',
        enabled: true,
        endpoint: 'https://example.com/v1',
        apiKey: '',
        model: 'style-test-model',
        temperature: 0.2,
        providerOptions: {}
      }]
    }
  });
  const hackerFeedRecord = store.upsertFeed({
    category: '社区',
    title: 'Hacker News',
    xmlUrl: 'https://news.ycombinator.com/rss',
    type: 'x',
    tags: ['hn', 'forum']
  });
  store.upsertFeed({
    category: '视频测试',
    title: 'Video Test Feed',
    xmlUrl: 'https://example.com/video-test.xml',
    type: 'videos'
  });
  const articleFeedRecord = store.upsertFeed({
    category: '文章测试',
    title: 'Article Test Feed',
    xmlUrl: 'https://example.com/article-test.xml',
    type: 'articles'
  });
  store.upsertEntries(articleFeedRecord.id, [{
    id: 'feed-manager-latest',
    title: 'Latest layout entry',
    sourceTitle: 'Article Test Feed',
    link: 'https://example.com/article-test/latest',
    publishedAt: '2026-07-10T03:01:00.000Z',
    type: 'articles',
    body: []
  }]);
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await expect(page.locator('#contentBody')).toBeVisible();
    await page.locator('#btnSettings').click();
    await expect(page.locator('#settingsModal')).toHaveClass(/open/);
    await page.locator('[data-settings-tab="general"]').click();
    await expect(page.locator('[data-setting="general.refreshIntervalMinutes"]')).toHaveAttribute('min', '5');
    await page.locator('[data-setting="general.refreshIntervalMinutes"]').fill('1');
    await page.keyboard.press('Tab');
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.settings.general.refreshIntervalMinutes;
    }).toBe(5);
    await expect(page.locator('[data-setting="general.refreshIntervalMinutes"]')).toHaveValue('5');
    await page.locator('[data-setting="general.refreshIntervalMinutes"]').fill('15');
    await page.keyboard.press('Tab');
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.settings.general.refreshIntervalMinutes;
    }).toBe(15);
    await expect(page.locator('[data-setting="general.performanceMode"]')).toHaveValue('low');
    await expect(page.locator('[data-setting="general.performanceMode"] option')).toHaveText(['低占用模式', '平衡模式', '性能模式']);
    await expect(page.locator('[data-setting="general.performanceMode"]').locator('xpath=ancestor::div[contains(@class, "set-row")]').locator('.sr-desc')).toContainText('当前订阅、当前文章和可见图片始终优先加载');
    await page.locator('[data-setting="general.performanceMode"]').selectOption('low');
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.settings.general.performanceMode;
    }).toBe('low');
    await page.locator('[data-setting="general.performanceMode"]').selectOption('performance');
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.settings.general.performanceMode;
    }).toBe('performance');
    await expect(page.locator('[data-setting="general.initialUnreadWindowDays"]')).toHaveValue('7');
    await page.locator('[data-setting="general.initialUnreadWindowDays"]').selectOption('14');
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.settings.general.initialUnreadWindowDays;
    }).toBe(14);
    const refreshLayout = await page.locator('[data-setting="general.refreshIntervalMinutes"]').evaluate((input) => {
      const row = input.closest('.set-row');
      const main = row.querySelector('.sr-main').getBoundingClientRect();
      const control = input.getBoundingClientRect();
      return {
        mainWidth: main.width,
        controlWidth: control.width,
        rowHeight: row.getBoundingClientRect().height
      };
    });
    expect(refreshLayout.mainWidth).toBeGreaterThan(220);
    expect(refreshLayout.controlWidth).toBeLessThan(220);
    expect(refreshLayout.rowHeight).toBeLessThan(90);
    await expect(page.locator('[data-setting="general.dimRead"]')).toBeChecked();
    const generalRows = await page.locator('#settingsPane .sr-title').evaluateAll((rows) => rows.map((row) => row.textContent));
    expect(generalRows.indexOf('淡化已读条目')).toBeGreaterThan(generalRows.indexOf('标记已读的规则'));

    await page.locator('[data-settings-tab="feeds"]').click();
    await expect(page.locator('.feed-table-row.head')).toContainText('标题');
    await expect(page.locator('.feed-manager-heading')).toContainText('分类与视图修改会即时同步');
    await expect(page.locator('.feed-sortbar')).toHaveCount(0);
    await expect(page.locator('.feed-filter-main')).toBeVisible();
    await expect(page.locator('.feed-filter-search-row #feedSearchInput')).toBeVisible();
    await expect(page.locator('.feed-tags-input')).toHaveCount(0);
    await expect(page.locator('[data-feed-field="tags"]')).toHaveCount(0);
    const feedFilterLayout = await page.locator('.feed-filter-bar').evaluate((bar) => {
      const main = bar.querySelector('.feed-filter-main').getBoundingClientRect();
      const search = bar.querySelector('.feed-filter-search-row').getBoundingClientRect();
      const input = bar.querySelector('#feedSearchInput').getBoundingClientRect();
      return {
        mainTop: main.top,
        searchBottom: search.bottom,
        inputWidth: input.width,
        barWidth: bar.getBoundingClientRect().width
      };
    });
    expect(feedFilterLayout.searchBottom).toBeLessThanOrEqual(feedFilterLayout.mainTop);
    expect(feedFilterLayout.inputWidth).toBeGreaterThan(feedFilterLayout.barWidth * 0.92);
    const preservedDuringComposition = await page.locator('#feedSearchInput').evaluate((input) => {
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      input.value = '黑客';
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '客', isComposing: true }));
      const preserved = document.activeElement === input && document.querySelector('#feedSearchInput') === input;
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '黑客' }));
      return preserved;
    });
    expect(preservedDuringComposition).toBe(true);
    await expect(page.locator('#feedSearchInput')).toHaveValue('黑客');
    await page.locator('#feedSearchInput').fill('');
    const latestLayout = await page.locator(`[data-feed-id="${articleFeedRecord.id}"] .feed-latest`).evaluate((node) => ({
      whiteSpace: getComputedStyle(node).whiteSpace,
      lines: node.getClientRects().length,
      height: node.getBoundingClientRect().height
    }));
    expect(latestLayout.whiteSpace).toBe('nowrap');
    expect(latestLayout.lines).toBe(1);
    expect(latestLayout.height).toBeLessThan(24);
    await expect(page.locator('[data-feed-edit]')).toHaveCount(0);
    const titleSort = page.locator('[data-feed-sort="name"]');
    await expect(titleSort).toHaveAttribute('data-sort-state', 'none');
    await titleSort.click();
    await expect(titleSort).toHaveAttribute('data-sort-state', 'asc');
    await titleSort.click();
    await expect(titleSort).toHaveAttribute('data-sort-state', 'desc');
    await titleSort.click();
    await expect(titleSort).toHaveAttribute('data-sort-state', 'none');
    await page.locator('#feedViewFilter').selectOption('videos');
    await expect(page.locator('.feed-table-row[data-feed-id]').first().locator('[data-feed-field="type"]')).toHaveValue('videos');
    await page.locator('#feedViewFilter').selectOption('all');
    const firstCategoryValue = await page.locator('#feedCategoryFilter option').nth(1).getAttribute('value');
    await page.locator('#feedCategoryFilter').selectOption(firstCategoryValue);
    await expect(page.locator('.feed-table-row[data-feed-id]').first().locator('[data-feed-field="category"]')).toHaveValue(firstCategoryValue);
    await page.locator('#feedCategoryFilter').selectOption('all');
    await page.locator('#feedSearchInput').fill('Ｈａｃｋｅｒ Ｎｅｗｓ');
    await expect(page.locator('.feed-table-row[data-feed-id]')).toHaveCount(1);
    await expect(page.locator('.feed-table-row[data-feed-id]')).toContainText('Hacker News');
    await page.locator('#feedSearchInput').fill('Hacker News');
    const hackerRow = page.locator(`.feed-table-row[data-feed-id="${hackerFeedRecord.id}"]`);
    await expect(hackerRow).toBeVisible();
    await hackerRow.locator('[data-feed-field="category"]').selectOption({ label: '社区' });
    await hackerRow.locator('[data-feed-field="type"]').selectOption({ label: '文章' });
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      const feed = snapshot.feedsRaw.find((item) => item.title === 'Hacker News');
      return `${feed?.categoryName || ''}|${feed?.type || ''}`;
    }).toBe('社区|articles');
    await expect(hackerRow.locator('.feed-sync-state')).toHaveText('已同步');
    await page.keyboard.press('Escape');

    await page.locator('[aria-label="文章"]').click();
    const hackerFeed = page.locator('.feed-item', { hasText: 'Hacker News' }).first();
    await expect(hackerFeed).toBeVisible();
    await hackerFeed.click({ button: 'right' });
    await expect(page.locator('.context-menu')).toContainText('复制 RSS 地址');
    await expect(page.locator('.context-menu')).toContainText('切换视图');
    await expect(page.locator('.context-menu')).toContainText('编辑订阅');
    await expect(page.locator('.context-menu')).toContainText('取消订阅');
    await expect(page.locator('.context-menu')).toContainText('添加订阅源到列表');
    await expect(page.locator('.context-menu')).toContainText('移动至分类');
    const switchViewSummary = page.locator('.context-menu .context-submenu summary', { hasText: '切换视图' });
    await switchViewSummary.click();
    await switchViewSummary.locator('..').locator('button').filter({ hasText: /^图片$/ }).click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      const feed = snapshot.feedsRaw.find((item) => item.title === 'Hacker News');
      return `${feed?.type || ''}|${feed?.manualType || false}`;
    }).toBe('pictures|true');
    await page.locator('[aria-label="图片"]').click();
    await expect(page.locator('#feedsBody')).toContainText('Hacker News');

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();

    await page.locator('#feedSearchInput').fill('');
    await page.locator('#feedViewFilter').selectOption('all');
    await page.locator('#feedCategoryFilter').selectOption('all');
    const firstRowId = await page.locator('.feed-table-row[data-feed-id]').nth(0).getAttribute('data-feed-id');
    const secondRowId = await page.locator('.feed-table-row[data-feed-id]').nth(1).getAttribute('data-feed-id');
    await page.locator('.feed-table-row[data-feed-id]').nth(0).locator('[data-feed-select]').check();
    await page.locator('.feed-table-row[data-feed-id]').nth(1).locator('[data-feed-select]').check();
    await expect(page.locator('.feed-selection-bar')).toContainText('2 项已选中');
    await page.locator('[data-feed-bulk-view]').selectOption('articles');
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      const feeds = snapshot.feedsRaw.filter((item) => [firstRowId, secondRowId].includes(item.id));
      return feeds.map((item) => item.type).sort().join('|');
    }).toBe('articles|articles');
    await page.locator('[data-feed-bulk-category]').selectOption({ label: '社区' });
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      const feeds = snapshot.feedsRaw.filter((item) => [firstRowId, secondRowId].includes(item.id));
      return feeds.map((item) => item.categoryName).sort().join('|');
    }).toBe('社区|社区');
    await page.locator('[data-feed-bulk-delete]').click();
    await expect(page.locator('.confirm-dialog')).toContainText('删除选中的订阅源');
    await page.locator('[data-confirm-cancel]').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.some((item) => item.id === firstRowId) && snapshot.feedsRaw.some((item) => item.id === secondRowId);
    }).toBe(true);
    await page.locator('[data-feed-bulk-delete]').click();
    await page.locator('[data-confirm-ok]').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return `${snapshot.feedsRaw.some((item) => item.id === firstRowId)}|${snapshot.feedsRaw.some((item) => item.id === secondRowId)}`;
    }).toBe('false|false');

    await page.locator('[data-settings-tab="aiProviders"]').click();
    await expect(page.locator('#btnAiProviderSave')).toHaveClass(/filled/);
    const providerButtons = await page.evaluate(() => {
      const style = (selector) => {
        const value = getComputedStyle(document.querySelector(selector));
        return { background: value.backgroundColor, color: value.color, border: value.borderColor };
      };
      return {
        save: style('#btnAiProviderSave'),
        test: style('#btnAiProviderTest'),
        copy: style('#btnAiProviderCopy'),
        remove: style('#btnAiProviderDelete')
      };
    });
    expect(providerButtons.save.background).toBe('rgb(255, 92, 0)');
    expect(providerButtons.test.color).toBe('rgb(255, 92, 0)');
    expect(providerButtons.copy.background).not.toBe(providerButtons.save.background);
    expect(providerButtons.remove.background).not.toBe(providerButtons.save.background);
  } finally {
    await app.close();
  }
});

test('manages imported categories from settings and the sidebar while keeping RSS URLs visibly locked', async () => {
  test.setTimeout(60000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-category-manager-'));
  const store = new JsonStore(dataDir);
  store.load();
  const renameFeed = store.upsertFeed({ category: 'Imported blogs', title: 'Rename feed', xmlUrl: 'https://example.com/rename.xml', type: 'articles' });
  const moveFeed = store.upsertFeed({ category: 'Move group', title: 'Move feed', xmlUrl: 'https://example.com/move.xml', type: 'articles' });
  const removeFeed = store.upsertFeed({ category: 'Remove group', title: 'Remove feed', xmlUrl: 'https://example.com/remove.xml', type: 'articles' });
  const moveCategoryId = store.getData().feeds.find((feed) => feed.id === moveFeed.id).categoryId;
  const removeCategoryId = store.getData().feeds.find((feed) => feed.id === removeFeed.id).categoryId;
  store.upsertEntries(renameFeed.id, [{ id: 'rename-entry', title: 'Rename entry', type: 'articles', body: [] }]);
  store.upsertEntries(moveFeed.id, [{ id: 'move-entry', title: 'Move entry', type: 'articles', body: [] }]);
  store.upsertEntries(removeFeed.id, [{ id: 'remove-entry', title: 'Remove entry', type: 'articles', body: [] }]);
  for (let index = 0; index < 22; index += 1) {
    store.upsertFeed({ category: `Extra category ${index}`, title: `Extra feed ${index}`, xmlUrl: `https://example.com/extra-${index}.xml`, type: 'articles' });
  }

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();
    await page.locator('#settingsManageCategories').click();
    await expect(page.locator('.category-manager-dialog')).toContainText('分类管理');
    await expect(page.locator('.category-manager-row')).toHaveCount(20);
    await page.locator('[data-category-manager-next]').click();
    await expect(page.locator('.category-manager-row')).toHaveCount(5);
    await page.locator('[data-category-manager-previous]').click();
    await expect(page.locator('.category-manager-row')).toHaveCount(20);
    const importedRow = page.locator('.category-manager-row', { hasText: 'Imported blogs' });
    await expect(importedRow).toContainText('1 个订阅源');
    await importedRow.locator('[data-category-manager-rename]').click();
    await page.locator('[data-category-rename-input]').fill('Renamed blogs');
    await page.locator('[data-confirm-ok]').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.find((feed) => feed.id === renameFeed.id)?.categoryName;
    }).toBe('Renamed blogs');

    await page.locator('#settingsManageCategories').click();
    await page.locator('.category-manager-row', { hasText: 'Renamed blogs' }).locator('[data-category-manager-view]').selectOption('pictures');
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      const feed = snapshot.feedsRaw.find((item) => item.id === renameFeed.id);
      const entries = await page.evaluate((feedId) => window.tidings.queryEntries({ view: 'pictures', feedIds: [feedId] }), renameFeed.id);
      return `${feed?.type}|${feed?.manualType}|${entries.items.some((entry) => entry.id === 'rename-entry')}`;
    }).toBe('pictures|true|true');

    await page.keyboard.press('Escape');
    const moveCategory = page.locator(`.feed-group[data-category-id="${moveCategoryId}"]`);
    await moveCategory.click({ button: 'right' });
    await expect(page.locator('.context-menu')).toContainText('重命名分类');
    await expect(page.locator('.context-menu')).toContainText('更改为其他视图');
    await expect(page.locator('.context-menu')).toContainText('取消分类');
    await page.locator('.context-menu button', { hasText: '重命名分类' }).click();
    await page.locator('[data-category-rename-input]').fill('Moved group');
    await page.locator('[data-confirm-ok]').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.find((feed) => feed.id === moveFeed.id)?.categoryName;
    }).toBe('Moved group');
    await moveCategory.click({ button: 'right' });
    await page.locator('.context-submenu summary', { hasText: '更改为其他视图' }).click();
    await page.locator('.context-submenu button').filter({ hasText: /^社区$/ }).click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.find((feed) => feed.id === moveFeed.id)?.type;
    }).toBe('x');
    await moveCategory.click({ button: 'right' });
    await page.locator('.context-menu button', { hasText: '取消分类' }).click();
    await expect(page.locator('.category-remove-dialog')).toContainText('请选择如何处理');
    await page.locator('[data-category-remove="move-to-default"]').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.find((feed) => feed.id === moveFeed.id)?.categoryName;
    }).toBe('默认分类');
    await expect.poll(async () => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => !!snapshot.content['move-entry']))).toBe(true);

    await page.locator('[aria-label="全部"]').click();
    const removeCategory = page.locator(`.feed-group[data-category-id="${removeCategoryId}"]`);
    await removeCategory.click({ button: 'right' });
    await page.locator('.context-menu button', { hasText: '取消分类' }).click();
    await page.locator('[data-category-remove="unsubscribe-all"]').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return `${snapshot.feedsRaw.some((feed) => feed.id === removeFeed.id)}|${!!snapshot.content['remove-entry']}`;
    }).toBe('false|false');

    const movedFeedRow = page.locator('.feed-item', { hasText: 'Move feed' });
    await movedFeedRow.click({ button: 'right' });
    await page.locator('.context-menu button', { hasText: '编辑订阅' }).click();
    const rssInput = page.locator('.rss-readonly');
    await expect(rssInput).toHaveAttribute('readonly', '');
    await expect(rssInput).toHaveAttribute('aria-readonly', 'true');
    await expect(page.locator('.rss-readonly-field')).toContainText('订阅地址不可修改');
    const rssStyle = await rssInput.evaluate((input) => ({
      cursor: getComputedStyle(input).cursor,
      background: getComputedStyle(input).backgroundColor,
      editable: !input.readOnly
    }));
    expect(rssStyle.cursor).toBe('not-allowed');
    expect(rssStyle.editable).toBe(false);
    expect(rssStyle.background).not.toBe('rgba(0, 0, 0, 0)');
    await page.locator('[data-confirm-cancel]').click();

    await page.evaluate(() => window.tidings.updateSettings({
      general: { language: 'en-US' },
      appearance: { theme: 'dark' }
    }));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="feeds"]').click();
    await page.locator('#settingsManageCategories').click();
    await expect(page.locator('.category-manager-dialog')).toContainText('Category management');
    await expect(page.locator('.category-manager-dialog')).toContainText('Renamed blogs');
    const darkDialog = await page.locator('.category-manager-dialog').evaluate((dialog) => ({
      background: getComputedStyle(dialog).backgroundColor,
      color: getComputedStyle(dialog).color
    }));
    expect(darkDialog.background).not.toBe('rgb(255, 255, 255)');
    expect(darkDialog.background).not.toBe(darkDialog.color);
  } finally {
    await app.close();
  }
});

test('keeps feed and article move-category menus bounded and scrollable with 2000 categories', async () => {
  test.setTimeout(60000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-context-category-scale-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: 'Category 0000', title: 'Scale feed', xmlUrl: 'https://example.com/scale.xml' });
  store.upsertEntries(feed.id, [{ id: 'scale-entry', title: 'Scale entry', type: 'articles', body: [] }]);
  store.withSaveBatchSync(() => {
    for (let index = 1; index < 2000; index += 1) store.upsertCategory(`Category ${String(index).padStart(4, '0')}`);
  });
  store.save({ immediate: true });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const feedRow = page.locator(`.feed-item[data-feed-id="${feed.id}"]`);
    const menuPerformance = await feedRow.evaluate(async (node) => {
      const durations = [];
      const longTasks = [];
      const observer = new PerformanceObserver((list) => {
        longTasks.push(...list.getEntries().map((entry) => entry.duration));
      });
      observer.observe({ type: 'longtask' });
      for (let sample = 0; sample < 20; sample += 1) {
        const start = performance.now();
        node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }));
        durations.push(performance.now() - start);
        await new Promise((resolve) => setTimeout(resolve, 0));
        document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      observer.disconnect();
      durations.sort((a, b) => a - b);
      return { p95: durations[Math.ceil(durations.length * 0.95) - 1], longTasks };
    });
    expect(menuPerformance.p95).toBeLessThan(100);
    expect(menuPerformance.longTasks.filter((duration) => duration > 50)).toEqual([]);
    await feedRow.click({ button: 'right' });
    const menu = page.locator('.context-menu');
    const moveSummary = menu.locator('.context-submenu summary', { hasText: '移动至分类' });
    const viewSummary = menu.locator('.context-submenu summary', { hasText: '切换视图' });
    await viewSummary.dispatchEvent('mouseenter');
    await expect(menu.locator('.context-submenu[open]')).toHaveCount(0);
    await moveSummary.hover();
    const flyout = moveSummary.locator('..').locator(':scope > .context-submenu-flyout');
    const viewport = flyout.locator('.context-submenu-viewport');
    await expect(viewport).toBeVisible();
    await expect.poll(() => menu.locator('.context-submenu-item').count()).toBeLessThanOrEqual(13);
    await expect.poll(() => menu.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return rect.top >= 8 && rect.bottom <= window.innerHeight - 8;
    })).toBe(true);
    await expect.poll(() => flyout.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const menuRect = node.closest('.context-menu').getBoundingClientRect();
      return {
        fullyVisible: rect.top >= 8 && rect.right <= window.innerWidth - 8
          && rect.bottom <= window.innerHeight - 8 && rect.left >= 8,
        separateColumn: rect.left >= menuRect.right - 1 || rect.right <= menuRect.left + 1
      };
    })).toEqual({ fullyVisible: true, separateColumn: true });
    await viewport.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    const lastCategory = menu.locator('.context-submenu-item', { hasText: /^Category 1999$/ });
    await expect(lastCategory).toBeVisible();
    if (process.env.TIDINGS_VISUAL_DIR) {
      fs.mkdirSync(process.env.TIDINGS_VISUAL_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'context-category-menu-light.png') });
    }
    await lastCategory.click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.find((item) => item.id === feed.id)?.categoryName;
    }).toBe('Category 1999');

    await page.evaluate(() => window.tidings.updateSettings({ appearance: { theme: 'dark' } }));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const article = page.locator('.art-item[data-entry-id="scale-entry"]');
    await article.evaluate((node) => node.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      clientX: window.innerWidth - 12,
      clientY: 160
    })));
    const articleMenu = page.locator('.context-menu');
    const articleMoveSummary = articleMenu.locator('.context-submenu summary', { hasText: '移动至分类' });
    await articleMoveSummary.click();
    const articleFlyout = articleMoveSummary.locator('..').locator(':scope > .context-submenu-flyout');
    await expect(articleFlyout.locator('.context-submenu-viewport')).toBeVisible();
    await expect.poll(() => articleMenu.locator('.context-submenu-item').count()).toBeLessThanOrEqual(13);
    await expect(articleFlyout).toHaveAttribute('data-side', 'left');
    await expect.poll(() => articleFlyout.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const menuRect = node.closest('.context-menu').getBoundingClientRect();
      return rect.right <= menuRect.left + 1 && rect.top >= 8 && rect.bottom <= window.innerHeight - 8;
    })).toBe(true);
    await expect(articleMenu).not.toHaveCSS('background-color', 'rgb(255, 255, 255)');
    if (process.env.TIDINGS_VISUAL_DIR) {
      await page.screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'context-category-menu-dark.png') });
    }
    await articleMenu.locator('.context-submenu-item', { hasText: /^Category 0000$/ }).click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.find((item) => item.id === feed.id)?.categoryName;
    }).toBe('Category 0000');
  } finally {
    await app.close();
  }
});

test('deduplicates overlapping subscriptions in the global timeline and marks the group read together', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-dedupe-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feeds = [
    store.upsertFeed({ category: '资讯', title: '36氪快讯', xmlUrl: 'https://36kr.com/feed-newsflash', type: 'articles' }),
    store.upsertFeed({ category: '资讯', title: '36氪', xmlUrl: 'https://36kr.com/feed', type: 'articles' }),
    store.upsertFeed({ category: '资讯', title: '36氪 HTTP', xmlUrl: 'http://www.36kr.com/feed', type: 'articles' })
  ];
  feeds.forEach((feed, index) => store.upsertEntries(feed.id, [{
    id: `e2e-overlap-${index}`,
    title: index === 1 ? '高盛称套利交易当前处境为2000年以来最佳-36氪' : '高盛称套利交易当前处境为2000年以来最佳',
    sourceTitle: '36氪',
    link: 'https://36kr.com/newsflashes/9000000000000001?f=rss',
    publishedAt: '2026-07-10T07:55:50.000Z',
    type: 'articles',
    body: []
  }]));
  store.updateEntry('e2e-overlap-1', { read: true });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#listBody .art-item', { hasText: '高盛称套利交易当前处境为2000年以来最佳' })).toHaveCount(1);
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      const item = snapshot.articles.all.items.find((entry) => /高盛称套利交易/.test(entry.title));
      return `${item?.feedIds?.length || 0}|${item?.duplicateIds?.length || 0}|${item?.unread}`;
    }).toBe('3|3|true');

    await page.locator('#btnMarkAllRead').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return feeds.map((feed) => snapshot.feedsRaw.find((item) => item.id === feed.id)?.unreadCount).join('|');
    }).toBe('0|0|0');
  } finally {
    await app.close();
  }
});

test('reconciles badges after mutating a canonical group with truncated copies', async () => {
  test.setTimeout(30000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-truncated-copies-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { markReadRule: 'scroll' } });
  const feeds = [];
  store.withSaveBatchSync(() => {
    for (let index = 0; index < 65; index += 1) {
      const feed = store.upsertFeed({
        category: 'Truncated copies',
        title: `Copy Feed ${String(index).padStart(2, '0')}`,
        xmlUrl: `https://example.com/truncated-copy-${index}.xml`,
        type: 'articles'
      });
      feeds.push(feed);
      store.upsertEntries(feed.id, [{
        id: `truncated-copy-${index}`,
        title: 'Canonical group beyond copy summary limit',
        sourceTitle: feed.title,
        link: 'https://example.com/canonical-group',
        publishedAt: '2026-08-25T08:00:00.000Z',
        type: 'articles',
        read: false,
        body: []
      }]);
    }
    store.updateEntry('truncated-copy-64', { starred: true });
  });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#listBody .art-item', { hasText: 'Canonical group beyond copy summary limit' })).toHaveCount(1);
    const projection = await page.evaluate(() => {
      const item = currentListItems().find((entry) => entry.title === 'Canonical group beyond copy summary limit');
      return { id: item?.id, copies: item?.copies?.length, totalCopyCount: item?.totalCopyCount, hasMoreCopies: item?.hasMoreCopies };
    });
    expect(projection).toMatchObject({ copies: 64, totalCopyCount: 65, hasMoreCopies: true });
    expect(projection.id).toBeTruthy();
    await expect(page.locator('[data-feed-action="favorite"] .ffe-num')).toHaveText('1');

    await page.evaluate((id) => markRead(id, true, { silent: true }), projection.id);
    await expect.poll(() => page.evaluate(() => (appData.feeds.articles || [])
      .filter((row) => row.type === 'feed')
      .map((row) => row.num))).toEqual(new Array(feeds.length).fill(0));

    await page.evaluate((id) => markEntriesRead([id], false, { silent: true }), projection.id);
    await expect.poll(() => page.evaluate(() => (appData.feeds.articles || [])
      .filter((row) => row.type === 'feed')
      .map((row) => row.num))).toEqual(new Array(feeds.length).fill(1));

    await page.evaluate((id) => toggleArticleStar(id), projection.id);
    await expect(page.locator('[data-feed-action="favorite"] .ffe-num')).toHaveText('');
    await expect.poll(() => page.evaluate((id) => window.tidings.queryEntries({
      view: 'articles',
      starred: true,
      limit: 10,
      consumer: 'truncated-copy-e2e'
    }).then((result) => result.items.some((item) => item.id === id)), projection.id)).toBe(false);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps reading progress and read-state writes while live refresh completes', async () => {
  let port = 0;
  const server = require('node:http').createServer((_req, res) => {
    setTimeout(() => {
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      const paragraphs = Array.from({ length: 48 }, (_, index) => `<p>Refresh paragraph ${index + 1} keeps the reader tall enough for deterministic scroll restoration.</p>`).join('');
      res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Live Refresh</title><link>http://127.0.0.1:${port}/</link><item><title>Live refresh entry</title><link>http://127.0.0.1:${port}/entry</link><guid>live-refresh-entry</guid><pubDate>${new Date().toUTCString()}</pubDate><description><![CDATA[${paragraphs}]]></description></item></channel></rss>`);
    }, 450);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-refresh-progress-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { markReadRule: 'scroll' } });
  store.upsertFeed({ category: '刷新测试', title: 'Live Refresh', xmlUrl: `http://127.0.0.1:${port}/feed.xml`, type: 'articles' });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('#btnRefresh').click();
    await expect(page.locator('#refreshStatus')).toBeHidden({ timeout: 5000 });
    await page.locator('.art-item', { hasText: 'Live refresh entry' }).click();
    await expect(page.locator('.cb-body p')).toHaveCount(48);

    await page.locator('#btnRefresh').click();
    await expect(page.locator('#refreshStatus')).toBeVisible();
    await expect(page.locator('#refreshStatus')).toContainText('正在刷新 0/1');
    await expect(page.locator('#btnRefresh')).toBeDisabled();
    await expect(page.locator('#btnMarkAllRead')).toBeEnabled();
    const reading = await page.locator('#contentBody').evaluate((node) => {
      node.scrollTop = Math.min(900, Math.max(0, node.scrollHeight - node.clientHeight));
      node.dispatchEvent(new Event('scroll'));
      return { top: node.scrollTop, max: node.scrollHeight - node.clientHeight };
    });
    expect(reading.top).toBeGreaterThan(160);
    const activeEntryId = await page.locator('.art-item.active').getAttribute('data-entry-id');
    await expect.poll(() => page.evaluate((id) => window.tidings.getEntryDetail(id).then((entry) => entry.read), activeEntryId)).toBe(true);

    await expect(page.locator('#refreshStatus')).toBeHidden({ timeout: 5000 });
    await expect(page.locator('#btnMarkAllRead')).toBeEnabled();
    await expect(page.locator('#listBody')).toContainText('Live refresh entry');
    await expect.poll(() => page.locator('#contentBody').evaluate((node) => node.scrollTop)).toBeGreaterThan(reading.top - 60);
    await expect.poll(() => page.evaluate((id) => window.tidings.getEntryDetail(id).then((entry) => entry.read), activeEntryId)).toBe(true);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('hides automatic refresh chrome while keeping manual refresh available with live progress', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-refresh-presentation-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.upsertFeed({
    category: '后台刷新', title: 'Background menu feed',
    xmlUrl: 'https://example.com/background-menu.xml', type: 'articles'
  });
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const refresh = page.locator('#btnRefresh');
    const status = page.locator('#refreshStatus');
    await expect(refresh).toHaveAttribute('data-fast-tooltip-wired', '1');
    await expect(refresh).toHaveAttribute('aria-busy', 'false');

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:refreshProgress', {
        active: true,
        sources: ['scheduled'],
        total: 174,
        completed: 31,
        ok: 31,
        failed: 0,
        inFlight: 8
      });
    });
    await expect(status).toBeHidden();
    await expect(refresh).toBeEnabled();
    await expect(refresh).not.toHaveClass(/(?:^|\s)refreshing(?:\s|$)/);
    await expect(refresh).not.toHaveClass(/background-refreshing/);
    await expect(refresh).toHaveAttribute('aria-label', '刷新全量订阅源');
    await expect(refresh).toHaveAttribute('aria-busy', 'false');
    await page.evaluate(() => {
      window.__scheduledSilentRefreshButton = document.querySelector('#btnRefresh');
      window.__scheduledSilentStatus = document.querySelector('#refreshStatus');
      window.__scheduledSilentActiveTab = document.querySelector('#viewTabs .view-tab.active');
    });
    const feed = page.locator('.feed-item', { hasText: 'Background menu feed' }).first();
    await feed.click({ button: 'right' });
    const contextRefresh = page.locator('.context-menu button', { hasText: '刷新此订阅' });
    await expect(contextRefresh).toBeEnabled();
    await page.keyboard.press('Escape');
    if (process.env.TIDINGS_VISUAL_DIR) {
      fs.mkdirSync(process.env.TIDINGS_VISUAL_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(process.env.TIDINGS_VISUAL_DIR, 'scheduled-refresh-silent-light.png'),
        fullPage: true
      });
      await page.evaluate(() => window.tidings.updateSettings({ appearance: { theme: 'dark' } }));
      await page.reload();
      await expect(refresh).toHaveAttribute('data-fast-tooltip-wired', '1');
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0].webContents.send('tidings:refreshProgress', {
          active: true,
          sources: ['scheduled'],
          total: 174,
          completed: 31,
          ok: 31,
          failed: 0,
          inFlight: 8
        });
      });
      await expect(status).toBeHidden();
      await page.screenshot({
        path: path.join(process.env.TIDINGS_VISUAL_DIR, 'scheduled-refresh-silent-dark.png'),
        fullPage: true
      });
      await page.evaluate(() => {
        window.__scheduledSilentRefreshButton = document.querySelector('#btnRefresh');
        window.__scheduledSilentStatus = document.querySelector('#refreshStatus');
        window.__scheduledSilentActiveTab = document.querySelector('#viewTabs .view-tab.active');
      });
    }

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:refreshProgress', {
        active: true,
        sources: ['scheduled'],
        total: 174,
        completed: 112,
        ok: 112,
        failed: 0,
        inFlight: 8
      });
    });
    await expect(status).toBeHidden();
    await expect(refresh).toBeEnabled();
    await expect(refresh).toHaveAttribute('aria-label', '刷新全量订阅源');

    for (let cycle = 0; cycle < 2; cycle += 1) {
      await app.evaluate(({ BrowserWindow }, index) => {
        const window = BrowserWindow.getAllWindows()[0];
        window.webContents.send('tidings:refreshProgress', {
          active: false,
          sources: [],
          lastCompletedSource: 'scheduled',
          total: 174,
          completed: 174,
          ok: 174,
          failed: 0,
          inFlight: 0
        });
        window.webContents.send('tidings:refreshProgress', {
          active: true,
          sources: ['scheduled'],
          total: 7 + index,
          completed: 0,
          ok: 0,
          failed: 0,
          inFlight: 1
        });
      }, cycle);
      await expect(status).toBeHidden();
      await expect(refresh).toBeEnabled();
      await expect(refresh).toHaveAttribute('aria-busy', 'false');
    }
    await expect.poll(() => page.evaluate(() => ({
      sameRefreshButton: document.querySelector('#btnRefresh') === window.__scheduledSilentRefreshButton,
      sameStatus: document.querySelector('#refreshStatus') === window.__scheduledSilentStatus,
      sameActiveTab: document.querySelector('#viewTabs .view-tab.active') === window.__scheduledSilentActiveTab
    }))).toEqual({ sameRefreshButton: true, sameStatus: true, sameActiveTab: true });

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:refreshProgress', {
        active: true,
        sources: ['import'],
        total: 174,
        completed: 24,
        ok: 23,
        failed: 1,
        inFlight: 4
      });
    });
    await expect(status).toBeVisible();
    await expect(status).toContainText('正在刷新 24/174');
    await expect(refresh).toBeDisabled();
    await expect(refresh).toHaveClass(/(?:^|\s)refreshing(?:\s|$)/);

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tidings:refreshProgress', {
        active: true,
        sources: ['manual'],
        total: 174,
        completed: 112,
        ok: 112,
        failed: 0,
        inFlight: 8
      });
    });
    await expect(status).toBeVisible();
    await expect(status).toContainText('正在刷新 112/174');
    await expect(refresh).toBeDisabled();
    await expect(refresh).toHaveClass(/(?:^|\s)refreshing(?:\s|$)/);
    await expect(refresh).not.toHaveClass(/background-refreshing/);
    if (process.env.TIDINGS_VISUAL_DIR) {
      await page.screenshot({
        path: path.join(process.env.TIDINGS_VISUAL_DIR, 'manual-refresh-progress-dark.png'),
        fullPage: true
      });
    }
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('applies a shorter refresh interval immediately and lets manual refresh adopt the real scheduled request', async () => {
  test.setTimeout(60000);
  const requestPaths = [];
  let markRequestStarted;
  const requestStarted = new Promise((resolve) => { markRequestStarted = resolve; });
  let releaseResponse;
  const responseGate = new Promise((resolve) => { releaseResponse = resolve; });
  const server = require('node:http').createServer(async (req, res) => {
    requestPaths.push(req.url);
    if (req.url === '/feed.xml') markRequestStarted();
    await responseGate;
    res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Automatic interval feed</title><link>https://example.com/</link><item><guid>automatic-interval-entry</guid><title>Arrived from automatic interval refresh</title><link>https://example.com/automatic-interval-entry</link><pubDate>${new Date().toUTCString()}</pubDate><description>Automatic refresh completed and remained visually silent.</description></item></channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-automatic-interval-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { refreshIntervalMinutes: 30 } });
  const feed = store.upsertFeed({
    category: '自动刷新', title: 'Automatic interval feed',
    xmlUrl: `http://127.0.0.1:${server.address().port}/feed.xml`, type: 'articles'
  });
  feed.lastFetchedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  feed.nextRefreshAt = new Date(Date.now() + 20 * 60 * 1000).toISOString();
  store.save({ immediate: true });

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, {
      TIDINGS_DISABLE_AUTO_REFRESH: '0',
      TIDINGS_STARTUP_REFRESH_DELAY_MS: '50'
    })
  });
  try {
    const page = await app.firstWindow();
    await page.waitForTimeout(250);
    expect(requestPaths.filter((value) => value === '/feed.xml')).toHaveLength(0);

    await page.evaluate(() => window.tidings.updateSettings({
      general: { refreshIntervalMinutes: 5 }
    }));
    await requestStarted;
    await expect(page.locator('#refreshStatus')).toBeHidden();
    await expect(page.locator('#btnRefresh')).toBeEnabled();
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-busy', 'false');

    const feedItem = page.locator('.feed-item', { hasText: 'Automatic interval feed' }).first();
    await feedItem.click();
    await page.locator('#btnRefresh').click();
    await expect(page.locator('#refreshStatus')).toBeVisible();
    await expect(page.locator('#btnRefresh')).toBeDisabled();
    releaseResponse();

    await expect(page.locator('#refreshStatus')).toBeHidden({ timeout: 10000 });
    await expect(page.locator('#btnRefresh')).toBeEnabled();
    await expect(page.locator('#listBody')).toContainText('Arrived from automatic interval refresh');
    expect(requestPaths.filter((value) => value === '/feed.xml')).toHaveLength(1);
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => ({
      interval: snapshot.settings.general.refreshIntervalMinutes,
      active: snapshot.refreshState.active
    })))).toEqual({ interval: 5, active: false });
  } finally {
    releaseResponse();
    await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('scheduled refresh completes silently and reconciles the article list without manual input', async () => {
  test.setTimeout(60000);
  let feedRequests = 0;
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/feed.xml') feedRequests += 1;
    res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Silent scheduled feed</title><link>https://example.com/</link><item><guid>silent-scheduled-entry</guid><title>Silent scheduled refresh arrived</title><link>https://example.com/silent-scheduled-entry</link><pubDate>${new Date().toUTCString()}</pubDate><description>The background completion reconciled this list.</description></item></channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-silent-scheduled-refresh-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '自动刷新', title: 'Silent scheduled feed',
    xmlUrl: `http://127.0.0.1:${server.address().port}/feed.xml`, type: 'articles'
  });
  feed.nextRefreshAt = '';
  store.save({ immediate: true });

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, {
      TIDINGS_DISABLE_AUTO_REFRESH: '0',
      TIDINGS_STARTUP_REFRESH_DELAY_MS: '500'
    })
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#listBody')).toContainText('Silent scheduled refresh arrived', { timeout: 10000 });
    await expect(page.locator('#refreshStatus')).toBeHidden();
    await expect(page.locator('#btnRefresh')).toBeEnabled();
    await expect(page.locator('#btnRefresh')).toHaveAttribute('aria-busy', 'false');
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => (
      snapshot.refreshState.active
    )))).toBe(false);
    expect(feedRequests).toBe(1);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('scheduled refresh waits for reading mode to end before replacing the renderer snapshot', async () => {
  test.setTimeout(60000);
  let releaseResponse;
  const responseGate = new Promise((resolve) => { releaseResponse = resolve; });
  let markRequestStarted;
  const requestStarted = new Promise((resolve) => { markRequestStarted = resolve; });
  const server = require('node:http').createServer(async (_req, res) => {
    markRequestStarted();
    await responseGate;
    const paragraphs = Array.from({ length: 36 }, (_, index) => `<p>Preserved reading paragraph ${index + 1}</p>`).join('');
    res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Deferred projection feed</title><link>https://example.com/</link><item><guid>deferred-new-entry</guid><title>Arrived after reading became idle</title><link>https://example.com/deferred-new-entry</link><pubDate>${new Date().toUTCString()}</pubDate><description>New background content.</description></item><item><guid>deferred-reader-entry</guid><title>Reader stays mounted during scheduled refresh</title><link>https://example.com/deferred-reader-entry</link><pubDate>${new Date(Date.now() - 1000).toUTCString()}</pubDate><description><![CDATA[${paragraphs}]]></description></item></channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-deferred-refresh-projection-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '后台刷新',
    title: 'Deferred projection feed',
    xmlUrl: `http://127.0.0.1:${server.address().port}/feed.xml`,
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'deferred-reader-entry',
    title: 'Reader stays mounted during scheduled refresh',
    type: 'articles',
    sourceTitle: 'Deferred projection feed',
    publishedAt: new Date(Date.now() - 1000).toISOString(),
    link: 'https://example.com/deferred-reader-entry',
    text: 'Existing reader content.',
    body: Array.from({ length: 36 }, (_, index) => ({ t: 'p', zh: `Preserved reading paragraph ${index + 1}` })),
    read: false,
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION
  }]);
  feed.nextRefreshAt = '';
  store.save({ immediate: true });

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, {
      TIDINGS_DISABLE_AUTO_REFRESH: '0',
      TIDINGS_STARTUP_REFRESH_DELAY_MS: '50'
    })
  });
  try {
    const page = await app.firstWindow();
    const readerRow = page.locator('.art-item[data-entry-id="deferred-reader-entry"]');
    await readerRow.click();
    await expect(page.locator('#contentBody')).toContainText('Preserved reading paragraph 36');
    await page.locator('#btnReadMode').click();
    await expect(page.locator('#app')).toHaveClass(/reading/);
    const scrollTop = await page.locator('#contentBody').evaluate((node) => {
      node.scrollTop = Math.min(640, node.scrollHeight - node.clientHeight);
      return node.scrollTop;
    });
    expect(scrollTop).toBeGreaterThan(160);
    await page.evaluate(() => {
      window.__deferredRefreshReaderNode = document.querySelector('#contentBody .cb-wrap');
    });

    await requestStarted;
    releaseResponse();
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => snapshot.refreshState.active))).toBe(false);
    await expect(page.locator('#refreshStatus')).toBeHidden();
    await expect(page.locator('#btnRefresh')).toBeEnabled();
    await expect(page.locator('#listBody')).not.toContainText('Arrived after reading became idle');
    await expect.poll(() => page.evaluate(() => document.querySelector('#contentBody .cb-wrap') === window.__deferredRefreshReaderNode)).toBe(true);
    await expect.poll(() => page.locator('#contentBody').evaluate((node) => node.scrollTop)).toBe(scrollTop);

    // Font size and line spacing change on exit. Keep the same paragraph
    // on the same line of the viewport even though its pixel offset changes.
    const anchor = await page.locator('#contentBody').evaluate(node => {
      const top = node.getBoundingClientRect().top;
      const paragraphs = [...node.querySelectorAll('.cb-body p')];
      const index = paragraphs.findIndex(p => p.getBoundingClientRect().top >= top);
      return { index, offset: paragraphs[index].getBoundingClientRect().top - top };
    });
    await page.locator('#readExit').click();
    await expect(page.locator('#app')).not.toHaveClass(/reading/);
    await expect(page.locator('#listBody')).toContainText('Arrived after reading became idle', { timeout: 7000 });
    await expect.poll(() => page.evaluate(() => document.querySelector('#contentBody .cb-wrap') === window.__deferredRefreshReaderNode)).toBe(true);
    await expect.poll(() => page.locator('#contentBody').evaluate((node, { index, offset }) => {
      const paragraph = node.querySelectorAll('.cb-body p')[index];
      return Math.abs(paragraph.getBoundingClientRect().top - node.getBoundingClientRect().top - offset);
    }, anchor)).toBeLessThan(16);
  } finally {
    releaseResponse();
    await app.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('renders a neutral media empty state and keeps feed errors out of the primary message', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-media-empty-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '图片测试',
    title: 'APOD',
    xmlUrl: 'https://example.com/apod.xml',
    type: 'pictures'
  });
  store.setFeedError(feed.id, 'fetch failed');

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('[aria-label="图片"]').click();
    const empty = page.locator('.media-empty-state');
    await expect(empty).toBeVisible();
    await expect(empty.locator('h2')).toHaveText('暂时没有可展示的图片');
    await expect(empty.locator('.media-empty-description')).toContainText('普通文章仍可在文章视图阅读');
    await expect(empty).not.toContainText('fetch failed');
    await expect(empty.locator('.media-empty-notice')).toContainText('1 个相关订阅源暂时无法更新');
    await empty.locator('.media-empty-notice summary').click();
    await expect(empty.locator('.media-empty-feed-row')).toContainText('APOD');
    await expect(empty.locator('.media-empty-feed-row')).toContainText('异常');
    await empty.locator('[data-media-manage-failed]').click();
    await expect(page.locator('#settingsModal')).toHaveClass(/open/);
    await expect(page.locator('[data-settings-tab="feeds"]')).toHaveClass(/active/);
    await expect(page.locator(`.feed-table-row[data-feed-id="${feed.id}"]`)).toHaveClass(/selected/);
  } finally {
    await app.close();
  }
});

test('renders prose-like pre content as article text and keeps its source link interactive', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-prose-pre-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: '正文修复', title: '36氪', xmlUrl: 'https://36kr.com/feed-newsflash', type: 'articles' });
  const prose = '高盛集团称，作为外汇市场中最常用的策略之一，套利交易当前享有二十多年来最佳环境。高盛表示，目前青睐在未来数月以日元、瑞郎或欧元作为融资货币开展此类交易。该行策略师在报告中写道，现在几乎比二十年以来的任何其他时候都更有意义。（财联社）原文链接';
  store.upsertEntries(feed.id, [{
    id: '9b944890b5519f0c',
    title: '高盛称套利交易当前处境为2000年以来最佳-36氪',
    link: 'https://36kr.com/newsflashes/9000000000000001?f=rss',
    publishedAt: '2026-07-10T07:55:50.000Z',
    type: 'articles',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: prose,
    contentHtml: `<pre>${prose.replace(/原文链接$/, '')}<a href="https://www.cls.cn/detail/2422809">原文链接</a></pre>`,
    body: [{ t: 'pre', zh: prose }]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentBody')).toContainText('高盛集团称');
    await expect(page.locator('#contentBody .code-block')).toHaveCount(0);
    const originalLink = page.locator('#contentBody .cb-body a', { hasText: '原文链接' });
    await expect(originalLink).toHaveAttribute('href', 'https://www.cls.cn/detail/2422809');
    await expect(originalLink).toHaveAttribute('data-content-link-wired', '1');
  } finally {
    await app.close();
  }
});

test('renders localized paper action links in light and dark reader themes', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-paper-actions-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: '论文', title: 'Paper Feed', xmlUrl: 'https://example.com/papers.xml', type: 'articles' });
  store.upsertEntries(feed.id, [{
    id: 'paper-actions-entry',
    title: 'Paper action links',
    link: 'https://example.com/paper',
    publishedAt: '2026-07-20T00:00:00.000Z',
    type: 'articles',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: '论文摘要与关键结论',
    body: [
      { t: 'p', zh: '论文摘要与关键结论' },
      {
        t: 'actions',
        items: [
          { role: 'pdf', url: 'https://example.com/paper.pdf' },
          { role: 'publication', url: 'https://arxiv.org/abs/2512.05254' },
          { role: 'source', url: 'https://example.com/paper' }
        ]
      }
    ]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const actions = page.locator('.article-action-links');
    await expect(actions).toHaveAttribute('aria-label', '相关链接');
    await expect(actions.locator('.article-action-link')).toHaveCount(3);
    await expect(actions).toContainText('查看 PDF');
    await expect(actions).toContainText('查看论文详情');
    await expect(actions).toContainText('查看网页原文');
    await expect(actions.locator('a').first()).toHaveAttribute('data-content-link-wired', '1');

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="general"]').click();
    await page.locator('[data-setting="general.language"]').selectOption('en-US');
    await page.locator('[data-settings-tab="appearance"]').click();
    await page.locator('[data-setting="appearance.theme"]').selectOption('dark');
    await page.locator('#settingsClose').click();

    await expect(actions).toHaveAttribute('aria-label', 'Related links');
    await expect(actions).toContainText('View PDF');
    await expect(actions).toContainText('View publication');
    await expect(actions).toContainText('View original webpage');
    const colors = await actions.locator('.article-action-link').first().evaluate((node) => ({
      color: getComputedStyle(node).color,
      background: getComputedStyle(node).backgroundColor,
      border: getComputedStyle(node).borderColor
    }));
    expect(colors.color).not.toBe(colors.background);
    expect(colors.border).not.toBe('rgba(0, 0, 0, 0)');
  } finally {
    await app.close();
  }
});

test('does not label substantial feed content as a full-text fetch failure', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-feed-body-fallback-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: '正文状态', title: 'Feed Body', xmlUrl: 'https://example.com/feed-body.xml', type: 'articles' });
  const paragraph = '7月9日，港股AI大模型公司迎来上市以来首轮限售股解禁，文章继续分析公司估值、行业竞争、收入结构以及未来风险。';
  const feedText = paragraph.repeat(10);
  store.upsertEntries(feed.id, [{
    id: 'substantial-feed-body',
    title: '两天暴跌27%，MiniMax为何被抛售？',
    link: 'https://example.com/minimax',
    publishedAt: '2026-07-10T09:43:00.000Z',
    type: 'articles',
    fullTextStatus: 'error',
    fullTextError: '全文提取结果过短',
    text: feedText,
    contentHtml: `<p>${feedText}</p>`,
    body: [{ t: 'p', zh: feedText }]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentBody')).toContainText('MiniMax为何被抛售');
    await expect(page.locator('#contentBody')).toContainText('文章继续分析公司估值');
    await expect(page.locator('#contentBody .content-note.warn')).toHaveCount(0);
    await expect(page.locator('#contentBody')).not.toContainText('全文抓取失败');
    const contentState = await page.evaluate(async () => {
      const content = await window.tidings.getEntryDetail('substantial-feed-body');
      return { status: content.fullTextStatus, error: content.fullTextError, needsFetch: content.needsFullTextFetch };
    });
    expect(contentState).toEqual({ status: 'feed', error: '', needsFetch: false });
  } finally {
    await app.close();
  }
});

test('renders a title-only search entry as a neutral state without full-text or AI actions', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-bodyless-search-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: '搜索订阅', title: '微博热搜榜', xmlUrl: 'https://rsshub.example/weibo/search/hot', type: 'articles' });
  const title = '前男友杀害女医学生二审维持死刑';
  store.upsertEntries(feed.id, [{
    id: 'cdaaccaf68f51cb8',
    title,
    sourceTitle: '微博热搜榜',
    link: 'https://m.weibo.cn/search?containerid=100103type%3D1%26q%3Dhot',
    publishedAt: '2026-08-11T09:57:00.000Z',
    type: 'articles',
    fullTextStatus: 'error',
    fullTextError: 'ARTICLE_FULL_TEXT_FAILED',
    summary: title,
    text: title,
    contentHtml: `<p>${title}</p>`,
    body: [{ t: 'p', zh: title }]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentBody .cb-title-main')).toHaveText(title);
    await expect(page.locator('#contentBody .cb-body')).toContainText('该条目只有标题，订阅源没有提供正文。');
    await expect(page.locator('#contentBody .content-note.warn')).toHaveCount(0);
    await expect(page.locator('#contentBody .ai-card')).toHaveCount(0);
    await expect(page.locator('#assistantRoot .assistant-ball')).toHaveCount(0);
    await expect(page.locator('#btnRefreshArticle')).toBeDisabled();
    await expect(page.locator('#btnOriginal')).toBeEnabled();
    const state = await page.evaluate(async () => {
      const snapshot = await window.tidings.getSnapshot();
      const content = snapshot.content.cdaaccaf68f51cb8;
      return {
        bodyExpected: content.bodyExpected,
        canAi: content.canAi,
        canFetchFullText: content.canFetchFullText,
        needsFullTextFetch: content.needsFullTextFetch,
        status: content.fullTextStatus,
        error: content.fullTextError,
        bodyLength: content.body.length
      };
    });
    expect(state).toEqual({
      bodyExpected: false,
      canAi: false,
      canFetchFullText: false,
      needsFullTextFetch: false,
      status: 'feed',
      error: '',
      bodyLength: 0
    });

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="general"]').click();
    await page.locator('[data-setting="general.language"]').selectOption('en-US');
    await page.locator('[data-settings-tab="appearance"]').click();
    await page.locator('[data-setting="appearance.theme"]').selectOption('dark');
    await page.locator('#settingsClose').click();
    await expect(page.locator('#contentBody .cb-body')).toContainText('This entry only contains a title; the feed did not provide a body.');
    await expect(page.locator('#contentBody .content-note.warn')).toHaveCount(0);
    await expect(page.locator('#contentBody .ai-card')).toHaveCount(0);
    await expect(page.locator('#btnRefreshArticle')).toBeDisabled();
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('prefetches the next unread articles in balanced mode and reuses the warmed body on click', async () => {
  const requests = new Map();
  let completed = 0;
  const server = require('node:http').createServer((req, res) => {
    requests.set(req.url, (requests.get(req.url) || 0) + 1);
    setTimeout(() => {
      completed += 1;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><body><article><h1>${req.url}</h1>
        <p>这是后台预读得到的完整正文第一段，用于确认用户点击文章之前内容已经进入本地缓存。</p>
        <p>第二段提供足够长度，让正文提取器稳定识别文章并生成完整的阅读块。</p>
        <p>第三段用于验证点击文章时不会重复访问原始网页，也不会闪现正在抓取全文。</p>
      </article></body></html>`);
    }, 260);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-prefetch-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { performanceMode: 'balanced' } });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const anchorFeed = store.upsertFeed({ category: '预读测试', title: 'Anchor Feed', xmlUrl: 'https://example.com/anchor.xml', type: 'articles' });
  const warmFeed = store.upsertFeed({ category: '预读测试', title: 'Warm Feed', xmlUrl: `${baseUrl}/warm.xml`, type: 'articles' });
  store.upsertEntries(anchorFeed.id, [{
    id: 'prefetch-anchor',
    title: 'Anchor article',
    link: 'https://example.com/anchor',
    publishedAt: '2026-07-10T20:00:00.000Z',
    type: 'articles',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: 'Anchor full text',
    body: [{ t: 'p', zh: 'Anchor full text' }]
  }]);
  store.upsertEntries(warmFeed.id, [1, 2, 3].map((index) => ({
    id: `prefetch-${index}`,
    title: `Prefetch target ${index}`,
    link: `${baseUrl}/article-${index}`,
    publishedAt: `2026-07-10T1${9 - index}:00:00.000Z`,
    type: 'articles',
    fullTextStatus: 'feed',
    text: '尚未预读的短摘要',
    body: [{ t: 'p', zh: '尚未预读的短摘要' }]
  })));

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('.feed-item', { hasText: 'Warm Feed' }).click();
    await expect.poll(() => completed, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return [snapshot.content['prefetch-1'].fullTextStatus, snapshot.content['prefetch-2'].fullTextStatus].join('|');
    }).toBe('full|full');
    await page.waitForTimeout(100);

    await page.locator('.art-item', { hasText: 'Prefetch target 1' }).click();
    await expect(page.locator('#contentBody .content-note')).toContainText('已获取全文');
    await expect(page.locator('#contentBody')).toContainText('后台预读得到的完整正文');
    expect(requests.get('/article-1')).toBe(1);

    await expect.poll(() => requests.get('/article-3') || 0, { timeout: 5000 }).toBe(1);
    expect(requests.get('/article-1')).toBe(1);
    expect(requests.get('/article-2')).toBe(1);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('retries checked feed fallback when the user opens a read article', async () => {
  let articleRequests = 0;
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/article') articleRequests += 1;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><body><article><h1>主动打开后的完整正文</h1>
      <p>这是用户主动打开已读文章后重新抓取到的完整正文第一段，用于确认已读状态不会阻止明确的前台操作。</p>
      <p>第二段提供足够长度，让正文提取器稳定识别文章，并把新的全文结果持久化到本地数据库。</p>
      <p>第三段用于确认后台预取仍然可以跳过已读条目，只有用户明确点击时才会产生这次网络请求。</p>
      <p>最后一段补足正文长度并验证抓取完成后文章仍保持已读状态，不会重新出现在未读列表中。</p>
    </article></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-read-fallback-retry-'));
  const store = new JsonStore(dataDir);
  store.load();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const feed = store.upsertFeed({
    category: '主动抓取测试',
    title: 'Read Fallback Feed',
    xmlUrl: `${baseUrl}/feed.xml`,
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'read-fallback-retry-entry',
    title: '已读短摘要需要主动重试',
    link: `${baseUrl}/article`,
    publishedAt: '2026-08-13T00:00:00.000Z',
    type: 'articles',
    fullTextStatus: 'feed',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    fullTextFetchedAt: '2026-08-12T00:00:00.000Z',
    text: '上次只保留下来的短摘要。',
    body: [{ t: 'p', zh: '上次只保留下来的短摘要。' }]
  }]);
  store.updateEntry('read-fallback-retry-entry', { read: true });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentBody')).toContainText('上次只保留下来的短摘要');
    await page.waitForTimeout(500);
    expect(articleRequests).toBe(0);

    await page.locator('.art-item[data-entry-id="read-fallback-retry-entry"]').click();
    await expect.poll(() => articleRequests, { timeout: 5000 }).toBe(1);
    await expect(page.locator('#contentBody')).toContainText('主动打开后的完整正文');
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('read-fallback-retry-entry')
      .then((entry) => ({ status: entry.fullTextStatus, read: entry.read })))).toEqual({ status: 'full', read: true });
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
  }
});

test('hides article toolbar tooltip after the pointer leaves a clicked action', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-tooltip-leave-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: '提示测试', title: 'Tooltip Feed', xmlUrl: 'https://example.com/tooltip.xml', type: 'articles' });
  store.upsertEntries(feed.id, [{
    id: 'tooltip-entry',
    title: 'Tooltip regression entry',
    link: 'https://example.com/tooltip-entry',
    publishedAt: '2026-07-10T07:55:50.000Z',
    type: 'articles',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: '用于验证详情页工具栏提示在鼠标离开后立即隐藏。',
    body: [{ t: 'p', zh: '用于验证详情页工具栏提示在鼠标离开后立即隐藏。' }]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const readMode = page.locator('#btnReadMode');
    await readMode.hover();
    await expect.poll(() => readMode.evaluate((node) => Number(getComputedStyle(node, '::after').opacity))).toBeGreaterThan(0.75);
    await readMode.click();
    await expect(page.locator('#app')).toHaveClass(/reading/);
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(page.locator('#app')).not.toHaveClass(/reading/);
    await expect.poll(() => readMode.evaluate((node) => Number(getComputedStyle(node, '::after').opacity))).toBe(0);
    await expect(readMode).not.toBeFocused();

    await page.mouse.move(320, 500);
    await readMode.hover();
    await expect.poll(() => readMode.evaluate((node) => Number(getComputedStyle(node, '::after').opacity))).toBeGreaterThan(0.75);

    const openExternal = page.locator('#btnOpenExternal');
    await openExternal.focus();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(openExternal).not.toBeFocused();
    await expect.poll(() => openExternal.evaluate((node) => Number(getComputedStyle(node, '::after').opacity))).toBe(0);
  } finally {
    await app.close();
  }
});

test('records, validates, applies, and restores custom shortcuts', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-shortcuts-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: '快捷键测试', title: 'Shortcut Feed', xmlUrl: 'https://example.com/shortcut.xml', type: 'articles' });
  store.upsertEntries(feed.id, [{
    id: 'shortcut-entry',
    title: 'Shortcut regression entry',
    link: 'https://example.com/shortcut-entry',
    publishedAt: '2026-07-16T00:00:00.000Z',
    type: 'articles',
    text: '用于验证快捷键录制、冲突校验和运行时行为。',
    body: [{ t: 'p', zh: '用于验证快捷键录制、冲突校验和运行时行为。' }]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="shortcut"]').click();
    await expect(page.locator('.shortcut-row')).toHaveCount(12);
    await expect(page.locator('[data-shortcut-row="next"] .shortcut-preview kbd')).toHaveCount(2);
    await expect(page.locator('[data-shortcut-row="star"] .shortcut-preview')).toContainText('D');

    await page.locator('#settingsClose').click();
    await page.keyboard.press('ControlOrMeta+D');
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('shortcut-entry').then((entry) => entry.starred))).toBe(true);
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="shortcut"]').click();

    await page.locator('[data-shortcut-record="star"]').click();
    await expect(page.locator('[data-shortcut-row="star"]')).toHaveClass(/recording/);
    await page.keyboard.press('ControlOrMeta+Shift+X');
    await expect(page.locator('[data-shortcut-row="star"] .shortcut-copy')).toContainText('自定义快捷键');
    await expect(page.locator('[data-shortcut-row="star"] .shortcut-preview')).toContainText('X');
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => snapshot.settings.shortcuts.star))).toBe('Mod+Shift+X');

    await page.locator('[data-shortcut-record="translate"]').click();
    await page.keyboard.press('ControlOrMeta+Shift+X');
    await expect(page.locator('#toast')).toContainText('已用于“收藏”');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-shortcut-row="translate"]')).not.toHaveClass(/recording/);

    await page.locator('#settingsClose').click();
    await page.keyboard.press('ControlOrMeta+Shift+X');
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('shortcut-entry').then((entry) => entry.starred))).toBe(false);
    await page.keyboard.press('ControlOrMeta+Shift+X');
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('shortcut-entry').then((entry) => entry.starred))).toBe(true);
    await page.keyboard.press('m');
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('shortcut-entry').then((entry) => entry.read))).toBe(true);
    await page.keyboard.press('m');
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('shortcut-entry').then((entry) => entry.read))).toBe(false);

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="shortcut"]').click();
    await page.locator('[data-shortcut-reset="star"]').click();
    await expect(page.locator('[data-shortcut-row="star"] .shortcut-copy')).toContainText('内置快捷键');
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => snapshot.settings.shortcuts.star))).toBe('Mod+D');
  } finally {
    await app.close();
  }
});

test('searches the local library and keeps article navigation actions consistent with custom shortcuts', async () => {
  test.setTimeout(60000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-global-search-'));
  const store = new JsonStore(dataDir);
  store.load();
  const firstFeed = store.upsertFeed({
    category: '搜索测试', title: 'First Source', xmlUrl: 'https://example.com/first-search.xml', type: 'articles'
  });
  const secondFeed = store.upsertFeed({
    category: '搜索测试', title: 'Second Source', xmlUrl: 'https://example.com/second-search.xml', type: 'articles'
  });
  store.upsertEntries(firstFeed.id, [{
    id: 'spotlight-target',
    title: 'Target Spotlight Article',
    sourceTitle: 'First Source',
    link: 'https://example.com/spotlight-target',
    publishedAt: '2026-08-18T08:00:00.000Z',
    type: 'articles',
    text: 'Search shortcut and feed jump regression.',
    body: [{ t: 'p', zh: '搜索、快捷键和订阅源跳转回归。' }]
  }, {
    id: 'spotlight-unread',
    title: 'Unread Scope Control Article',
    sourceTitle: 'First Source',
    link: 'https://example.com/spotlight-unread',
    publishedAt: '2026-08-16T08:00:00.000Z',
    type: 'articles',
    text: 'Unread-only scope control.',
    body: [{ t: 'p', zh: '只看未读范围对照文章。' }]
  }]);
  store.upsertEntries(secondFeed.id, [{
    id: 'spotlight-second',
    title: 'Second Source Article',
    sourceTitle: 'Second Source',
    link: 'https://example.com/spotlight-second',
    publishedAt: '2026-08-17T08:00:00.000Z',
    type: 'articles',
    text: 'Double click regression.',
    body: [{ t: 'p', zh: '双击打开原文回归。' }]
  }]);
  store.updateEntry('spotlight-second', { starred: true });

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    await app.evaluate(({ shell }) => {
      global.__tidingsOpenedExternalUrls = [];
      shell.openExternal = async (url) => { global.__tidingsOpenedExternalUrls.push(url); };
    });
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    const iconOrder = await page.locator('.feeds-head-right').evaluate((node) => (
      [...node.children].map((child) => child.id).filter(Boolean)
    ));
    expect(iconOrder.indexOf('btnGlobalSearch')).toBeLessThan(iconOrder.indexOf('btnAdd'));
    await expect(page.locator('#btnCollapseCategories path')).toHaveAttribute('d', 'M512 576l211.2 211.2-60.373333 60.330667L554.666667 739.328V981.333333h-85.333334v-242.005333L361.216 847.36l-60.330667-60.330667L512 576zM469.333333 42.666667v241.92L361.173333 176.426667 300.8 236.8 512 448l211.2-211.2-60.330667-60.330667L554.666667 284.672V42.666667h-85.333334z');

    await page.locator('#btnGlobalSearch').click();
    await expect(page.locator('#globalSearchModal')).toBeVisible();
    await expect(page.locator('input[name="globalSearchType"][value="feeds"]')).toBeChecked();
    await page.locator('#globalSearchInput').fill('Second Source');
    await expect(page.locator('.global-search-row')).toHaveCount(1);
    await expect(page.locator('.global-search-row')).toContainText('Second Source');
    if (process.env.TIDINGS_VISUAL_DIR) {
      fs.mkdirSync(process.env.TIDINGS_VISUAL_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'global-search-light-zh.png') });
    }
    await page.locator('.global-search-row').click();
    await expect(page.locator(`.feed-item.active[data-feed-id="${secondFeed.id}"]`)).toBeVisible();

    await page.keyboard.press('ControlOrMeta+G');
    await page.locator('.global-search-types label', { hasText: '文章标题' }).click();
    await page.locator('#globalSearchInput').fill('Target Spotlight');
    await expect(page.locator('.global-search-row')).toHaveCount(1);
    await expect(page.locator('.global-search-row').first()).toContainText('Target Spotlight Article');
    await page.keyboard.press('Enter');
    await expect(page.locator('#globalSearchModal')).toBeHidden();
    await expect(page.locator('#contentTitle')).toHaveText('Target Spotlight Article');

    const targetRow = page.locator('.art-item', { hasText: 'Target Spotlight Article' });
    await targetRow.click({ button: 'right' });
    const jumpItem = page.locator('.context-menu button', { hasText: '查看该订阅源全部文章' });
    await expect(jumpItem).toBeVisible();
    await expect(jumpItem.locator('kbd')).toHaveText(process.platform === 'darwin' ? '⌘+J' : 'Ctrl+J');
    await expect(page.locator('.context-menu button', { hasText: '在浏览器打开' }).locator('kbd')).toHaveText('B');
    await expect(page.locator('.context-menu button', { hasText: '收藏' }).locator('kbd')).toHaveText(process.platform === 'darwin' ? '⌘+D' : 'Ctrl+D');
    await page.keyboard.press('e');
    await expect(page.locator('.feed-edit-dialog')).toBeVisible();
    await expect(page.locator('.feed-edit-dialog .rss-readonly')).toHaveValue('https://example.com/first-search.xml');
    await page.locator('.feed-edit-dialog [data-confirm-cancel]').click();

    await page.locator('#contentBody .cb-body p').first().click();
    await expect(page.locator('#settingsModal')).toBeHidden();
    await page.keyboard.press('b');
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || [])).toContain('https://example.com/spotlight-target');
    await page.keyboard.press('m');
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('spotlight-target').then((entry) => entry.read))).toBe(true);
    await page.keyboard.press('ControlOrMeta+D');
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('spotlight-target').then((entry) => entry.starred))).toBe(true);

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="shortcut"]').click();
    await page.locator('[data-shortcut-record="star"]').click();
    await page.keyboard.press('ControlOrMeta+Shift+X');
    await page.locator('[data-shortcut-record="jumpToFeed"]').click();
    await page.keyboard.press('ControlOrMeta+Shift+J');
    await page.locator('[data-shortcut-record="globalSearch"]').click();
    await page.keyboard.press('ControlOrMeta+Shift+G');
    await page.locator('#settingsClose').click();
    await targetRow.click({ button: 'right' });
    await expect(page.locator('.context-menu button', { hasText: '取消收藏' }).locator('kbd')).toHaveText(process.platform === 'darwin' ? '⌘+⇧+X' : 'Ctrl+Shift+X');
    await expect(page.locator('.context-menu button', { hasText: '查看该订阅源全部文章' }).locator('kbd')).toHaveText(process.platform === 'darwin' ? '⌘+⇧+J' : 'Ctrl+Shift+J');
    await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+D');
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('spotlight-target').then((entry) => entry.starred))).toBe(true);
    await page.keyboard.press('ControlOrMeta+Shift+X');
    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('spotlight-target').then((entry) => entry.starred))).toBe(false);

    await page.keyboard.press('ControlOrMeta+G');
    await expect(page.locator('#globalSearchModal')).toBeHidden();
    await page.keyboard.press('ControlOrMeta+Shift+G');
    await expect(page.locator('#globalSearchModal')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.locator('#feedsTitle').click();
    await expect(page.locator('#contentTitle')).toHaveText('Target Spotlight Article');
    await page.keyboard.press('ControlOrMeta+J');
    await expect(page.locator(`.feed-item.active[data-feed-id="${firstFeed.id}"]`)).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+Shift+J');
    await expect(page.locator(`.feed-item.active[data-feed-id="${firstFeed.id}"]`)).toBeVisible();
    await page.locator('#feedsTitle').click();
    await page.locator('.art-item', { hasText: 'Second Source Article' }).dblclick();
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || [])).toContain('https://example.com/spotlight-second');

    await expect.poll(() => page.evaluate(() => window.tidings.getEntryDetail('spotlight-second').then((entry) => entry.read))).toBe(true);
    await page.locator('.art-item', { hasText: 'Target Spotlight Article' }).click();
    await page.keyboard.press('ControlOrMeta+Shift+X');
    await page.locator('.feed-group-select', { hasText: '搜索测试' }).click();
    await page.locator('#btnUnread').click();
    await expect(page.locator('#listBody .art-item')).toHaveCount(1);
    await expect(page.locator('#listBody')).toContainText('Unread Scope Control Article');
    await page.locator('.feed-fav-entry', { hasText: '收藏' }).click();
    await expect(page.locator('#btnRefresh')).toBeVisible();
    await expect(page.locator('#btnUnreadBrief')).toBeHidden();
    await expect(page.locator('#btnUnread')).toBeHidden();
    await expect(page.locator('#btnMarkAllRead')).toBeHidden();
    await expect(page.locator('#listBody .art-item')).toHaveCount(2);
    await expect(page.locator('#listBody .art-item.read')).toHaveCount(0);
    await expect(page.locator('#listBody .art-item.is-read')).toHaveCount(0);
    await expect(page.locator('#listBody .art-dot')).toHaveCount(0);
    await expect.poll(() => page.locator('#listBody .art-item').evaluateAll((items) => (
      items.every((item) => Number(getComputedStyle(item).opacity) === 1)
    ))).toBe(true);
    await page.locator('#feedsTitle').click();
    await expect(page.locator('#btnUnread')).toHaveClass(/on/);
    await expect(page.locator('#listBody .art-item')).toHaveCount(1);
    await expect(page.locator('#listBody')).toContainText('Unread Scope Control Article');
    await page.locator('.feed-fav-entry', { hasText: '收藏' }).click();
    if (process.env.TIDINGS_VISUAL_DIR) {
      fs.mkdirSync(process.env.TIDINGS_VISUAL_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'favorites-light-zh.png') });
    }

    await page.evaluate(() => saveSettings({ appearance: { theme: 'dark' }, general: { language: 'en-US' } }));
    if (process.env.TIDINGS_VISUAL_DIR) {
      await page.screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'favorites-dark-en.png') });
    }
    await page.keyboard.press('ControlOrMeta+Shift+G');
    await expect(page.locator('#globalSearchInput')).toHaveAttribute('placeholder', 'Search feeds or article titles…');
    const searchColors = await page.locator('.global-search-dialog').evaluate((node) => ({
      background: getComputedStyle(node).backgroundColor,
      color: getComputedStyle(node).color
    }));
    expect(searchColors.background).not.toBe('rgba(0, 0, 0, 0)');
    expect(searchColors.color).not.toBe(searchColors.background);
    if (process.env.TIDINGS_VISUAL_DIR) {
      await page.screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'global-search-dark-en.png') });
    }
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('guides to AI Provider settings before running AI without a configured provider', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-ai-guide-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    integrations: { obsidian: { enabled: true, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-ai-guide-obsidian-')), aiDescription: true } }
  });
  const feed = store.upsertFeed({
    category: 'AI 引导测试',
    title: 'AI Guide Feed',
    xmlUrl: 'https://example.com/ai-guide.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'ai-guide-entry',
    title: '需要先配置 Provider 的文章',
    type: 'articles',
    sourceTitle: 'AI Guide Feed',
    publishedAt: '2026-06-30T00:00:00.000Z',
    text: '这篇文章用于验证未配置 Provider 时的 AI 引导。',
    body: [{ t: 'p', lead: true, zh: '这篇文章用于验证未配置 Provider 时的 AI 引导。' }]
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    const summaryButton = page.locator('#btnAiSummary');
    await expect(summaryButton).toBeVisible();
    await expect(summaryButton).toHaveCSS('display', 'inline-flex');
    await expect(summaryButton).toHaveCSS('border-style', 'solid');
    await expect(summaryButton).toHaveCSS('border-radius', '999px');
    await expect(summaryButton).toHaveCSS('background-color', /^(?!rgba\(0, 0, 0, 0\)$).+/);
    const summaryLayout = await page.locator('.ai-inner').evaluate((row) => {
      const badge = row.querySelector('.ai-badge').getBoundingClientRect();
      const button = row.querySelector('#btnAiSummary').getBoundingClientRect();
      return {
        centerDelta: Math.abs((badge.top + badge.height / 2) - (button.top + button.height / 2)),
        height: button.height
      };
    });
    expect(summaryLayout.centerDelta).toBeLessThanOrEqual(1);
    expect(summaryLayout.height).toBeGreaterThanOrEqual(30);
    await page.locator('#btnAiSummary').click();
    await expect(page.locator('#settingsModal')).toHaveClass(/open/);
    await expect(page.locator('[data-settings-tab="aiProviders"]')).toHaveClass(/active/);
    await expect(page.locator('#settingsPane .set-section-title', { hasText: 'AI 提供商' })).toBeVisible();
    await expect(page.locator('#toast')).toContainText('请先配置 AI 提供商');

    await page.locator('#settingsClose').click();
    await page.locator('#btnMore').click();
    await page.locator('.context-menu button', { hasText: /导出 Obsidian/ }).click();
    await expect(page.locator('#settingsModal')).toHaveClass(/open/);
    await expect(page.locator('[data-settings-tab="aiProviders"]')).toHaveClass(/active/);
    await expect(page.locator('#toast')).toContainText('请先配置 AI 提供商');
  } finally {
    await app.close();
  }
});

test('shows actionable AI provider errors with bounded safe details', async () => {
  const aiServer = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const request = JSON.parse(body || '{}');
      res.setHeader('content-type', 'application/json');
      if (request.model === 'fail-model') {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { message: '完整错误信息：invalid provider model fail-model' } }));
        return;
      }
      res.end(JSON.stringify({
        choices: [{ message: { content: 'ok' } }],
        usage: { total_tokens: 3 }
      }));
    });
  });
  await new Promise((resolve) => aiServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-ai-test-result-'));
  const store = new JsonStore(dataDir);
  store.load();
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs [role="tab"]').first()).toBeVisible();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="aiProviders"]').click();
    await page.locator('#btnAiProviderAdd').click();
    await page.locator('[data-provider-group="global"]').click();
    await page.locator('[data-provider-preset="ollama"]').click();
    await page.locator('#aiProviderOptions').fill('{invalid');
    await page.locator('#btnAiProviderSave').click();
    await expect(page.locator('#toast')).toContainText('必须是合法的 JSON 对象');
    await page.locator('#aiProviderOptions').fill('{}');
    await page.locator('[data-ai-provider-field="endpoint"]').fill(`http://127.0.0.1:${aiServer.address().port}/api/v3`);
    await page.locator('[data-ai-provider-field="apiKey"]').fill('test-key');
    await page.locator('[data-ai-provider-field="model"]').fill('ok-model');
    await page.locator('#btnAiProviderTest').click();
    await expect(page.locator('.ai-consent-dialog')).toBeVisible();
    await page.locator('[data-ai-consent-accept]').click();
    await expect(page.locator('#aiTestResult')).toHaveClass(/success/);
    await expect(page.locator('#aiTestResult')).toContainText('连接成功');
    await expect(page.locator('#toast')).toContainText('AI 连接测试通过');

    await page.locator('[data-ai-provider-field="model"]').fill('fail-model');
    await page.locator('#btnAiProviderTest').click();
    await expect(page.locator('#aiTestResult')).toHaveClass(/error/);
    await expect(page.locator('#aiTestResult')).toContainText('AI 提供商请求失败');
    await expect(page.locator('#aiTestResult')).toContainText('invalid provider model fail-model');
    await expect(page.locator('#toast')).toContainText('AI 提供商请求失败');
  } finally {
    await app.close();
    await new Promise((resolve) => aiServer.close(resolve));
  }
});

test('supports keyless local HTTP providers and confirms public HTTP per origin', async () => {
  const requests = [];
  const aiServer = require('node:http').createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ url: req.url, authorization: req.headers.authorization || '', body });
      res.setHeader('content-type', 'application/json');
      if (body.model === 'default-only-model' && Object.hasOwn(body, 'temperature')) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: "Unsupported value: 'temperature'" } }));
        return;
      }
      res.end(JSON.stringify({
        choices: [{ message: { content: 'local model ok' } }],
        usage: { total_tokens: 3 }
      }));
    });
  });
  await new Promise((resolve) => aiServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-local-ai-http-'));
  const store = new JsonStore(dataDir);
  store.load();
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="aiProviders"]').click();
    await page.locator('#btnAiProviderAdd').click();
    await page.locator('[data-provider-preset="lmstudio"]').click();
    await expect(page.locator('[data-ai-provider-field="endpoint"]')).toHaveValue('http://127.0.0.1:1234/v1');
    await expect(page.locator('[data-ai-provider-field="apiKey"]')).toHaveAttribute('placeholder', /本地服务可留空/);
    const temperature = page.locator('[data-ai-provider-field="temperature"]');
    await expect(temperature).toHaveValue('');
    await expect(temperature).toHaveAttribute('placeholder', '留空使用提供商默认值');
    await temperature.hover();
    await expect(temperature).toHaveAttribute('title', '留空使用提供商默认值');
    await page.locator('[data-ai-provider-field="endpoint"]').fill(`http://127.0.0.1:${aiServer.address().port}/v1`);
    const model = page.locator('[data-ai-provider-field="model"]');
    await model.fill('default-only-model');
    await page.locator('#btnAiProviderTest').click();
    await expect(page.locator('.confirm-dialog')).toHaveCount(1);
    await expect(page.locator('.ai-consent-dialog')).toBeVisible();
    await expect(page.locator('.ai-consent-dialog')).not.toContainText('公网 HTTP');
    await page.locator('[data-ai-consent-accept]').click();
    await expect(page.locator('#aiTestResult')).toHaveClass(/success/);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: '/v1/chat/completions', authorization: '' });
    expect(requests[0].body).not.toHaveProperty('temperature');

    await model.fill('local-model');
    await temperature.fill('0');
    await page.locator('#btnAiProviderTest').click();
    await expect.poll(() => requests[1]?.body.temperature).toBe(0);
    await expect(page.locator('#aiTestResult')).toHaveClass(/success/);
    await expect(temperature).toHaveValue('0');

    await model.fill('default-only-model');
    await temperature.fill('');
    await page.locator('#btnAiProviderTest').click();
    await expect.poll(() => requests.length).toBe(3);
    await expect(page.locator('#aiTestResult')).toHaveClass(/success/);
    expect(requests[2].body).not.toHaveProperty('temperature');

    const localSnapshot = await page.evaluate(() => window.tidings.getSnapshot());
    const providerId = localSnapshot.settings.ai.activeProviderId;
    expect(localSnapshot.settings.ai.providers.find((provider) => provider.id === providerId)?.apiKey).toBe('');
    expect(localSnapshot.settings.ai.providers.find((provider) => provider.id === providerId)?.temperature).toBeNull();

    await page.locator('[data-ai-provider-field="endpoint"]').fill('http://api.example.com/v1');
    await page.locator('#btnAiProviderSave').click();
    await expect(page.locator('.confirm-dialog')).toContainText('该提供商使用公网 HTTP');
    await expect(page.locator('.confirm-dialog')).toContainText('http://api.example.com');
    await page.locator('[data-confirm-cancel]').click();
    expect(await page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => (
      snapshot.settings.ai.providers.find((provider) => provider.id === snapshot.settings.ai.activeProviderId)?.endpoint
    )))).toContain('127.0.0.1');

    await page.locator('#btnAiProviderSave').click();
    await page.locator('[data-confirm-ok]').click();
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => (
      snapshot.settings.ai.providers.find((provider) => provider.id === snapshot.settings.ai.activeProviderId)?.endpoint
    )))).toBe('http://api.example.com/v1');

    await page.locator('[data-ai-provider-field="endpoint"]').fill('http://api.example.com/v2');
    await page.locator('#btnAiProviderSave').click();
    await expect(page.locator('.confirm-dialog')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => (
      snapshot.settings.ai.providers.find((provider) => provider.id === snapshot.settings.ai.activeProviderId)?.endpoint
    )))).toBe('http://api.example.com/v2');

    await page.locator('[data-ai-provider-field="endpoint"]').fill('http://another.example/v1');
    await page.locator('#btnAiProviderSave').click();
    await expect(page.locator('.confirm-dialog')).toContainText('http://another.example');
    await page.locator('[data-confirm-cancel]').click();

    const raw = fs.readFileSync(path.join(dataDir, 'tidings-data.json'), 'utf8');
    expect(raw).toContain('aiInsecureHttpConsents');
    expect(raw).toContain('http://api.example.com');
    expect(raw).not.toContain('http://another.example');
  } finally {
    await app.close();
    await new Promise((resolve) => aiServer.close(resolve));
  }
});

test('uses Anthropic-compatible Messages over keyless local HTTP', async () => {
  const requests = [];
  const aiServer = require('node:http').createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        apiKey: req.headers['x-api-key'] || '',
        anthropicVersion: req.headers['anthropic-version'] || '',
        body: JSON.parse(body)
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        type: 'message',
        content: [{ type: 'text', text: 'anthropic local ok' }],
        usage: { input_tokens: 4, output_tokens: 3 }
      }));
    });
  });
  await new Promise((resolve) => aiServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-anthropic-http-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="aiProviders"]').click();
    await page.locator('#btnAiProviderAdd').click();
    await page.locator('[data-provider-preset="anthropic-compatible"]').click();
    await expect(page.locator('[data-ai-provider-field="provider"]')).toHaveValue('anthropic-compatible');
    await page.locator('[data-ai-provider-field="endpoint"]').fill(`http://127.0.0.1:${aiServer.address().port}/v1`);
    await page.locator('[data-ai-provider-field="model"]').fill('local-claude');
    await page.locator('#btnAiProviderTest').click();
    await expect(page.locator('.ai-consent-dialog')).toBeVisible();
    await expect(page.locator('.ai-consent-dialog')).not.toContainText('公网 HTTP');
    await page.locator('[data-ai-consent-accept]').click();
    await expect(page.locator('#aiTestResult')).toHaveClass(/success/);

    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url).toBe('/v1/messages');
    expect(requests[0].apiKey).toBe('');
    expect(requests[0].anthropicVersion).toBe('2023-06-01');
    expect(requests[0].body.system).toContain('Tidings');
    expect(requests[0].body.messages).toEqual([{ role: 'user', content: '请只回复 ok。' }]);
    expect(requests[0].body.max_tokens).toBe(4096);

    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    const provider = snapshot.settings.ai.providers.find((item) => item.id === snapshot.settings.ai.activeProviderId);
    expect(provider.provider).toBe('anthropic-compatible');
    expect(provider.endpoint).toContain('127.0.0.1');
    expect(provider.apiKey).toBe('');
  } finally {
    await app.close();
    await new Promise((resolve) => aiServer.close(resolve));
  }
});

test('keeps AI Provider usable for the session when Keychain storage is unavailable', async () => {
  test.setTimeout(60000);
  const aiServer = require('node:http').createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        choices: [{ message: { content: 'session fallback ok' } }],
        usage: { total_tokens: 3 }
      }));
    });
  });
  await new Promise((resolve) => aiServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-keychain-fallback-'));
  const store = new JsonStore(dataDir);
  store.load();
  const env = launchEnv(dataDir, { TIDINGS_TEST_SECRET_STORAGE_UNAVAILABLE: '1' });
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="aiProviders"]').click();
    await page.locator('#btnAiProviderAdd').click();
    await page.locator('[data-provider-group="global"]').click();
    await page.locator('[data-provider-preset="ollama"]').click();
    await page.locator('[data-ai-provider-field="endpoint"]').fill(`http://127.0.0.1:${aiServer.address().port}/v1`);
    await page.locator('[data-ai-provider-field="apiKey"]').fill('session-only-key');
    await page.locator('[data-ai-provider-field="model"]').fill('session-model');
    await page.locator('#btnAiProviderSave').click();

    await expect(page.locator('#toast')).toContainText('凭证暂仅在本次运行中有效');
    await expect(page.locator('.credential-storage-note.session')).toContainText('系统钥匙串暂时不可用');
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    expect(snapshot.settings.ai.credentialStorageStatus).toBe('session');
    expect(snapshot.settings.ai.providers.some((provider) => provider.apiKey)).toBe(true);
    const raw = fs.readFileSync(path.join(dataDir, 'tidings-data.json'), 'utf8');
    expect(raw).not.toContain('session-only-key');
    expect(raw).toContain('session-model');

    await page.locator('#btnAiProviderTest').click();
    await expect(page.locator('.ai-consent-dialog')).toBeVisible();
    await page.locator('[data-ai-consent-accept]').click();
    await expect(page.locator('#aiTestResult')).toHaveClass(/success/);
    await expect(page.locator('#aiTestResult')).toContainText('连接成功');
  } finally {
    await app.close();
  }

  const restarted = await electron.launch({ args: ['.'], env });
  try {
    const page = await restarted.firstWindow();
    const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
    const provider = snapshot.settings.ai.providers.find((item) => item.model === 'session-model');
    expect(provider).toBeTruthy();
    expect(provider.apiKey).toBe('');
  } finally {
    await restarted.close();
    await new Promise((resolve) => aiServer.close(resolve));
  }
});

test('keeps multiple unsaved AI Provider drafts isolated when one draft is saved', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-provider-drafts-'));
  const store = new JsonStore(dataDir);
  store.load();
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="aiProviders"]').click();

    await page.locator('#btnAiProviderAdd').click();
    await page.locator('[data-provider-preset="openai"]').click();
    await page.locator('[data-ai-provider-field="name"]').fill('Draft Alpha');
    await page.locator('[data-ai-provider-field="model"]').fill('alpha-model');
    await page.locator('[data-ai-provider-field="endpoint"]').fill('https://alpha.example/v1');
    await page.locator('#aiProviderOptions').fill('{"alpha":1}');

    await page.locator('#btnAiProviderAdd').click();
    await page.locator('[data-provider-preset="deepseek"]').click();
    await page.locator('[data-ai-provider-field="name"]').fill('Draft Beta');
    await page.locator('[data-ai-provider-field="model"]').fill('beta-model');
    await page.locator('[data-ai-provider-field="endpoint"]').fill('https://beta.example/v1');
    await page.locator('#aiProviderOptions').fill('{"beta":2}');
    await page.locator('#btnAiProviderSave').click();

    const alphaCard = page.locator('.ai-provider-card', { hasText: 'Draft Alpha' });
    const betaCard = page.locator('.ai-provider-card', { hasText: 'Draft Beta' });
    await expect(alphaCard.locator('small')).toContainText('草稿');
    await expect(betaCard.locator('small')).toHaveCount(0);
    await alphaCard.click();
    await expect(page.locator('[data-ai-provider-field="name"]')).toHaveValue('Draft Alpha');
    await expect(page.locator('[data-ai-provider-field="model"]')).toHaveValue('alpha-model');
    await expect(page.locator('[data-ai-provider-field="endpoint"]')).toHaveValue('https://alpha.example/v1');
    await expect(page.locator('#aiProviderOptions')).toHaveValue('{"alpha":1}');
    await page.locator('#btnAiProviderSave').click();

    const providers = await page.evaluate(() => window.tidings.getSnapshot().then((snapshot) => snapshot.settings.ai.providers));
    const alpha = providers.find((provider) => provider.name === 'Draft Alpha');
    const beta = providers.find((provider) => provider.name === 'Draft Beta');
    expect(alpha).toMatchObject({ model: 'alpha-model', endpoint: 'https://alpha.example/v1', providerOptions: { alpha: 1 } });
    expect(beta).toMatchObject({ model: 'beta-model', endpoint: 'https://beta.example/v1', providerOptions: { beta: 2 } });
    expect(alpha.id).not.toBe(beta.id);
  } finally {
    await app.close();
  }
});

test('opens an exact private original in the built-in view and keeps formatted reading available', async () => {
  test.setTimeout(60000);
  let originalUrl = '';
  let originalPageRequestCount = 0;
  let imageRequestCount = 0;
  let manualImageRequestCount = 0;
  const imageUserAgents = [];
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/image.svg') {
      imageRequestCount += 1;
      imageUserAgents.push(String(req.headers['user-agent'] || ''));
      if (!imageUserAgents.at(-1).includes('Electron/')) {
        res.statusCode = 403;
        res.end('browser user agent required');
        return;
      }
      if (req.headers.referer !== originalUrl) {
        res.statusCode = 403;
        res.end('referer required');
        return;
      }
      if (imageRequestCount === 1) {
        res.statusCode = 503;
        res.end('temporary image failure');
        return;
      }
      res.setHeader('content-type', 'image/svg+xml');
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#ff5c00"/><text x="240" y="190" fill="white" font-size="40">Image</text></svg>');
      return;
    }
    if (req.url === '/manual-image.svg') {
      manualImageRequestCount += 1;
      imageUserAgents.push(String(req.headers['user-agent'] || ''));
      if (!imageUserAgents.at(-1).includes('Electron/')) {
        res.statusCode = 403;
        res.end('browser user agent required');
        return;
      }
      if (manualImageRequestCount === 1) {
        res.statusCode = 404;
        res.end('retry manually');
        return;
      }
      res.setHeader('content-type', 'image/svg+xml');
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#242424"/><text x="190" y="190" fill="white" font-size="40">Manual retry</text></svg>');
      return;
    }
    if (req.url === '/article') originalPageRequestCount += 1;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><body><main>
      <h1>原始网页标题</h1>
      <p>刷新后正文：这是内置网页视图烟测内容。</p>
      <p>这一段用于模拟真实文章的正文长度，确保全文抽取器可以稳定识别排版阅读内容，而不是因为测试页面过短回退到旧缓存。</p>
      <p>重新抓取后应该替换旧正文，同时保留当前文章的标题、链接和阅读器交互状态，用来验证刷新全文入口真的会强制重新请求原文。</p>
    </main></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-original-'));
  const store = new JsonStore(dataDir);
  store.load();
  originalUrl = `http://127.0.0.1:${server.address().port}/article`;
  const imageUrl = `http://127.0.0.1:${server.address().port}/image.svg`;
  const manualImageUrl = `http://127.0.0.1:${server.address().port}/manual-image.svg`;
  const persistedImageUrl = `${originalUrl}/fl_progressive:steep/${encodeURIComponent(manualImageUrl)}`;
  const feed = store.upsertFeed({
    category: '原文测试',
    title: 'Original Feed',
    xmlUrl: `http://127.0.0.1:${server.address().port}/original.xml`,
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'original-entry',
    title: 'Original view entry',
    type: 'articles',
    sourceTitle: 'Original Feed',
    publishedAt: '2026-06-30T00:00:00.000Z',
    link: originalUrl,
    text: '排版阅读正文 Auto Research DeepSeek 的 DSpark',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    fullTextFetchedAt: '2026-07-03T00:00:00.000Z',
    body: [
      { t: 'p', lead: true, zh: '< img id="wx_img" src="https://www.qbitai.com/wp-content/uploads/imgs/qbitai-logo-1.png" width="400" height="400">', html: '&lt; img id="wx_img" src="https://www.qbitai.com/wp-content/uploads/imgs/qbitai-logo-1.png" width="400" height="400"&gt;' },
      { t: 'h2', zh: '第一章节 Auto Research' },
      { t: 'p', lead: true, zh: '排版阅读正文 Auto Research', html: '排版阅读正文 <strong>Auto Research</strong>' },
      { t: 'img', src: imageUrl },
      { t: 'img', src: persistedImageUrl },
      { t: 'h3', zh: 'DeepSeek 细节章节' },
      { t: 'p', zh: 'fn main() {\n    println!("hello");\n}', html: '<code>fn&nbsp;main()&nbsp;{<br />&nbsp;&nbsp;&nbsp;&nbsp;println!(&quot;hello&quot;);<br />}<br /></code>' },
      { t: 'p', zh: '原生 Markdown 代码：\n```json\n{"ok": true, "count": 2}\n```' },
      { t: 'html', zh: '高亮信息卡', html: '<section style="text-align:center;background-color:#fff1ea;padding:12px;border-left:3px solid #ff5c00;position:fixed"><span style="color:#ff5c00;font-weight:700">高亮信息卡</span></section>' },
      { t: 'list', zh: 'DeepSeek 的 DSpark\n更广泛来看', html: '<ul><li><strong>DeepSeek 的 DSpark</strong></li><li><a href="javascript:alert(1)">更广泛来看</a></li></ul>' },
      { t: 'table', zh: '模型 Agnes', html: '<table style="position:absolute"><tr><th>模型</th><td style="background-color:rgb(255, 241, 234)">Agnes</td></tr></table>' }
    ]
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('.assistant-ball')).toHaveCount(1);
    await page.locator('#assistantBall').hover();
    await page.waitForTimeout(60);
    await expect(page.locator('.assistant-ball-tip')).toContainText('总结、翻译和追问');
    await expectFastTooltip(page, '#btnTranslate');
    await expect(page.locator('#btnExport')).toHaveCount(0);
    await expectFastTooltip(page, '#btnShare');
    await expect(page.locator('#contentActions > button')).toHaveCount(8);
    await expect.poll(() => page.locator('#contentActions > button').evaluateAll((buttons) => buttons.map((button) => button.id).join(','))).toBe('btnTranslate,btnOriginal,btnRefreshArticle,btnOpenExternal,btnStar,btnReadMode,btnShare,btnMore');
    await expect(page.locator('#contentTitle')).toHaveAttribute('title', 'Original view entry');
    await expect(page.locator('.mascot')).toHaveCount(0);
    await expect(page.locator('.cb-body')).not.toContainText('wx_img');
    await expect(page.locator('.cb-body')).not.toContainText('qbitai-logo');
    await expect(page.locator('.article-image').first()).toHaveAttribute('loading', 'eager');
    await expect(page.locator('.article-image').first()).toHaveAttribute('fetchpriority', 'high');
    await expect(page.locator('.article-image').first()).not.toHaveAttribute('referrerpolicy', 'no-referrer');
    await expect.poll(() => imageRequestCount).toBe(2);
    await expect(page.locator('.article-image-frame').first()).toHaveClass(/is-loaded/, { timeout: 8000 });
    await expect(page.locator('.article-image').first()).toHaveAttribute('src', /^blob:/);
    const repairedImage = page.locator('.article-image').nth(1);
    const repairedFrame = page.locator('.article-image-frame').nth(1);
    await expect(repairedImage).toHaveAttribute('data-src', manualImageUrl);
    await expect.poll(() => manualImageRequestCount).toBe(1);
    await expect(repairedFrame).toHaveClass(/is-error/);
    await repairedFrame.click();
    await expect.poll(() => manualImageRequestCount).toBe(2);
    await expect(repairedFrame).toHaveClass(/is-loaded/, { timeout: 8000 });
    await expect(repairedImage).toHaveAttribute('src', /^blob:/);
    expect(imageUserAgents.length).toBeGreaterThanOrEqual(4);
    expect(imageUserAgents.every((userAgent) => /^Mozilla\/5\.0.*Electron\//.test(userAgent))).toBeTruthy();
    await expect(page.locator('.cb-body p strong')).toContainText('Auto Research');
    await expect(page.locator('.cb-meta .content-note.ok')).toContainText('已获取全文');
    const metaLayout = await page.locator('.cb-meta').evaluate((node) => {
      const date = node.querySelector('.cb-date').getBoundingClientRect();
      const note = node.querySelector('.content-note').getBoundingClientRect();
      return { dateTop: date.top, noteTop: note.top };
    });
    expect(Math.abs(metaLayout.dateTop - metaLayout.noteTop)).toBeLessThan(8);
    await expect.poll(() => page.locator('.cb-body p.lead').first().evaluate((node) => getComputedStyle(node).color)).not.toBe('rgb(255, 92, 0)');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1600, 900));
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1600);
    await expect(page.locator('.reader-rail')).toHaveClass(/visible/);
    await expect(page.locator('.reader-rail')).toHaveAttribute('data-mode', 'full');
    await expect(page.locator('.reader-toc-bar')).toHaveCount(2);
    await page.locator('.reader-toc').hover();
    await expect(page.locator('.reader-toc-popover')).toContainText('第一章节 Auto Research');
    await expect(page.locator('.reader-toc-popover')).toContainText('DeepSeek 细节章节');
    await page.locator('.reader-toc-row', { hasText: 'DeepSeek 细节章节' }).click();
    await page.mouse.move(32, 32);
    await expect.poll(() => page.locator('.reader-toc-popover').evaluate((node) => getComputedStyle(node).opacity)).toBe('0');
    await expect(page.locator('.reader-progress-percent')).toContainText(/^\d+%$/);
    await page.locator('#contentBody').evaluate((node) => {
      node.scrollTop = Math.min(640, Math.max(0, node.scrollHeight - node.clientHeight));
    });
    await expect.poll(() => page.locator('.reader-progress-percent').textContent()).not.toBe('0%');
    await page.locator('#contentBody').evaluate((node) => {
      node.scrollTop = node.scrollHeight;
      node.dispatchEvent(new Event('scroll'));
    });
    await expect(page.locator('.reader-progress-percent')).toHaveText('100%');
    await expect.poll(() => page.locator('.reader-toc-bar').last().evaluate((node) => node.style.getPropertyValue('--section-progress'))).toBe('1');
    await page.keyboard.press('ControlOrMeta+F');
    await expect(page.locator('#articleFind')).toBeVisible();
    await page.locator('.article-find-input').fill('Auto Research');
    await expect(page.locator('.article-find-count')).toContainText(/1\/[12]/);
    await page.locator('[data-find-next]').click();
    await expect(page.locator('.article-find-count')).toContainText(/[12]\/[12]/);
    await page.locator('.article-find-input').fill('not-in-this-article');
    await expect(page.locator('.article-find-count')).toContainText('无结果');
    await page.keyboard.press('Escape');
    await expect(page.locator('#articleFind')).toHaveCount(0);
    await expect(page.locator('.cb-body .code-block')).toHaveCount(2);
    await expect(page.locator('.cb-body .code-block').nth(0)).toHaveAttribute('data-language', 'rust');
    await expect(page.locator('.cb-body .code-block').nth(1)).toHaveAttribute('data-language', 'json');
    await expect(page.locator('.cb-body .code-block').nth(0)).toContainText('println!("hello")');
    await expect(page.locator('.cb-body .code-block .tok-keyword').first()).toContainText(/fn|true/);
    const richBlock = page.locator('.cb-body .rich-block section');
    await expect(richBlock).toContainText('高亮信息卡');
    await expect(richBlock).toHaveAttribute('style', /background-color: #fff1ea|background-color:#fff1ea/);
    await expect(richBlock).not.toHaveAttribute('style', /position/);
    await expect(page.locator('.cb-body ul li')).toHaveCount(2);
    await expect(page.locator('.cb-body ul li strong')).toContainText('DeepSeek 的 DSpark');
    await expect(page.locator('.cb-body a')).toHaveCount(1);
    await expect(page.locator('.cb-body a')).not.toHaveAttribute('href', /javascript:/);
    await expect(page.locator('.cb-body table td')).toContainText('Agnes');
    await expect(page.locator('.cb-body table')).not.toHaveAttribute('style', /position/);
    await page.locator('.art-item', { hasText: 'Original view entry' }).click({ button: 'right' });
    await expect(page.locator('.context-menu')).toContainText('收藏');
    await expect(page.locator('.context-menu')).toContainText('在浏览器打开');
    await expect(page.locator('.context-menu')).toContainText('标记为已读');
    await expect(page.locator('.context-menu')).toContainText('将以下标记为已读');
    await expect(page.locator('.context-menu')).toContainText('编辑订阅');
    await expect(page.locator('.context-menu')).toContainText('移动至分类');
    await page.keyboard.press('Escape');
    await expect(page.locator('#btnOriginal')).not.toHaveClass(/(^|\s)on(\s|$)/);
    await expect(page.locator('webview.original-webview')).toHaveCount(0);
    await page.locator('#btnOriginal').click();
    await expect(page.locator('webview.original-webview')).toHaveAttribute('src', originalUrl);
    await expect(page.locator('#btnOriginal')).toHaveClass(/(^|\s)on(\s|$)/);
    await expect.poll(() => originalPageRequestCount).toBeGreaterThan(0);
    await expect(page.locator('#toast')).toHaveCount(0);
    await page.locator('#btnOriginal').click();
    await expect(page.locator('webview.original-webview')).toHaveCount(0);
    await expect(page.locator('#btnOriginal')).not.toHaveClass(/(^|\s)on(\s|$)/);

    await expect(page.locator('#btnReadLater')).toHaveCount(0);
    await expect(page.locator('#btnReadMode')).toHaveAttribute('data-tooltip', process.platform === 'darwin' ? /⌘\+↵/ : /Ctrl\+↵/);
    await page.locator('#btnShare').click();
    await expect(page.locator('#toast')).toContainText('原文链接已复制');
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe(originalUrl);
    await page.locator('#btnRefreshArticle').click();
    await expect(page.locator('.cb-body')).toContainText('刷新后正文', { timeout: 10000 });
    await page.locator('#btnMore').click();
    await expect(page.locator('.context-menu')).toContainText('文章操作');
    await expect(page.locator('.context-menu')).not.toContainText('稍后读');
    await expect(page.locator('.context-menu')).toContainText('标记为已读');
    await expect(page.locator('.context-menu')).toContainText('复制标题和链接');
    await expect(page.locator('.context-menu')).toContainText('导出 Markdown');
    await expect(page.locator('.context-menu')).toContainText('自定义工具栏');
    await page.locator('.context-menu button', { hasText: '自定义工具栏' }).click();
    await expect(page.locator('.toolbar-custom-dialog')).toContainText('顶部工具栏');
    await expect(page.locator('[data-toolbar-zone="quick"] [data-toolbar-action]')).toHaveCount(7);
    await expect(page.locator('[data-toolbar-zone="more"] [data-toolbar-action]')).toHaveCount(5);
    await page.locator('[data-toolbar-close]').click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(page.locator('#readExit')).toBeVisible();
    await expect(page.locator('#readExit')).toHaveAttribute('aria-label', process.platform === 'darwin' ? '退出阅读模式，快捷键 ⌘+↵' : '退出阅读模式，快捷键 Ctrl+↵');
    await expect(page.locator('#readExit')).toHaveAttribute('data-tooltip', process.platform === 'darwin' ? /⌘\+↵/ : /Ctrl\+↵/);
    await expect(page.locator('#readExit svg')).toHaveCount(1);
    const readingLayout = await page.evaluate(() => {
      const head = document.querySelector('#contentHead').getBoundingClientRect();
      const title = document.querySelector('#contentTitle').getBoundingClientRect();
      const actions = document.querySelector('#contentActions').getBoundingClientRect();
      const exit = document.querySelector('#readExit').getBoundingClientRect();
      const bodyStyle = getComputedStyle(document.querySelector('#contentBody'));
      return {
        viewportWidth: window.innerWidth,
        viewportCenter: window.innerWidth / 2,
        headHeight: head.height,
        bodyPaddingTop: parseFloat(bodyStyle.paddingTop),
        titleCenter: title.left + title.width / 2,
        titleCenterY: title.top + title.height / 2,
        actionsCenterY: actions.top + actions.height / 2,
        exitCenterY: exit.top + exit.height / 2,
        exitRight: exit.right,
        exitTop: exit.top,
        overlap: !(exit.left >= actions.right || exit.right <= actions.left || exit.top >= actions.bottom || exit.bottom <= actions.top)
      };
    });
    expect(Math.abs(readingLayout.titleCenter - readingLayout.viewportCenter)).toBeLessThan(18);
    expect(readingLayout.headHeight).toBeLessThanOrEqual(52);
    expect(readingLayout.bodyPaddingTop).toBeLessThanOrEqual(32);
    expect(Math.abs(readingLayout.titleCenterY - readingLayout.actionsCenterY)).toBeLessThan(2);
    expect(Math.abs(readingLayout.titleCenterY - readingLayout.exitCenterY)).toBeLessThan(3);
    expect(readingLayout.exitRight).toBeGreaterThan(readingLayout.viewportWidth - 64);
    expect(readingLayout.exitTop).toBeLessThan(42);
    expect(readingLayout.overlap).toBe(false);
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(page.locator('#readExit')).toBeHidden();
    await page.locator('#btnMore').click();
    await expect(page.locator('.context-menu')).toContainText('导出 Markdown');
  } finally {
    await app.close();
    const serverClosed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await serverClosed;
  }
});

test('single read changes patch feed and group counts without replacing the list, controls or icons', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-read-counts-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ general: { hideRead: false, markReadRule: 'manual' } });
  const feed = store.upsertFeed({ category: '阅读计数', title: 'Source', xmlUrl: 'https://example.com/counts.xml' });
  store.upsertEntries(feed.id, [1, 2].map((index) => ({
    id: `count-${index}`, title: `计数文章 ${index}`, type: 'articles', link: `https://example.com/${index}`,
    text: `正文 ${index}`, body: [{ t: 'p', zh: `正文 ${index}` }],
    fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION
  })));
  store.entryStateDb.close();
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const source = page.locator(`.feed-item[data-feed-id="${feed.id}"]`);
    const group = page.locator('.feed-group', { hasText: '阅读计数' });
    await expect(source.locator('.feed-num')).toHaveText('2');
    const original = await page.evaluateHandle(() => [
      document.querySelector('#feedsBody .feed-item'),
      document.querySelector('#feedsBody .feed-item').firstElementChild,
      document.querySelector('#feedsBody .feed-group-toggle'),
      ...document.querySelectorAll('#listBody .art-item')
    ]);
    for (const [index, unread] of [[1, 1], [2, 0], [2, 1]]) {
      const row = page.locator(`.art-item[data-entry-id="count-${index}"]`);
      await row.click();
      await expect(page.locator('#contentBody')).toContainText(`正文 ${index}`);
      await page.keyboard.press('m');
      await expect(group.locator('.fg-num')).toHaveText(String(unread));
      if (unread) await expect(source.locator('.feed-num')).toHaveText(String(unread));
      else await expect(source.locator('.feed-check')).toHaveText('✓');
      await expect(page.locator('#listBody .art-dot')).toHaveCount(unread);
      await expect.poll(() => page.evaluate(async (id) => (await window.tidings.getEntryDetail(id)).read,
        `count-${index}`)).toBe(index === 1 || unread === 0);
      expect(await original.evaluate((nodes) => nodes.every((node) => node?.isConnected))).toBe(true);
    }
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('unread-only keeps opened articles visible until the list scope changes', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-read-state-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    general: {
      hideRead: true,
      dimRead: true,
      markReadRule: 'open'
    }
  });
  const feed = store.upsertFeed({
    category: '阅读状态',
    title: 'Read State Feed',
    xmlUrl: 'https://example.com/read-state.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'read-state-entry',
    title: 'Read state detail entry',
    type: 'articles',
    sourceTitle: 'Read State Feed',
    publishedAt: '2026-07-01T10:00:00.000Z',
    link: 'https://example.com/read-state-entry',
    text: '点击后应该展示详情，并且只移除未读红点。',
    body: [{ t: 'p', lead: true, zh: '点击后应该展示详情，并且只移除未读红点。' }],
    read: false,
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    const item = page.locator('.art-item', { hasText: 'Read state detail entry' }).first();
    await expect(item).toBeVisible();
    await expect(item.locator('.art-dot')).toHaveCount(1);

    await item.click();
    await expect(page.locator('#contentTitle')).toContainText('Read state detail entry');
    await expect(page.locator('#contentBody')).toContainText('点击后应该展示详情');
    const retained = page.locator('.art-item', { hasText: 'Read state detail entry' }).first();
    await expect(retained).toBeVisible();
    await expect(retained).toHaveClass(/is-read/);
    await expect(retained).toHaveClass(/read/);
    await expect(retained.locator('.art-dot')).toHaveCount(0);

    await page.locator('[aria-label="社区"]').click();
    await page.locator('[aria-label="文章"]').click();
    await expect(page.locator('.art-item', { hasText: 'Read state detail entry' })).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test('unread-only keeps read rows until the list scope changes without rebuilding the reader', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-unread-stable-projection-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    general: {
      hideRead: true,
      dimRead: true,
      markReadRule: 'hover'
    }
  });
  const feed = store.upsertFeed({
    category: '阅读状态',
    title: 'Stable unread projection',
    xmlUrl: 'https://example.com/stable-unread.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [
    {
      id: 'stable-unread-newer',
      title: 'Stable unread newer sibling',
      type: 'articles',
      sourceTitle: 'Stable unread projection',
      publishedAt: '2026-07-03T10:00:00.000Z',
      link: 'https://example.com/stable-unread-newer',
      text: 'Newer sibling body',
      body: [{ t: 'p', zh: 'Newer sibling body' }],
      read: false,
      fullTextStatus: 'full',
      fullTextVersion: ARTICLE_EXTRACT_VERSION
    },
    {
      id: 'stable-unread-active',
      title: 'Stable unread active article',
      type: 'articles',
      sourceTitle: 'Stable unread projection',
      publishedAt: '2026-07-02T10:00:00.000Z',
      link: 'https://example.com/stable-unread-active',
      text: 'Active reader body must never flash.',
      body: Array.from({ length: 24 }, (_, index) => ({ t: 'p', zh: `Stable active paragraph ${index + 1}` })),
      read: false,
      fullTextStatus: 'full',
      fullTextVersion: ARTICLE_EXTRACT_VERSION
    },
    {
      id: 'stable-unread-older',
      title: 'Stable unread older sibling',
      type: 'articles',
      sourceTitle: 'Stable unread projection',
      publishedAt: '2026-07-01T10:00:00.000Z',
      link: 'https://example.com/stable-unread-older',
      text: 'Older sibling body',
      body: [{ t: 'p', zh: 'Older sibling body' }],
      read: false,
      fullTextStatus: 'full',
      fullTextVersion: ARTICLE_EXTRACT_VERSION
    }
  ]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const activeRow = page.locator('.art-item[data-entry-id="stable-unread-active"]');
    await activeRow.click();
    await page.mouse.move(900, 120);
    await expect(page.locator('#contentBody')).toContainText('Stable active paragraph 24');
    await page.locator('#contentBody').evaluate((node) => { node.scrollTop = Math.min(320, node.scrollHeight - node.clientHeight); });
    await page.evaluate(() => {
      window.__stableUnreadReaderNode = document.querySelector('#contentBody .cb-wrap');
      window.__stableUnreadReaderMutations = 0;
      window.__stableUnreadReaderObserver = new MutationObserver((records) => {
        window.__stableUnreadReaderMutations += records.filter((record) => record.type === 'childList').length;
      });
      window.__stableUnreadReaderObserver.observe(document.querySelector('#contentBody'), { childList: true, subtree: true });
    });
    const readerScrollTop = await page.locator('#contentBody').evaluate((node) => node.scrollTop);

    await activeRow.click({ button: 'right' });
    await page.locator('.context-menu').getByRole('button', { name: /^标记为已读/ }).click();
    await expect(activeRow).toBeVisible();
    await expect(activeRow).toHaveClass(/is-read/);

    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.send('tidings:refreshProgress', {
        active: true,
        sources: ['scheduled'],
        total: 1,
        completed: 0,
        inFlight: 1
      });
      window.webContents.send('tidings:refreshProgress', {
        active: false,
        sources: [],
        lastCompletedSource: 'scheduled',
        total: 1,
        completed: 1,
        ok: 1,
        failed: 0,
        inFlight: 0
      });
    });

    await expect(activeRow).toBeVisible();
    await expect(page.locator('#contentTitle')).toContainText('Stable unread active article');
    await expect(page.locator('#contentBody')).toContainText('Stable active paragraph 24');
    await expect.poll(() => page.evaluate(() => ({
      sameNode: document.querySelector('#contentBody .cb-wrap') === window.__stableUnreadReaderNode,
      mutations: window.__stableUnreadReaderMutations,
      activeId: document.querySelector('.art-item.active')?.dataset.entryId || ''
    }))).toEqual({ sameNode: true, mutations: 0, activeId: 'stable-unread-active' });
    await expect.poll(() => page.locator('#contentBody').evaluate((node) => node.scrollTop)).toBe(readerScrollTop);

    await page.locator('.art-item[data-entry-id="stable-unread-newer"]').click();
    await expect(activeRow).toBeVisible();
    await expect(activeRow).toHaveClass(/is-read/);
    await expect(page.locator('#contentBody')).toContainText('Newer sibling body');
    await page.evaluate(() => {
      window.__stableUnreadNextReaderNode = document.querySelector('#contentBody .cb-wrap');
    });
    const olderRow = page.locator('.art-item[data-entry-id="stable-unread-older"]');
    await olderRow.click({ button: 'right' });
    await page.locator('.context-menu').getByRole('button', { name: /^标记为已读/ }).click();
    await expect(olderRow).toBeVisible();
    await expect(olderRow).toHaveClass(/is-read/);
    await expect(activeRow).toBeVisible();
    await expect.poll(() => page.evaluate(() => ({
      sameNode: document.querySelector('#contentBody .cb-wrap') === window.__stableUnreadNextReaderNode,
      activeId: document.querySelector('.art-item.active')?.dataset.entryId || ''
    }))).toEqual({ sameNode: true, activeId: 'stable-unread-newer' });

    const readStateFeed = page.locator('#feedsBody .feed-item', { hasText: 'Stable unread projection' });
    if (!await readStateFeed.isVisible()) {
      const readStateGroup = page.locator('#feedsBody .feed-group', { hasText: '阅读状态' });
      await readStateGroup.locator('.feed-group-toggle').click();
    }
    await readStateFeed.click();
    await expect(page.locator('.art-item[data-entry-id="stable-unread-active"]')).toHaveCount(0);
    await expect(page.locator('.art-item[data-entry-id="stable-unread-older"]')).toHaveCount(0);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('defaults categories to collapsed and applies the saved display strategy immediately and after restart', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-category-display-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.upsertFeed({ category: '分类一', title: 'Feed One', xmlUrl: 'https://example.com/category-display-one.xml', type: 'articles' });
  store.upsertFeed({ category: '分类二', title: 'Feed Two', xmlUrl: 'https://example.com/category-display-two.xml', type: 'articles' });
  const env = launchEnv(dataDir, { TIDINGS_E2E_PRESERVE_CATEGORY_DISPLAY_MODE: '1' });

  let app = await electron.launch({ args: ['.'], env });
  try {
    let page = await app.firstWindow();
    await expect(page.locator('#feedsBody .feed-group')).toHaveCount(2);
    await expect(page.locator('#feedsBody .feed-item')).toHaveCount(0);
    await expect(page.locator('#btnCollapseCategories')).toBeDisabled();
    await expect(page.locator('#btnCollapseCategories')).toHaveAttribute('aria-label', '折叠当前视图的所有分类');
    await expect(page.locator('#btnCollapseCategories')).toHaveAttribute('data-tooltip', '折叠当前视图的所有分类');

    const firstGroup = page.locator('#feedsBody .feed-group', { hasText: '分类一' });
    await firstGroup.locator('.feed-group-toggle').click();
    await expect(page.locator('#feedsBody .feed-item', { hasText: 'Feed One' })).toBeVisible();
    await expect(page.locator('#btnCollapseCategories')).toBeEnabled();
    await page.locator('#btnCollapseCategories').click();
    await expect(page.locator('#feedsBody .feed-item')).toHaveCount(0);
    await expect(page.locator('#btnCollapseCategories')).toBeDisabled();

    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      const typography = await page.locator('#feedsBody .feed-group .fg-name').first().evaluate((node) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--text)';
        document.body.appendChild(probe);
        const result = {
          color: getComputedStyle(node).color,
          expectedColor: getComputedStyle(probe).color,
          weight: Number(getComputedStyle(node).fontWeight)
        };
        probe.remove();
        return result;
      });
      expect(typography.color).toBe(typography.expectedColor);
      expect(typography.weight).toBeGreaterThanOrEqual(700);
    }

    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="general"]').click();
    const strategy = page.locator('[data-setting="general.categoryDisplayMode"]');
    await expect(strategy).toHaveValue('collapsed');
    await expect(strategy.locator('option')).toHaveText(['折叠分类', '展开分类下所有订阅源']);
    await expect(strategy.locator('xpath=ancestor::div[contains(@class, "set-row")]').locator('.sr-desc')).toContainText('启动应用或导入 OPML 后是否展开分类');
    await strategy.selectOption('expanded');
    await expect(page.locator('#feedsBody .feed-item')).toHaveCount(2);
    await expect.poll(async () => (await page.evaluate(() => window.tidings.getSnapshot())).settings.general.categoryDisplayMode).toBe('expanded');

    await app.close();
    app = await electron.launch({ args: ['.'], env });
    page = await app.firstWindow();
    await expect(page.locator('#feedsBody .feed-item')).toHaveCount(2);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('selects a feed category and shows all articles in that category newest first', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-category-scope-'));
  const store = new JsonStore(dataDir);
  store.load();
  const firstFeed = store.upsertFeed({
    category: '聚合分类',
    title: 'Category Feed A',
    xmlUrl: 'https://example.com/category-a.xml',
    type: 'articles'
  });
  const secondFeed = store.upsertFeed({
    category: '聚合分类',
    title: 'Category Feed B',
    xmlUrl: 'https://example.com/category-b.xml',
    type: 'articles'
  });
  const outsideFeed = store.upsertFeed({
    category: '其它分类',
    title: 'Outside Feed',
    xmlUrl: 'https://example.com/outside.xml',
    type: 'articles'
  });
  store.upsertEntries(firstFeed.id, [{
    id: 'category-old',
    title: 'Category older article',
    type: 'articles',
    sourceTitle: 'Category Feed A',
    publishedAt: '2026-07-01T08:00:00.000Z',
    text: 'older',
    body: [{ t: 'p', zh: 'older' }]
  }]);
  store.upsertEntries(secondFeed.id, [{
    id: 'category-new',
    title: 'Category newest article',
    type: 'articles',
    sourceTitle: 'Category Feed B',
    publishedAt: '2026-07-03T08:00:00.000Z',
    text: 'newest',
    body: [{ t: 'p', zh: 'newest' }]
  }]);
  store.upsertEntries(outsideFeed.id, [{
    id: 'category-outside',
    title: 'Outside article',
    type: 'articles',
    sourceTitle: 'Outside Feed',
    publishedAt: '2026-07-04T08:00:00.000Z',
    text: 'outside',
    body: [{ t: 'p', zh: 'outside' }]
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await page.locator('[aria-label="全部"]').click();
    await expect(page.locator('#feedsTitle')).toHaveText('全部');
    await expect(page.locator('#feedsTitle')).toHaveClass(/active/);
    await expect(page.locator('#feedsBody .feed-group', { hasText: '聚合分类' })).toBeVisible();
    await expect(page.locator('#feedsBody .feed-item', { hasText: 'Category Feed A' })).toBeVisible();
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      const dimensions = await page.locator('#feedsBody').evaluate((node) => ({
        clientWidth: node.clientWidth,
        scrollWidth: node.scrollWidth
      }));
      expect(dimensions.scrollWidth, `${theme} feed list must not overflow horizontally`).toBeLessThanOrEqual(dimensions.clientWidth);
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.locator('#feedsBody .feed-group', { hasText: '聚合分类' }).locator('.feed-group-toggle').click();
    await expect(page.locator('#feedsBody .feed-group', { hasText: '聚合分类' })).toHaveClass(/collapsed/);
    await expect(page.locator('#feedsBody .feed-item', { hasText: 'Category Feed A' })).toHaveCount(0);
    await page.locator('#feedsBody .feed-group', { hasText: '聚合分类' }).locator('.feed-group-toggle').click();
    await expect(page.locator('#feedsBody .feed-item', { hasText: 'Category Feed A' })).toBeVisible();
    await page.locator('#feedsBody .feed-group', { hasText: '聚合分类' }).click();
    await expect(page.locator('#feedsBody .feed-group', { hasText: '聚合分类' })).toHaveClass(/active/);
    await expect(page.locator('#feedsTitle')).not.toHaveClass(/active/);
    await expect(page.locator('#listTitle')).toHaveText('聚合分类');
    await expect(page.locator('#listBody')).toContainText('Category newest article');
    await expect(page.locator('#listBody')).toContainText('Category older article');
    await expect(page.locator('#listBody')).not.toContainText('Outside article');
    const titles = await page.locator('#listBody .art-title').evaluateAll((items) => items.map((item) => item.textContent));
    expect(titles.slice(0, 2)).toEqual(['Category newest article', 'Category older article']);
    await expect(page.locator('#contentTitle')).toContainText('Category newest article');
    await expect(page.locator('#contentBody')).toContainText('newest');

    await page.locator('#feedsTitle').click();
    await expect(page.locator('#feedsTitle')).toHaveClass(/active/);
    await expect(page.locator('#feedsBody .feed-group', { hasText: '聚合分类' })).not.toHaveClass(/active/);
    await expect(page.locator('#listTitle')).toHaveText('全部');
    await expect(page.locator('#listBody')).toContainText('Outside article');
    const allTitles = await page.locator('#listBody .art-title').evaluateAll((items) => items.map((item) => item.textContent));
    expect(allTitles.slice(0, 3)).toEqual(['Outside article', 'Category newest article', 'Category older article']);
    await expect(page.locator('#contentBody')).toContainText('outside');
    await page.locator('#btnMarkAllRead').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.content['category-old'].read
        && snapshot.content['category-new'].read
        && snapshot.content['category-outside'].read;
    }).toBe(true);
  } finally {
    await app.close();
  }
});

test('switches article detail before slow read persistence completes', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-fast-switch-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '性能测试',
    title: 'Fast Switch Feed',
    xmlUrl: 'https://example.com/fast-switch.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'perf-source-entry',
    title: 'Perf source article',
    type: 'articles',
    sourceTitle: 'Fast Switch Feed',
    publishedAt: '2026-07-03T10:00:00.000Z',
    link: 'https://example.com/perf-source',
    text: 'Source article body',
    body: [{ t: 'p', lead: true, zh: 'Source article body' }],
    read: false,
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION
  }, {
    id: 'perf-target-entry',
    title: 'Perf target article',
    type: 'articles',
    sourceTitle: 'Fast Switch Feed',
    publishedAt: '2026-07-02T10:00:00.000Z',
    link: 'https://example.com/perf-target',
    text: 'Target paragraph 0',
    body: Array.from({ length: 80 }, (_, index) => ({
      t: 'p',
      lead: index === 0,
      zh: `Target paragraph ${index}`
    })),
    read: false,
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION
  }]);
  store.updateEntry('perf-target-entry', { starred: true });

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, { TIDINGS_TEST_MARK_READ_DELAY_MS: '1000' })
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentTitle')).toContainText('Perf source article');

    await expect(page.locator('#btnStar')).toHaveAttribute('aria-pressed', 'false');
    const starButton = await page.locator('#btnStar').elementHandle();
    const switchMs = await page.evaluate(() => new Promise((resolve) => {
      const target = [...document.querySelectorAll('.art-item[data-entry-id]')]
        .find((item) => item.dataset.entryId === 'perf-target-entry');
      const surface = document.querySelector('#content');
      if (!target || !surface) {
        resolve(999);
        return;
      }
      const start = performance.now();
      const done = () => {
        const title = document.querySelector('#contentTitle')?.textContent || '';
        const body = document.querySelector('#contentBody')?.textContent || '';
        if (title.includes('Perf target article') && body.includes('Target paragraph 0')) {
          observer.disconnect();
          resolve(performance.now() - start);
        }
      };
      const observer = new MutationObserver(done);
      observer.observe(surface, { childList: true, subtree: true, characterData: true });
      target.click();
      done();
      setTimeout(() => {
        observer.disconnect();
        resolve(999);
      }, 250);
    }));
    await expect(page.locator('#contentTitle')).toContainText('Perf target article');
    expect(switchMs).toBeLessThan(200);
    const persistedRead = await page.evaluate(async () => {
      const snapshot = await window.tidings.getSnapshot();
      return snapshot.content['perf-target-entry'].read;
    });
    expect(persistedRead).toBe(false);
    await expect(page.locator('[data-article-body] > p')).toHaveText(
      Array.from({ length: 80 }, (_, i) => `Target paragraph ${i}`)
    );
    expect(await starButton.evaluate((button) => button === document.querySelector('#btnStar'))).toBe(true);
    await expect(page.locator('#btnStar')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#btnMore')).toBeEnabled();
    await page.locator('#btnStar').click();
    await expect(page.locator('#btnStar')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#contentTitle')).toContainText('Perf target article');
  } finally {
    await app.close();
  }
});

test('keeps a late full-text result from repainting a newer selection', async () => {
  const server = require('node:http').createServer((_req, res) => {
    setTimeout(() => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<html><body><article><h1>Slow enriched title</h1><p>Slow enriched paragraph that must stay cached without repainting the active article.</p></article></body></html>');
    }, 600);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-stale-selection-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: '性能测试', title: 'Selection Feed', xmlUrl: 'https://example.com/selection.xml', type: 'articles' });
  store.upsertEntries(feed.id, [{
    id: 'slow-selection-entry',
    title: 'Slow selection entry',
    type: 'articles',
    sourceTitle: 'Selection Feed',
    publishedAt: '2026-07-14T10:00:00.000Z',
    link: `http://127.0.0.1:${server.address().port}/slow`,
    text: 'short',
    body: [{ t: 'p', zh: 'short' }],
    read: false
  }, {
    id: 'fast-selection-entry',
    title: 'Fast selected article',
    type: 'articles',
    sourceTitle: 'Selection Feed',
    publishedAt: '2026-07-14T09:00:00.000Z',
    link: 'https://example.com/fast-selection',
    text: 'Fast selected paragraph',
    body: [{ t: 'p', zh: 'Fast selected paragraph' }],
    read: false,
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('.art-item[data-entry-id="fast-selection-entry"]').click();
    await expect(page.locator('#contentTitle')).toContainText('Fast selected article');
    await expect(page.locator('#contentBody')).toContainText('Fast selected paragraph');
    await page.waitForTimeout(900);
    await expect(page.locator('#contentTitle')).toContainText('Fast selected article');
    await expect(page.locator('#contentBody')).toContainText('Fast selected paragraph');
    await expect(page.locator('#contentBody')).not.toContainText('Slow enriched paragraph');
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('marks all visible unread articles through one batch path', async () => {
  test.setTimeout(10000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-batch-read-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    general: {
      hideRead: true,
      markReadRule: 'hover'
    }
  });
  const feed = store.upsertFeed({
    category: '性能测试',
    title: 'Batch Read Feed',
    xmlUrl: 'https://example.com/batch-read.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, Array.from({ length: 2000 }, (_, index) => ({
    id: `batch-read-${index}`,
    title: `Batch read article ${index}`,
    type: 'articles',
    sourceTitle: 'Batch Read Feed',
    publishedAt: new Date(Date.UTC(2026, 6, 8, 10, 0, 0) - index * 60000).toISOString(),
    link: `https://example.com/batch-read-${index}`,
    text: `Batch read body ${index}`,
    body: [{ t: 'p', zh: `Batch read body ${index}` }],
    read: false,
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION
  })));

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, { TIDINGS_TEST_MARK_READ_DELAY_MS: '1000' })
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#listBody .art-item[data-entry-id]').first()).toBeVisible();
    const renderedRows = await page.locator('#listBody .art-item[data-entry-id]').count();
    expect(renderedRows).toBeGreaterThan(0);
    expect(renderedRows).toBeLessThan(80);
    await page.evaluate(() => {
      window.__batchReadReaderNode = document.querySelector('#contentBody .cb-wrap');
      window.__batchReadRenderedIds = [...document.querySelectorAll('#listBody .art-item[data-entry-id]')]
        .map((item) => item.dataset.entryId);
    });

    const startedAt = Date.now();
    await page.locator('#btnMarkAllRead').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.feedsRaw.find((item) => item.title === 'Batch Read Feed')?.unreadCount;
    }, { timeout: 3000, intervals: [100, 200, 500] }).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(3000);
    await expect(page.locator('#listBody .art-dot')).toHaveCount(0);
    const initiallyRenderedIds = await page.evaluate(() => window.__batchReadRenderedIds);
    await expect.poll(() => page.evaluate(() => (
      [...document.querySelectorAll('#listBody .art-item[data-entry-id]')].map((item) => item.dataset.entryId)
    ))).toEqual(initiallyRenderedIds);
    await expect.poll(() => page.evaluate(() => (
      document.querySelector('#contentBody .cb-wrap') === window.__batchReadReaderNode
    ))).toBe(true);
    await page.locator('[aria-label="社区"]').click();
    await page.locator('[aria-label="文章"]').click();
    await expect(page.locator('#listBody .art-item[data-entry-id]')).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test('keeps dense virtualized article content inside its fixed row', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-virtual-row-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '个人博客',
    title: '数英网 DIGITALING',
    xmlUrl: 'https://example.com/virtual-row.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, Array.from({ length: 140 }, (_, index) => ({
    id: index === 0 ? 'aa81565eed9a4e83' : `virtual-row-${index}`,
    title: index === 0
      ? '文章频道 - 卖战术的人，大多不知道自己在说什么'
      : `Virtual row article ${index}`,
    type: 'articles',
    sourceTitle: '数英网 DIGITALING',
    publishedAt: new Date(Date.UTC(2026, 6, 13, 5, 28, 0) - index * 60000).toISOString(),
    link: `https://example.com/virtual-row-${index}`,
    summary: index === 0
      ? '这是一段足够长的文章摘要，用于稳定复现来源、标题、摘要和缩略图同时占据多行时越过固定虚拟行边界的问题。摘要继续增加长度，确保在狭窄的文章列表中需要显示多行。'
      : `Virtual row summary ${index}`,
    text: `Virtual row body ${index}`,
    imageUrl: index === 0
      ? 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="144" height="112"%3E%3Crect width="144" height="112" fill="%23ff5c00"/%3E%3C/svg%3E'
      : '',
    body: [{ t: 'p', zh: `Virtual row body ${index}` }],
    read: false,
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION
  })));

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    const item = page.locator('#listBody .art-item[data-entry-id="aa81565eed9a4e83"]');
    await expect(item).toBeVisible();
    const layout = await item.evaluate((node) => {
      const row = node.getBoundingClientRect();
      const content = [...node.querySelectorAll('.art-source, .art-title, .art-excerpt, .art-thumb')]
        .map((child) => child.getBoundingClientRect());
      return {
        rowHeight: row.height,
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight,
        contentBottom: Math.max(...content.map((rect) => rect.bottom)),
        rowBottom: row.bottom
      };
    });
    expect(layout.rowHeight).toBe(92);
    expect(layout.scrollHeight).toBeLessThanOrEqual(layout.clientHeight);
    expect(layout.contentBottom).toBeLessThanOrEqual(layout.rowBottom + 0.5);
  } finally {
    await app.close();
  }
});

test('re-enriches a stale selected full-text article on launch', async () => {
  const server = require('node:http').createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><body><article>
      <h1>启动全文刷新</h1>
      <p>第一段新正文，长度足够让 Readability 识别。</p>
      <figure><img src="/middle.png"></figure>
      <p>图片之后的新正文不能丢。</p>
      <p>最后一段新正文尾部。</p>
    </article></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-stale-fulltext-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '全文测试',
    title: 'Full Text Feed',
    xmlUrl: `http://127.0.0.1:${server.address().port}/full.xml`,
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'stale-entry',
    title: '旧全文缓存',
    type: 'articles',
    sourceTitle: 'Full Text Feed',
    publishedAt: '2026-06-30T00:00:00.000Z',
    link: `http://127.0.0.1:${server.address().port}/article`,
    fullTextStatus: 'full',
    text: '旧的半截正文',
    body: [{ t: 'p', lead: true, zh: '旧的半截正文' }]
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentBody')).toContainText('最后一段新正文尾部', { timeout: 10000 });
    const content = await page.evaluate(() => window.tidings.getEntryDetail('stale-entry'));
    const imageIndex = content.body.findIndex((block) => block.t === 'img');
    const tailIndex = content.body.findIndex((block) => /最后一段新正文尾部/.test(block.zh || ''));
    expect(content.needsFullTextRefresh).toBe(false);
    expect(imageIndex).toBeGreaterThanOrEqual(0);
    expect(tailIndex).toBeGreaterThan(imageIndex);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('restores every cached paragraph beyond the legacy 120-block limit without network access', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-cached-fulltext-v8-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '全文测试',
    title: 'Cached Full Text Feed',
    xmlUrl: 'https://feeds.example.com/cached-fulltext.xml',
    type: 'articles'
  });
  const paragraphs = Array.from({ length: 135 }, (_, index) => `缓存正文第 ${index + 1} 段，验证旧版本尾部不会再被截断。`);
  store.upsertEntries(feed.id, [{
    id: 'cached-v8-long-entry',
    title: '旧版长文缓存恢复',
    publishedAt: '2026-08-26T08:00:00.000Z',
    link: 'http://127.0.0.1:9/must-not-fetch',
    fullTextStatus: 'full',
    fullTextVersion: 8,
    contentHtml: `<article>${paragraphs.map((text) => `<p>${text}</p>`).join('')}</article>`,
    text: paragraphs.join('\n\n'),
    body: [
      ...paragraphs.slice(0, 120).map((text) => ({ t: 'p', zh: text })),
      { t: 'actions', items: [{ role: 'source', url: 'https://example.com/source' }] }
    ]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentBody')).toContainText(paragraphs.at(-1), { timeout: 10000 });
    await expect(page.locator('.cb-body p')).toHaveCount(135);
    await expect(page.locator('.article-action-links')).toHaveCount(1);
    const detail = await page.evaluate(() => window.tidings.getEntryDetail('cached-v8-long-entry'));
    expect(detail.fullTextVersion).toBe(ARTICLE_EXTRACT_VERSION);
    expect(detail.body).toHaveLength(136);
    expect(detail.body.at(-1).t).toBe('actions');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('renders subtitles for video entries when captions are available', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-subtitles-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '视频测试',
    title: 'Subtitle Feed',
    xmlUrl: 'https://example.com/video.xml',
    type: 'videos'
  });
  store.upsertEntries(feed.id, [{
    id: 'video-with-subtitles',
    title: 'Video with captions',
    type: 'videos',
    sourceTitle: 'Subtitle Feed',
    publishedAt: '2026-06-30T00:00:00.000Z',
    imageUrl: 'https://images.example.invalid/testVideo01.jpg',
    videoUrl: 'https://www.youtube.com/watch?v=testVideo01',
    embedUrl: 'https://www.youtube-nocookie.com/embed/testVideo01?rel=0&modestbranding=1&playsinline=1',
    subtitles: [{ language: 'zh-CN', label: '中文', text: '这是字幕烟测文本' }],
    subtitleStatus: 'available',
    body: []
  }]);
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  const page = await app.firstWindow();
  await page.locator('[aria-label="视频"]').click();
  await page.locator('.video-card', { hasText: 'Video with captions' }).click();
  await expect(page.locator('.subtitle-box')).toContainText('这是字幕烟测文本');
  await app.close();
});

test('starts article translation immediately and renders paragraph progress', async () => {
  const systemPrompts = [];
  const inputs = [];
  const aiServer = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const request = JSON.parse(body || '{}');
      systemPrompts.push(request.messages?.[0]?.content || '');
      const text = request.messages?.[1]?.content || '';
      inputs.push(text);
      if (text === '缺失段' && inputs.filter((item) => item === text).length === 1) {
        res.writeHead(500).end();
        return;
      }
      const delay = text === '第一段需要慢一点' ? 700 : 80;
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          choices: [{ message: { content: `译文-${text}` } }],
          usage: { total_tokens: 5 }
        }));
      }, delay);
    });
  });
  await new Promise((resolve) => aiServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-translate-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    general: {
      language: 'en-US'
    },
    ai: {
      provider: 'ollama',
      endpoint: `http://127.0.0.1:${aiServer.address().port}/api/v3`,
      apiKey: 'test-key',
      model: 'test-model',
      outputLanguage: '简体中文'
    }
  });
  const feed = store.upsertFeed({
    category: '翻译测试',
    title: 'Translate Feed',
    xmlUrl: 'https://example.com/translate.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'translate-entry',
    title: '标题',
    type: 'articles',
    sourceTitle: 'Translate Feed',
    publishedAt: '2026-06-30T00:00:00.000Z',
    link: '',
    text: '第一段需要慢一点 第二段很快 长文章翻译滚动稳定性验证',
    body: [
      { t: 'p', lead: true, zh: '第一段需要慢一点' },
      { t: 'p', zh: '第二段很快' },
      { t: 'p', zh: '缺失段' },
      ...Array.from({ length: 30 }, (_, index) => ({
        t: 'p',
        zh: `第 ${index + 3} 段用于拉长文章，验证翻译进度更新时不会把阅读位置拉回顶部。这里补充足够长的正文，让内容区可以稳定滚动。`
      }))
    ]
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#btnTranslate')).not.toHaveClass(/(^|\s)on(\s|$)/);
    await page.locator('#btnTranslate').click();
    await expect(page.locator('.ai-consent-dialog')).toContainText('Allow data sharing with your AI provider');
    await expect(page.locator('.ai-consent-dialog')).toContainText(`http://127.0.0.1:${aiServer.address().port}`);
    await page.locator('[data-ai-consent-cancel]').click();
    await expect(page.locator('.ai-consent-dialog')).toHaveCount(0);
    expect(systemPrompts).toHaveLength(0);
    await expect(page.locator('#btnTranslate')).not.toHaveClass(/(^|\s)on(\s|$)/);
    await page.locator('#btnTranslate').click();
    await page.locator('[data-ai-consent-accept]').click();
    await expect(page.locator('#btnTranslate')).toHaveClass(/(^|\s)on(\s|$)/);
    await expect(page.locator('.content-note')).toContainText(/Translating paragraphs/, { timeout: 1000 });
    await expect(page.locator('.trans-line.pending').first()).toContainText('Translating', { timeout: 1000 });
    await expect(page.locator('.cb-title [data-trans-title]')).toBeVisible();
    const titleTranslationLayout = await page.locator('.cb-title').evaluate((node) => {
      const original = node.querySelector('.cb-title-main').getBoundingClientRect();
      const translation = node.querySelector('[data-trans-title]').getBoundingClientRect();
      return {
        originalBottom: original.bottom,
        translationTop: translation.top
      };
    });
    expect(titleTranslationLayout.translationTop).toBeGreaterThan(titleTranslationLayout.originalBottom - 1);
    const scrollBefore = await page.locator('#contentBody').evaluate((node) => {
      node.scrollTop = Math.min(720, Math.max(0, node.scrollHeight - node.clientHeight));
      return node.scrollTop;
    });
    expect(scrollBefore).toBeGreaterThan(100);
    await expect(page.locator('.trans-line', { hasText: '译文-第二段很快' })).toBeVisible({ timeout: 5000 });
    await expect.poll(() => page.locator('#contentBody').evaluate((node) => node.scrollTop), { timeout: 5000 }).toBeGreaterThan(scrollBefore - 40);
    await expect(page.locator('.trans-line', { hasText: '译文-第一段需要慢一点' })).toBeVisible({ timeout: 5000 });
    await expect.poll(() => page.locator('#contentBody').evaluate((node) => node.scrollTop), { timeout: 5000 }).toBeGreaterThan(scrollBefore - 40);
    expect(systemPrompts.some((prompt) => prompt.includes('English'))).toBeTruthy();
    const retry = page.getByRole('button', { name: 'Retry missing text' });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(page.locator('.trans-line', { hasText: '译文-缺失段' })).toBeVisible();
    await expect(page.locator('[data-translation-note]')).toHaveCount(0);
    expect(inputs.filter((text) => text === '缺失段')).toHaveLength(2);
    expect(inputs.filter((text) => text === '第一段需要慢一点')).toHaveLength(1);
  } finally {
    await app.close();
    await new Promise((resolve) => aiServer.close(resolve));
  }
});

test('streams article chat tokens into the assistant panel', async () => {
  let sawStreamRequest = false;
  let calls = 0;
  let canceled = false;
  const aiServer = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const request = JSON.parse(body || '{}');
      sawStreamRequest = request.stream === true;
      calls += 1;
      if (calls === 2) return res.writeHead(429).end();
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache'
      });
      res.write('data: {"choices":[{"delta":{"content":"### 结论\\n- **总结**"}}]}\n\n');
      if (calls === 1) {
        res.once('close', () => { canceled = !res.writableEnded; });
        return;
      }
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"\\n- **翻译**\\n\\n[原文](https://example.com)"}}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      }, 450);
    });
  });
  await new Promise((resolve) => aiServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-chat-stream-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    ai: {
      provider: 'ollama',
      endpoint: `http://127.0.0.1:${aiServer.address().port}/api/v3`,
      apiKey: 'test-key',
      model: 'test-model'
    }
  });
  const feed = store.upsertFeed({
    category: '对话测试',
    title: 'Chat Feed',
    xmlUrl: 'https://example.com/chat.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'chat-stream-entry',
    title: '流式对话文章',
    type: 'articles',
    sourceTitle: 'Chat Feed',
    publishedAt: '2026-06-30T00:00:00.000Z',
    text: '这篇文章用于验证总结和翻译两个能力。',
    aiSummary: '## 摘要\n- **总结** 和 `翻译` 两个能力',
    body: [{ t: 'p', lead: true, zh: '这篇文章用于验证总结和翻译两个能力。' }]
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('.ai-text .md-content h3')).toContainText('摘要');
    await expect(page.locator('.ai-text strong')).toContainText('总结');
    await page.locator('#assistantBall').click();
    await expect(page.locator('#assistantTranslate')).toHaveCount(0);
    await expect(page.locator('.assistant-summary .md-content h3')).toContainText('摘要');
    await page.locator('#assistantInput').fill('文章验证了什么？');
    await page.locator('#assistantInput').dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(page.locator('.ai-consent-dialog')).toHaveCount(0);
    await page.locator('#assistantSend').click();
    await page.locator('[data-ai-consent-cancel]').click();
    expect(calls).toBe(0);
    await page.locator('#assistantSend').click();
    await page.locator('[data-ai-consent-accept]').click();
    await expect(page.locator('.typing-caret')).toBeVisible();
    await expect.poll(() => calls).toBe(1);
    await expect(page.locator('.assistant-msg.assistant').last()).toContainText('总结');
    await page.locator('#assistantClose').click();
    await expect.poll(() => canceled).toBe(true);
    await page.locator('#assistantBall').click();
    await page.locator('#assistantInput').fill('重试');
    await page.locator('#assistantSend').click();
    await expect.poll(() => calls).toBe(2);
    await expect(page.locator('#assistantSend')).toBeEnabled();
    await page.locator('#assistantInput').fill('文章验证了什么？');
    await page.locator('#assistantSend').click();
    await expect(page.locator('#assistantSend')).toBeDisabled();
    await page.locator('#assistantInput').evaluate((input) => {
      input.dataset.inputMarker = 'preserve';
      input.focus();
      input.value = '下一条提问';
      input.setSelectionRange(1, 3);
    });
    const answer = page.locator('.assistant-msg.assistant .assistant-bubble').last();
    await expect(answer).toContainText('总结', { timeout: 5000 });
    await expect(answer).toContainText('翻译', { timeout: 5000 });
    await expect(answer.locator('.md-content h4')).toContainText('结论');
    await expect(answer.locator('strong')).toHaveCount(2);
    await expect(answer.locator('a[data-md-link="https://example.com"]')).toContainText('原文');
    await expect(page.locator('.typing-caret')).toHaveCount(0, { timeout: 5000 });
    await expect.poll(async () => page.evaluate(() => {
      const body = document.querySelector('.assistant-body');
      return body ? body.scrollTop + body.clientHeight >= body.scrollHeight - 2 : false;
    })).toBe(true);
    await expect(page.locator('#assistantInput')).toHaveAttribute('data-input-marker', 'preserve');
    await expect(page.locator('#assistantInput')).toHaveValue('下一条提问');
    await expect(page.locator('#assistantInput')).toBeFocused();
    expect(await page.locator('#assistantInput').evaluate((input) =>
      [input.selectionStart, input.selectionEnd])).toEqual([1, 3]);
    expect(sawStreamRequest).toBe(true);
  } finally {
    await app.close();
    await new Promise((resolve) => aiServer.close(resolve));
  }
});

test('streams AI summary once while article and assistant actions stay disabled', async () => {
  const requests = [];
  let sawStreamRequest = false;
  const aiServer = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const request = JSON.parse(body || '{}');
      requests.push({ method: req.method, url: req.url, stream: request.stream });
      sawStreamRequest = request.stream === true;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache'
      });
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"### 快速总结\\n- **第一条**"}}]}\n\n');
        setTimeout(() => {
          res.write('data: {"choices":[{"delta":{"content":"\\n- 第二条"}}]}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        }, 900);
      }, 700);
    });
  });
  await new Promise((resolve) => aiServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-summary-stream-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    ai: {
      summaryEnabled: true,
      provider: 'ollama',
      endpoint: `http://127.0.0.1:${aiServer.address().port}/api/v3`,
      apiKey: 'test-key',
      model: 'test-model'
    },
    brief: { autoGenerateEnabled: false }
  });
  authorizeAiStore(store, 'summary');
  const feed = store.upsertFeed({
    category: '总结测试',
    title: 'Summary Feed',
    xmlUrl: 'https://example.com/summary.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'summary-stream-entry',
    title: '流式总结文章',
    type: 'articles',
    sourceTitle: 'Summary Feed',
    publishedAt: '2026-09-02T00:00:00.000Z',
    text: '这篇文章用于验证 AI 总结的流式反馈与重复点击保护。'.repeat(30),
    body: [{ t: 'p', lead: true, zh: '这篇文章用于验证 AI 总结的流式反馈与重复点击保护。'.repeat(30) }]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#btnAiSummary')).toBeVisible();
    await page.locator('#assistantBall').click();
    await expect(page.locator('#assistantSummary')).toBeVisible();
    await page.evaluate(() => {
      document.querySelector('#btnAiSummary')?.click();
      document.querySelector('#assistantSummary')?.click();
      document.querySelector('#btnAiSummary')?.click();
    });

    const articleSummary = page.locator('[data-summary-kind="article"]');
    const assistantSummary = page.locator('[data-summary-kind="assistant"]');
    await expect(articleSummary).toHaveAttribute('aria-busy', 'true');
    await expect(assistantSummary).toHaveAttribute('aria-busy', 'true');
    await expect(articleSummary.locator('.ai-link.is-loading')).toBeDisabled();
    await expect(assistantSummary.locator('.assistant-action.is-loading')).toBeDisabled();
    await expect(articleSummary.locator('.ai-link.is-loading')).toHaveCSS('cursor', 'default');
    await expect(assistantSummary.locator('.assistant-action.is-loading')).toHaveCSS('cursor', 'default');
    await expect(articleSummary.locator('.ai-link.is-loading')).toContainText('正在快速总结');
    await expect(articleSummary.locator('.ai-badge')).toHaveClass(/is-loading/);
    expect(await page.locator('#toast.show').count()).toBe(0);
    await expect.poll(() => articleSummary.locator('.ai-badge').evaluate((node) => (
      getComputedStyle(node, '::after').animationName
    ))).toBe('summarySpin');
    expect(requests).toHaveLength(1);

    const visualDir = process.env.TIDINGS_VISUAL_DIR;
    if (visualDir) {
      fs.mkdirSync(visualDir, { recursive: true });
      await articleSummary.locator('xpath=..').screenshot({ path: path.join(visualDir, 'ai-summary-loading-light-zh.png') });
    }
    await page.evaluate(() => saveSettings({ appearance: { theme: 'dark' }, general: { language: 'en-US' } }));
    await expect(articleSummary.locator('.ai-link.is-loading')).toContainText('Summarizing now');
    await expect(assistantSummary.locator('.assistant-action.is-loading')).toContainText('Summarizing now');
    if (visualDir) {
      await articleSummary.locator('xpath=..').screenshot({ path: path.join(visualDir, 'ai-summary-loading-dark-en.png') });
    }

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(() => articleSummary.locator('.ai-badge').evaluate((node) => (
      getComputedStyle(node, '::after').animationName
    ))).toBe('none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    await expect(articleSummary.locator('.md-content')).toContainText('第一条', { timeout: 5000 });
    await expect(assistantSummary.locator('.md-content')).toContainText('第一条', { timeout: 5000 });
    await expect(articleSummary).toContainText('第二条', { timeout: 5000 });
    await expect(assistantSummary).toContainText('第二条', { timeout: 5000 });
    await expect(articleSummary).toHaveAttribute('aria-busy', 'false');
    await expect(assistantSummary).toHaveAttribute('aria-busy', 'false');
    await expect(articleSummary.locator('.typing-caret')).toHaveCount(0);
    await expect(page.locator('#btnAiSummary')).toHaveCount(0);
    await expect(page.locator('#assistantSummary')).toHaveCount(0);
    expect(sawStreamRequest).toBe(true);
    expect(requests).toHaveLength(1);
  } finally {
    await app.close();
    aiServer.closeAllConnections?.();
    await new Promise((resolve) => aiServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('aligns AI summary copy with its badge and uses the reader body size', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-summary-layout-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({ brief: { autoGenerateEnabled: false } });
  const feed = store.upsertFeed({
    category: '总结布局',
    title: 'Summary Layout Feed',
    xmlUrl: 'https://example.com/summary-layout.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'summary-layout-entry',
    title: 'AI 总结排版验收',
    type: 'articles',
    sourceTitle: 'Summary Layout Feed',
    publishedAt: '2026-09-02T00:00:00.000Z',
    text: '用于验证 AI 总结的字号与顶部对齐。',
    aiSummary: '1. 第一条总结内容\n2. 第二条总结内容',
    body: [{ t: 'p', lead: true, zh: '用于验证 AI 总结的字号与顶部对齐。' }]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const summary = page.locator('[data-summary-kind="article"]');
    const firstItem = summary.locator('.ai-text .md-content li').first();
    await expect(firstItem).toBeVisible();
    const badge = summary.locator('.ai-badge');
    await expect(badge).toBeVisible();
    await expect.poll(async () => {
      const [badgeBox, textBox] = await Promise.all([badge.boundingBox(), firstItem.boundingBox()]);
      return badgeBox && textBox ? Math.abs(textBox.y - badgeBox.y) : Number.POSITIVE_INFINITY;
    }).toBeLessThanOrEqual(2);
    await expect(firstItem).toHaveCSS('font-size', '14px');
    if (process.env.TIDINGS_VISUAL_DIR) {
      fs.mkdirSync(process.env.TIDINGS_VISUAL_DIR, { recursive: true });
      await page.locator('.ai-card').screenshot({ path: path.join(process.env.TIDINGS_VISUAL_DIR, 'ai-summary-copy-layout.png') });
    }
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps macOS traffic lights clear of the primary view tabs', async () => {
  test.skip(process.platform !== 'darwin', 'macOS hiddenInset title bar only');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-mac-titlebar-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs')).toBeVisible();
    await expect(page.locator('#viewTabs .view-tab').first()).toBeVisible();
    const layout = await page.evaluate(() => {
      const titlebar = document.querySelector('.titlebar').getBoundingClientRect();
      const tabs = document.querySelector('#viewTabs').getBoundingClientRect();
      const firstTab = document.querySelector('#viewTabs .view-tab').getBoundingClientRect();
      return {
        titlebarHeight: titlebar.height,
        titlebarBottom: titlebar.bottom,
        tabsTop: tabs.top,
        firstTabTop: firstTab.top
      };
    });
    expect(layout.titlebarHeight).toBeGreaterThanOrEqual(44);
    expect(layout.titlebarHeight).toBeLessThanOrEqual(48);
    expect(layout.tabsTop).toBeGreaterThanOrEqual(layout.titlebarBottom);
    expect(layout.firstTabTop).toBeGreaterThanOrEqual(46);
    if (process.env.TIDINGS_VISUAL_DIR) {
      fs.mkdirSync(process.env.TIDINGS_VISUAL_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(process.env.TIDINGS_VISUAL_DIR, 'mac-titlebar-safe-zone.png'),
        clip: { x: 0, y: 0, width: 360, height: 150 }
      });
    }
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The player needs public DNS validation before attachment. Resolve only
// the fixture host in Main and keep Chromium from contacting a live player.
async function mockPlayerDns(app, host) {
  await app.evaluate((_, hostname) => {
    const dns = process.getBuiltinModule('node:dns');
    const lookup = dns.promises.lookup;
    dns.promises.lookup = async (name, options) => {
      if (name !== hostname) return lookup(name, options);
      const record = { address: '93.184.216.34', family: 4 };
      return options?.all ? [record] : record;
    };
  }, host);
}

test('injects embedded player only after clicking the video cover', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-video-play-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '视频测试',
    title: 'Playable Feed',
    xmlUrl: 'https://example.com/video.xml',
    type: 'videos'
  });
  const otherFeed = store.upsertFeed({
    category: '视频测试',
    title: 'Other Video Feed',
    xmlUrl: 'https://example.com/other-video.xml',
    type: 'videos'
  });
  store.upsertEntries(feed.id, [{
    id: 'click-to-play-video',
    title: 'Click to play video',
    type: 'videos',
    sourceTitle: 'Playable Feed',
    publishedAt: '2026-06-30T00:00:00.000Z',
    imageUrl: 'https://images.example.invalid/testVideo01.jpg',
    videoUrl: 'https://www.youtube.com/watch?v=testVideo01',
    embedUrl: 'https://www.youtube-nocookie.com/embed/testVideo01?rel=0&modestbranding=1&playsinline=1',
    body: []
  }]);
  store.upsertEntries(otherFeed.id, [{
    id: 'other-feed-video',
    title: 'Other feed video',
    type: 'videos',
    sourceTitle: 'Other Video Feed',
    publishedAt: '2026-06-30T01:00:00.000Z',
    imageUrl: 'https://i.ytimg.com/vi/other/hqdefault.jpg',
    videoUrl: 'https://www.youtube.com/watch?v=other',
    embedUrl: 'https://www.youtube-nocookie.com/embed/other?rel=0',
    body: []
  }]);
  const app = await electron.launch({
    args: ['.', '--host-resolver-rules=MAP www.youtube-nocookie.com ~NOTFOUND'],
    env: launchEnv(dataDir)
  });
  try {
    await mockPlayerDns(app, 'www.youtube-nocookie.com');
    const page = await app.firstWindow();
    await page.locator('[aria-label="视频"]').click();
    await expect(page.locator('.video-card')).toHaveCount(2);
    await page.locator('#feedsBody .feed-item', { hasText: 'Playable Feed' }).click();
    await expect(page.locator('.video-card')).toHaveCount(1);
    await expect(page.locator('#contentBody')).not.toContainText('Other feed video');
    await expect(page.locator('.player-cover')).toHaveCount(0);
    await page.locator('.video-card', { hasText: 'Click to play video' }).click();
    await expect(page.locator('.video-watch')).toContainText('Click to play video');
    await expect(page.locator('.video-watch .player-cover')).toBeVisible();
    await expect(page.locator('#videoClose')).toBeVisible();
    await expect(page.locator('.player-frame webview.player-webview')).toHaveCount(0);
    await page.locator('.video-watch .player-cover').click();
    await expect(page.locator('.player-frame webview.player-webview')).toHaveAttribute('src', /youtube-nocookie\.com\/embed\/testVideo01.*autoplay=1/);
    await expect(page.locator('.player-webview')).not.toHaveAttribute('httpreferrer');
    const box = await page.locator('.player-frame webview.player-webview').boundingBox();
    expect(box.width).toBeGreaterThan(300);
    expect(box.height).toBeGreaterThan(160);
  } finally {
    await app.close();
  }
});

test('opens Bilibili embedded player inside the video view', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-bili-play-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '视频测试',
    title: 'Bilibili Hot',
    xmlUrl: 'https://rsshub.rssforever.com/bilibili/popular/all',
    type: 'videos'
  });
  store.upsertEntries(feed.id, [{
    id: 'bili-play-video',
    title: 'Bilibili playable video',
    type: 'videos',
    sourceTitle: 'Bilibili Hot',
    publishedAt: '2026-06-30T00:00:00.000Z',
    imageUrl: 'https://i0.hdslb.com/bfs/archive/a0333478ac51bf75af9d8da4f96be7f95d74dbf7.jpg',
    videoUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
    embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1xx411c7mD&autoplay=0&high_quality=1&danmaku=0',
    body: []
  }]);
  const app = await electron.launch({
    args: ['.', '--host-resolver-rules=MAP player.bilibili.com ~NOTFOUND'],
    env: launchEnv(dataDir)
  });
  try {
    await mockPlayerDns(app, 'player.bilibili.com');
    const page = await app.firstWindow();
    await page.locator('[aria-label="视频"]').click();
    await expect(page.locator('.player-cover')).toHaveCount(0);
    await page.locator('.video-card', { hasText: 'Bilibili playable video' }).click();
    await expect(page.locator('.video-watch .player-cover')).toBeVisible();
    await page.locator('.video-watch .player-cover').click();
    await expect(page.locator('.player-frame webview.player-webview')).toHaveAttribute('src', /player\.bilibili\.com\/player\.html\?bvid=BV1xx411c7mD.*autoplay=0/);
  } finally {
    await app.close();
  }
});

test('closes the large video player back to the previous list scroll position', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-video-scroll-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '视频测试',
    title: 'Long Video Feed',
    xmlUrl: 'https://example.com/long-video.xml',
    type: 'videos'
  });
  store.upsertEntries(feed.id, Array.from({ length: 84 }, (_, index) => ({
    id: `scroll-video-${index}`,
    title: `Scroll Video ${index}`,
    type: 'videos',
    sourceTitle: 'Long Video Feed',
    publishedAt: new Date(Date.UTC(2026, 5, 30, 0, 0, index)).toISOString(),
    imageUrl: 'https://images.example.invalid/testVideo01.jpg',
    videoUrl: `https://www.youtube.com/watch?v=testVideo01&t=${index}`,
    embedUrl: 'https://www.youtube-nocookie.com/embed/testVideo01?rel=0&modestbranding=1&playsinline=1',
    body: []
  })));
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await page.locator('[aria-label="视频"]').click();
    // Keep the target inside the initial bounded media pool while still far
    // enough down the grid to exercise scroll restoration.
    const target = page.locator('.video-card[data-video-id="scroll-video-50"]');
    await target.scrollIntoViewIfNeeded();
    const before = await page.locator('#contentBody').evaluate((node) => node.scrollTop);
    expect(before).toBeGreaterThan(200);
    await target.click();
    await expect(page.locator('.video-watch')).toContainText('Scroll Video 50');
    await page.locator('#videoClose').click();
    await expect(page.locator('.video-grid')).toBeVisible();
    await expect(page.locator('.video-watch')).toHaveCount(0);
    await expect.poll(
      () => page.locator('#contentBody').evaluate(
        (node, scrollTop) => Math.abs(node.scrollTop - scrollTop),
        before
      ),
      { message: 'video list restores its scroll position on the next animation frame' }
    ).toBeLessThan(90);
    await expect(target).toBeVisible();
  } finally {
    await app.close();
  }
});

test('counts favorites outside loaded pages and opens all saved types without rebuilding the reader', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-saved-pages-'));
  const store = new JsonStore(dataDir);
  store.load();
  const news = store.upsertFeed({ title: 'News', xmlUrl: 'http://127.0.0.1:1/news.xml', type: 'articles' });
  store.upsertEntries(news.id, Array.from({ length: 215 }, (_, index) => ({
    id: `saved-page-${index}`, title: `News Item ${index}`, type: 'articles',
    publishedAt: new Date(Date.UTC(2026, 5, 30) - index * 60000).toISOString(),
    link: `http://127.0.0.1:1/news/${index}`,
    body: [{ type: 'p', text: 'Saved reader position' }]
  })));
  const other = store.upsertFeed({ title: 'Community', xmlUrl: 'http://127.0.0.1:1/community.xml', type: 'x' });
  store.upsertEntries(other.id, [{
    id: 'saved-community', title: 'Community favorite', type: 'x',
    link: 'http://127.0.0.1:1/community', publishedAt: '2026-06-01T00:00:00Z', body: []
  }]);
  store.updateEntries(['saved-page-214', 'saved-community'], { starred: true, read: true });
  store.updateSettings({ general: { hideRead: true } });
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const saved = page.locator('[data-feed-action="favorite"]');
    const badge = saved.locator('.ffe-num');
    await expect(badge).toHaveText('2');
    await expect(page.locator('#listBody')).not.toContainText('News Item 214');
    await saved.click();
    await expect(page.locator('#listBody .art-item')).toHaveCount(2);
    await expect(page.locator('#listBody')).toContainText('Community favorite');
    await expect(page.locator('#listBody')).toContainText('News Item 214');
    const reader = page.locator('.cb-wrap[data-entry-id="saved-page-214"]');
    await expect(reader).toBeVisible();
    const original = await reader.elementHandle();
    const star = page.locator('#btnStar');
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    await star.click();
    await expect(badge).toHaveText('1');
    await expect(page.locator('#listBody .art-item')).toHaveCount(1);
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    expect(await original.evaluate((node) => node.isConnected)).toBe(true);
    await expect.poll(() => page.evaluate(async () => (await window.tidings.getShellSnapshot()).favoriteCounts.total)).toBe(1);
    await page.locator('#feedsTitle').click();
    await expect(page.locator('#listBody')).toContainText('News Item 0');
    await expect(page.locator('#listBody')).not.toContainText('Community favorite');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('keeps full media counts and marks only the selected query across pages without closing playback', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-media-counts-'));
  const store = new JsonStore(dataDir);
  store.load();
  function addFeed(name, type, count) {
    const feed = store.upsertFeed({
      category: name, title: name, xmlUrl: `http://127.0.0.1:1/${name}.xml`, type
    });
    store.upsertEntries(feed.id, Array.from({ length: count }, (_, index) => ({
      id: `${name}-${index}`, title: `${name} ${index}`, type, sourceTitle: name,
      publishedAt: new Date(Date.UTC(2026, 5, 30) - index * 60000).toISOString(),
      link: `http://127.0.0.1:1/${name}/${index}`,
      ...(type === 'videos' ? { videoUrl: `http://127.0.0.1:1/${name}-${index}.mp4` } : {}),
      ...(type === 'pictures' ? { imageUrl: `http://127.0.0.1:1/${name}-${index}.jpg` } : {}),
      body: []
    })));
    return feed;
  }
  const target = addFeed('Cinema', 'videos', 215);
  addFeed('Other', 'videos', 2);
  addFeed('Photos', 'pictures', 3);
  addFeed('News', 'articles', 2);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const counts = () => page.evaluate(() => ['videos', 'pictures', 'articles', 'all'].map(unreadCountForView));
    await expect(page.locator('.art-item').first()).toBeVisible();
    await expect.poll(counts).toEqual([217, 3, 2, 222]);
    await page.locator('[data-view-key="pictures"]').click();
    await expect(page.locator('.pic-card')).toHaveCount(3);
    await page.locator('[data-view-key="videos"]').click();
    await expect(page.locator('.video-card').first()).toBeVisible();
    const button = page.locator(`.feed-item[data-feed-id="${target.id}"]`);
    const original = await button.elementHandle();
    await button.click();
    await expect(button).toHaveClass(/active/);
    await expect(page.locator('#listBody')).toHaveAttribute('aria-busy', 'false');
    expect(await original.evaluate((node) => node.isConnected)).toBe(true);
    expect(await page.evaluate(() => appData.videos.length)).toBe(200);
    expect(await counts()).toEqual([217, 3, 2, 222]);
    await page.locator('.video-card').first().click();
    const watch = page.locator('.video-watch');
    await expect(watch).toBeVisible();
    const player = await watch.elementHandle();
    await expect.poll(counts).toEqual([216, 3, 2, 221]);
    await page.locator('#btnMarkAllReadMedia').click();
    await expect.poll(counts).toEqual([2, 3, 2, 7]);
    expect(await player.evaluate((node) => node.isConnected)).toBe(true);
    await page.locator('#videoClose').click();
    await expect(page.locator('.video-card').first()).toBeVisible();
    await expect(page.locator('.video-card.unread')).toHaveCount(0);
    await page.locator('[data-view-key="pictures"]').click();
    await expect(page.locator('.pic-card.unread')).toHaveCount(3);
    const saved = await page.evaluate(async () => {
      const { views } = await window.tidings.getShellSnapshot();
      return ['videos', 'pictures', 'articles', 'all'].map((key) => views.find((view) => view.key === key)?.unreadCount);
    });
    expect(saved).toEqual([2, 3, 2, 7]);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('resizes article lists and fills large video grids even without a scrollbar', async () => {
  await require('../large-desktop').verifyLargeDesktop();
});

test('keeps paged media DOM bounded and reaches entries after the first 200', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-media-window-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '视频测试',
    title: 'Paged Video Feed',
    xmlUrl: 'https://example.com/paged-video.xml',
    type: 'videos'
  });
  store.upsertEntries(feed.id, Array.from({ length: 230 }, (_, index) => ({
    id: `paged-video-${index}`,
    title: `Paged Video ${index}`,
    type: 'videos',
    sourceTitle: 'Paged Video Feed',
    publishedAt: new Date(Date.UTC(2026, 5, 30) - index * 60000).toISOString(),
    imageUrl: `https://example.com/paged-video-${index}.jpg`,
    videoUrl: `https://example.com/paged-video-${index}.mp4`,
    body: []
  })));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('[aria-label="视频"]').click();
    await expect(page.locator('.media-virtual-window')).toBeVisible();
    // A partial shift must preserve nodes and in-flight image loads in the overlap.
    const reuse = await page.locator('#contentBody').evaluate(async (body) => {
      const previous = new Map([...body.querySelectorAll('.video-card, .pic-card')].map((card) =>
        [card.dataset.videoId || card.dataset.pictureId, card.querySelector('img')]));
      const frame = () => new Promise(requestAnimationFrame);
      const grid = body.querySelector('.media-virtual-window');
      const row = parseFloat(getComputedStyle(grid).getPropertyValue('--media-row-height'));
      const columns = Number(getComputedStyle(grid).getPropertyValue('--media-columns'));
      body.scrollTop = Math.ceil(62 / columns) * row - body.clientHeight;
      await frame();
      await frame();
      await frame();
      const overlap = [...body.querySelectorAll('.video-card, .pic-card')].filter((card) =>
        previous.has(card.dataset.videoId || card.dataset.pictureId));
      return { count: overlap.length, previous: previous.size, reused: overlap.every((card) =>
        previous.get(card.dataset.videoId || card.dataset.pictureId) === card.querySelector('img')) };
    });
    expect(reuse.count).toBeGreaterThan(0);
    expect(reuse.count).toBeLessThan(reuse.previous);
    expect(reuse.reused).toBe(true);
    await expect(page.locator('.video-card')).toHaveCount(60);
    await expect(page.locator('.video-card img').first()).toHaveAttribute('loading', 'lazy');
    await expect(page.locator('.video-card img').first()).toHaveAttribute('decoding', 'async');
    for (let pass = 0; pass < 4; pass += 1) {
      await page.locator('#contentBody').evaluate((body) => { body.scrollTop = body.scrollHeight; });
      await page.waitForTimeout(120);
    }
    const finalCard = page.locator('.video-card[data-video-id="paged-video-229"]');
    await expect(finalCard).toBeVisible();
    await expect(page.locator('.video-card')).toHaveCount(60);
    await finalCard.click();
    await expect(page.locator('.video-watch')).toContainText('Paged Video 229');
  } finally {
    await app.close();
  }
});

test('reuses article labels and keeps covers only for the same article and source', async () => {
  const { withDesktop } = require('../perf/desktop-app');
  await withDesktop('tidings-row-labels-', () => {}, async (page) => {
    await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'false');
    const actual = await page.evaluate(() => {
      const article = {
        id: 'article-a', title: 'Original', thumb: 'https://example.com/a', source: 'RSS',
        date: 'Today', excerpt: 'Summary', unread: true
      };
      const row = createArticleListItem(article);
      const thumbnail = () => row.querySelector('.art-thumb');
      const title = row.querySelector('.art-title').firstChild;
      const first = thumbnail();
      first.dataset.proxyLoaded = '1';
      const edited = { ...article, title: '<b>新标题</b>', excerpt: 'A & B', source: '<i>RSS</i>', unread: false };
      patchArticleListItem(row, edited);
      const retained = thumbnail() === first && first.dataset.proxyLoaded === '1';
      const text = title.data === edited.title && !row.querySelector('b, i, .art-dot')
        && row.querySelector('.art-source').textContent === '<i>RSS</i> · Today'
        && row.querySelector('.art-excerpt').textContent === 'A & B'
        && row.getAttribute('aria-label').includes(edited.title);
      const next = { ...article, thumb: 'https://example.com/b' };
      patchArticleListItem(row, next);
      const second = thumbnail();
      const changed = second !== first && second.dataset.src === next.thumb && !second.dataset.proxyLoaded;
      patchArticleListItem(row, { ...next, id: 'article-b' });
      const recycled = thumbnail() !== second && row.dataset.entryId === 'article-b';
      patchArticleListItem(row, { ...article, isBrief: true, isGenerating: true, stats: { analyzed: 9 } });
      const brief = !thumbnail() && row.querySelectorAll('.brief-list-mark').length === 1
        && row.querySelector('.brief-list-stats').textContent.includes('9');
      patchArticleListItem(row, { ...article, isBrief: true, stats: { analyzed: 7 } });
      const stats = row.querySelectorAll('.brief-list-mark').length === 1
        && row.querySelector('.brief-list-stats').textContent.includes('7');
      patchArticleListItem(row, article);
      const restored = !row.querySelector('.brief-list-mark, .brief-list-stats')
        && !row.matches('.generating, .brief-item') && row.querySelectorAll('.art-dot').length === 1
        && title === row.querySelector('.art-title').firstChild && title.data === article.title
        && thumbnail().dataset.src === article.thumb;
      return { retained, text, changed, recycled, brief, stats, restored };
    });
    expect(actual).toEqual({ retained: true, text: true, changed: true, recycled: true, brief: true, stats: true, restored: true });
  });
});

test('keeps loaded media images across label edits and replaces only changed thumbnails', async () => {
  const { withDesktop } = require('../perf/desktop-app');
  await withDesktop('tidings-media-labels-', () => {}, async (page) => {
    await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'false');
    for (const kind of ['video', 'picture']) {
      const actual = await page.evaluate((kind) => {
        const video = kind === 'video';
        const patch = video ? patchVideoCard : patchPictureCard;
        const source = video ? 'thumb' : 'src';
        const card = document.createElement(video ? 'article' : 'div');
        const item = { id: 'first', title: 'A', author: 'Jane', time: 'now', unread: true, [source]: 'https://example.com/a' };
        patch(card, item);
        const title = card.querySelector('.media-title-row').lastElementChild;
        const first = card.querySelector('img');
        first.dataset.proxyLoaded = '1';
        const edited = { ...item, title: '<b>changed</b>', unread: false, author: 'John' };
        patch(card, edited);
        const retained = first === card.querySelector('img') && first.dataset.proxyLoaded === '1';
        const metadata = title.textContent === edited.title && !title.children.length
          && card.getAttribute('aria-label') === edited.title && card.textContent.includes('John')
          && (video || first.alt === edited.title) && !card.querySelector('.media-unread-dot');
        patch(card, { ...edited, [source]: 'https://example.com/b' });
        const second = card.querySelector('img');
        const changed = second !== first && !second.dataset.proxyLoaded && second.dataset.proxySrc.endsWith('/b');
        patch(card, { ...item, id: 'second', [source]: 'https://example.com/b' });
        const third = card.querySelector('img');
        return {
          retained, metadata, changed,
          recycled: third !== second && third.dataset.entryId === 'second'
            && title === card.querySelector('.media-title-row').lastElementChild
            && !!card.querySelector('.media-unread-dot')
        };
      }, kind);
      expect(actual).toEqual({ retained: true, metadata: true, changed: true, recycled: true });
    }
  });
});

test('rebinds virtual media cards when the same id keeps unread state but metadata and thumbnail change', async () => {
  test.setTimeout(30000);
  let currentImagePath = '/slow-before.jpg';
  const server = require('node:http').createServer((req, res) => {
    if (req.url === '/slow-before.jpg') {
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
        res.end(RASTER_IMAGE_FIXTURES.jpg.body);
      }, 5000);
      return;
    }
    if (req.url === '/fast-after.jpg') {
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
      res.end(RASTER_IMAGE_FIXTURES.jpg.body);
      return;
    }
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>Virtual update</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-media-rebind-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '视频测试',
    title: 'Virtual Update Feed',
    xmlUrl: `${root}/feed.xml`,
    type: 'videos'
  });
  const entries = Array.from({ length: 11 }, (_, index) => ({
    id: `virtual-video-${index}`,
    title: index === 0 ? 'Before title' : `Virtual Video ${index}`,
    type: 'videos',
    sourceTitle: 'Virtual Update Feed',
    publishedAt: new Date(Date.UTC(2026, 7, 24, 12) - index * 60000).toISOString(),
    imageUrl: index === 0 ? `${root}${currentImagePath}` : `${root}/fast-after.jpg?index=${index}`,
    images: index === 0 ? [`${root}/fast-after.jpg`] : [],
    videoUrl: `${root}/video-${index}.mp4`,
    body: []
  }));
  store.upsertEntries(feed.id, entries);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('[aria-label="视频"]').click();
    await expect(page.locator('.media-virtual-window')).toBeVisible();
    const target = page.locator('.video-card[data-video-id="virtual-video-0"]');
    await expect(target).toContainText('Before title');
    await expect(target.locator('img')).toHaveAttribute('data-proxy-src', `${root}${currentImagePath}`);

    const currentVideos = await page.evaluate(() => structuredClone(appData.videos));
    currentImagePath = '/fast-after.jpg';
    await app.evaluate(({ ipcMain }, input) => {
      const items = input.items.map((item) => (
        item.id === 'virtual-video-0'
          ? { ...item, title: input.title, thumb: input.thumb }
          : item
      ));
      ipcMain.removeHandler('tidings:queryEntries');
      ipcMain.handle('tidings:queryEntries', async () => ({
        ok: true,
        data: { items, cursor: null, nextCursor: null, total: items.length }
      }));
    }, {
      items: currentVideos,
      title: 'After title',
      thumb: `${root}${currentImagePath}`
    });
    await page.evaluate(async () => {
      await loadSnapshot({ keepSelection: false, silent: true });
      renderAll();
    });

    await expect(target).toContainText('After title');
    await expect(target.locator('img')).toHaveAttribute('data-proxy-src', `${root}${currentImagePath}`);
    await target.scrollIntoViewIfNeeded();
    await expectVisibleProtocolImagesDecoded(page, '.video-card[data-video-id="virtual-video-0"] img', '.video-card', 'videoId', 'proxySrc');
    await page.waitForTimeout(5200);
    await expect(target).toContainText('After title');
    await expect(target.locator('img')).toHaveAttribute('data-proxy-src', `${root}${currentImagePath}`);
    await expect.poll(() => target.locator('img').evaluate((img) => ({
      src: img.getAttribute('src') || '',
      loadedSource: img.dataset.proxyLoadedSource || ''
    }))).toEqual({ src: expect.stringMatching(/^blob:/), loadedSource: `${root}${currentImagePath}` });
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('loads article images through the configured system proxy when DNS returns a fake-IP benchmark address', async () => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');
  const proxyRequests = [];
  const proxyServer = require('node:http').createServer((req, res) => {
    proxyRequests.push(req.url);
    res.setHeader('content-type', 'image/png');
    res.end(image);
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-system-proxy-image-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: 'Proxy image',
    title: 'Proxy Image Feed',
    xmlUrl: 'https://feeds.example.com/proxy-image.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'proxy-image-placeholder',
    title: 'Open this first',
    type: 'articles',
    sourceTitle: 'Proxy Image Feed',
    publishedAt: '2026-08-11T01:00:00.000Z',
    link: 'https://example.com/placeholder',
    body: [{ t: 'p', zh: 'Placeholder body' }]
  }, {
    id: 'proxy-image-entry',
    title: 'System proxy image entry',
    type: 'articles',
    sourceTitle: 'Proxy Image Feed',
    publishedAt: '2026-08-11T00:00:00.000Z',
    link: 'http://fake-ip.example/article',
    imageUrl: 'http://fake-ip.example/image.png',
    body: [{ t: 'img', src: 'http://fake-ip.example/image.png' }]
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const proxyProbe = await app.evaluate(async ({ session }, { port }) => {
      const dns = process.getBuiltinModule('node:dns');
      global.__tidingsOriginalDnsLookup = dns.promises.lookup;
      dns.promises.lookup = async (_hostname, options) => options?.all
        ? [{ address: '198.18.0.42', family: 4 }]
        : { address: '198.18.0.42', family: 4 };
      const proxySession = session.fromPartition('tidings-system-proxy');
      await proxySession.setProxy({
        proxyRules: `http=127.0.0.1:${port}`
      });
      const response = await proxySession.fetch('http://fake-ip.example/probe.png', {
        redirect: 'manual', credentials: 'omit', cache: 'no-store'
      });
      return {
        ok: response.ok,
        status: response.status,
        url: response.url,
        contentType: response.headers.get('content-type')
      };
    }, { port: proxyServer.address().port });
    expect(proxyProbe).toMatchObject({ ok: true, status: 200, contentType: 'image/png' });
    await page.locator('.art-item', { hasText: 'System proxy image entry' }).click();
    await expect(page.locator('.article-image-frame')).toHaveClass(/is-loaded/, { timeout: 8000 });
    await expect(page.locator('.article-image')).toHaveAttribute('src', /^blob:/);
    await expect.poll(() => proxyRequests.some((url) => url === 'http://fake-ip.example/image.png')).toBe(true);
  } finally {
    await app.evaluate(() => {
      const dns = process.getBuiltinModule('node:dns');
      if (global.__tidingsOriginalDnsLookup) dns.promises.lookup = global.__tidingsOriginalDnsLookup;
    }).catch(() => {});
    await app.close();
    proxyServer.closeAllConnections?.();
    await new Promise((resolve) => proxyServer.close(resolve));
  }
});

test('loads public article content from a private RSS aggregator through a fake-IP system proxy', async () => {
  const proxyRequests = [];
  const proxyServer = require('node:http').createServer((req, res) => {
    proxyRequests.push(req.url);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head><title>Surge proxy article</title></head><body><article>
      <h1>Surge 代理正文已加载</h1>
      <p>这段正文来自私有 RSS 聚合器所指向的公开网站，并通过系统代理完成下载。</p>
      <p>正文长度足够让 Readability 在 Worker 中完成解析，同时不会让 Worker 自己绕过代理发起网络请求。</p>
    </article></body></html>`);
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-private-feed-proxy-content-'));
  const store = new JsonStore(dataDir);
  store.load();
  const cachedIcon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
  const feed = store.upsertFeed({
    category: 'Private aggregator',
    title: 'Local RSSHub',
    xmlUrl: 'http://127.0.0.1:9/private-rss.xml',
    iconUrl: cachedIcon,
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'private-feed-placeholder',
    title: 'Open public content next',
    type: 'articles',
    sourceTitle: 'Local RSSHub',
    publishedAt: '2026-08-11T02:00:00.000Z',
    link: 'https://example.com/placeholder',
    text: 'Cached placeholder '.repeat(40),
    body: [{ t: 'p', zh: 'Cached placeholder '.repeat(40) }]
  }, {
    id: 'private-feed-public-content',
    title: 'Public article behind Surge',
    type: 'articles',
    sourceTitle: 'Local RSSHub',
    publishedAt: '2026-08-11T01:00:00.000Z',
    link: 'http://public-content.example/article',
    fullTextStatus: 'feed',
    text: 'short summary',
    body: [{ t: 'p', zh: 'short summary' }]
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    await app.evaluate(async ({ session }, { port }) => {
      const dns = process.getBuiltinModule('node:dns');
      global.__tidingsOriginalPrivateFeedDnsLookup = dns.promises.lookup;
      dns.promises.lookup = async (hostname, options) => {
        if (hostname === 'public-content.example') {
          return options?.all
            ? [{ address: '198.18.0.88', family: 4 }]
            : { address: '198.18.0.88', family: 4 };
        }
        return global.__tidingsOriginalPrivateFeedDnsLookup(hostname, options);
      };
      await session.fromPartition('tidings-system-proxy').setProxy({
        proxyRules: `http=127.0.0.1:${port}`
      });
    }, { port: proxyServer.address().port });
    const page = await app.firstWindow();
    await page.locator('.art-item', { hasText: 'Public article behind Surge' }).click();
    await expect(page.locator('#contentBody')).toContainText('这段正文来自私有 RSS 聚合器所指向的公开网站', { timeout: 10000 });
    await expect(page.locator('#contentBody')).not.toContainText('全文抓取失败');
    await expect.poll(() => proxyRequests).toContain('http://public-content.example/article');
  } finally {
    await app.evaluate(() => {
      const dns = process.getBuiltinModule('node:dns');
      if (global.__tidingsOriginalPrivateFeedDnsLookup) {
        dns.promises.lookup = global.__tidingsOriginalPrivateFeedDnsLookup;
      }
    }).catch(() => {});
    await app.close();
    proxyServer.closeAllConnections?.();
    await new Promise((resolve) => proxyServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('loads public forum replies from a private RSS aggregator through a fake-IP system proxy', async () => {
  const proxyRequests = [];
  const proxyServer = require('node:http').createServer((req, res) => {
    proxyRequests.push(req.url);
    if (req.url.includes('/t/503')) {
      res.statusCode = 503;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end('temporarily unavailable');
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><body>
      <div class="cell" id="r_9001">
        <span class="no">1</span><strong><a href="/member/alice">alice</a></strong><span class="ago">刚刚</span>
        <div class="reply_content">Surge 代理下的公开回帖已完整加载</div>
      </div>
    </body></html>`);
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-private-feed-proxy-replies-'));
  const store = new JsonStore(dataDir);
  store.load();
  const cachedIcon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
  const feed = store.upsertFeed({
    category: 'Private aggregator',
    title: 'Local RSSHub Forum',
    xmlUrl: 'http://127.0.0.1:9/private-forum.xml',
    iconUrl: cachedIcon,
    type: 'x'
  });
  store.upsertEntries(feed.id, [{
    id: 'private-feed-forum-placeholder',
    title: 'Open proxied forum next',
    type: 'x',
    sourceTitle: 'Local RSSHub Forum',
    publishedAt: '2026-08-11T02:00:00.000Z',
    link: 'https://example.com/placeholder',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: 'Cached placeholder '.repeat(40),
    body: [{ t: 'p', zh: 'Cached placeholder '.repeat(40) }]
  }, {
    id: 'private-feed-public-replies',
    title: 'Public forum replies behind Surge',
    type: 'x',
    sourceTitle: 'Local RSSHub Forum',
    publishedAt: '2026-08-11T01:00:00.000Z',
    link: 'http://v2ex.com.test/t/123456',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: '论坛正文已经由订阅源完整提供。'.repeat(40),
    body: Array.from({ length: 250 }, (_, index) => ({ t: 'p', zh: '论坛正文已经由订阅源完整提供。' + index }))
  }, {
    id: 'private-feed-public-replies-failure',
    title: 'Public forum failure diagnostic',
    type: 'x',
    sourceTitle: 'Local RSSHub Forum',
    publishedAt: '2026-08-11T00:00:00.000Z',
    link: 'http://v2ex.com.test/t/503?token=forum-secret',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: '这个异常源的正文仍然必须可以正常阅读。'.repeat(40),
    body: [{ t: 'p', zh: '这个异常源的正文仍然必须可以正常阅读。'.repeat(40) }]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    await app.evaluate(async ({ session }, { port }) => {
      const dns = process.getBuiltinModule('node:dns');
      global.__tidingsOriginalPrivateForumDnsLookup = dns.promises.lookup;
      dns.promises.lookup = async (hostname, options) => {
        if (hostname === 'v2ex.com.test') {
          return options?.all
            ? [{ address: '198.18.0.89', family: 4 }]
            : { address: '198.18.0.89', family: 4 };
        }
        return global.__tidingsOriginalPrivateForumDnsLookup(hostname, options);
      };
      await session.fromPartition('tidings-system-proxy').setProxy({
        proxyRules: `http=127.0.0.1:${port}`
      });
    }, { port: proxyServer.address().port });
    const page = await app.firstWindow();
    await page.locator('[aria-label="社区"]').click();
    await page.locator('.art-item', { hasText: 'Public forum replies behind Surge' }).click();
    await expect(page.locator('.forum-comment-body')).toContainText('Surge 代理下的公开回帖已完整加载', { timeout: 10000 });
    await expect(page.locator('.forum-comments')).not.toContainText('回帖抓取失败');
    await expect(page.locator('.forum-comment-meta')).toContainText('alice');
    const reply = await page.locator('.forum-comment-body').elementHandle();
    await expect(page.locator('[data-article-body] > p')).toHaveCount(250);
    expect(await reply.evaluate((node) => node.isConnected)).toBe(true);
    await expect.poll(() => proxyRequests).toContain('http://v2ex.com.test/t/123456');

    await page.locator('.art-item', { hasText: 'Public forum failure diagnostic' }).click();
    const diagnosticButton = page.locator('[data-copy-entry-diagnostic]');
    await expect(page.locator('#contentBody')).toContainText('这个异常源的正文仍然必须可以正常阅读');
    await expect(page.locator('.forum-comments')).toContainText('回帖抓取失败', { timeout: 10000 });
    await expect(diagnosticButton).toBeVisible();
    await expect(page.locator('#contentBody')).not.toContainText('forum-secret');
    await diagnosticButton.click();
    const diagnostic = await app.evaluate(({ clipboard }) => clipboard.readText());
    expect(diagnostic).toContain('Phase: entry-attachment:forumComments');
    expect(diagnostic).toContain('[HTTP_503]');
    expect(diagnostic).toContain('Stack:');
    expect(diagnostic).not.toContain('forum-secret');
    await expect.poll(() => proxyRequests.some((url) => url.includes('/t/503'))).toBe(true);
  } finally {
    await app.evaluate(() => {
      const dns = process.getBuiltinModule('node:dns');
      if (global.__tidingsOriginalPrivateForumDnsLookup) {
        dns.promises.lookup = global.__tidingsOriginalPrivateForumDnsLookup;
      }
    }).catch(() => {});
    await app.close();
    proxyServer.closeAllConnections?.();
    await new Promise((resolve) => proxyServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('falls back from Linux.do JSON 429 to topic RSS and renders only later replies', async () => {
  const proxyRequests = [];
  const proxyServer = require('node:http').createServer((req, res) => {
    proxyRequests.push(req.url || '');
    if (String(req.url).includes('/t/topic/99.json')) {
      res.writeHead(429, { 'content-type': 'text/html; charset=utf-8', 'cf-mitigated': 'challenge' });
      res.end('<html><title>Just a moment...</title></html>');
      return;
    }
    if (String(req.url).includes('/t/-/99.rss')) {
      res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
      res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Linux.do topic</title>
        <item><title>Linux.do topic</title><link>http://linux.do.test/t/topic/99/3</link><guid>3</guid><dc:creator xmlns:dc="http://purl.org/dc/elements/1.1/">carol</dc:creator><pubDate>Thu, 13 Aug 2026 08:02:00 GMT</pubDate><description><![CDATA[<p>RSS 降级取得的第三楼</p>]]></description></item>
        <item><title>Linux.do topic</title><link>http://linux.do.test/t/topic/99/2</link><guid>2</guid><dc:creator xmlns:dc="http://purl.org/dc/elements/1.1/">bob</dc:creator><pubDate>Thu, 13 Aug 2026 08:01:00 GMT</pubDate><description><![CDATA[<p>当前第二楼不应重复显示</p>]]></description></item>
        <item><title>Linux.do topic</title><link>http://linux.do.test/t/topic/99/1</link><guid>1</guid><dc:creator xmlns:dc="http://purl.org/dc/elements/1.1/">op</dc:creator><pubDate>Thu, 13 Aug 2026 08:00:00 GMT</pubDate><description><![CDATA[<p>主帖不应显示</p>]]></description></item>
      </channel></rss>`);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-linuxdo-rss-fallback-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: '论坛 / 社区',
    title: 'Linux.do fallback',
    xmlUrl: 'http://linux.do.test/posts.rss',
    type: 'x'
  });
  store.upsertEntries(feed.id, [{
    id: 'linuxdo-rss-fallback-entry',
    title: 'Linux.do RSS fallback entry',
    type: 'x',
    sourceTitle: 'Linux.do fallback',
    publishedAt: '2026-08-13T08:01:00.000Z',
    link: 'http://linux.do.test/t/topic/99#post_2',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: '当前第二楼正文已经完整提供。'.repeat(40),
    body: [{ t: 'p', zh: '当前第二楼正文已经完整提供。'.repeat(40) }]
  }]);

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    await app.evaluate(async ({ session }, { port }) => {
      const dns = process.getBuiltinModule('node:dns');
      global.__tidingsOriginalLinuxDoDnsLookup = dns.promises.lookup;
      dns.promises.lookup = async (hostname, options) => {
        if (hostname === 'linux.do.test') {
          return options?.all
            ? [{ address: '198.18.0.91', family: 4 }]
            : { address: '198.18.0.91', family: 4 };
        }
        return global.__tidingsOriginalLinuxDoDnsLookup(hostname, options);
      };
      await session.fromPartition('tidings-system-proxy').setProxy({
        proxyRules: `http=127.0.0.1:${port}`
      });
    }, { port: proxyServer.address().port });
    const page = await app.firstWindow();
    await page.locator('[aria-label="社区"]').click();
    await page.locator('.art-item', { hasText: 'Linux.do RSS fallback entry' }).click();
    await expect(page.locator('.forum-comment-meta')).toContainText('#3 carol', { timeout: 10000 });
    await expect(page.locator('.forum-comment-body')).toContainText('RSS 降级取得的第三楼');
    await expect(page.locator('.forum-comments')).not.toContainText('当前第二楼不应重复显示');
    await expect(page.locator('.forum-comments')).not.toContainText('主帖不应显示');
    await expect.poll(() => proxyRequests.filter((url) => url.includes('/t/topic/99.json')).length).toBe(1);
    await expect.poll(() => proxyRequests.filter((url) => url.includes('/t/-/99.rss')).length).toBe(1);
  } finally {
    await app.evaluate(() => {
      const dns = process.getBuiltinModule('node:dns');
      if (global.__tidingsOriginalLinuxDoDnsLookup) {
        dns.promises.lookup = global.__tidingsOriginalLinuxDoDnsLookup;
      }
    }).catch(() => {});
    await app.close();
    proxyServer.closeAllConnections?.();
    await new Promise((resolve) => proxyServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('hides raw historical forum attachment errors behind localized feedback', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-forum-legacy-error-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: '历史错误', title: 'Legacy forum errors', xmlUrl: 'https://example.com/forum.xml', type: 'x' });
  store.upsertEntries(feed.id, [{
    id: 'legacy-forum-error',
    title: '旧版回帖错误',
    type: 'x',
    sourceTitle: 'Legacy forum errors',
    publishedAt: '2026-08-11T01:00:00.000Z',
    link: 'https://example.com/thread',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: '已有正文仍应正常阅读',
    body: [{ t: 'p', zh: '已有正文仍应正常阅读' }],
    attachments: {
      forumComments: {
        type: 'forum-comments',
        status: 'failed',
        version: 1,
        error: '私有订阅的派生地址只能访问订阅源同一主机 token=must-not-render',
        comments: []
      }
    }
  }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('[aria-label="社区"]').click();
    await page.locator('.art-item', { hasText: '旧版回帖错误' }).click();
    await expect(page.locator('#contentBody')).toContainText('回帖抓取失败：操作未能完成，请稍后重试。');
    await expect(page.locator('#contentBody')).not.toContainText('私有订阅的派生地址');
    await expect(page.locator('#contentBody')).not.toContainText('must-not-render');
    await expect(page.locator('#contentBody')).toContainText('已有正文仍应正常阅读');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('picture view only shows picture feeds and supports large preview favorite', async () => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');
  const imageServer = require('node:http').createServer((_req, res) => {
    res.setHeader('content-type', 'image/png');
    res.end(image);
  });
  await new Promise((resolve) => imageServer.listen(0, '127.0.0.1', resolve));
  const imageRoot = `http://127.0.0.1:${imageServer.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-picture-detail-'));
  const store = new JsonStore(dataDir);
  store.load();
  const articleFeed = store.upsertFeed({
    category: '文章测试',
    title: 'Article With Image',
    xmlUrl: 'https://example.com/article.xml',
    type: 'articles'
  });
  const pictureFeed = store.upsertFeed({
    category: '图片测试',
    title: 'Magnum Photos',
    xmlUrl: `${imageRoot}/pictures.xml`,
    type: 'pictures'
  });
  const otherPictureFeed = store.upsertFeed({
    category: '图片测试',
    title: 'NASA Pictures',
    xmlUrl: 'https://www.nasa.gov/rss/dyn/lg_image_of_the_day.rss',
    type: 'pictures'
  });
  store.upsertEntries(articleFeed.id, [{
    id: 'article-with-image',
    title: '普通文章配图不应进入图片流',
    type: 'articles',
    sourceTitle: 'Article With Image',
    publishedAt: '2026-06-30T00:00:00.000Z',
    imageUrl: 'https://example.com/article.jpg',
    link: 'https://example.com/article',
    body: [{ t: 'p', zh: '普通文章正文' }]
  }]);
  store.upsertEntries(pictureFeed.id, [{
    id: 'picture-entry',
    title: 'The Demon Festival',
    type: 'pictures',
    sourceTitle: 'Magnum Photos',
    publishedAt: '2026-06-30T01:00:00.000Z',
    imageUrl: `${imageRoot}/demon-festival.png`,
    link: `${imageRoot}/photos/demon-festival`,
    body: [{ t: 'img', src: `${imageRoot}/demon-festival.png` }]
  }, {
    id: 'picture-read-entry',
    title: '已读图片应被隐藏',
    type: 'pictures',
    sourceTitle: 'Magnum Photos',
    publishedAt: '2026-06-29T01:00:00.000Z',
    imageUrl: `${imageRoot}/read-picture.png`,
    link: `${imageRoot}/photos/read-picture`,
    body: [{ t: 'img', src: `${imageRoot}/read-picture.png` }]
  }]);
  store.upsertEntries(otherPictureFeed.id, [{
    id: 'other-picture-entry',
    title: 'Other feed picture',
    type: 'pictures',
    sourceTitle: 'NASA Pictures',
    publishedAt: '2026-06-30T02:00:00.000Z',
    imageUrl: 'https://example.com/other-picture.jpg',
    link: 'https://example.com/photos/other-picture',
    body: [{ t: 'img', src: 'https://example.com/other-picture.jpg' }]
  }]);
  store.updateEntry('picture-read-entry', { read: true });
  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir)
  });
  try {
    const page = await app.firstWindow();
    await page.locator('[aria-label="图片"]').click();
    await expect(page.locator('#btnUnreadMedia')).toHaveAttribute('aria-label', '只看未读');
    await expect(page.locator('#contentHead [title="淡化已读"]')).toHaveCount(0);
    await expect(page.locator('.pic-grid')).toBeVisible();
    await expect(page.locator('.pic-card')).toHaveCount(3);
    await expect(page.locator('.pic-card', { hasText: 'The Demon Festival' })).toHaveCount(1);
    await page.locator('#feedsBody .feed-item', { hasText: 'Magnum Photos' }).click();
    await expect(page.locator('.pic-card')).toHaveCount(2);
    await expect(page.locator('#contentBody')).not.toContainText('Other feed picture');
    await expect(page.locator('#contentBody')).not.toContainText('普通文章配图不应进入图片流');
    await page.locator('#btnUnreadMedia').click();
    await expect(page.locator('#btnUnreadMedia')).toHaveAttribute('aria-label', '显示全部');
    await expect(page.locator('.pic-card')).toHaveCount(1);
    await expect(page.locator('#contentBody')).not.toContainText('已读图片应被隐藏');

    await page.locator('.pic-card').click();
    await expect(page.locator('.pic-detail-image')).toHaveAttribute('data-proxy-src', `${imageRoot}/demon-festival.png`);
    await expect(page.locator('.pic-detail-image')).toHaveAttribute('src', /^data:image\/png;base64,/);
    await page.locator('#btnPictureStar').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return snapshot.pictures.find((item) => item.id === 'picture-entry')?.starred;
    }).toBe(true);
  } finally {
    await app.close();
    await new Promise((resolve) => imageServer.close(resolve));
  }
});

test('generates AI radar with history entry, references and normal article export', async () => {
  test.setTimeout(60000);
  const aiServer = require('node:http').createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      setTimeout(() => {
        let verificationPayload = null;
        try {
          const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          verificationPayload = JSON.parse(request.messages?.[1]?.content || 'null');
        } catch {}
        const isClaimVerification = verificationPayload?.kind === 'tidings-ai-radar-claim-verification-input';
        const verificationContent = verificationPayload?.mode === 'editorial'
          ? JSON.stringify({
            verdicts: verificationPayload.lines.map((line) => ({ index: line.index, code: 'KEEP', reason: '' }))
          })
          : '{"issues":[]}';
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          choices: [{ message: { content: isClaimVerification
            ? verificationContent
            : '# Tidings 信息雷达 · 文章 · 7月1日\n\n## 核心动向\n- **未读测试文章**提供了可复用的端到端验证线索 [1] [1]。\n\n## 重点主题\n### 工程验证\n> **核心判断：这篇内容值得用于验证完整产品链路。** [1]\n- 文章给出了可执行的验证路径，应优先打开 [1]。\n\n## 值得细看\n- **验证细节**能够帮助定位集成问题 [1]。\n\n```text\n[1]\n```\n\n## 快速扫过\n- **未读测试文章**还包含导出与引用跳转验证细节 [1]。' } }],
          usage: { total_tokens: 9 }
        }));
      }, 800);
    });
  });
  await new Promise((resolve) => aiServer.listen(0, resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-export-'));
  const obsidianDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-obsidian-e2e-'));
  const markdownPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-markdown-e2e-')), 'chosen-article.md');
  const pdfPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-pdf-e2e-')), 'chosen-article.pdf');
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    ai: {
      provider: 'ollama',
      endpoint: `http://127.0.0.1:${aiServer.address().port}/api/v3`,
      apiKey: 'test-key',
      model: 'test-model'
    },
    brief: {
      autoGenerateEnabled: false,
      focusTopics: ['端到端验证'],
      mutedTopics: ['广告'],
      forumCommentEnhancement: false,
      sameDayMode: 'ask'
    },
    integrations: { obsidian: { enabled: true, path: obsidianDir, aiDescription: true } }
  });
  authorizeAiStore(store, 'brief');
  authorizeAiStore(store, 'summary');
  const feed = store.upsertFeed({
    category: '技术',
    title: 'Brief Feed',
    xmlUrl: 'https://example.com/brief.xml',
    type: 'articles'
  });
  store.upsertEntries(feed.id, [{
    id: 'brief-export-entry',
    title: '未读测试文章',
    type: 'articles',
    sourceTitle: 'Brief Feed',
    publishedAt: '2026-06-30T00:00:00.000Z',
    link: 'https://example.com/brief',
    imageUrl: 'https://images.example.com/brief-cover.jpg',
    summary: '用于AI 雷达和导出验证',
    text: '这篇文章用于验证AI 雷达、引用跳转、Markdown 导出和 PDF 导出。',
    body: [
      { t: 'p', lead: true, zh: '这篇文章用于验证AI 雷达、引用跳转、Markdown 导出和 PDF 导出。', html: '<p>这篇文章包含 <a href="https://docs.example.com/export">导出说明</a>。</p>' },
      { t: 'img', src: 'https://images.example.com/brief-detail.png' }
    ]
  }]);

  const app = await electron.launch({
    args: ['.'],
    env: launchEnv(dataDir, {
      TIDINGS_TEST_MARKDOWN_EXPORT_PATH: markdownPath,
      TIDINGS_TEST_PDF_EXPORT_PATH: pdfPath
    })
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#btnUnreadBrief')).toHaveAttribute('aria-label', '总结文章未读，生成 AI 雷达');
    await expect(page.locator('#btnUnreadBrief')).toHaveAttribute('data-tooltip', '总结文章未读，生成 AI 雷达');
    await page.locator('#btnUnreadBrief').click();
    await expect(page.locator('.confirm-dialog')).toContainText('生成 AI 雷达');
    await expect(page.locator('#radarFocusInput')).toHaveValue('端到端验证');
    await expect(page.locator('#radarMutedInput')).toHaveValue('广告');
    await page.locator('.confirm-dialog .usage-btn.filled').click();
    await expect(page.locator('#btnUnreadBrief')).toHaveClass(/loading/);
    await expect(page.locator('.art-item.brief-item.generating').first()).toContainText('正在生成文章信息雷达');
    await expect(page.locator('.art-item.brief-item.generating .brief-list-mark').first()).toBeVisible();
    await expect(page.locator('.brief-loading')).toContainText('正在生成文章信息雷达');
    await expect(page.locator('#toast')).toContainText('正在生成 AI 雷达');
    await expect(page.locator('.brief-wrap')).toContainText('未读测试文章', { timeout: 10000 });
    for (const width of [900, 1100, 1180, 1181, 1280, 1440, 1441]) {
      await page.setViewportSize({ width, height: 700 });
      for (const theme of ['light', 'dark']) {
        const radarLayout = await page.evaluate((nextTheme) => {
          document.documentElement.dataset.theme = nextTheme;
          const content = document.querySelector('.content-body');
          const contentRect = content.getBoundingClientRect();
          const selectors = [
            '.content', '.content-body', '.brief-wrap', '.brief-hero', '.brief-overview',
            '.brief-markdown', '.brief-markdown .md-content', '.brief-markdown h3',
            '.brief-markdown h4', '.brief-markdown blockquote', '.brief-markdown ul',
            '.brief-markdown ol', '.brief-markdown li', '.brief-ref-cluster', '.brief-ref-actions', '.brief-ref-link',
            '.brief-history-entry'
          ];
          const overflow = selectors.flatMap((selector) => Array.from(document.querySelectorAll(selector)))
            .filter((node) => {
              if (!node.getClientRects().length) return false;
              const rect = node.getBoundingClientRect();
              const visibleContentOverflow = !node.classList.contains('brief-ref-actions')
                && node.scrollWidth > node.clientWidth + 1;
              return visibleContentOverflow
                || rect.left < contentRect.left - 1
                || rect.right > contentRect.right + 1;
            })
            .map((node) => ({
              selector: node.className || node.tagName,
              clientWidth: node.clientWidth,
              scrollWidth: node.scrollWidth,
              left: Math.round(node.getBoundingClientRect().left),
              right: Math.round(node.getBoundingClientRect().right),
              contentLeft: Math.round(contentRect.left),
              contentRight: Math.round(contentRect.right)
            }));
          return {
            overflow,
            contentWidth: Math.round(contentRect.width),
            centerDelta: Math.abs(
              (document.querySelector('.brief-wrap').getBoundingClientRect().left
                + document.querySelector('.brief-wrap').getBoundingClientRect().right) / 2
              - (contentRect.left + contentRect.right) / 2
            ),
            listDisplay: getComputedStyle(document.querySelector('.list')).display
          };
        }, theme);
        expect(radarLayout.overflow, `AI Radar must stay fully visible at ${width}px in ${theme} mode`).toEqual([]);
        expect(radarLayout.centerDelta).toBeLessThanOrEqual(12);
        expect(radarLayout.listDisplay).toBe('none');
        if (width <= 1440) {
          expect(radarLayout.contentWidth).toBeGreaterThanOrEqual(650);
        }
      }
    }
    const darkBriefSelection = await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
      const item = document.querySelector('.art-item.brief-item');
      const active = getComputedStyle(item).backgroundColor;
      item.classList.remove('active');
      const inactive = getComputedStyle(item).backgroundColor;
      item.classList.add('active');
      return { active, inactive };
    });
    expect(darkBriefSelection.active).not.toBe(darkBriefSelection.inactive);
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator('.art-item.brief-item').first()).toContainText('信息雷达');
    await expect(page.locator('.brief-kicker')).toContainText('信息雷达');
    await expect(page.locator('.brief-kicker')).not.toContainText(/v\d+/i);
    await expect(page.locator('.brief-overview')).toContainText('端到端验证');
    await expect(page.locator('.brief-title')).toContainText('工程验证');
    await expect(page.locator('.brief-title')).not.toContainText(/v\d+/i);
    await expect(page.locator('.brief-title')).not.toContainText('日报');
    await expect(page.locator('.brief-markdown')).not.toContainText('日报');
    await expect(page.locator('.brief-markdown')).not.toContainText('本次覆盖');
    await expect(page.locator('.brief-markdown')).not.toContainText(/引用\s*\[1\]/);
    await expect(page.locator('.brief-meta')).not.toContainText('展开');
    await expect(page.locator('.brief-meta')).not.toContainText('略过');
    await expect(page.locator('.art-item.brief-item').first()).not.toContainText('展开');
    await expect(page.locator('.art-item.brief-item').first()).not.toContainText('略过');
    await expect(page.locator('.brief-refs')).toHaveCount(0);
    await expect(page.locator('.brief-signal-heading')).toContainText('核心动向');
    await expect(page.locator('.brief-theme-heading')).toHaveCount(1);
    await expect(page.locator('.brief-markdown h4')).toContainText('工程验证');
    await expect(page.locator('.brief-quick-heading')).toContainText('快速扫过');
    await expect(page.locator('.brief-worth-heading')).toHaveCount(0);
    await expect(page.locator('#btnExport')).toHaveCount(0);
    await page.locator('#btnRegenerateBrief').click();
    await expect(page.locator('.confirm-dialog')).toContainText('生成 AI 雷达');
    await expect(page.locator('#radarFocusInput')).toHaveValue('端到端验证');
    await expect(page.locator('#radarMutedInput')).toHaveValue('广告');
    await page.locator('#radarFocusInput').fill('端到端验证，工程效率');
    await page.locator('#radarMutedInput').fill('广告，招聘');
    await page.locator('[data-brief-save-mode="replaceLatest"]').click();
    await expect(page.locator('.brief-wrap')).toContainText('未读测试文章', { timeout: 10000 });
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      const today = new Date();
      const key = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      return snapshot.briefs.filter((brief) => brief.view === 'articles' && brief.dateKey === key).length;
    }).toBe(1);
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      return `${snapshot.settings.brief.focusTopics.join('|')}|${snapshot.settings.brief.mutedTopics.join('|')}`;
    }).toBe('端到端验证|工程效率|广告|招聘');
    await page.locator('#btnRegenerateBrief').click();
    await expect(page.locator('.confirm-dialog')).toContainText('生成 AI 雷达');
    await page.locator('[data-brief-save-mode="newVersion"]').click();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      const today = new Date();
      const key = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      return snapshot.briefs.filter((brief) => brief.view === 'articles' && brief.dateKey === key).length;
    }).toBe(2);
    await expect(page.locator('#btnBriefHistory')).toHaveText('历史雷达 · 2');
    await page.locator('#btnBriefHistory').click();
    await expect(page.locator('#btnBriefHistory')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.list')).toBeVisible();
    const expandedHistoryLayout = await page.evaluate(() => ({
      contentWidth: Math.round(document.querySelector('.content').getBoundingClientRect().width),
      listPosition: getComputedStyle(document.querySelector('.list')).position
    }));
    expect(expandedHistoryLayout.contentWidth).toBeGreaterThanOrEqual(650);
    expect(expandedHistoryLayout.listPosition).toBe('static');
    await expect(page.locator('.art-item.brief-item')).toHaveCount(2);
    const sourceBriefId = await page.locator('.art-item.brief-item').nth(1).getAttribute('data-entry-id');
    await page.locator('.art-item.brief-item').nth(1).click();
    await expect(page.locator('.list')).toBeHidden();
    await expect(page.locator('.art-item.brief-item.active')).toHaveAttribute('data-entry-id', sourceBriefId);
    await page.locator('#btnCopyBrief').click();
    await expect(page.locator('#toast')).toContainText('信息雷达 Markdown 已复制');
    const referenceBadge = page.locator('.brief-ref-link').first();
    await expect(referenceBadge).toHaveText('[1]');
    await expect(referenceBadge).toHaveAttribute('title', '引用[1]：在阅读器中查看《未读测试文章》 · Brief Feed');
    await expect(referenceBadge).toHaveAttribute('data-tooltip', '引用[1]：在阅读器中查看《未读测试文章》 · Brief Feed');
    await expect(referenceBadge).toHaveAttribute('aria-label', '引用[1]：在阅读器中查看《未读测试文章》 · Brief Feed');
    await expect(page.locator('.brief-markdown pre')).toHaveCount(0);
    const referenceBadgeBox = await referenceBadge.boundingBox();
    expect(referenceBadgeBox.width).toBeLessThanOrEqual(28);
    expect(referenceBadgeBox.height).toBeLessThanOrEqual(20);
    const badgeWidths = await referenceBadge.evaluate((button) => {
      const original = button.textContent;
      const widths = ['[10]', '[100]', '[1000]'].map((value) => {
        button.textContent = value;
        return button.getBoundingClientRect().width;
      });
      button.textContent = original;
      return widths;
    });
    expect(Math.max(...badgeWidths)).toBeLessThanOrEqual(40);
    await expect(page.locator('.brief-ref-cluster')).toHaveCount(0);
    await app.evaluate(({ shell }) => {
      global.__tidingsOpenedExternalUrls = [];
      shell.openExternal = async (url) => { global.__tidingsOpenedExternalUrls.push(url); };
    });
    const radarScrollTop = await page.locator('#contentBody').evaluate((node) => {
      node.scrollTop = Math.min(320, node.scrollHeight - node.clientHeight);
      return node.scrollTop;
    });
    expect(radarScrollTop).toBeGreaterThan(0);
    await referenceBadge.evaluate((button) => button.click());
    await expect(page.locator('#contentTitle')).toContainText('未读测试文章');
    await expect.poll(() => app.evaluate(() => global.__tidingsOpenedExternalUrls || [])).toEqual([]);
    await expect(page.getByRole('option', { name: /未读测试文章/ })).toHaveClass(/active/);
    await expect(page.locator('#btnReturnToBrief')).toHaveText('回到信息雷达');
    await page.locator('#btnReturnToBrief').click();
    await expect(page.locator('.brief-wrap')).toContainText('未读测试文章');
    await expect(page.locator('.art-item.brief-item.active')).toHaveAttribute('data-entry-id', sourceBriefId);
    await expect.poll(() => page.locator('#contentBody').evaluate((node) => node.scrollTop)).toBe(radarScrollTop);
    await page.locator('.feed-item', { hasText: 'Brief Feed' }).click();
    await expect(page.locator('#btnReturnToBrief')).toHaveCount(0);
    await expect(page.locator('#btnUnreadBrief')).toHaveClass(/no-unread/);
    await page.locator('#btnUnreadBrief').click();
    await expect(page.locator('#toast')).toContainText('有未读时才能生成 AI 雷达');

    await page.locator('#btnMore').click();
    await page.locator('.context-menu button', { hasText: '导出 Markdown' }).click();
    await expect(page.locator('#toast')).toContainText('已导出 Markdown');
    await expect.poll(() => fs.existsSync(markdownPath)).toBe(true);
    const markdown = fs.readFileSync(markdownPath, 'utf8');
    expect(markdown).toContain('[查看原文](<https://example.com/brief>)');
    expect(markdown).toContain('[导出说明](<https://docs.example.com/export>)');
    expect(markdown).toContain('![封面](<https://images.example.com/brief-cover.jpg>)');
    expect(markdown).toContain('![](<https://images.example.com/brief-detail.png>)');
    await page.locator('#btnMore').click();
    await page.locator('.context-menu button', { hasText: /导出 Obsidian/ }).click();
    await expect(page.locator('#toast')).toContainText('正在生成 AI 总结并导出到 Obsidian');
    await expect.poll(() => fs.readdirSync(obsidianDir).some((file) => file.endsWith('.md'))).toBe(true);
    await page.locator('#btnMore').click();
    await page.locator('.context-menu button', { hasText: '导出 PDF' }).click();
    await expect.poll(() => fs.existsSync(pdfPath)).toBe(true);
    await page.locator('.feed-fav-entry', { hasText: '信息雷达' }).click();
    await expect(page.locator('#listTitle')).toHaveText('信息雷达');
    await expect(page.locator('.art-item.brief-item')).toHaveCount(2);
    await expect(page.locator('.art-item.brief-item').first()).toContainText('工程验证');
    await page.locator('[aria-label="图片"]').click();
    await page.locator('#btnUnreadBriefMedia').click();
    await expect(page.locator('#toast')).toContainText('AI 雷达当前先支持全部、文章、社区');
  } finally {
    await app.close();
    await new Promise((resolve) => aiServer.close(resolve));
  }
});

test('shows configured 500 against all 916 unread items beyond the first 200 list rows', async () => {
  test.setTimeout(60000);
  const aiServer = require('node:http').createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        choices: [{ message: { content: '# 大规模未读验证\n\n## 核心动向\n1. 500 条未读内容已进入分批分析 [1]\n\n## 重点主题\n### 大规模列表验证\n**核心判断：** 当前生成覆盖配置的 500 条未读内容 [1]\n- 测试来源提供一条可核对的未读记录 [1]\n\n## 值得细看\n- 打开来源可核对列表计数 [1]' } }],
        usage: { total_tokens: 9 }
      }));
    });
  });
  await new Promise((resolve) => aiServer.listen(0, resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-radar-count-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    ai: {
      provider: 'ollama',
      endpoint: `http://127.0.0.1:${aiServer.address().port}/api/v3`,
      apiKey: 'test-key',
      model: 'test-model'
    },
    brief: { autoGenerateEnabled: false, maxUnread: 500, forumCommentEnhancement: false }
  });
  authorizeAiStore(store, 'brief');
  const specs = [
    ['articles', 768],
    ['x', 76],
    ['pictures', 71],
    ['videos', 1]
  ];
  for (const [type, count] of specs) {
    const feed = store.upsertFeed({
      category: '雷达计数',
      title: `${type} feed`,
      xmlUrl: `https://example.com/${type}.xml`,
      type
    });
    store.upsertEntries(feed.id, Array.from({ length: count }, (_, index) => ({
      id: `radar-count-${type}-${index}`,
      title: `${type} unread ${index}`,
      type,
      sourceTitle: `${type} feed`,
      publishedAt: new Date(Date.UTC(2026, 6, 16) - index * 1000).toISOString(),
      link: type === 'videos'
        ? 'https://www.youtube.com/watch?v=testVideo01'
        : `https://example.com/${type}/${index}`,
      ...(type === 'videos' ? { videoUrl: 'https://www.youtube.com/watch?v=testVideo01' } : {}),
      summary: `Radar count ${index}`,
      text: `Radar count ${index}`,
      body: []
    })));
  }

  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('[aria-label="全部"]').click();
    await expect.poll(async () => page.locator('.art-item').count()).toBeLessThanOrEqual(200);
    await page.locator('#btnUnreadBrief').click();
    await expect(page.locator('.radar-confirm-dialog')).toContainText('500 / 916');
    await page.locator('[data-brief-save-mode]').click();
    await expect(page.locator('.art-item.brief-item').first()).toContainText('500 / 916');
  } finally {
    await app.close();
    aiServer.closeAllConnections?.();
    await new Promise((resolve) => aiServer.close(resolve));
  }
});

test('shows OPML import acceptance immediately while refresh continues in the background', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-opml-progress-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'false');
    await app.evaluate(({ ipcMain }) => {
      global.__tidingsOpmlDialogCalls = 0;
      global.__tidingsOpmlDialogMode = 'success';
      ipcMain.removeHandler('tidings:importOpmlDialog');
      ipcMain.handle('tidings:importOpmlDialog', async (event) => {
        global.__tidingsOpmlDialogCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (global.__tidingsOpmlDialogMode === 'invalid') {
          return { ok: false, error: 'INVALID_OPML', code: 'INVALID_OPML' };
        }
        event.sender.send('tidings:opmlImportProgress', {
          phase: 'accepted', added: 1, duplicates: 0, abnormal: 0, refreshTotal: 1
        });
        await new Promise((resolve) => setTimeout(resolve, 900));
        return {
          ok: true,
          data: { added: 1, imported: 1, duplicates: 0, abnormal: 0, invalid: 0, results: [] }
        };
      });
    });

    await page.locator('#btnAdd').click();
    const importButton = page.locator('#importOpmlTool');
    await importButton.click();
    await expect(importButton).toBeDisabled();
    await expect(importButton).toHaveText('导入中...');
    await expect(importButton).toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('#addModal')).not.toHaveClass(/open/);
    await expect(page.locator('#toast')).toContainText('OPML 已解析，正在后台刷新 1 个订阅源');
    await expect.poll(() => app.evaluate(() => global.__tidingsOpmlDialogCalls)).toBe(1);
    await expect(page.locator('#toast')).toContainText('导入完成：新增 1 个', { timeout: 4000 });

    await app.evaluate(() => { global.__tidingsOpmlDialogMode = 'invalid'; });
    await page.locator('#btnAdd').click();
    await importButton.click();
    await expect(importButton).toBeDisabled();
    await expect(page.locator('#addModal')).toHaveClass(/open/);
    await expect(importButton).toBeEnabled({ timeout: 3000 });
    await expect(importButton).toHaveText('导入 OPML');
    await expect(page.locator('#addModal')).toHaveClass(/open/);
    await expect.poll(() => app.evaluate(() => global.__tidingsOpmlDialogCalls)).toBe(2);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('uses green for every usable OPML import and red only when all feeds fail', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-opml-toast-severity-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'false');
    const showResult = (result) => page.evaluate((value) => notifyOpmlImportResult(value), result);
    const toast = page.locator('#toast');

    await showResult({ added: 20, duplicates: 0, abnormal: 0 });
    await expect(toast).toHaveClass(/success/);
    await expect.poll(() => toast.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe('rgb(20, 128, 74)');

    await showResult({ added: 201, duplicates: 1, abnormal: 19 });
    await expect(toast).toHaveClass(/success/);
    await expect(toast).not.toHaveClass(/error/);
    await expect.poll(() => toast.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe('rgb(20, 128, 74)');

    await showResult({ added: 0, duplicates: 0, abnormal: 20 });
    await expect(toast).toHaveClass(/error/);
    await expect.poll(() => toast.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe('rgb(180, 35, 24)');
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('refreshes imported OPML feeds before the first-run library is shown', async () => {
  let port = 0;
  const server = require('node:http').createServer((_req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>First Import Feed</title>
        <item><title>First imported article</title><link>http://127.0.0.1:${port}/article</link><guid>first-imported-article</guid></item>
      </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-first-opml-'));
  const opmlPath = path.join(dataDir, 'first-import.opml');
  fs.writeFileSync(opmlPath, `<?xml version="1.0" encoding="UTF-8"?>
    <opml version="2.0"><head><title>First import</title></head><body>
      <outline text="First import">
        <outline text="First Import Feed" title="First Import Feed" type="rss" xmlUrl="http://127.0.0.1:${port}/feed.xml" />
      </outline>
    </body></opml>`);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir, { TIDINGS_E2E_PRESERVE_CATEGORY_DISPLAY_MODE: '1' }) });
  try {
    const page = await app.firstWindow();
    const result = await page.evaluate((filePath) => window.tidings.importOpmlPath(filePath), opmlPath);
    expect(result.imported).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].disposition).toBe('added');
    expect(result.results[0].ok).toBeTruthy();
    await page.reload();
    await expect(page.locator('#listBody')).toContainText('First imported article');
    await expect(page.locator('.empty-first-run')).toHaveCount(0);
    await expect(page.locator('#feedsBody .feed-group', { hasText: 'First import' })).toHaveClass(/collapsed/);
    await expect(page.locator('#feedsBody .feed-item', { hasText: 'First Import Feed' })).toHaveCount(0);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('updates an imported feed icon when background favicon caching finishes', async () => {
  let port = 0;
  let faviconRequests = 0;
  const server = require('node:http').createServer((req, res) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (req.url === '/favicon.ico') {
      faviconRequests += 1;
      setTimeout(() => {
        res.setHeader('content-type', 'image/png');
        res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
      }, 700);
      return;
    }
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Incremental Icon Feed</title><link>${baseUrl}/site</link>
        <item><title>Icon test article</title><link>${baseUrl}/article</link><guid>icon-test-article</guid></item>
      </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-feed-icon-'));
  const opmlPath = path.join(dataDir, 'feed-icon.opml');
  fs.writeFileSync(opmlPath, `<?xml version="1.0" encoding="UTF-8"?>
    <opml version="2.0"><head><title>Feed icon</title></head><body>
      <outline text="Icons">
        <outline text="Incremental Icon Feed" title="Incremental Icon Feed" type="rss" xmlUrl="http://127.0.0.1:${port}/feed.xml" />
      </outline>
    </body></opml>`);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'false');
    await page.evaluate(() => {
      window.__feedIconChanges = [];
      window.tidings.onFeedIconChanged((change) => window.__feedIconChanges.push(change));
    });
    const result = await page.evaluate((filePath) => window.tidings.importOpmlPath(filePath), opmlPath);
    expect(result.results[0].ok).toBeTruthy();
    await page.evaluate(async () => {
      await loadSnapshot({ keepSelection: false });
      renderAll();
    });
    const feed = page.locator('.feed-item', { hasText: 'Incremental Icon Feed' });
    await expect(feed).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.__feedIconChanges)).toHaveLength(1);
    await expect(feed.locator('.feed-fav img')).toHaveAttribute('src', /^data:image\/png;base64,/, { timeout: 2500 });
    expect(faviconRequests).toBe(1);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('discovers and renders an HTML-declared feed icon in the background without a click', async () => {
  let port = 0;
  let defaultIconRequests = 0;
  let discoveredIconRequests = 0;
  const icon = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64'
  );
  const server = require('node:http').createServer((req, res) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (req.url === '/favicon.ico') {
      defaultIconRequests += 1;
      res.statusCode = 404;
      res.end();
      return;
    }
    if (req.url === '/site') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<html><head><link rel="icon" href="${baseUrl}/discovered.png"></head></html>`);
      return;
    }
    if (req.url === '/discovered.png') {
      discoveredIconRequests += 1;
      res.setHeader('content-type', 'image/png');
      res.end(icon);
      return;
    }
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Selected Retry Icon Feed</title><link>${baseUrl}/site</link>
        <item><title>Selected icon article</title><link>${baseUrl}/article</link><guid>selected-icon-article</guid></item>
      </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-feed-icon-retry-'));
  const opmlPath = path.join(dataDir, 'feed-icon-retry.opml');
  fs.writeFileSync(opmlPath, `<?xml version="1.0" encoding="UTF-8"?>
    <opml version="2.0"><head><title>Feed icon retry</title></head><body>
      <outline text="Icons">
        <outline text="Selected Retry Icon Feed" title="Selected Retry Icon Feed" type="rss" xmlUrl="http://127.0.0.1:${port}/feed.xml" />
      </outline>
    </body></opml>`);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'false');
    await page.evaluate(() => {
      window.__feedIconChanges = [];
      window.tidings.onFeedIconChanged((change) => window.__feedIconChanges.push(change));
    });
    const result = await page.evaluate((filePath) => window.tidings.importOpmlPath(filePath), opmlPath);
    expect(result.results[0].ok).toBeTruthy();
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
      const feed = snapshot.feedsRaw.find((item) => item.title === 'Selected Retry Icon Feed');
      return {
        hasIcon: /^data:image\//i.test(feed?.iconUrl || '')
      };
    }, { timeout: 5000 }).toEqual({ hasIcon: true });
    await page.evaluate(async () => {
      await loadSnapshot({ keepSelection: false });
      renderAll();
    });
    const feed = page.locator('.feed-item', { hasText: 'Selected Retry Icon Feed' });
    await expect(feed).toBeVisible();
    await expect(feed.locator('.feed-fav img')).toHaveAttribute('src', /^data:image\/png;base64,/, { timeout: 2500 });
    expect(defaultIconRequests).toBeGreaterThanOrEqual(1);
    expect(discoveredIconRequests).toBe(1);
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('custom radar settings persist and control summaries through an OpenAI-compatible endpoint', async () => {
  test.setTimeout(90000);
  const calls = [];
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const request = JSON.parse(body);
      calls.push(request);
      const payload = JSON.parse(request.messages[1].content);
      const hide = payload.preferencesSnapshot.customPrompt.includes('不显示引用');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: `# 我的概要\n\n## 重要变化\n\n产品支持离线阅读。${hide ? '' : ' [1]'}` } }], usage: { total_tokens: 10 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-custom-radar-e2e-'));
  const store = new JsonStore(dataDir);
  store.load();
  store.updateSettings({
    ai: { provider: 'ollama', endpoint: `http://127.0.0.1:${server.address().port}/v1`, model: 'fixture-model' },
    brief: { autoGenerateEnabled: false, forumCommentEnhancement: false }
  });
  authorizeAiStore(store, 'brief');
  const feed = store.upsertFeed({ title: 'Custom radar evidence', xmlUrl: 'https://example.com/custom-radar.xml', type: 'articles' });
  store.upsertEntries(feed.id, [{ id: 'custom-radar-evidence', title: '产品支持离线阅读', type: 'articles', sourceTitle: feed.title, link: '', publishedAt: new Date().toISOString(), text: '产品支持离线阅读。'.repeat(30), read: false, body: [{ t: 'p', zh: '产品支持离线阅读。' }], fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION }]);
  let app;
  try {
    app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
    let page = await app.firstWindow();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="ai"]').click();
    await expect(page.locator('#editRadarCustomPrompt')).toHaveCount(0);
    await page.locator('[data-setting="brief.style"]').selectOption('custom');
    await page.locator('#editRadarCustomPrompt').click();
    let field = page.locator('#radarCustomPromptInput');
    await expect(field).toHaveAttribute('placeholder', /3 句话/);
    await expect(field).toHaveAttribute('maxlength', '4000');
    await expect(page.locator('#radarCustomHelp')).toContainText('来源记录仍会保留');
    await expect(page.locator('#radarCustomHelp')).toContainText('每段末尾保留引用');
    await page.locator('[data-confirm-cancel]').click();
    const translations = await page.evaluate(() => window.TIDINGS_I18N.LOCALES.map(({ value }) => ({ locale: value, text: window.TIDINGS_I18N.t(value, 'ai.radarPrefs.custom.placeholder') })));
    expect(translations.filter((item) => item.locale !== 'zh-CN').every((item) => item.text.startsWith('Example:'))).toBe(true);
    for (const locale of ['zh-CN', 'en-US']) {
      await page.locator('[data-settings-tab="general"]').click();
      await page.locator('[data-setting="general.language"]').selectOption(locale);
      await page.locator('[data-settings-tab="ai"]').click();
      await page.locator('#editRadarCustomPrompt').click();
      field = page.locator('#radarCustomPromptInput');
      await expect(field).toHaveAttribute('aria-label', locale === 'zh-CN' ? '自定义总结要求' : 'Custom summary instructions');
      for (const theme of ['light', 'dark']) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        await field.scrollIntoViewIfNeeded();
        const rects = await field.evaluate((node) => ({ width: node.clientWidth, height: node.clientHeight, background: getComputedStyle(node).backgroundColor, color: getComputedStyle(node).color }));
        expect(rects.height).toBeGreaterThan(100);
        expect(rects.width).toBeGreaterThan(200);
        expect(rects.background).not.toBe(rects.color);
        await page.screenshot({ path: `/tmp/tidings-custom-radar-${locale}-${theme}.png` });
      }
      await page.locator('[data-confirm-cancel]').click();
    }
    const instructions = '先给概要，再按重要变化分组。保留引用。';
    await page.locator('#editRadarCustomPrompt').click();
    field = page.locator('#radarCustomPromptInput');
    await field.fill(instructions);
    await page.locator('[data-custom-save]').click();
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((s) => s.settings.brief.customPrompt))).toBe(instructions);
    await app.close();
    app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
    page = await app.firstWindow();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="ai"]').click();
    await expect(page.locator('[data-setting="brief.style"]')).toHaveValue('custom');
    await page.locator('#editRadarCustomPrompt').click();
    field = page.locator('#radarCustomPromptInput');
    await expect(field).toHaveValue(instructions);
    await page.locator('[data-confirm-cancel]').click();
    const cited = await page.evaluate(() => window.tidings.generateUnreadBrief({ view: 'articles' }));
    expect(cited.brief.markdown).toContain('[1]');
    expect(cited.brief.preferencesSnapshot.customPrompt).toBe(instructions);
    expect(cited.brief.promptInput.qualityMode).toBe('custom');
    await page.locator('#editRadarCustomPrompt').click();
    field = page.locator('#radarCustomPromptInput');
    await field.fill('先给概要，再按重要变化分组。正文不显示引用编号。');
    await page.locator('[data-custom-save]').click();
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((s) => s.settings.brief.customPrompt))).toContain('不显示引用');
    const uncited = await page.evaluate(() => window.tidings.generateUnreadBrief({ view: 'articles' }));
    expect(uncited.brief.markdown).toBe('# 我的概要\n\n## 重要变化\n\n产品支持离线阅读。');
    expect(uncited.brief.references).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.messages[0].content.includes('Explicit user instructions override'))).toBe(true);
    await page.locator('[data-setting="brief.style"]').selectOption('minimal');
    await expect(page.locator('#editRadarCustomPrompt')).toHaveCount(0);
    await page.locator('[data-setting="brief.style"]').selectOption('custom');
    await page.locator('#editRadarCustomPrompt').click();
    field = page.locator('#radarCustomPromptInput');
    await expect(field).toHaveValue('先给概要，再按重要变化分组。正文不显示引用编号。');
    await field.fill('');
    await page.locator('[data-custom-save]').click();
    await expect.poll(() => page.evaluate(() => window.tidings.getSnapshot().then((s) => s.settings.brief.customPrompt))).toBe('');
  } finally {
    await app?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('repairs cached picture alternatives when reopening an article', async () => {
  const requests = [];
  const server = require('node:http').createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('content-type', 'image/svg+xml');
    const color = req.url.includes('one') ? '#ff5c00' : '#3040cc';
    res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="240"><rect width="640" height="240" fill="${color}"/></svg>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-picture-cache-e2e-'));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ title: 'Picture alternatives', xmlUrl: `${root}/feed`, type: 'articles' });
  const contentHtml = `<p>First image</p><img src="${root}/one.webp" width="640" height="240"><p>Second image</p><img src="${root}/two.webp" width="640" height="240"><p>Article end.</p>`;
  store.upsertEntries(feed.id, [{ id: 'picture-cache', title: 'Cached picture variants', type: 'articles', sourceTitle: feed.title, link: `${root}/article`, publishedAt: new Date().toISOString(), text: 'Image format alternatives. '.repeat(20), contentHtml, body: [
    { t: 'img', src: `${root}/one.webp` }, { t: 'p', zh: 'Second image' }, { t: 'img', src: `${root}/two.webp` }, { t: 'p', zh: 'Article end.' }, { t: 'img', src: `${root}/one.png` }, { t: 'img', src: `${root}/two.jpeg` }
  ], fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION - 1 }]);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await page.locator('.art-item', { hasText: 'Cached picture variants' }).click();
    await expect(page.locator('#contentBody .article-image')).toHaveCount(2);
    await expect(page.locator('#contentBody')).toContainText('Article end.');
    await page.locator('#contentBody .article-image').last().scrollIntoViewIfNeeded();
    await expect(page.locator('#contentBody .article-image-frame.is-loaded')).toHaveCount(2);
    expect(requests).not.toContain('/article');
    await page.screenshot({ path: '/tmp/tidings-picture-cache-repaired.png' });
  } finally {
    await app.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('imports the bundled Top 200 locally on demand and ignores duplicate imports', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-starter-'));
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    const starter = page.locator('#btnStarterFeeds');
    await expect(starter).toBeVisible();
    // Keep the real dialog-free import, persistence and IPC. Avoid contacting publishers in CI.
    await app.evaluate(({ app }) => {
      const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/main.js');
      const { TidingsService } = load('./src/main/app-service.js');
      global.starterRefreshes = [];
      TidingsService.prototype.refreshAll = async function (options) {
        global.starterRefreshes.push([options.source, options.feedIds.length]);
        return [];
      };
    });
    expect(await page.evaluate(async () => (await window.tidings.getSnapshot()).feedsRaw.length)).toBe(0);
    await starter.click();
    await expect(starter).toHaveCount(0);
    const state = await page.evaluate(async () => {
      const snapshot = await window.tidings.getSnapshot();
      return {
        feeds: snapshot.feedsRaw.length,
        remote: snapshot.feedsRaw.filter(feed => feed.accountId).length,
        categories: snapshot.categories.length
      };
    });
    expect(state).toEqual({ feeds: 200, remote: 0, categories: 14 });
    const repeat = await page.evaluate(() => window.tidings.importStarterFeeds());
    expect(repeat.duplicates).toBe(200);
    expect(await app.evaluate(() => global.starterRefreshes)).toEqual([['import', 200]]);
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
