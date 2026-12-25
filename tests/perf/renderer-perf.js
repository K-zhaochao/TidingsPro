const { _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');
const { ARTICLE_EXTRACT_VERSION } = require('../../src/main/app-service');

const counts = String(process.env.TIDINGS_PERF_COUNTS || '10,50,200,2000')
  .split(',').map(Number).filter((value) => Number.isFinite(value) && value > 0);

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function createFixture(count) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-perf-${count}-`));
  const store = new JsonStore(dataDir);
  store.load();
  const feed = store.upsertFeed({ category: 'Performance', title: `Performance ${count}`, xmlUrl: `https://example.com/perf-${count}.xml`, type: 'articles' });
  store.upsertEntries(feed.id, Array.from({ length: count }, (_, index) => ({
    id: `perf-${count}-${index}`,
    title: `Performance article ${index}`,
    summary: `A stable summary for performance article ${index}`,
    sourceTitle: `Performance ${count}`,
    type: 'articles',
    publishedAt: new Date(Date.UTC(2026, 6, 14, 8) - index * 60000).toISOString(),
    link: `https://example.com/perf-${count}-${index}`,
    imageUrl: index % 2 ? '' : 'https://example.com/thumb.png',
    text: `Paragraph 0 for article ${index}`,
    body: Array.from({ length: index % 5 === 0 ? 120 : 8 }, (_, blockIndex) => ({ t: 'p', lead: blockIndex === 0, zh: `Paragraph ${blockIndex} for article ${index}` })),
    read: false,
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION
  })));
  return dataDir;
}

