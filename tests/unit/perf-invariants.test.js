const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { TidingsService } = require('../../src/main/app-service');
const { plainTextExcerptFromHtml, readableTextFromHtml, textExcerpt } = require('../../src/main/feed-service');
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);

function tempService(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-perf-${name}-`));
  const service = new TidingsService(dir);
  service.init();
  return service;
}

function seedEntries(service, feedId, count, options = {}) {
  const base = Date.UTC(2026, 7, 16);
  service.store.upsertEntries(feedId, Array.from({ length: count }, (_, index) => ({
    id: `${feedId}-${index}`,
    title: `Entry ${index}`,
    link: `https://example.com/${feedId}/${index}`,
    type: 'articles',
    publishedAt: new Date(base - index * 1000).toISOString(),
    text: `Body ${index}`,
    body: [{ t: 'p', zh: `Body ${index}` }],
    read: options.read || false
  })));
}

// ---- Bottleneck M4: memoized timeline (category-switch jank) ----

test('reuses the deduped timeline across repeated queries at the same data revision', () => {
  const service = tempService('timeline-memo');
  const feed = service.store.upsertFeed({ category: 'A', title: 'A', xmlUrl: 'https://example.com/a.xml', type: 'articles' });
  seedEntries(service, feed.id, 40);

  let builds = 0;
  const original = service.buildTimeline.bind(service);
  service.buildTimeline = (...args) => { builds += 1; return original(...args); };

  const first = service.queryEntries({ view: 'articles', limit: 10 });
  const second = service.queryEntries({ view: 'articles', limit: 10 });
  assert.equal(first.total, 40);
  assert.equal(second.total, 40);
  assert.equal(builds, 1, 'second identical query must reuse the cached timeline, not rebuild it');
});
test('invalidates the timeline cache when read state changes', () => {
  const service = tempService('timeline-read-invalidate');
  const feed = service.store.upsertFeed({ category: 'A', title: 'A', xmlUrl: 'https://example.com/a.xml', type: 'articles' });
  seedEntries(service, feed.id, 10);

  const beforeUnread = service.queryEntries({ view: 'articles', read: false }).total;
  assert.equal(beforeUnread, 10);

  service.markEntriesRead([`${feed.id}-0`, `${feed.id}-1`], true);

  const afterUnread = service.queryEntries({ view: 'articles', read: false }).total;
  assert.equal(afterUnread, 8, 'query after marking read must reflect new read state, not a stale cache');
});

test('memoized timeline returns identical page contents to a fresh dedupe', () => {
  const service = tempService('timeline-equivalence');
  const feedA = service.store.upsertFeed({ category: 'A', title: 'A', xmlUrl: 'https://example.com/a.xml', type: 'articles' });
  const feedB = service.store.upsertFeed({ category: 'B', title: 'B', xmlUrl: 'https://example.com/b.xml', type: 'articles' });
  seedEntries(service, feedA.id, 30);
  seedEntries(service, feedB.id, 30);

  const warm = service.queryEntries({ view: 'articles', limit: 25 });
  const idsWarm = warm.items.map((item) => item.id);
  // Force a fresh rebuild by bumping the revision, then query again.
  service.store.save();
  const cold = service.queryEntries({ view: 'articles', limit: 25 });
  assert.deepEqual(cold.items.map((item) => item.id), idsWarm, 'cached and rebuilt timelines must agree on ordering and contents');
});

// ---- Bottleneck M6: refresh progress IPC coalescing ----

