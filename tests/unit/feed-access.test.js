const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TidingsService } = require('../../src/main/app-service');
const { FeedAccess, LINUX_LATEST, credentialsFor } = require('../../src/main/feed-access');
const { upgradeBundledFeeds } = require('../../src/main/feed-upgrades');
const { fetchText, parseFetchedFeedContent } = require('../../src/main/feed-service');
const { exportOpml, parseOpmlFile } = require('../../src/main/opml');
const { buildConfigPackage, replaceConfigPackage, mergeConfigPackage } = require('../../src/main/config-package');
const { selectDueFeeds } = require('../../src/main/feed-refresh-scheduler');
const { looksPrivate } = require('../../src/shared/feed-input');
const directory = require('../../src/shared/china-feeds');

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from(text).reverse(),
  decryptString: data => Buffer.from(data).reverse().toString()
};
const synthetic = 'example-test-only-credential';
const base = 'https://news.example.org/feed.xml';
const xml = (ids, extra = '') => `<rss version="2.0"><channel><title>站点</title><link>https://news.example.org/</link>
  ${ids.map(id => `<item><guid>${id}</guid><title>文章 ${id}</title>
  <link>https://news.example.org/p/${id}</link><description>内容 ${id} ${extra}</description></item>`).join('')}</channel></rss>`;
