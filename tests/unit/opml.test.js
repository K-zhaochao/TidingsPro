const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseOpmlFile } = require('../../src/main/opml');

test('parseOpmlFile preserves categories, URLs, and invalid feed metadata', (t) => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-opml-'));
  const fixturePath = path.join(fixtureDir, 'subscriptions.opml');
  t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
  fs.writeFileSync(fixturePath, `<?xml version="1.0" encoding="UTF-8"?>
    <opml version="2.0">
      <head><title>Fixture subscriptions</title></head>
      <body>
        <outline text="Technology">
          <outline text="Valid feed" title="Valid feed title" xmlUrl="https://example.com/feed.xml" htmlUrl="https://example.com/" />
          <outline text="Invalid feed" xmlUrl="example.com/feed.xml" />
        </outline>
        <outline text="Top-level feed" xmlUrl="http://example.net/rss" />
      </body>
    </opml>`, 'utf8');

  assert.deepEqual(parseOpmlFile(fixturePath), {
    title: 'Fixture subscriptions',
    categories: ['Technology'],
    feeds: [
      {
        category: 'Technology',
        text: 'Valid feed',
        title: 'Valid feed title',
        xmlUrl: 'https://example.com/feed.xml',
        htmlUrl: 'https://example.com/',
        valid: true,
        error: ''
      },
      {
        category: 'Technology',
        text: 'Invalid feed',
        title: 'Invalid feed',
        xmlUrl: 'example.com/feed.xml',
        htmlUrl: '',
        valid: false,
        error: '订阅源 URL 缺少 http(s)://'
      },
      {
        category: '默认分类',
        text: 'Top-level feed',
        title: 'Top-level feed',
        xmlUrl: 'http://example.net/rss',
        htmlUrl: '',
        valid: true,
        error: ''
      }
    ]
  });
});
