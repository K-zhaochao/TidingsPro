// Compare row updates in the same viewport, independently of network or
// pagination delays. The regular reader benchmark covers real scroll events.
const withDesktop = require('./desktop-app').fromCommandLine();
const { createFixture } = require('./renderer-perf');

async function measure(page) {
  await page.setViewportSize({ width: 1280, height: 780 });
  await page.waitForFunction(() => window.document.querySelector('#listBody .art-item') && state.listVirtualItems.length >= 180);
  return page.evaluate(async () => {
    const body = document.querySelector('#listBody');
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const summarize = (list) => {
      const sorted = list.sort((a, b) => a - b);
      const at = (ratio) => Number(sorted[Math.ceil(ratio * sorted.length) - 1].toFixed(2));
      return { p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
    };
    const result = {};
    for (const mode of ['sequential', 'jump']) {
      let added = 0;
      let removed = 0;
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          added += record.addedNodes.length;
          removed += record.removedNodes.length;
        }
      });
      const update = [];
      const layout = [];
      const frames = [];
      for (let i = 0; i < 156; i += 1) {
        // Exclude six warmup frames. A stride of 41 visits each of the
        // first 150 rows once, jumping farther than the visible window.
        if (i === 6) observer.observe(body, { subtree: true, childList: true });
        const index = mode === 'sequential' ? i : (i * 41) % 150;
        const start = performance.now();
        body.scrollTop = index * 92;
        renderVirtualListWindow();
        const rendered = performance.now();
        const row = state.listVirtualPool[index - state.listVirtualStart];
        // Force the same layout read for both releases before measuring it.
        if (!row?.offsetHeight) throw new Error('Missing row ' + index);
        const flushed = performance.now();
        if (row.dataset.entryId !== 'perf-2000-' + index ||
            row.querySelector('.art-title').textContent !== 'Performance article ' + index ||
            !!row.querySelector('.art-thumb') !== (index % 2 === 0)) {
          throw new Error('Stale row ' + index);
        }
        await frame();
        if (i >= 6) {
          update.push(rendered - start);
          layout.push(flushed - start);
          frames.push(performance.now() - start);
        }
      }
      observer.disconnect();
      result[mode] = {
        samples: update.length, added, removed, update: summarize(update),
        includingLayout: summarize(layout), frame: summarize(frames)
      };
    }
    return result;
  });
}

async function main() {
  const results = [];
  for (let trial = 0; trial < 3; trial += 1) {
    results.push(await withDesktop('tidings-row-scroll-', (store) => createFixture(store, 2000), measure));
  }
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
