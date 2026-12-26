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

test('reads Windows Unicode and GBK OPML, mixed-case attributes, numeric entities and nested folders', (t) => {
  const iconv = require('iconv-lite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-opml-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, '订阅.xml');
  for (const encoding of ['utf-16le', 'utf-16be', 'gbk', 'utf-8']) {
    const contents = `<?xml version="1.0" encoding="${encoding}"?>
      <OPML><HEAD><TITLE>001</TITLE></HEAD><BODY>
        <OUTLINE text="科技"><outline title="新闻">
          <outline XMLURL=" https://example.org/rss?id=1&amp;k=2 " htmlURL="https://example.org/" text="&#x4E2D;文"/>
        </outline></OUTLINE>
      </BODY></OPML>`;
    fs.writeFileSync(file, iconv.encode(contents, encoding, { addBOM: encoding !== 'gbk' }));
    const { title, feeds, categories } = parseOpmlFile(file);
    assert.equal(title, '001');
    assert.deepEqual(categories, ['科技', '新闻']);
    assert.deepEqual(feeds, [{
      title: '中文', text: '中文', category: '新闻', xmlUrl: 'https://example.org/rss?id=1&k=2',
      htmlUrl: 'https://example.org/', valid: true, error: ''
    }]);
  }
});

test('OPML round trips orphan feeds, Unicode, XML punctuation and empty lists', () => {
  const { parseOpmlString, exportOpml } = require('../../src/main/opml');
  const feed = { title: '读书\u0000 📚 "Science & nature" <RSS>', xmlUrl: 'https://example.org/?a=1&b=2' };
  for (const categories of [[], [{ id: 'else', name: 'Other' }]]) {
    const xml = exportOpml({ categories, feeds: [feed] });
    const parsed = parseOpmlString(xml);
    assert.equal(parsed.feeds[0].title, feed.title.replace('\u0000', ''));
    assert.equal(parsed.feeds[0].xmlUrl, feed.xmlUrl);
    assert.equal(parsed.feeds[0].category, '默认分类');
  }
  assert.deepEqual(parseOpmlString(exportOpml({})).feeds, []);
});

test('malformed and unrelated documents fail before partially importing an outline', () => {
  const { parseOpmlString } = require('../../src/main/opml');
  for (const xml of [
    '', '<rss/>', '<opml/>', '<opml><body><outline xmlUrl="https://example.org/"/></opml>',
    '<!DOCTYPE opml [<!ENTITY title "news">]><opml><body><outline text="&title;"/></body></opml>'
  ]) assert.throws(() => parseOpmlString(xml), { code: 'OPML_INVALID' });
  assert.equal(parseOpmlString('<opml><body><outline xmlUrl="https://"/></body></opml>').feeds[0].valid, false);
});
