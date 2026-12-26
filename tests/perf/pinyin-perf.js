'use strict';

// Synthetic library, no remote feeds or AI. Measure the service calls that
// precede rendering, separately from fixture generation and teardown.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { performance } = require('node:perf_hooks');
const { TidingsService } = require('../../src/main/app-service');

async function main() {
  const count = 20000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Tidings 拼音检索-'));
  const service = new TidingsService(dir, { initialLocale: 'zh-CN' });
  try {
    await service.init();
    const feed = service.store.upsertFeed({ title: '中文阅读', category: '中文', xmlUrl: 'https://example.org/rss' });
    service.store.upsertEntries(feed.id, Array.from({ length: count }, (_, i) => ({
      id: 'item-' + i, sourceTitle: feed.title, type: 'articles',
      link: 'https://example.org/article/' + i,
      publishedAt: new Date(1781234567000 - i * 1000).toISOString(),
      title: i ? '城市手记 第' + i + '期，重庆的早晨，了解信息技术与都市生活的新变化' : 'CQ 读者来信'
    })));
    const query = { type: 'articles', query: 'cq', pinyin: true, limit: 100 };
    const started = performance.now();
    const opening = await service.searchLibrary({ ...query, query: '' });
    const ready = performance.now();
    assert.equal(opening.total, count);
    const preview = service.searchLibrary({ ...query, progressive: true });
    const first = performance.now();
    assert.equal(preview.pinyinPending, true);
    assert.deepEqual(preview.items.map((item) => item.title), ['CQ 读者来信']);
    const full = await service.searchLibrary(query);
    const complete = performance.now();
    assert.equal(full.total, count);
    assert.deepEqual(full.items[0], preview.items[0]);
    const warm = [];
    for (let i = 0; i < 25; i += 1) {
      const start = performance.now();
      const page = await service.searchLibrary({ ...query, query: i % 2 ? 'cq' : 'chongqing' });
      warm.push(performance.now() - start);
      assert.equal(page.total, i % 2 ? count : count - 1);
    }
    service.store.updateEntry('item-0', { read: true });
    const start = performance.now();
    const updated = await service.searchLibrary({ ...query, progressive: true });
    const afterUpdate = performance.now();
    assert.ok(!updated.pinyinPending);
    assert.equal(updated.items[0].unread, false);
    assert.equal(updated.total, count);
    const warmP95Ms = warm.slice().sort((a, b) => a - b)[Math.ceil(warm.length * 0.95) - 1];
    console.log(JSON.stringify({
      count, openingMs: ready - started, literalMs: first - ready, firstCompleteMs: complete - ready,
      warmP95Ms, warmSamplesMs: warm, afterReadMs: afterUpdate - start
    }, null, 2));
  } finally {
    service.beginShutdown();
    await service.waitForStorageProducers();
    await service.store.flushCacheEnforcement?.();
    await service.store.flushEntryPersistence?.();
    await service.entryQueryWorker?.close();
    service.store.entryStateDb?.close();
    await service.articleExtractor?.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
