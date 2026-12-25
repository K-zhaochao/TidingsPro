const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { performance } = require('node:perf_hooks');

const { parseFeedUrl } = require('../../src/main/feed-service');
const { JsonStore } = require('../../src/main/store');

function richFeed(itemCount) {
  const article = '<div><p>' + 'rich text &amp; content '.repeat(80)
    + '</p><picture><source srcset="/cover-800.jpg 800w, /cover-1600.jpg 1600w">'
    + '<img data-src="/cover.jpg" src="/fallback.jpg"></picture><ul>'
    + '<li>item</li>'.repeat(20) + '</ul></div>';
  const items = Array.from({ length: itemCount }, (_, index) => (
    `<item><title>Entry ${index}</title><link>http://127.0.0.1/item/${index}</link>`
    + `<guid>${index}</guid><description><![CDATA[${article}]]></description></item>`
  )).join('');
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Probe</title>`
    + `<link>http://127.0.0.1/</link>${items}</channel></rss>`;
}

test('feed parsing lets the main event loop run while rich entries are normalized', { timeout: 15_000 }, async (t) => {
  const body = richFeed(120);
  const server = http.createServer((_request, response) => {
    response.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  let timerDelayMs = Infinity;
  let timerDone = Promise.resolve();
  const parsed = await parseFeedUrl(`http://127.0.0.1:${server.address().port}/feed.xml`, {
    fetchIcon: false,
    limit: 120,
    timeoutMs: 10_000,
    beforeParse() {
      const startedAt = performance.now();
      timerDone = new Promise((resolve) => {
        setTimeout(() => {
          timerDelayMs = performance.now() - startedAt;
          resolve();
        }, 0);
      });
    }
  });
  await timerDone;

  assert.equal(parsed.entries.length, 120);
  assert.ok(timerDelayMs <= 50, `main event loop was blocked for ${timerDelayMs.toFixed(1)}ms`);
});

test('an unchanged feed refresh does not rewrite entry rows or invalidate the canonical timeline', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-noop-refresh-'));
  try {
    const store = new JsonStore(dataDir);
    store.load();
    const feed = store.upsertFeed({
      category: 'Performance',
      title: 'Stable feed',
      xmlUrl: 'https://example.com/stable.xml',
      type: 'articles'
    });
    const entry = {
      id: 'stable-entry',
      title: 'Stable entry',
      link: 'https://example.com/stable-entry',
      summary: 'No content changed.',
      text: 'No content changed.',
      contentHtml: '<p>No content changed.</p>',
      body: [{ t: 'p', zh: 'No content changed.' }],
      type: 'articles',
      publishedAt: '2026-08-24T00:00:00.000Z',
      updatedAt: '2026-08-24T00:00:00.000Z'
    };
    store.upsertEntries(feed.id, [entry]);

    const revision = store.canonicalEntryRevision;
    let sqliteUpserts = 0;
    const originalUpsertEntries = store.entryStateDb.upsertEntries.bind(store.entryStateDb);
    store.entryStateDb.upsertEntries = (entries) => {
      sqliteUpserts += entries.length;
      return originalUpsertEntries(entries);
    };

    store.upsertEntries(feed.id, [structuredClone(entry)]);

    assert.equal(sqliteUpserts, 0);
    assert.equal(store.canonicalEntryRevision, revision);
    assert.ok(store.data.feeds.find((item) => item.id === feed.id).lastFetchedAt);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
