const { _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');

const counts = String(process.env.TIDINGS_MEDIA_PERF_COUNTS || '10,50,200,2000')
  .split(',').map(Number).filter((value) => Number.isFinite(value) && value > 0);
const MEDIA_CARD_LIMIT = 60;

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function createMediaFixture(type, count) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-media-perf-${type}-${count}-`));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({
    category: 'Performance',
    title: `${type} performance ${count}`,
    xmlUrl: `https://example.com/${type}-${count}.xml`,
    type
  });
  store.upsertEntries(feed.id, Array.from({ length: count }, (_, index) => ({
    id: `media-${type}-${count}-${index}`,
    title: `${type} performance item ${index}`,
    sourceTitle: `${type} performance`,
    type,
    publishedAt: new Date(Date.UTC(2026, 6, 17, 8) - index * 60000).toISOString(),
    link: `https://example.com/${type}/${count}/${index}`,
    imageUrl: `https://example.com/assets/${type}-${index}.jpg`,
    videoUrl: type === 'videos' ? `https://example.com/videos/${index}.mp4` : '',
    body: type === 'pictures' ? [{ t: 'img', src: `https://example.com/assets/${type}-${index}.jpg` }] : [],
    read: false
  })));
  return dataDir;
}

function createRadarFixture(count = 500) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-radar-perf-${count}-`));
  const store = new JsonStore(dataDir);
  store.load();
  const data = store.getData();
  data.settings.data.radarHistoryLimit = count;
  data.briefs = Array.from({ length: count }, (_, index) => ({
    id: `radar-perf-${index}`,
    title: `Radar performance ${index}`,
    view: 'articles',
    dateKey: '2026-07-17',
    createdAt: new Date(Date.UTC(2026, 6, 17, 8) - index * 60000).toISOString(),
    markdown: `## Signal ${index}\n\n- Stable radar result ${index}.`,
    references: [],
    stats: { analyzed: 100, total: 100 },
    excerpt: `Stable radar excerpt ${index}`
  }));
  store.save();
  return dataDir;
}

async function launch(dataDir) {
  const app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      TIDINGS_DATA_DIR: dataDir,
      TIDINGS_DISABLE_AUTO_REFRESH: '1',
      TIDINGS_ENABLE_TEST_API: '1'
    }
  });
  return { app, page: await app.firstWindow() };
}

