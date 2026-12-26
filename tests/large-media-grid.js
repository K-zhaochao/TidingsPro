const { expect } = require('@playwright/test');
const { withDesktop } = require('./perf/desktop-app');

function seedVideos(store) {
  const feed = store.upsertFeed({
    category: '测试', title: '大屏视频', xmlUrl: 'http://127.0.0.1:1/videos.xml', type: 'videos'
  });
  store.upsertEntries(feed.id, Array.from({ length: 470 }, (_, index) => ({
    id: `large-video-${index}`, title: `视频 ${index}`, type: 'videos',
    publishedAt: new Date(Date.UTC(2026, 6, 17) - index * 60000).toISOString(),
    link: `http://127.0.0.1:1/item/${index}`, videoUrl: `http://127.0.0.1:1/${index}.mp4`, body: []
  })));
}

async function verifyGrid(page) {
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

function verifyLargeMediaGrid(executablePath) {
  return withDesktop('tidings-large-media-', seedVideos, verifyGrid, executablePath);
}

module.exports = { verifyLargeMediaGrid };