async function measure(count) {
  const dataDir = createFixture(count);
  const app = await electron.launch({
    args: ['.'],
    env: { ...process.env, TIDINGS_DATA_DIR: dataDir, TIDINGS_DISABLE_AUTO_REFRESH: '1', TIDINGS_ENABLE_TEST_API: '1' }
  });
  try {
    const page = await app.firstWindow();
    await page.locator('#listBody .art-item').first().waitFor({ state: 'visible' });
    const ipc = await page.evaluate(async () => {
      const started = performance.now();
      const shell = await (window.tidings.getShellSnapshot ? window.tidings.getShellSnapshot() : window.tidings.getSnapshot());
      const shellMs = performance.now() - started;
      const fullStarted = performance.now();
      const full = await window.tidings.getSnapshot();
      return {
        shellMs,
        shellBytes: new Blob([JSON.stringify(shell)]).size,
        fullMs: performance.now() - fullStarted,
        fullBytes: new Blob([JSON.stringify(full)]).size
      };
    });
    const renderer = await page.evaluate(async ({ total }) => {
      const list = document.querySelector('#listBody');
      const longTasks = [];
      let longTaskObserverAvailable = false;
      const observer = typeof PerformanceObserver === 'function'
        ? new PerformanceObserver((entryList) => entryList.getEntries().forEach((entry) => longTasks.push(entry.duration)))
        : null;
      try {
        observer?.observe({ type: 'longtask', buffered: false });
        longTaskObserverAvailable = !!observer;
      } catch {}
      const waitFrames = (amount = 2) => new Promise((resolve) => {
        const step = () => (--amount <= 0 ? resolve() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      });
      const frameIntervals = [];
      let previous = 0;
      const scrollStarted = performance.now();
      await new Promise((resolve) => {
        const step = (now) => {
          if (previous) frameIntervals.push(now - previous);
          previous = now;
          const progress = Math.min(1, (now - scrollStarted) / 900);
          list.scrollTop = progress * Math.max(0, list.scrollHeight - list.clientHeight);
          if (progress < 1) requestAnimationFrame(step);
          else resolve();
        };
        requestAnimationFrame(step);
      });
      await waitFrames();
      list.scrollTop = 0;
      await waitFrames();
      const poolBefore = [...document.querySelectorAll('.list-virtual-window > .art-item')];
      list.scrollTop = Math.min(list.scrollHeight - list.clientHeight, 40 * 92);
      await waitFrames(3);
      const poolAfter = [...document.querySelectorAll('.list-virtual-window > .art-item')];
      const reusedSlots = poolBefore.length === 0 || (poolBefore.length === poolAfter.length && poolBefore.every((node, index) => node === poolAfter[index]));
      const lastId = `perf-${total}-${total - 1}`;
      const paginationDeadline = performance.now() + 15000;
      while (!document.querySelector(`.art-item[data-entry-id="${lastId}"]`) && performance.now() < paginationDeadline) {
        list.scrollTop = list.scrollHeight;
        await waitFrames(3);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const loadedItemCount = Math.round((parseFloat(document.querySelector('.list-virtual-spacer')?.style.height || '0') || 0) / 92);
      const lastItemReachable = !!document.querySelector(`.art-item[data-entry-id="${lastId}"]`);
      const clickFeedback = [];
      const titleLatency = [];
      const firstParagraphLatency = [];
      const clickCount = Math.min(20, total);
      for (let index = 0; index < clickCount; index += 1) {
        list.scrollTop = Math.max(0, index * 92 - 92);
        await waitFrames();
        const id = `perf-${total}-${index}`;
        const row = document.querySelector(`.art-item[data-entry-id="${id}"]`);
        if (!row) continue;
        const started = performance.now();
        row.click();
        clickFeedback.push(performance.now() - started);
        while (!document.querySelector(`.art-item.active[data-entry-id="${id}"]`) && performance.now() - started < 1000) await waitFrames(1);
        while (!document.querySelector('#contentTitle')?.textContent.includes(`Performance article ${index}`) && performance.now() - started < 1000) await waitFrames(1);
        titleLatency.push(performance.now() - started);
        while (!document.querySelector('#contentBody')?.textContent.includes(`Paragraph 0 for article ${index}`) && performance.now() - started < 1000) await waitFrames(1);
        firstParagraphLatency.push(performance.now() - started);
      }
      list.scrollTop = 0;
      await waitFrames(3);
      const rapidFeedback = [];
      const rapidCount = Math.min(10, total);
      for (let index = 0; index < rapidCount; index += 1) {
        const row = document.querySelector(`.art-item[data-entry-id="perf-${total}-${index}"]`);
        if (!row) continue;
        const started = performance.now();
        row.click();
        rapidFeedback.push(performance.now() - started);
        await waitFrames(1);
      }
      await waitFrames(3);
      const rapidSwitchFinal = document.querySelector('#contentTitle')?.textContent.includes(`Performance article ${rapidCount - 1}`) || false;
      observer?.disconnect();
      return {
        renderedRows: document.querySelectorAll('#listBody .art-item').length,
        renderedRowLimit: Math.ceil(list.clientHeight / 92) + 16,
        reusedSlots,
        loadedItemCount,
        lastItemReachable,
        frameIntervals,
        clickFeedback,
        titleLatency,
        firstParagraphLatency,
        rapidFeedback,
        rapidSwitchFinal,
        longTasks,
        longTaskObserverAvailable
      };
    }, { total: count });
    const markReadMs = await page.evaluate(async (id) => {
      await window.tidings.markRead(id, false);
      const started = performance.now();
      await window.tidings.markRead(id, true);
      return performance.now() - started;
    }, `perf-${count}-${Math.max(0, count - 1)}`);
    const search = await page.evaluate(async ({ total }) => {
      const button = document.querySelector('#btnGlobalSearch');
      button.click();
      const articleRadio = document.querySelector('input[name="globalSearchType"][value="articles"]');
      articleRadio.click();
      const input = document.querySelector('#globalSearchInput');
      const results = document.querySelector('#globalSearchResults');
      const longTasks = [];
      let longTaskObserverAvailable = false;
      const observer = typeof PerformanceObserver === 'function'
        ? new PerformanceObserver((entryList) => entryList.getEntries().forEach((entry) => longTasks.push(entry.duration)))
        : null;
      try {
        observer?.observe({ type: 'longtask', buffered: false });
        longTaskObserverAvailable = !!observer;
      } catch {}
      const waitFor = async (predicate, timeout = 1000) => {
        const deadline = performance.now() + timeout;
        while (!predicate() && performance.now() < deadline) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        return predicate();
      };
      const resultLatency = [];
      const sampleCount = Math.min(20, total);
      input.value = '__search_perf_warmup_no_match__';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await waitFor(() => (document.querySelector('#globalSearchCount')?.textContent.match(/\d+/)?.[0] || '') === '0');
      for (let sample = 0; sample < sampleCount; sample += 1) {
        const index = total - 1 - sample;
        const query = `Performance article ${index}`;
        const started = performance.now();
        input.value = query;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await waitFor(() => results.textContent.includes(query));
        resultLatency.push(performance.now() - started);
      }
      const finalTitle = `Performance article ${total - 1}`;
      input.value = finalTitle;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const finalItemReachable = await waitFor(() => results.textContent.includes(finalTitle));
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const allItemsReported = await waitFor(() => document.querySelector('#globalSearchCount')?.textContent.includes(String(total)));
      results.scrollTop = results.scrollHeight;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      observer?.disconnect();
      return {
        resultLatency,
        finalItemReachable,
        allItemsReported,
        renderedRows: results.querySelectorAll('.global-search-row').length,
        maxLongTaskMs: Math.max(0, ...longTasks),
        longTaskObserverAvailable
      };
    }, { total: count });
    return {
      count,
      ...ipc,
      renderedRows: renderer.renderedRows,
      renderedRowLimit: renderer.renderedRowLimit,
      reusedSlots: renderer.reusedSlots,
      warmScrollP95Ms: percentile(renderer.frameIntervals, 0.95),
      droppedFrames: renderer.frameIntervals.filter((value) => value > 20).length,
      clickFeedbackP95Ms: percentile(renderer.clickFeedback, 0.95),
      titleP95Ms: percentile(renderer.titleLatency, 0.95),
      firstParagraphP95Ms: percentile(renderer.firstParagraphLatency, 0.95),
      rapidSwitchFeedbackP95Ms: percentile(renderer.rapidFeedback, 0.95),
      rapidSwitchFinal: renderer.rapidSwitchFinal,
      loadedItemCount: renderer.loadedItemCount,
      lastItemReachable: renderer.lastItemReachable,
      maxLongTaskMs: Math.max(0, ...renderer.longTasks),
      longTaskObserverAvailable: renderer.longTaskObserverAvailable,
      markReadMs,
      searchResultP95Ms: percentile(search.resultLatency, 0.95),
      searchFinalItemReachable: search.finalItemReachable,
      searchAllItemsReported: search.allItemsReported,
      searchRenderedRows: search.renderedRows,
      searchMaxLongTaskMs: search.maxLongTaskMs,
      searchLongTaskObserverAvailable: search.longTaskObserverAvailable
    };
  } finally {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

(async () => {
  const results = [];
  for (const count of counts) results.push(await measure(count));
  const failures = results.flatMap((result) => [
    result.count > 10 && result.renderedRows > result.renderedRowLimit ? `${result.count}: rendered ${result.renderedRows} rows above viewport limit ${result.renderedRowLimit}` : '',
    result.count > 10 && !result.reusedSlots ? `${result.count}: virtual rows were recreated` : '',
    result.count > 10 && result.loadedItemCount !== result.count ? `${result.count}: only ${result.loadedItemCount} items were reachable through pagination` : '',
    !result.lastItemReachable ? `${result.count}: final item was not reachable` : '',
    result.warmScrollP95Ms > 20 ? `${result.count}: scroll p95 ${result.warmScrollP95Ms.toFixed(1)}ms` : '',
    result.clickFeedbackP95Ms >= 100 ? `${result.count}: feedback p95 ${result.clickFeedbackP95Ms.toFixed(1)}ms` : '',
    result.titleP95Ms >= 100 ? `${result.count}: title p95 ${result.titleP95Ms.toFixed(1)}ms` : '',
    result.firstParagraphP95Ms >= 100 ? `${result.count}: first paragraph p95 ${result.firstParagraphP95Ms.toFixed(1)}ms` : '',
    result.rapidSwitchFeedbackP95Ms >= 100 ? `${result.count}: rapid switch feedback p95 ${result.rapidSwitchFeedbackP95Ms.toFixed(1)}ms` : '',
    !result.rapidSwitchFinal ? `${result.count}: rapid switching did not settle on the final selection` : '',
    result.markReadMs >= 100 ? `${result.count}: mark-read ${result.markReadMs.toFixed(1)}ms` : '',
    !result.longTaskObserverAvailable ? `${result.count}: Long Task observer unavailable` : '',
    result.maxLongTaskMs > 50 ? `${result.count}: long task ${result.maxLongTaskMs.toFixed(1)}ms` : '',
    result.searchResultP95Ms >= 100 ? `${result.count}: search result p95 ${result.searchResultP95Ms.toFixed(1)}ms` : '',
    !result.searchFinalItemReachable ? `${result.count}: search did not find the final local article` : '',
    !result.searchAllItemsReported ? `${result.count}: search did not report the complete local corpus` : '',
    result.searchRenderedRows > 24 ? `${result.count}: search DOM is not bounded (${result.searchRenderedRows} rows)` : '',
    !result.searchLongTaskObserverAvailable ? `${result.count}: search Long Task observer unavailable` : '',
    result.searchMaxLongTaskMs > 50 ? `${result.count}: search long task ${result.searchMaxLongTaskMs.toFixed(1)}ms` : ''
  ].filter(Boolean));
  process.stdout.write(`${JSON.stringify({ generatedAt: new Date().toISOString(), results, failures }, null, 2)}\n`);
  if (failures.length) process.exitCode = 1;
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
