'use strict';

// Run the same workloads against two checkouts, each with its own npm ci.
// Each sample runs in a new Node process and owns its temporary profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { execFileSync } = require('node:child_process');

const median = (values) => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
const measure = async (task) => {
  const start = performance.now();
  await task();
  return performance.now() - start;
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function sample(root) {
  const from = (file) => require(path.join(root, 'src/main', file));
  const scores = {};
  // The service uses Electron only if it is already running in the desktop
  // process. Do not trigger a runtime download from the npm module in Node.
  process.env.ELECTRON_OVERRIDE_DIST_PATH = path.join(root, 'node_modules/electron/dist');
  const start = performance.now();
  const { TidingsService } = from('app-service');
  const feed = from('feed-service');
  const forum = from('forum-comments');
  scores.loadModulesMs = performance.now() - start;

  const html = '<p>In an <a href="https://example.org/">article</a> about testing <b>today</b> and tomorrow</p>'
    + '<img src="https://example.org/p.png"><pre>test\nline</pre>';
  function parse() {
    const blocks = feed.contentBlocks(html, '', [], null);
    const images = feed.extractImages(html, {});
    const text = feed.readableTextFromHtml(html);
    assert.ok(blocks.length >= 2 && images.length === 1 && text.includes('article'));
  }
  parse();
  scores.richText100Ms = await measure(async () => {
    for (let i = 0; i < 100; i += 1) {
      parse();
      if (i % 10 === 0) await tick();
    }
  });
  const thread = '<html><body>' + Array.from({ length: 60 }, (_, index) =>
    `<div class="cell" id="r_${index}"><div class="reply_content">${html}</div></div>`).join('') + '</body></html>';
  scores.forum60Ms = await measure(() => assert.equal(forum.parseForumThreadComments('v2ex', thread).length, 60));
  scores.parsePeakMiB = process.resourceUsage().maxRSS / 1024;
  global.gc();

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-reader-benchmark-'));
  const run = async (name, task) => {
    const service = new TidingsService(path.join(temp, name));
    try {
      await service.init();
      await task(service);
    } finally {
      service.beginShutdown();
      await service.waitForStorageProducers();
      await service.store.flushCacheEnforcement?.();
      await service.store.flushEntryPersistence?.();
      await service.entryQueryWorker?.close();
      service.store.entryStateDb?.close();
      await service.articleExtractor?.close?.();
    }
    global.gc();
  };

  try {
    await run('search', async (service) => {
      const now = Date.UTC(2026, 5, 30);
      service.data.entries = Array.from({ length: 30000 }, (_, index) => ({
        id: `a${index}`, feedId: 'f', title: `开发者工具 API #${index} - 日报`, sourceTitle: '日报',
        link: `https://example.org/news/${index}`, type: 'articles',
        publishedAt: new Date(now - Math.floor(index / 500) * 1000).toISOString()
      }));
      const search = (query) => service.searchLibrary({ type: 'articles', query });
      scores.coldSearchMs = await measure(() => assert.equal(search('开发').total, 30000));
      const times = [];
      for (let i = 0; i < 30; i += 1) {
        times.push(await measure(() => assert.ok(search('api #' + (i % 10)).items.length)));
      }
      scores.warmSearchMs = median(times);
    });

    const feeds = Array.from({ length: 2000 }, (_, index) => ({
      title: `Subscription ${index}`, xmlUrl: `https://reader.example.com/news/${index}`, category: 'C' + (index % 20)
    }));
    const file = path.join(temp, 'feeds.opml');
    fs.writeFileSync(file, '<opml version="2.0"><body>' + feeds.map((item) =>
      `<outline text="${item.category}"><outline text="${item.title}" xmlUrl="${item.xmlUrl}"/></outline>`
    ).join('') + '</body></opml>');
    await run('opml', async (service) => {
      scores.import2000Ms = await measure(() => service.importOpml(file));
      assert.equal(service.data.feeds.length, feeds.length);
      const ids = service.data.feeds.slice(0, 200).map((item) => item.id);
      scores.move200Ms = await measure(async () => {
        if (service.moveFeeds) await service.moveFeeds(ids, { category: 'Saved' });
        else for (const id of ids) service.updateFeed(id, { category: 'Saved' });
      });
      const target = service.data.categories.find((item) => item.name === 'Saved');
      assert.equal(service.data.feeds.filter((item) => item.categoryId === target.id).length, 200);
    });
    await run('add', async (service) => {
      scores.add2000Ms = await measure(() => service.store.withSaveBatchSync(() => {
        for (const item of feeds) service.addFeed(item);
      }));
      assert.equal(service.data.feeds.length, feeds.length);
    });

    const { JsonStore } = from('store');
    const { SyncAccountService } = from('sync-account-service');
    const store = new JsonStore(path.join(temp, 'sync'));
    store.load();
    store.upsertSyncAccount({ id: 'bench', provider: 'freshrss', serverUrl: 'https://example.com/', username: 'reader' });
    let requests = 0;
    const sync = new SyncAccountService({
      store,
      clientFactory: () => ({
        applyMutation: async () => { requests += 1; },
        applyEntryStateBatch: async () => { requests += 1; }
      })
    });
    try {
      const changes = Array.from({ length: 1000 }, (_, index) => ({
        accountId: 'bench', type: 'entry.read', payload: { remoteId: `item/${index}`, read: true }
      }));
      scores.queueAndFlushMs = await measure(async () => {
        sync.enqueueBatch(changes);
        const result = await sync.flush('bench');
        assert.equal(result.flushed, 1000);
        assert.equal(result.pending, 0);
      });
      scores.syncRequests = requests;
    } finally {
      sync.dispose?.();
      store.entryStateDb?.close();
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return scores;
}

if (process.argv[2] === '--sample') {
  sample(path.resolve(process.argv[3])).then((scores) => console.log(JSON.stringify(scores)))
    .catch((error) => { console.error(error); process.exitCode = 1; });
} else {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
  const samples = Array.from({ length: 3 }, () => JSON.parse(execFileSync(process.execPath,
    ['--expose-gc', __filename, '--sample', root], { encoding: 'utf8', cwd: root, timeout: 180000 })));
  const medians = Object.fromEntries(Object.keys(samples[0]).map((name) =>
    [name, Number(median(samples.map((result) => result[name])).toFixed(2))]));
  console.log(JSON.stringify({ version: require(path.join(root, 'package.json')).version, node: process.version,
    platform: process.platform, arch: process.arch, medians, samples }, null, 2));
}
