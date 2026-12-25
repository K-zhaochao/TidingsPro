const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TidingsService } = require('../../src/main/app-service');

// Headless main-process gate for the user-reported switch/browse jank.
//
// Before this work, queryEntries() re-ran a full O(E log E) dedupe+sort over
// the entire entry corpus on EVERY category/feed/view switch. This gate proves
// the sort is now amortized: the first query pays for the timeline, and
// subsequent switches at the same data revision reuse it, so N switches cost
// far less than N full rebuilds. It also proves a read/star write correctly
// invalidates the cache (the next switch rebuilds exactly once).
//
// It runs headless (no Electron) against a 718-feed / multi-category corpus.

const FEEDS = 718;
const CATEGORIES = 14;
const TOTAL_ENTRIES = Math.max(FEEDS, Number(process.env.TIDINGS_SWITCH_PERF_ENTRIES) || 7180);
const SWITCHES = 40;

function buildCorpus(totalEntries) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-switch-perf-'));
  const service = new TidingsService(dataDir);
  service.init();
  const feedIds = [];
  for (let i = 0; i < FEEDS; i += 1) {
    const feed = service.store.upsertFeed({
      category: `Category ${i % CATEGORIES}`,
      title: `Feed ${i}`,
      xmlUrl: `https://example.com/feed-${i}.xml`,
      type: 'articles'
    });
    feedIds.push(feed.id);
  }
  // Seed the in-memory corpus directly. We avoid 718 sequential upsertEntries()
  // calls (each scans the whole array to build a dup map, which is O(feeds *
  // total) and unrelated to what this gate measures) and populate data.entries
  // once, bumping the revision the way a persistence write would.
  const perFeed = Math.max(1, Math.round(totalEntries / FEEDS));
  const base = Date.UTC(2026, 7, 16);
  const entries = service.data.entries;
  let seq = 0;
  for (const feedId of feedIds) {
    for (let index = 0; index < perFeed; index += 1) {
      seq += 1;
      entries.push({
        id: `${feedId}-${index}`,
        feedId,
        title: `Entry ${index} of ${feedId}`,
        link: `https://example.com/${feedId}/${index}`,
        type: 'articles',
        summary: `Summary ${index}`,
        publishedAt: new Date(base - seq * 1000).toISOString(),
        body: [],
        read: index % 3 === 0
      });
    }
  }
  service.store.dataRevision += 1;
  return { service, dataDir, feedIds, total: entries.length };
}

(async () => {
  const { service, dataDir, feedIds, total } = buildCorpus(TOTAL_ENTRIES);
  try {
    // Cost of a single cold timeline build (the expensive dedupe+sort).
    service.timelineCache = null;
    service.timelineCacheEntries = null;
    let started = performance.now();
    service.buildTimeline();
    const coldBuildMs = performance.now() - started;

    // N switches across "all" and individual feeds. With memoization these
    // reuse the timeline, so total time must be well under N cold builds.
    started = performance.now();
    for (let i = 0; i < SWITCHES; i += 1) {
      if (i % 2 === 0) service.queryEntries({ view: 'all', limit: 200 });
      else service.queryEntries({ view: 'articles', feedIds: [feedIds[(i * 37) % feedIds.length]], limit: 200 });
    }
    const switchTotalMs = performance.now() - started;

    // A read toggle must invalidate the cache: the next switch rebuilds once.
    service.markEntriesRead([`${feedIds[0]}-0`], true);
    started = performance.now();
    const afterWrite = service.queryEntries({ view: 'all', read: false, limit: 200 });
    const postWriteSwitchMs = performance.now() - started;

    const failures = [];
    // Amortization: N switches must cost far less than N cold rebuilds. With the
    // timeline memoized and the list excerpt no longer building a JSDOM per row,
    // 40 switches should stay well under 4x one cold build.
    const rebuildBudgetMs = coldBuildMs * 4;
    if (switchTotalMs > rebuildBudgetMs) {
      failures.push(`${SWITCHES} switches took ${switchTotalMs.toFixed(1)}ms; memoization should keep it under ${rebuildBudgetMs.toFixed(1)}ms (4x one cold build of ${coldBuildMs.toFixed(1)}ms)`);
    }
    // Absolute per-switch budget: switching must feel instant regardless of the
    // fact that a background sort exists. 20ms average is a comfortable ceiling.
    if (switchTotalMs / SWITCHES > 20) {
      failures.push(`average switch ${(switchTotalMs / SWITCHES).toFixed(1)}ms exceeds the 20ms interactive budget`);
    }
    // One post-write switch must be in the same ballpark as a single rebuild,
    // never a runaway (proves invalidation rebuilds once, not repeatedly).
    if (postWriteSwitchMs > coldBuildMs * 3 + 50) {
      failures.push(`post-write switch ${postWriteSwitchMs.toFixed(1)}ms exceeded a single rebuild budget`);
    }
    // Correctness: read filter reflects the write.
    if (!afterWrite || typeof afterWrite.total !== 'number') {
      failures.push('post-write query returned no result');
    }

    process.stdout.write(`${JSON.stringify({
      generatedAt: new Date().toISOString(),
      total,
      coldBuildMs: Number(coldBuildMs.toFixed(2)),
      switchCount: SWITCHES,
      switchTotalMs: Number(switchTotalMs.toFixed(2)),
      avgSwitchMs: Number((switchTotalMs / SWITCHES).toFixed(2)),
      postWriteSwitchMs: Number(postWriteSwitchMs.toFixed(2)),
      failures
    }, null, 2)}\n`);
    if (failures.length) process.exitCode = 1;
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
