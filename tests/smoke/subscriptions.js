const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { TidingsService } = require('../../src/main/app-service');
const { enableFeedParserPool } = require('../../src/main/feed-parser-pool');
const { exportOpml } = require('../../src/main/opml');
const { cleanupSmokeResources } = require('./opml-smoke');

async function usingLibrary(run, dir, remove = true) {
  await enableFeedParserPool();
  const service = new TidingsService(dir);
  try {
    await service.init();
    await run(service);
  } finally {
    const errors = await cleanupSmokeResources({ service, dataDir: dir, ownsDataDir: remove });
    assert.deepEqual(errors, []);
  }
}

async function verify(base, count) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-matrix-'));
  const file = path.join(root, 'feeds.opml');
  const urls = Array.from({ length: count }, (_, i) => base + '/' + i + '.xml');
  try {
    await usingLibrary(async (service) => {
      service.store.withSaveBatchSync(() => {
        for (const xmlUrl of urls) service.addFeed({ xmlUrl, title: xmlUrl, category: 'Local' });
      });
      assert.equal(service.data.feeds.length, count);
      fs.writeFileSync(file, exportOpml(service.data));
    }, path.join(root, 'single'));
    await usingLibrary(async (service) => {
      const result = await service.addFeeds({ text: urls.join('\n'), category: 'Local' });
      assert.equal(result.added, count);
      assert.equal((await service.addFeeds({ text: urls.join('\n') })).duplicates, count);
      assert.equal(service.data.entries.length, count);
    }, path.join(root, 'batch'));
    const imported = path.join(root, 'imported');
    await usingLibrary(async (service) => {
      assert.equal(service.importOpml(file).imported, count);
      assert.equal(service.importOpml(file).duplicates, count);
      const refreshed = await service.refreshAll({ fetchIcon: false, fetchSubtitles: false, source: 'manual' });
      assert.equal(refreshed.filter(item => item.ok).length, count);
    }, imported, false);
    await usingLibrary(async (service) => {
      assert.equal(service.data.entries.length, count);
      assert.deepEqual(new Set(service.data.feeds.map(f => f.xmlUrl)), new Set(urls));
      fs.writeFileSync(file, exportOpml(service.data));
    }, imported);
    await usingLibrary(async (service) => {
      assert.equal(service.importOpml(file).imported, count);
      assert.deepEqual(new Set(service.data.feeds.map(f => f.xmlUrl)), new Set(urls));
    }, path.join(root, 'roundtrip'));
    console.log(count, 'passed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

(async () => {
  const server = http.createServer((req, res) => {
    const id = Number.parseInt(req.url.slice(1), 10);
    const href = 'http://127.0.0.1:' + server.address().port + '/entry/' + id;
    const title = 'Local ' + id;
    if (id % 3 === 0) {
      res.setHeader('content-type', 'application/feed+json');
      res.end(JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title,
        items: [{ id: href, title, url: href, content_text: title }] }));
    } else if (id % 3 === 1) {
      res.setHeader('content-type', 'application/atom+xml');
      res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><title>${title}</title><entry><id>${href}</id><title>${title}</title><link href="${href}"/><summary>${title}</summary></entry></feed>`);
    } else {
      res.setHeader('content-type', 'application/rss+xml');
      res.end(`<rss version="2.0"><channel><title>${title}</title><item><guid>${href}</guid><title>${title}</title><link>${href}</link><description>${title}</description></item></channel></rss>`);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    for (const n of [149, 150, 151, 200, 2000]) await verify('http://127.0.0.1:' + server.address().port, n);
  } finally { server.close(); }
})();