async function measureMedia(type, count) {
  const dataDir = createMediaFixture(type, count);
  const { app, page } = await launch(dataDir);
  try {
    await page.locator(`[data-view-key="${type}"]`).click();
    const cardSelector = type === 'videos' ? '.video-card' : '.pic-card';
    await page.locator(cardSelector).first().waitFor({ state: 'visible' });

    // Consume every query page through the same bottom-edge path a user uses.
    if (count > 10) {
      for (let pass = 0; pass < Math.ceil(count / 200) + 3; pass += 1) {
        await page.locator('#contentBody').evaluate((body) => {
          body.scrollTop = body.scrollHeight;
        });
        await page.waitForTimeout(120);
      }
    }

    const renderer = await page.evaluate(async ({ total, cardSelector, type }) => {
      const body = document.querySelector('#contentBody');
      const longTasks = [];
      let longTaskObserverAvailable = false;
      const observer = typeof PerformanceObserver === 'function'
        ? new PerformanceObserver((list) => list.getEntries().forEach((entry) => longTasks.push(entry.duration)))
        : null;
      try {
        observer?.observe({ type: 'longtask', buffered: false });
        longTaskObserverAvailable = !!observer;
      } catch {}
      const waitFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      body.scrollTop = 0;
      await waitFrame();
      const frames = [];
      let previous = 0;
      const started = performance.now();
      await new Promise((resolve) => {
        const step = (now) => {
          if (previous) frames.push(now - previous);
          previous = now;
          const progress = Math.min(1, (now - started) / 900);
          body.scrollTop = progress * Math.max(0, body.scrollHeight - body.clientHeight);
          if (progress < 1) requestAnimationFrame(step);
          else resolve();
        };
        requestAnimationFrame(step);
      });
      await waitFrame();
      const renderedCards = document.querySelectorAll(cardSelector).length;
      const virtualized = !!document.querySelector('.media-virtual-window');
      const totalScrollHeight = body.scrollHeight;
      const lastId = `media-${type}-${total}-${total - 1}`;
      body.scrollTop = body.scrollHeight;
      await waitFrame();
      await waitFrame();
      const lastReachable = !!document.querySelector(`${cardSelector}[data-${type === 'videos' ? 'video' : 'picture'}-id="${lastId}"]`);
      const card = document.querySelector(cardSelector);
      const clickStarted = performance.now();
      card?.click();
      while (!document.querySelector(type === 'videos' ? '.video-watch' : '.pic-detail') && performance.now() - clickStarted < 1000) await waitFrame();
      observer?.disconnect();
      return {
        renderedCards,
        virtualized,
        totalScrollHeight,
        lastReachable,
        warmScrollFrames: frames,
        clickFeedbackMs: performance.now() - clickStarted,
        longTasks,
        longTaskObserverAvailable
      };
    }, { total: count, cardSelector, type });

    return {
      type,
      count,
      renderedCards: renderer.renderedCards,
      virtualized: renderer.virtualized,
      totalScrollHeight: renderer.totalScrollHeight,
      lastReachable: renderer.lastReachable,
      warmScrollP95Ms: percentile(renderer.warmScrollFrames, 0.95),
      clickFeedbackMs: renderer.clickFeedbackMs,
      maxLongTaskMs: Math.max(0, ...renderer.longTasks),
      longTaskObserverAvailable: renderer.longTaskObserverAvailable
    };
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function measureRadar() {
  const dataDir = createRadarFixture();
  const { app, page } = await launch(dataDir);
  try {
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.locator('.feed-fav-entry', { hasText: '信息雷达' }).click();
    await page.locator('#btnBriefHistory').click();
    await page.locator('.list-virtual-window > .art-item').first().waitFor({ state: 'visible' });
    return await page.evaluate(async () => {
      const body = document.querySelector('#listBody');
      const waitFrames = (count = 2) => new Promise((resolve) => {
        const step = () => (--count <= 0 ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      });
      const poolBefore = [...document.querySelectorAll('.list-virtual-window > .art-item')];
      body.scrollTop = body.scrollHeight;
      await waitFrames(3);
      const poolAfter = [...document.querySelectorAll('.list-virtual-window > .art-item')];
      return {
        renderedRows: poolAfter.length,
        scrollHeight: body.scrollHeight,
        reusedSlots: poolBefore.length === poolAfter.length && poolBefore.every((node, index) => node === poolAfter[index]),
        lastEntryId: poolAfter.at(-1)?.dataset.entryId || ''
      };
    });
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

(async () => {
  const media = [];
  for (const type of ['videos', 'pictures']) {
    for (const count of counts) media.push(await measureMedia(type, count));
  }
  const radar = await measureRadar();
  const failures = media.flatMap((result) => [
    result.count > 10 && !result.virtualized ? `${result.type}/${result.count}: media grid is not virtualized` : '',
    result.count > 10 && result.renderedCards > MEDIA_CARD_LIMIT ? `${result.type}/${result.count}: rendered ${result.renderedCards} cards` : '',
    result.count > 200 && !result.lastReachable ? `${result.type}/${result.count}: final item was not reachable through pagination` : '',
    result.warmScrollP95Ms > 20 ? `${result.type}/${result.count}: scroll p95 ${result.warmScrollP95Ms.toFixed(1)}ms` : '',
    result.clickFeedbackMs >= 100 ? `${result.type}/${result.count}: feedback ${result.clickFeedbackMs.toFixed(1)}ms` : '',
    !result.longTaskObserverAvailable ? `${result.type}/${result.count}: Long Task observer unavailable` : '',
    result.maxLongTaskMs > 50 ? `${result.type}/${result.count}: long task ${result.maxLongTaskMs.toFixed(1)}ms` : ''
  ].filter(Boolean));
  if (radar.renderedRows > 40) failures.push(`radar/500: rendered ${radar.renderedRows} rows`);
  if (!radar.reusedSlots) failures.push('radar/500: virtual pool was recreated');
  if (radar.lastEntryId !== 'radar-perf-499') failures.push(`radar/500: final item was not reachable (${radar.lastEntryId})`);
  process.stdout.write(`${JSON.stringify({ generatedAt: new Date().toISOString(), media, radar, failures }, null, 2)}\n`);
  if (failures.length) process.exitCode = 1;
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