async function reader(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Tidings 订阅-'));
  const service = new TidingsService(dir, { safeStorage, ...options });
  await service.init();
  t.after(() => {
    service.beginShutdown();
    service.store.entryStateDb?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, service };
}

test('current discovery catalogs and precise upgrades preserve local reading state', () => {
  const opml = parseOpmlFile(path.join(__dirname, '../../src/main/assets/tidings-top200.opml'));
  assert.equal(opml.feeds.length, 200);
  assert.ok(opml.feeds.some(f => f.xmlUrl === LINUX_LATEST));
  assert.ok(opml.feeds.every(f => f.xmlUrl.startsWith('https://')));
  assert.ok(directory.feeds.some(f => f.url === LINUX_LATEST));
  const old = 'https://linuxdorss.longpink.com/wiki.xml';
  const preserved = { id: 'local', xmlUrl: old, title: '自定义', manualTitle: true, httpEtag: 'old', itemCount: 50 };
  const remote = { id: 'remote', xmlUrl: old, accountId: 'remote' };
  const authorized = { xmlUrl: old, access: { key: 'saved' } };
  const feeds = [preserved, remote, authorized, { xmlUrl: 'https://jame.work/feed.xml' }];
  assert.equal(upgradeBundledFeeds(feeds), true);
  assert.equal(preserved.xmlUrl, LINUX_LATEST);
  assert.equal(preserved.httpEtag, '');
  assert.equal(preserved.id, 'local');
  assert.equal(preserved.title, '自定义');
  assert.equal(preserved.itemCount, 50);
  assert.equal(remote.xmlUrl, old);
  assert.equal(authorized.xmlUrl, old);
  assert.equal(feeds[3].xmlUrl, 'https://jame.work/feed.xml');
  assert.equal(upgradeBundledFeeds(feeds), false);
  assert.equal(upgradeBundledFeeds([{ xmlUrl: old }, { xmlUrl: LINUX_LATEST }]), false);
});

test('recognize password pages and 401 but do not diagnose a generic 403 as an expired login', async t => {
  await assert.rejects(parseFetchedFeedContent({ url: base, text: '<html><form><input type=password></form></html>' }),
    { code: 'FEED_LOGIN_REQUIRED' });
  const { service } = await reader(t);
  const feed = service.addFeed({ xmlUrl: base });
  service.recordFeedError(feed, Object.assign(new Error('HTTP 401'), { code: 'HTTP_401' }));
  assert.equal(feed.errorCode, 'FEED_LOGIN_REQUIRED');
  assert.deepEqual(selectDueFeeds([feed]), []);
  assert.equal(selectDueFeeds([feed], { manual: true }).length, 1);
  service.recordFeedError(feed, Object.assign(new Error('HTTP 403'), { code: 'HTTP_403' }));
  assert.equal(feed.errorCode, 'HTTP_403');
});

test('credentials are scoped to one HTTPS destination and the transport stops before the first redirect', async () => {
  const record = { mode: 'bearer', token: synthetic, url: base };
  assert.deepEqual(credentialsFor(record, base), { Authorization: `Bearer ${synthetic}` });
  for (const url of ['https://other.org/', base + '/other', base + '?next=1', 'http://news.example.org', 'https://127.0.0.1/']) {
    assert.throws(() => credentialsFor(record, url), /FEED_ACCESS_(DENIED|HTTPS)/);
  }
  const seen = [];
  const vault = new FeedAccess('.', {
    request: (url, options) => fetchText(url, { ...options, fetchImpl: async (target, init) => {
      seen.push(target);
      assert.equal(init.redirect, 'manual');
      assert.equal(init.headers.Authorization, `Bearer ${synthetic}`);
      return new Response(null, { status: 302, headers: { location: 'https://other.org/' } });
    } })
  });
  await assert.rejects(vault.parse(record, {}), { code: 'FEED_ACCESS_REDIRECT' });
  assert.deepEqual(seen, [base]);
  const forum = { mode: 'site', url: LINUX_LATEST, cookies: [{ name: '_t', value: synthetic, path: '/latest.json' }] };
  assert.match(credentialsFor(forum, 'https://linux.do/latest.json?page=1').Cookie, /^_t=/);
  assert.throws(() => credentialsFor(forum, 'https://linux.do/t/1.json'), /EXPIRED/);
  assert.throws(() => credentialsFor(forum, 'https://linux.do/other.json'), /DENIED/);
  forum.cookies[0].expirationDate = Date.now() / 1000 - 1;
  assert.throws(() => credentialsFor(forum, 'https://linux.do/latest.json'), /EXPIRED/);
});

test('private address is masked, excluded from exports, restored on restart and forgotten on revocation', async t => {
  const url = base + '?token=' + synthetic;
  assert.ok(looksPrivate(url));
  let requests = 0;
  const { service, dir } = await reader(t, { accessRequest: async (target, options) => {
    requests++;
    assert.equal(target, url);
    assert.deepEqual(options.headers, {});
    return { url, text: xml([1], url) };
  } });
  await assert.rejects(service.addAndRefreshFeed({ xmlUrl: url }), { code: 'FEED_PRIVATE_REQUIRED' });
  const result = await service.configureFeedAccess({ url, mode: 'private' });
  const feed = service.data.feeds.find(f => f.id === result.feedId);
  assert.equal(result.persistent, true);
  assert.equal(result.count, 1);
  assert.match(feed.xmlUrl, /\/\.tidings-private\//);
  assert.ok(!JSON.stringify(service.data).includes(synthetic));
  assert.ok(!exportOpml(service.data).includes('tidings-private'));
  assert.ok(!JSON.stringify(buildConfigPackage(service.data)).includes('tidings-private'));
  const copy = structuredClone(service.data);
  const pkg = buildConfigPackage(copy);
  replaceConfigPackage(copy, pkg);
  assert.equal(copy.feeds.find(item => item.id === feed.id).access.key, feed.access.key);
  assert.ok(copy.entries.some(entry => entry.feedId === feed.id));
  assert.ok(copy.categories.some(category => category.id === feed.categoryId));
  pkg.feeds.push({ id: feed.id, xmlUrl: base });
  mergeConfigPackage(copy, pkg);
  assert.equal(copy.feeds.find(item => item.id === feed.id).xmlUrl, feed.xmlUrl);
  const restored = new FeedAccess(dir, { safeStorage });
  assert.equal(restored.read(feed).url, url);
  assert.throws(() => restored.read({ ...feed, id: 'wrong-id' }), /EXPIRED/);
  const file = restored.file(feed.access.key);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(synthetic));
  await service.configureFeedAccess({ feedId: feed.id, mode: 'revoke' });
  assert.equal(fs.existsSync(file), false);
  assert.equal((await service.refreshFeed(feed.id)).ok, false);
  assert.equal(feed.errorCode, 'FEED_ACCESS_REVOKED');
  await assert.rejects(service.loadFeedHistory(feed.id), /REVOKED/);
  assert.equal(requests, 1);
  assert.equal(feed.itemCount, 1);
  await service.configureFeedAccess({ feedId: feed.id, mode: 'private', url });
  assert.equal(feed.itemCount, 1);
  const replacement = restored.file(feed.access.key);
  await service.removeFeed(feed.id);
  assert.equal(fs.existsSync(replacement), false);
});

test('an OPML import keeps public feeds and never queues or echoes obvious private URLs', async t => {
  const { service, dir } = await reader(t);
  const file = path.join(dir, 'private.opml');
  fs.writeFileSync(file, `<opml version="2.0"><body>
    <outline xmlUrl="${base}?token=${synthetic}"/><outline xmlUrl="${base}"/></body></opml>`);
  const result = service.importOpml(file);
  assert.equal(result.imported, 1);
  assert.equal(result.abnormal, 1);
  assert.equal(result.results[0].errorCode, 'FEED_PRIVATE_REQUIRED');
  assert.ok(!JSON.stringify([result, service.data]).includes(synthetic));
});

test('unavailable secure storage keeps credentials in memory and bad replacements leave prior access intact', async t => {
  const { service, dir } = await reader(t, {
    safeStorage: { ...safeStorage, getSelectedStorageBackend: () => 'basic_text' },
    accessRequest: async (url, { headers }) => {
      if (headers.Authorization !== `Bearer ${synthetic}`) {
        throw Object.assign(new Error('HTTP 401 ' + synthetic), { code: 'HTTP_401' });
      }
      return { url, text: xml([1]) };
    }
  });
  const result = await service.configureFeedAccess({ url: base, mode: 'bearer', token: synthetic });
  const feed = service.data.feeds.find(f => f.id === result.feedId);
  assert.equal(result.persistent, false);
  assert.ok(!fs.existsSync(path.join(dir, 'feed-access')));
  assert.throws(() => new FeedAccess(dir, { safeStorage }).read(feed), /EXPIRED/);
  await assert.rejects(service.configureFeedAccess({ feedId: feed.id, mode: 'bearer', token: 'invalid' }),
    { code: 'FEED_ACCESS_EXPIRED', message: 'FEED_ACCESS_EXPIRED' });
  assert.equal((await service.refreshFeed(feed.id)).ok, true);
  service.feedAccess.request = async () => ({ text: '<html><title>请先登录</title></html>' });
  assert.equal((await service.refreshFeed(feed.id)).ok, false);
  assert.equal(feed.errorCode, 'FEED_ACCESS_EXPIRED');
  assert.ok(!JSON.stringify(service.data).includes(synthetic));
  await service.configureFeedAccess({ feedId: feed.id, mode: 'revoke' });
  assert.equal(service.feedAccess.memory.size, 0);
  assert.equal(feed.access, undefined);
});

test('Linux DO session loads permitted topic body, comments and overlapping older pages once per item', async t => {
  const seen = [];
  const { service } = await reader(t, {
    feedLogin: async url => {
      assert.equal(url, LINUX_LATEST);
      return [{ name: '_t', value: synthetic, path: '/' }];
    },
    accessRequest: async (url, { headers }) => {
      assert.equal(headers.Cookie, '_t=' + synthetic);
      seen.push(url);
      const payload = url.includes('/t/') ? { id: 2, post_stream: { posts: [
        { id: 10, post_number: 1, username: 'op', cooked: '<p>主帖</p><script>danger()</script>' },
        { id: 11, post_number: 2, username: 'bob', cooked: '<p>第二楼</p>' }
      ] } } : { topic_list: { topics: (url.endsWith('?page=1') ? [2, 1] : [2]).map(id => ({ id, title: '话题 ' + id })) } };
      return { url, text: JSON.stringify(payload), loggedIn: 'true' };
    }
  });
  const { feedId } = await service.configureFeedAccess({ url: LINUX_LATEST, mode: 'site' });
  const entry = service.data.entries.find(item => item.feedId === feedId);
  service.store.updateEntry(entry.id, { starred: true, read: true });
  const full = await service.enrichEntryNow(entry.id);
  assert.match(full.text, /主帖/);
  assert.doesNotMatch(full.contentHtml, /script/);
  assert.equal(full.attachments.forumComments.comments[0].author, 'bob');
  assert.equal((await service.loadFeedHistory(feedId)).inserted, 1);
  assert.equal((await service.refreshFeed(feedId)).ok, true);
  assert.deepEqual(seen, ['https://linux.do/latest.json', 'https://linux.do/t/2.json',
    'https://linux.do/latest.json?page=1', 'https://linux.do/latest.json']);
  const entries = service.data.entries.filter(item => item.feedId === feedId);
  assert.equal(entries.length, 2);
  assert.ok(entries.find(item => item.id === entry.id).starred);
  service.feedAccess.request = async () => ({ text: '{}', loggedIn: 'false' });
  assert.equal((await service.refreshFeed(feedId)).ok, false);
  assert.equal(service.data.feeds.find(f => f.id === feedId).errorCode, 'FEED_ACCESS_EXPIRED');
});

test('public history retains all 30 latest topics and merges older pages under the original subscription', async t => {
  const seen = [];
  const { service } = await reader(t, { parseFeed: async (url, options) => {
    seen.push(url);
    const ids = url.includes('?') ? [1, 31] : Array.from({ length: 30 }, (_, i) => i + 1);
    return parseFetchedFeedContent({ url, text: xml(ids) }, options);
  } });
  const feed = service.addFeed({ xmlUrl: LINUX_LATEST });
  assert.equal((await service.refreshFeed(feed.id)).count, 30);
  assert.deepEqual(await service.loadFeedHistory(feed.id), { page: 1, total: 31, inserted: 1 });
  assert.deepEqual(seen, [LINUX_LATEST, LINUX_LATEST + '?page=1']);
  assert.equal(feed.xmlUrl, LINUX_LATEST);
});
