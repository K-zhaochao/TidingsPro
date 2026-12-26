const { expect } = require('@playwright/test');
const { ARTICLE_EXTRACT_VERSION } = require('../src/main/app-service');
const { withDesktop } = require('./perf/desktop-app');

function seedLibrary(store) {
  const articles = store.upsertFeed({
    category: '测试', title: '大屏文章', xmlUrl: 'http://127.0.0.1:1/articles.xml', type: 'articles'
  });
  store.upsertEntries(articles.id, Array.from({ length: 160 }, (_, index) => ({
    id: `large-article-${index}`, title: `文章 ${index}`, type: 'articles',
    publishedAt: new Date(Date.UTC(2026, 6, 17) - index * 60000).toISOString(),
    link: `http://127.0.0.1:1/articles/${index}`, text: '正文', body: [{ t: 'p', zh: '正文' }],
    fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION
  })));

  const feed = store.upsertFeed({
    category: '测试', title: '大屏视频', xmlUrl: 'http://127.0.0.1:1/videos.xml', type: 'videos'
  });
  store.upsertEntries(feed.id, Array.from({ length: 470 }, (_, index) => ({
    id: `large-video-${index}`, title: `视频 ${index}`, type: 'videos',
    publishedAt: new Date(Date.UTC(2026, 6, 17) - index * 60000).toISOString(),
    link: `http://127.0.0.1:1/item/${index}`, videoUrl: `http://127.0.0.1:1/${index}.mp4`, body: []
  })));
}

async function verifyLists(page) {
  const list = page.locator('#listBody');
  const rows = list.locator('.art-item');
  await page.setViewportSize({ width: 2560, height: 1440 });
  await expect.poll(() => rows.count()).toBeGreaterThan(28);
  await page.setViewportSize({ width: 1280, height: 780 });
  await expect.poll(() => rows.count()).toBeLessThanOrEqual(25);
  const firstLabel = await rows.first().locator('.art-title').elementHandle();
  await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const lastArticle = list.locator('[data-entry-id="large-article-159"]');
  await expect(lastArticle).toBeInViewport();
  await expect(lastArticle.locator('.art-title')).toHaveText('文章 159');
  await expect.poll(() => firstLabel.evaluate((label) => {
    if (!label.isConnected) return false;
    const id = label.closest('.art-item').dataset.entryId;
    return id !== 'large-article-0' && label.textContent === '文章 ' + id.split('-').pop();
  })).toBe(true);
  await expect.poll(() => list.evaluate((el) => el.scrollHeight)).toBe(160 * 92);

  // The first 200 entries fit at 5K. A second page must arrive even if
  // there is no scrollbar to trigger a scroll event.
  await page.setViewportSize({ width: 5120, height: 2880 });
  await page.locator('[data-view-key="videos"]').click();
  const body = page.locator('#contentBody');
  await expect(body.locator('.media-virtual-window')).toBeVisible();
  await expect.poll(() => body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);

  for (const [width, height] of [[3840, 2160], [2560, 1440]]) {
    await page.setViewportSize({ width, height });
    await body.evaluate((el) => { el.scrollTop = 1280; });
    await expect.poll(() => body.evaluate((el) => {
      const grid = el.querySelector('.media-virtual-window');
      const cards = grid.querySelectorAll('.video-card:not([hidden])');
      const rowHeight = parseFloat(grid.style.getPropertyValue('--media-row-height'));
      const columns = Number(grid.style.getPropertyValue('--media-columns'));
      const bounds = el.getBoundingClientRect();
      const top = cards[0].getBoundingClientRect().top;
      const bottom = cards[cards.length - 1].getBoundingClientRect().bottom;
      const stride = cards[columns].getBoundingClientRect().top - top;
      return top <= bounds.top && bottom >= bounds.bottom && stride === rowHeight
        && grid.childElementCount <= (Math.ceil(el.clientHeight / rowHeight) + 5) * columns;
    })).toBe(true);
  }

  const last = body.locator('[data-video-id="large-video-469"]');
  await expect.poll(async () => {
    await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    return last.count();
  }).toBe(1);
  await expect(last).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 780 });
  await expect(body.locator('.video-card')).toHaveCount(60);
  await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(last).toBeInViewport();
}

function verifyLargeDesktop(executablePath) {
  return withDesktop('tidings-large-desktop-', seedLibrary, verifyLists, executablePath);
}

module.exports = { verifyLargeDesktop };