test('coalesces per-feed refresh progress into a bounded number of broadcasts', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>'
      + '<item><title>One</title><link>http://example.test/one</link><guid>one</guid></item>'
      + '</channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const service = tempService('progress-coalesce');
    const port = server.address().port;
    const feedCount = 30;
    for (let i = 0; i < feedCount; i += 1) {
      service.store.upsertFeed({ category: 'C', title: `Feed ${i}`, xmlUrl: `http://127.0.0.1:${port}/feed-${i}.xml`, type: 'articles' });
    }

    const progressBroadcasts = [];
    const originalSend = service.sendToRendererWindows.bind(service);
    service.sendToRendererWindows = (channel, payload) => {
      if (channel === 'tidings:refreshProgress') progressBroadcasts.push(payload);
      return originalSend(channel, payload);
    };

    await service.refreshAll({ feedIds: null, fetchIcon: false, source: 'test' });
    await service.flushRefreshProgress?.();

    // Naive per-feed emission would be ~2*feedCount+2. Coalesced must be far fewer.
    assert.ok(
      progressBroadcasts.length <= feedCount,
      `expected coalesced progress (<= ${feedCount}) but got ${progressBroadcasts.length}`
    );
    const phases = progressBroadcasts.map((p) => p.phase);
    assert.ok(phases.includes('start'), 'must still emit an immediate start');
    assert.ok(phases.includes('done'), 'must still emit a final done');
    const done = progressBroadcasts.find((p) => p.phase === 'done');
    assert.equal(done.lastResult.completed, feedCount, 'final done must report all feeds completed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---- Bottleneck M2: batch persistence during refresh (icon-save storm) ----

test('does not write the whole store on an every-N-icons checkpoint during refresh', async () => {
  const server = http.createServer((req, res) => {
    if (req.url.includes('/favicon')) {
      // Slow favicon so icon completions land AFTER the feed save-batch closes,
      // which is exactly when the old every-8 checkpoint forced whole-store writes.
      setTimeout(() => {
        res.setHeader('content-type', 'image/png');
        res.end(ONE_PIXEL_PNG);
      }, 60);
      return;
    }
    const base = `http://127.0.0.1:${server.address().port}`;
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>F</title><link>${base}/site</link>`
      + `<item><title>One</title><link>${base}/one</link><guid>one</guid></item>`
      + '</channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const service = tempService('icon-save-batch');
    const port = server.address().port;
    const feedCount = 20; // > 2 * ICON_SAVE_CHECKPOINT_COUNT so a per-8 checkpoint would fire repeatedly
    for (let i = 0; i < feedCount; i += 1) {
      service.store.upsertFeed({
        category: 'C',
        title: `Feed ${i}`,
        xmlUrl: `http://127.0.0.1:${port}/feed-${i}.xml`,
        htmlUrl: `http://127.0.0.1:${port}/site-${i}`,
        type: 'articles'
      });
    }

    let writes = 0;
    const originalWrite = service.store.writeNow.bind(service.store);
    service.store.writeNow = (...args) => { writes += 1; return originalWrite(...args); };

    await service.refreshAll({ concurrency: 8, fetchIcon: true, iconTimeoutMs: 1500, timeoutMs: 3000, awaitIcons: true, iconDiscoverHtml: false, source: 'test' });

    // A per-8-icons checkpoint over 20 feeds whose icons finish after the feed
    // batch would force multiple whole-store writes. Batched persistence keeps it small.
    assert.ok(writes <= 3, `expected batched persistence (<= 3 whole-store writes) but got ${writes}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---- Bottleneck M1/M5/P0-4: foreground-yield (interaction beats refresh) ----

test('foreground-idle gate waits out an active interaction window before resuming', async () => {
  const service = tempService('fg-yield');
  // Balanced must enable yield so interaction stays smooth.
  assert.equal(service.foregroundYieldEnabled(), true);

  service.signalForegroundActivity(150);
  const startedAt = Date.now();
  await service.waitForForegroundIdle({ maxWaitMs: 5000 });
  const waited = Date.now() - startedAt;
  assert.ok(waited >= 120, `gate should wait out the interaction window, waited ${waited}ms`);
  assert.ok(waited < 1500, `gate should resume shortly after idle, waited ${waited}ms`);
});

test('foreground-idle gate returns immediately when no interaction is active', async () => {
  const service = tempService('fg-yield-idle');
  const startedAt = Date.now();
  await service.waitForForegroundIdle({ maxWaitMs: 5000 });
  assert.ok(Date.now() - startedAt < 60, 'idle gate must not block when nothing is happening');
});

test('foreground yield stays enabled in performance mode while refresh concurrency remains high', async () => {
  const service = tempService('fg-yield-perf');
  service.updateSettings({ general: { performanceMode: 'performance' } });
  assert.equal(service.foregroundYieldEnabled(), true);
  service.signalForegroundActivity(150);
  const startedAt = Date.now();
  await service.waitForForegroundIdle({ maxWaitMs: 5000 });
  const waited = Date.now() - startedAt;
  assert.ok(waited >= 120, `performance mode must yield to foreground, waited ${waited}ms`);
  assert.ok(waited < 1500, `performance mode must resume shortly after idle, waited ${waited}ms`);
});

test('foreground-idle gate honors a maximum wait so refresh can never hang', async () => {
  const service = tempService('fg-yield-cap');
  service.signalForegroundActivity(10000);
  const startedAt = Date.now();
  await service.waitForForegroundIdle({ maxWaitMs: 200 });
  const waited = Date.now() - startedAt;
  assert.ok(waited >= 180 && waited < 1200, `gate must cap the wait, waited ${waited}ms`);
});

test('foreground-idle gate accepts a zero remaining wait budget', async () => {
  const service = tempService('fg-yield-zero-budget');
  service.signalForegroundActivity(1000);
  const startedAt = Date.now();

  await service.waitForForegroundIdle({ maxWaitMs: 0 });

  assert.ok(Date.now() - startedAt < 60, 'an expired admission deadline must not restart the 1500ms wait');
});

test('bulk feed admission paces expired waiters instead of releasing a cohort', async () => {
  const service = tempService('fg-bulk-deadline-pacing');
  service.updateSettings({ general: { performanceMode: 'performance' } });
  service.signalForegroundActivity(1000);
  const startedAt = Date.now();
  const admittedAt = [];

  await Promise.all(Array.from({ length: 4 }, async () => {
    await service.waitForBulkFeedAdmission({ maxWaitMs: 80 });
    admittedAt.push(Date.now());
  }));

  assert.ok(admittedAt[0] - startedAt >= 60, 'the first waiter must respect the foreground window until its deadline');
  const gaps = admittedAt.slice(1).map((time, index) => time - admittedAt[index]);
  assert.ok(gaps.every((gap) => gap >= 2), `expired bulk admissions released as a cohort: ${gaps.join(', ')}`);
});

test('bulk feed admission uses bounded idle pacing and is more conservative in low usage mode', async (t) => {
  for (const [mode, minimumGapMs] of [['low', 8], ['balanced', 2], ['performance', 2]]) {
    await t.test(mode, async () => {
      const service = tempService(`fg-${mode}-bulk-pacing`);
      service.updateSettings({ general: { performanceMode: mode } });
      const admittedAt = [];
      const startedAt = Date.now();

      await Promise.all(Array.from({ length: 4 }, async () => {
        await service.waitForBulkFeedAdmission();
        admittedAt.push(Date.now());
      }));

      const elapsed = Date.now() - startedAt;
      const gaps = admittedAt.slice(1).map((time, index) => time - admittedAt[index]);
      assert.ok(gaps.every((gap) => gap >= minimumGapMs),
        `${mode} bulk admissions resumed too closely: ${gaps.join(', ')}`);
      assert.ok(elapsed < 250, `${mode} idle admission pacing must stay short and bounded, took ${elapsed}ms`);
    });
  }
});

test('bulk feed admission releases its queue on errors and shutdown', async () => {
  const errorService = tempService('fg-bulk-error-release');
  let waits = 0;
  errorService.waitForForegroundIdle = async () => {
    waits += 1;
    if (waits === 1) throw new Error('admission failed');
  };
  const failed = errorService.waitForBulkFeedAdmission();
  const afterFailure = errorService.waitForBulkFeedAdmission();

  await assert.rejects(failed, /admission failed/);
  await Promise.race([
    afterFailure,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error('admission queue stayed locked after an error')), 250))
  ]);

  const shutdownService = tempService('fg-bulk-shutdown-release');
  shutdownService.signalForegroundActivity(1500);
  const queued = Promise.all(Array.from({ length: 4 }, () => shutdownService.waitForBulkFeedAdmission()));
  await new Promise((resolve) => setImmediate(resolve));
  shutdownService.beginShutdown();
  await Promise.race([
    queued,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error('shutdown left admission waiters locked')), 250))
  ]);
});

test('low usage mode staggers background parse admission so parked workers do not resume together', async () => {
  const service = tempService('fg-low-parse-stagger');
  service.updateSettings({ general: { performanceMode: 'low' } });
  service.waitForForegroundIdle = async () => {};
  const admittedAt = [];

  await Promise.all(Array.from({ length: 4 }, async () => {
    await service.waitForBackgroundParseAdmission();
    admittedAt.push(Date.now());
  }));

  const gaps = admittedAt.slice(1).map((time, index) => time - admittedAt[index]);
  assert.equal(gaps.length, 3);
  assert.ok(gaps.every((gap) => gap >= 12), `low usage parse admissions resumed too closely: ${gaps.join(', ')}`);
});

test('cross-view switching overlaps tab feedback with the query and renders the final selection once', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../renderer/app.js'), 'utf8');
  const switchBody = source.match(/async function switchView\(view, destination = null\) \{([\s\S]*?)\n\}\n\nfunction toggleReading/)?.[1] || '';
  const openBody = source.match(/function openArticle\(id, options = \{\}\) \{([\s\S]*?)\n\}\n\nasync function enrichActiveArticle/)?.[1] || '';

  assert.match(switchBody, /renderTabs\(\{ stable: true \}\);[\s\S]*await Promise\.all\(\[[\s\S]*nextFrame\(resolve\)[\s\S]*loadArticleListPage/);
  assert.match(switchBody, /if \(generation !== state.viewSwitchGeneration\) return;[\s\S]*renderList\(\);/);
  assert.doesNotMatch(switchBody, /renderAll\(/);
  assert.match(switchBody, /if \(first\) openArticle\(first.id, \{ passive: true \}\);\s*else \{[^}]*renderContent\(\);/);
  assert.match(openBody, /if \(!options\.contentRendered\) renderContent\(\)/);
});

test('renderer keeps bounded independent lanes for article, current-scope, and background images', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../renderer/app.js'), 'utf8');
  const priorityBody = source.match(/function proxiedImageLane\(element\) \{([\s\S]*?)\n\}\n\nfunction proxiedImageLaneAvailable/)?.[1] || '';
  const laneBody = source.match(/function proxiedImageLaneAvailable\(element\) \{([\s\S]*?)\n\}\n\nfunction releaseProxiedImageTask/)?.[1] || '';
  const enqueueBody = source.match(/function enqueueProxiedImage\(element, load\) \{([\s\S]*?)\n\}\n\nfunction observeProxiedImage/)?.[1] || '';

  assert.match(source, /const PROXIED_IMAGE_BACKGROUND_CONCURRENCY = 1;/);
  assert.match(source, /const PROXIED_IMAGE_SCOPE_CONCURRENCY = 4;/);
  assert.match(source, /const PROXIED_IMAGE_FOREGROUND_CONCURRENCY = 3;/);
  assert.match(priorityBody, /isForegroundImage\(element\)[\s\S]*return 'article'/);
  assert.match(priorityBody, /dataset\?\.priority === 'scope'[\s\S]*return 'scope'/);
  assert.match(laneBody, /lane === 'article'[\s\S]*proxiedImageActive\.article < PROXIED_IMAGE_FOREGROUND_CONCURRENCY/);
  assert.match(laneBody, /lane === 'scope'[\s\S]*proxiedImageActive\.scope < PROXIED_IMAGE_SCOPE_CONCURRENCY/);
  assert.match(enqueueBody, /const rank = \{ article: 0, scope: 1, background: 2 \}\[task\.lane\]/);
  assert.match(enqueueBody, /controller: new AbortController\(\)/);
});

test('foreground article protocol image URLs carry the active render token', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../renderer/app.js'), 'utf8');
  const fallbackBody = source.match(/async function fallbackArticleImage\(img, signal\) \{([\s\S]*?)\n\}\n\nfunction drainProxiedImageQueue/)?.[1] || '';
  const visibleScopeBody = source.match(/function visibleFeedScopeIds\(\) \{([\s\S]*?)\n\}\n\nfunction scheduleVisibleFeedScopeSync/)?.[1] || '';
  const patchVideoBody = source.match(/function patchVideoCard\(card, video\) \{([\s\S]*?)\n\}\n\nfunction patchPictureCard/)?.[1] || '';
  const patchPictureBody = source.match(/function patchPictureCard\(card, picture\) \{([\s\S]*?)\n\}\n\nasync function loadMediaImage/)?.[1] || '';
  const mediaListBody = source.match(/async function loadMediaListPage\(\{ reset = false \} = \{\}\) \{([\s\S]*?)\n\}\n\nfunction maybeLoadNextArticlePage/)?.[1] || '';
  const articleListBody = source.match(/async function loadArticleListPage\(\{ reset = false \} = \{\}\) \{([\s\S]*?)\n\}\n\nfunction mediaListQuerySpec/)?.[1] || '';
  const protocolThumbnailBody = source.match(/async function loadProtocolThumbnailImage\(element, streamUrl, loadToken, isCurrent, cacheKey, signal\) \{([\s\S]*?)\n\}\n\nfunction visibleFeedScopeIds/)?.[1] || '';

  assert.match(fallbackBody, /const generation = String\(state\.contentRenderToken\);/);
  assert.match(fallbackBody, /protocolImageUrl\(entryId, source, `article:\$\{generation\}`, 'article'\)/);
  assert.match(visibleScopeBody, /state\.mediaVirtualActive/);
  assert.match(visibleScopeBody, /state\.mediaVirtualVisibleRange/);
  assert.doesNotMatch(visibleScopeBody, /state\.mediaVirtualRange/);
  assert.match(visibleScopeBody, /visibleMediaItems\(state\.view === 'videos' \? \(appData\.videos \|\| \[\]\) : \(appData\.pictures \|\| \[\]\)\)/);
  assert.match(visibleScopeBody, /const items = state\.listVirtualActive \? \(state\.listVirtualItems \|\| \[\]\) : currentListItems\(\);/);
  assert.match(patchVideoBody, /mediaCardRenderKey\(\[\s*video\.id,\s*video\.unread \? 1 : 0,\s*video\.title,\s*video\.author,\s*video\.time,\s*video\.dur,\s*video\.thumb\s*\]\)/);
  assert.match(patchPictureBody, /mediaCardRenderKey\(\[\s*picture\.id,\s*picture\.unread \? 1 : 0,\s*picture\.title,\s*picture\.author,\s*picture\.src\s*\]\)/);
  assert.match(articleListBody, /if \(isMedia\(state\.view\) \|\| state\.showRadar\) \{\s*state\.articleListPage\.loading = false;\s*return;\s*\}/);
  assert.match(articleListBody, /isMedia\(state\.view\)\s*\|\|\s*state\.showRadar/);
  assert.match(mediaListBody, /const requestedView = spec\.view;/);
  assert.match(mediaListBody, /const target = requestedView === 'videos' \? 'videos' : 'pictures';/);
  assert.match(mediaListBody, /!isMedia\(state\.view\)\s*\|\|\s*state\.view !== requestedView/);
  assert.doesNotMatch(protocolThumbnailBody, /protocolResourceStatus/);
  assert.match(protocolThumbnailBody, /imageObjectUrlCache\.get\(cacheKey\)/);
  assert.match(protocolThumbnailBody, /fetch\(streamUrl, \{ signal \}\)/);
  assert.match(protocolThumbnailBody, /if \(attempt \+ 1 >= PROTOCOL_THUMBNAIL_MAX_ATTEMPTS \|\| !isTransientImageError\(error\)\) throw error;/);
});

test('list thumbnails keep a scope generation independent from article renders', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../renderer/app.js'), 'utf8');
  const listThumbnailBody = source.match(/async function loadListThumbnail\(img, generation, signal\) \{([\s\S]*?)\n\}\n\nfunction scheduleListThumbnailLoads/)?.[1] || '';
  const mediaImageBody = source.match(/async function loadMediaImage\(element, signal\) \{([\s\S]*?)\n\}\n\nfunction wireMediaImages/)?.[1] || '';
  const renderContentBody = source.match(/function renderContent\(\) \{([\s\S]*?)\n\}\n\nfunction renderBodyBlocks/)?.[1] || '';
  const scopeBody = source.match(/function syncBackgroundImageScope\(scopeKey = currentListScopeKey\(\)\) \{([\s\S]*?)\n\}\n\nfunction rememberListScroll/)?.[1] || '';

  assert.match(listThumbnailBody, /const loadToken = `\$\{generation\}:\$\{entryId\}:\$\{source\}`;/);
  assert.match(listThumbnailBody, /generation === backgroundImageGeneration/);
  assert.match(listThumbnailBody, /protocolImageUrl\(entryId, source, `scope:\$\{generation\}`, 'scope'\)/);
  assert.match(mediaImageBody, /const loadToken = `\$\{generation\}:\$\{entryId\}:\$\{source\}`;/);
  assert.match(mediaImageBody, /generation === backgroundImageGeneration/);
  assert.match(mediaImageBody, /protocolImageUrl\(entryId, source, `scope:\$\{generation\}`, 'scope'\)/);
  assert.match(renderContentBody, /const renderToken = \+\+state\.contentRenderToken;/);
  assert.doesNotMatch(renderContentBody, /backgroundImageGeneration \+= 1/);
  assert.match(renderContentBody, /lane: 'article'[\s\S]*activeGeneration: `article:\$\{renderToken\}`/);
  assert.match(scopeBody, /backgroundImageGeneration \+= 1/);
  assert.match(scopeBody, /lane: 'scope'[\s\S]*activeGeneration: `scope:\$\{backgroundImageGeneration\}`/);
});

test('cancelled proxied image tasks retain their active slot until the loader settles', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../renderer/app.js'), 'utf8');
  const releaseBody = source.match(/function releaseProxiedImageTask\(task\) \{([\s\S]*?)\n\}\n\nfunction cancelProxiedImageTasksWithin/)?.[1] || '';
  const cancelBody = source.match(/function cancelProxiedImageTasksWithin\(root\) \{([\s\S]*?)\n\}\n\nfunction releaseStaleProxiedImageTasks/)?.[1] || '';
  const staleBody = source.match(/function releaseStaleProxiedImageTasks\(\) \{([\s\S]*?)\n\}\n\nasync function fallbackArticleImage/)?.[1] || '';
  const protocolThumbnailBody = source.match(/async function loadProtocolThumbnailImage\(element, streamUrl, loadToken, isCurrent, cacheKey, signal\) \{([\s\S]*?)\n\}\n\nfunction visibleFeedScopeIds/)?.[1] || '';
  const drainBody = source.match(/function drainProxiedImageQueue\(\) \{([\s\S]*?)\n\}\n\nfunction enqueueProxiedImage/)?.[1] || '';
  const enqueueBody = source.match(/function enqueueProxiedImage\(element, load\) \{([\s\S]*?)\n\}\n\nfunction observeProxiedImage/)?.[1] || '';
  const articleBody = source.match(/function patchArticleListItem\(it, article\) \{([\s\S]*?)\n\}\n\nfunction createArticleListItem/)?.[1] || '';
  const videoBody = source.match(/function patchVideoCard\(card, video\) \{([\s\S]*?)\n\}\n\nfunction patchPictureCard/)?.[1] || '';
  const pictureBody = source.match(/function patchPictureCard\(card, picture\) \{([\s\S]*?)\n\}\n\nasync function loadMediaImage/)?.[1] || '';

  assert.match(cancelBody, /for \(const task of \[\.\.\.proxiedImageQueue\]\)/);
  assert.match(cancelBody, /proxiedImageQueue\.splice\(/);
  assert.match(cancelBody, /delete task\.element\.dataset\.proxyQueued/);
  assert.match(cancelBody, /for \(const task of \[\.\.\.activeProxiedImageTasks\]\)/);
  assert.match(cancelBody, /task\.cancelled = true;[\s\S]*task\.controller\?\.abort\(\)[\s\S]*task\.element\?\.removeAttribute\?\.\('src'\)/);
  assert.doesNotMatch(cancelBody, /releaseProxiedImageTask\(task\)/);
  assert.match(staleBody, /if \(stale\) \{[\s\S]*task\.cancelled = true;/);
  assert.doesNotMatch(staleBody, /releaseProxiedImageTask\(task\)/);
  assert.match(source, /target\.dataset\.proxyObserved = '1';\s+proxiedImageObserver\.observe\(target\)/);
  assert.match(source, /delete entry\.target\.dataset\.proxyObserved/);
  assert.match(cancelBody, /querySelectorAll\?\.\('\[data-proxy-observed\]'\)/);
  assert.match(cancelBody, /delete target\.dataset\.proxyObserved/);
  assert.match(cancelBody, /proxiedImageObserver\?\.unobserve\?\.\(target\)/);
  assert.match(cancelBody, /delete target\._tidingsImageLoader/);
  assert.match(cancelBody, /delete target\._tidingsImageElement/);
  assert.match(enqueueBody, /cancelled: false/);
  assert.match(drainBody, /if \(!task\.cancelled\) return task\.load\(task\.element, task\.controller\.signal\);/);
  assert.match(drainBody, /\.finally\(\(\) => \{\s*releaseProxiedImageTask\(task\);\s*\}\)/);
  assert.match(releaseBody, /activeProxiedImageTasks\.delete\(task\)/);
  assert.match(releaseBody, /proxiedImageActive\[task\.lane\] = Math\.max\(0, proxiedImageActive\[task\.lane\] - 1\)/);
  assert.match(releaseBody, /drainProxiedImageQueue\(\)/);
  assert.match(protocolThumbnailBody, /await element\.decode\(\);[\s\S]*if \(!isCurrent\(\)\) \{[\s\S]*element\.removeAttribute\('src'\);[\s\S]*return false;/);
  assert.match(articleBody, /if \(it\.dataset\.entryId\) cancelProxiedImageTasksWithin\(it\);[\s\S]*it\.dataset\.entryId = article\.id/);
  assert.match(videoBody, /if \(card\.dataset\.renderKey === renderKey\) return;[\s\S]*if \(card\.dataset\.renderKey\) cancelProxiedImageTasksWithin\(card\);[\s\S]*card\.innerHTML =/);
  assert.match(pictureBody, /if \(card\.dataset\.renderKey === renderKey\) return;[\s\S]*if \(card\.dataset\.renderKey\) cancelProxiedImageTasksWithin\(card\);[\s\S]*card\.innerHTML =/);
});

test('background settings projections use one focus-safe reconcile path', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../renderer/app.js'), 'utf8');
  const functionBody = (name, nextName) => source.match(
    new RegExp(`function ${name}\\([^\\n]*\\) \\{([\\s\\S]*?)\\n\\}\\n\\n(?:async )?function ${nextName}`)
  )?.[1] || '';
  const eventBody = (start, end) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    return from >= 0 && to > from ? source.slice(from, to) : '';
  };
  const deferredBody = functionBody('settingsPaneReconcileDeferred', 'scheduleSettingsPaneReconcile');
  const scheduledBody = functionBody('scheduleSettingsPaneReconcile', 'reconcileSettingsProjection');
  const reconcileBody = functionBody('reconcileSettingsProjection', 'openModal');
  const dirtyBody = functionBody('settingsPaneHasUnsavedEdits', 'markSettingsPaneUnsaved');

  assert.match(deferredBody, /tag === 'INPUT'/);
  assert.match(deferredBody, /tag === 'TEXTAREA'/);
  assert.match(deferredBody, /tag === 'SELECT'/);
  assert.match(deferredBody, /active\.isContentEditable/);
  assert.doesNotMatch(scheduledBody, /state\.settingsTab === 'syncAccounts'/);
  assert.match(scheduledBody, /settingsPaneHasUnsavedEdits\(\)/);
  assert.match(scheduledBody, /patchSettingsLiveStatus\(\)/);
  assert.match(scheduledBody, /prepareSettings\(\)/);
  assert.match(reconcileBody, /invalidateSettings\(\{ nav, pane \}\)/);
  assert.match(reconcileBody, /settingsPaneHasUnsavedEdits\(\)/);
  assert.match(reconcileBody, /patchSettingsLiveStatus\(\)/);
  assert.match(dirtyBody, /dataset\?\.unsavedEdits === '1'/);
  assert.match(reconcileBody, /settingsPaneReconcileDeferred\(\)/);
  assert.match(reconcileBody, /scheduleSettingsPaneReconcile\(\)/);
  assert.match(reconcileBody, /prepareSettings\(\)/);

  const backgroundProjectionBodies = [
    ['sync projection', eventBody('function reconcileSyncProjection()', 'async function flushSyncProjectionRefresh')],
    ['OPML progress', eventBody('function applyOpmlImportProgress(', 'function notifyOpmlImportResult')],
    ['radar changed', eventBody('api?.onRadarChanged?.(', 'api?.onSyncAccountsChanged?.(')],
    ['sync accounts changed', eventBody('api?.onSyncAccountsChanged?.(', '#readExit')],
  ];
  for (const [label, body] of backgroundProjectionBodies) {
    assert.notEqual(body, '', `${label} body must be found`);
    assert.match(body, /reconcileSettingsProjection\(/, `${label} must use the focus-safe reconcile path`);
    assert.doesNotMatch(body, /renderSettingsPane\(\)/, `${label} must not replace settings DOM directly`);
  }

  const directRenderOwners = new Set();
  let owner = '';
  for (const line of source.split('\n')) {
    const declaration = line.match(/^(?:async )?function ([A-Za-z0-9_]+)\(/);
    if (declaration) owner = declaration[1];
    if (line.includes('renderSettingsPane();')) directRenderOwners.add(owner);
  }
  assert.deepEqual([...directRenderOwners].sort(), [
    'addAiProvider',
    'addSyncAccountDraft',
    'beginShortcutRecording',
    'cancelShortcutRecording',
    'copyAiProviderDraft',
    'createAiProviderDraft',
    'deleteAiProvider',
    'deleteSyncAccount',
    'loadSyncAccounts',
    'migrateSelectedFeeds',
    'prepareSettings',
    'renderSettingsNav',
    'saveSyncAccount',
    'setSyncAccountEnabled',
    'switchToAiProviderSettings',
    'syncAccountNow',
    'toggleAiProviderEnabled',
    'toggleAiProviderKeyVisibility',
    'toggleRecentLogs',
    'wireSettingsPane'
  ]);
});

test('mutations reload authoritative projections only for truncated copy groups', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../renderer/app.js'), 'utf8');
  const bodyBetween = (start, end) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    return from >= 0 && to > from ? source.slice(from, to) : '';
  };
  const truncatedBody = bodyBetween('function entryHasTruncatedCopies(', 'async function reloadTruncatedCopyProjection');
  const reloadBody = bodyBetween('async function reloadTruncatedCopyProjection(', 'function refreshLocalFeedGroupCounts');
  const batchReadBody = bodyBetween('async function markEntriesRead(', 'async function markRead(');
  const singleReadBody = bodyBetween('async function markRead(', 'function renderArticleCommentsInto');
  const pictureStarBody = bodyBetween('async function togglePictureStar(', 'function mediaFailedFeeds');
  const articleStarBody = bodyBetween('async function toggleArticleStar(', 'let addModalSession');

  assert.match(truncatedBody, /item\?\.hasMoreCopies === true/);
  assert.match(truncatedBody, /Number\(item\?\.totalCopyCount\) > visibleCount/);
  assert.match(truncatedBody, /runtimeIndex\.articleCopies\.get\(id\)/);
  assert.match(truncatedBody, /runtimeIndex\.mediaById\.get\(id\)\?\.item/);
  assert.match(truncatedBody, /appData\.content\?\.\[id\]/);
  assert.match(reloadBody, /await loadSnapshot\(\{ keepSelection: true, silent: true \}\)/);
  assert.match(reloadBody, /renderAll\(\{ preserveReaderScroll: true, preserveContent: true, stableProjection: true \}\)/);

  for (const [label, body] of [
    ['markEntriesRead', batchReadBody],
    ['markRead', singleReadBody],
    ['togglePictureStar', pictureStarBody],
    ['toggleArticleStar', articleStarBody]
  ]) {
    assert.match(body, /entryHasTruncatedCopies\(/, `${label} must detect capped copy projections before mutation`);
    assert.match(body, /await reloadTruncatedCopyProjection\(/, `${label} must reload after a successful capped mutation`);
    const failureBranch = body.match(/catch \(error\) \{([\s\S]*?)\n  \}/)?.[1] || '';
    assert.doesNotMatch(failureBranch, /reloadTruncatedCopyProjection/, `${label} must keep its optimistic rollback on mutation failure`);
  }
});

test('automatic feed refresh gates parser startup and every streamed result record in every performance mode', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>'
      + '<item><title>One</title><link>http://example.test/one</link><guid>one</guid></item>'
      + '</channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    for (const mode of ['low', 'balanced', 'performance']) {
      const service = tempService(`fg-before-parse-${mode}`);
      service.updateSettings({ general: { performanceMode: mode } });
      const feed = service.store.upsertFeed({
        category: 'C',
        title: mode,
        xmlUrl: `http://127.0.0.1:${server.address().port}/${mode}.xml`,
        type: 'articles'
      });
      const waits = [];
      service.waitForAutomaticParseAdmission = async (feedId) => { waits.push(feedId); };

      const result = await service.refreshFeedNow(feed.id, {
        source: 'scheduled', fetchIcon: false, timeoutMs: 3000
      });

      assert.equal(result.ok, true);
      assert.equal(waits.length, 3, `${mode} mode must gate parser startup, metadata, and the entry record`);
      assert.ok(waits.every((feedId) => feedId === feed.id),
        `${mode} mode must keep each parser gate bound to the refresh Feed`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---- Bottleneck: per-item JSDOM in list excerpt (switch jank) ----

test('plain-text excerpt matches the JSDOM excerpt for typical feed summaries', () => {
  const samples = [
    '<p>Hello <strong>world</strong> from a feed.</p>',
    '<div>First line<br>second line &amp; more</div>',
    'Plain text with &quot;quotes&quot; and &lt;brackets&gt;',
    '<ul><li>One</li><li>Two</li></ul>',
    '<p>标题</p><p>正文内容，包含<em>强调</em>。</p>',
    '<p>Tom&nbsp;&mdash;&nbsp;Jerry</p>',
    '<p>It&#8217;s fine &hellip;</p>',
    '<p>A &#x1F600; B</p>',
    '<script>evil()</script><p>after script</p>',
    ''
  ];
  for (const html of samples) {
    const cheap = textExcerpt(plainTextExcerptFromHtml(html));
    const jsdom = textExcerpt(readableTextFromHtml(html));
    assert.equal(cheap, jsdom, `excerpt mismatch for: ${html}`);
  }
});

test('plain-text excerpt preserves literal angle brackets used as comparison operators', () => {
  // entry.summary is often already plain text (standard RSS summaries are built
  // with readableTextFromHtml, which decodes &lt;/&gt; into real < >). A bare
  // "<" used as a comparison operator is not a tag and must survive, matching
  // the JSDOM path exactly (the oracle here).
  const inputs = [
    'Prices dropped < 5% while sales rose > 20% this year.',
    'Q3 recap: margin < 10% but revenue > $2B, a mixed quarter.',
    'Use List<String> and Map<K,V> generics here.',
    'a < b and c > d',
    'I <3 this feed but the price >:( is steep'
  ];
  for (const input of inputs) {
    assert.equal(
      plainTextExcerptFromHtml(input),
      readableTextFromHtml(input),
      `diverged from JSDOM for: ${input}`
    );
  }
  // And the common comparison case must keep its content (not silently deleted).
  assert.equal(
    plainTextExcerptFromHtml('Prices dropped < 5% while sales rose > 20% this year.'),
    'Prices dropped < 5% while sales rose > 20% this year.'
  );
});


test('list projection does not build a JSDOM per row', () => {
  const service = tempService('excerpt-no-jsdom');
  const feed = service.store.upsertFeed({ category: 'A', title: 'A', xmlUrl: 'https://example.com/a.xml', type: 'articles' });
  service.store.upsertEntries(feed.id, Array.from({ length: 60 }, (_, index) => ({
    id: `${feed.id}-${index}`,
    title: `Entry ${index}`,
    link: `https://example.com/a/${index}`,
    type: 'articles',
    summary: `<p>Summary <strong>${index}</strong> with <em>markup</em> and &amp; entities.</p>`,
    body: []
  })));

  // Projecting 60 rows must be fast; a JSDOM-per-row path is orders slower.
  const started = performance.now();
  const result = service.queryEntries({ view: 'articles', limit: 200 });
  const elapsed = performance.now() - started;
  assert.equal(result.items.length, 60);
  assert.ok(result.items[0].excerpt.includes('Summary'), 'excerpt should carry readable text');
  assert.ok(elapsed < 60, `projecting 60 rows took ${elapsed.toFixed(1)}ms, expected a cheap tag-strip`);
});
