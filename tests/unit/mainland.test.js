const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { TidingsService } = require('../../src/main/app-service');
const { canonicalEntryKey } = require('../../src/main/entry-query-shared');
const { resolveFeedInput } = require('../../src/main/feed-service');
const { buildConfigPackage, mergeConfigPackage } = require('../../src/main/config-package');
const { ensureSettingsShape } = require('../../src/main/store');
const { pinyinQuery, preparePinyin } = require('../../src/main/pinyin-search');
const { normalizeHubBase, normalizeNetworkSettings, mainlandRequest, parseLocalSubscription, subscriptionChildPolicy } = require('../../src/main/mainland-network');
const { splitTargets, platformUrl, publicShareAddress } = require('../../src/shared/feed-input');
const directory = require('../../src/shared/china-feeds');
const { parseOpmlFile } = require('../../src/main/opml');
const ai = require('../../src/main/ai-service');

async function readerFixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '阅读 测试-'));
  const service = new TidingsService(dir, options);
  await service.init();
  t.after(() => {
    service.beginShutdown();
    service.store.entryStateDb?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  service.updateSettings({ general: { language: 'zh-CN' } });
  return service;
}

test('canonical Chinese titles strip only separated publisher credits and keep literal publisher names', () => {
  const key = (title, sourceTitle) => canonicalEntryKey({ title, sourceTitle, link: 'https://example.org/story' });
  for (const suffix of [' — 少数派', '·少数派', '   |   少数派', '＿少数派', '-[A+B].com', '—重庆🌄']) {
    const source = suffix.includes('com') ? '[a+b].COM' : suffix.includes('重庆') ? '重庆🌄' : '少数派';
    assert.equal(key('今天的文章' + suffix, source), key('今天的文章'));
  }
  assert.equal(key('少数派', '少数派'), key('少数派'));
  assert.equal(key('认识少数派', '少数派'), key('认识少数派'));
  assert.equal(key('重庆夜话', '重庆夜话专栏'), key('重庆夜话'));
});

test('offline pinyin handles tones, mixed English, word context, cancellation and non-Han libraries', async () => {
  assert.equal(pinyinQuery("Lǚ xíng"), 'lvxing');
  assert.equal(pinyinQuery('xī’ān'), 'xian');
  for (const query of ['字', '1', 'a', 'windows!', '12345', 'x'.repeat(129)]) assert.equal(pinyinQuery(query), '');
  assert.equal(preparePinyin({ titles: ['no dictionary needed'] }), null);
  const index = { titles: ['IT之家', '少数派', '重庆银行', '旅行绿茶', 'Podcast'] };
  const task = preparePinyin(index);
  assert.equal(preparePinyin(index), task);
  assert.deepEqual(await task, ['itzhijia itzj', 'shaoshupai ssp', 'chongqingyinhang cqyh', 'lvxinglvcha lxlc', '']);
  const canceled = { titles: Array(1024).fill('重庆银行') };
  const pending = preparePinyin(canceled);
  canceled.cancelPinyin();
  assert.equal(await pending, null);
});

test('pinyin respects item type, literal priority, paging, updates, account scope and the off switch', async (t) => {
  const service = await readerFixture(t);
  const feed = service.store.upsertFeed({ title: '少数派', xmlUrl: 'https://example.org/rss' });
  service.store.upsertEntries(feed.id, ['山东日报', 'ssp 新闻', '少数派', '少数派视频'].map((title, i) => ({
    id: 'item-' + i, title, type: i === 3 ? 'videos' : 'articles', videoUrl: i === 3 ? 'https://example.org/video.mp4' : '',
    publishedAt: new Date(1700000000000 + i * 1000).toISOString(), link: 'https://example.org/' + i
  })));
  const result = await service.searchLibrary({ type: 'feeds', query: 'shao shu pai', pinyin: true });
  assert.equal(result.items[0].id, feed.id);
  const query = { type: 'articles', query: 'ＳＳＰ', pinyin: true, limit: 1 };
  const first = await service.searchLibrary(query);
  assert.equal(first.total, 2);
  assert.equal(first.items[0].title, 'ssp 新闻');
  assert.equal((await service.searchLibrary({ ...query, offset: 1 })).items[0].title, '少数派');
  assert.equal((await service.searchLibrary({ ...query, accountId: 'unrelated' })).total, 0);
  service.store.updateEntry('item-2', { title: '重庆' });
  assert.equal((await service.searchLibrary(query)).total, 1);
  assert.equal((await service.searchLibrary({ ...query, query: 'chongqing' })).total, 1);
  service.updateSettings({ general: { pinyinSearch: false } });
  assert.equal(service.pinyinTitles, null);
  assert.equal((await service.searchLibrary({ ...query, query: 'chongqing' })).total, 0);
});

test('large title searches return literal hits immediately and reuse pinyin across revisions', async (t) => {
  const service = await readerFixture(t);
  const feed = service.store.upsertFeed({ title: '中文', xmlUrl: 'https://example.org/rss' });
  service.store.upsertEntries(feed.id, Array.from({ length: 600 }, (_, i) => ({
    id: 'title-' + i, title: i === 0 ? 'ssp 读者' : '少数派 ' + i, type: 'articles',
    publishedAt: new Date(1700000000000 + i * 1000).toISOString(), link: 'https://example.org/' + i
  })));
  const query = { type: 'articles', query: 'ssp', pinyin: true };
  const preview = service.searchLibrary({ ...query, progressive: true });
  assert.equal(preview.pinyinPending, true);
  assert.deepEqual(preview.items.map((item) => item.title), ['ssp 读者']);
  const full = await service.searchLibrary(query);
  assert.equal(full.total, 600);
  assert.deepEqual(full.items[0], preview.items[0]);
  service.store.updateEntry('title-0', { read: true });
  const warm = await service.searchLibrary({ ...query, progressive: true });
  assert.ok(!warm.pinyinPending);
  assert.notEqual(warm.revision, full.revision);
  assert.equal(warm.total, 600);
  assert.equal(warm.items[0].unread, false);
  assert.equal(service.lastSearchIndex.cancelPinyin, undefined);
  service.clearCache();
  assert.equal(service.pinyinTitles, null);
});

test('typography rejects arbitrary CSS and clamps imported sizes', () => {
  const settings = { appearance: { readingFont: 'url(foo)', readingSize: 99, readingSpacing: '42%' } };
  ensureSettingsShape(settings);
  assert.equal(settings.appearance.readingFont, 'system');
  assert.equal(settings.appearance.readingSize, 24);
  assert.equal(settings.appearance.readingSpacing, 'regular');
  settings.appearance = { readingFont: 'kai', readingSize: '8', readingSpacing: 'relaxed' };
  ensureSettingsShape(settings);
  assert.equal(settings.appearance.readingSize, 13);
  assert.equal(settings.appearance.readingFont, 'kai');
  assert.equal(settings.appearance.readingSpacing, 'relaxed');
});

test('the catalog contains unique direct feeds, visible descriptions and bilingual categories', () => {
  const identities = new Set();
  for (const item of directory.feeds) {
    const url = new URL(item.url);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.search + url.username + url.password + url.hash, '');
    assert.doesNotMatch(url.host, /rsshub|wechat2rss/i);
    assert.ok(item.description && item.title);
    assert.notEqual(directory.groupName(item.group, 'zh-CN'), directory.groupName(item.group, 'en-US'));
    identities.add(directory.identity(item.url));
  }
  assert.equal(identities.size, directory.feeds.length);
  assert.ok(directory.feeds.length >= 40);
  assert.equal(directory.subscription('https://example.org/rss', 'zh-CN'), null);
  for (const key of directory.groups) assert.ok(directory.feeds.filter((item) => item.group === key).length >= 3);
});

test('only the bundled starter changes stored category names on import, even if a user file has the same name', (t) => {
  const packaged = path.join(__dirname, '../../src/main/assets/tidings-top200.opml');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'opml-labels-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const other = path.join(temp, path.basename(packaged));
  fs.copyFileSync(packaged, other);
  const localized = parseOpmlFile(packaged, 'zh-CN');
  assert.equal(localized.categories.length, 14);
  assert.ok(localized.categories.every((name) => /\p{Script=Han}/u.test(name)));
  assert.ok(localized.feeds.every((feed) => localized.categories.includes(feed.category)));
  assert.deepEqual(parseOpmlFile(other, 'zh-CN'), parseOpmlFile(packaged, 'en-US'));
});

test('Chinese category labels cover older starter folders and common English topics without renaming them', () => {
  const { categoryLabel, displayNames } = require('../../src/shared/category-labels');
  const file = path.join(__dirname, '../../src/main/assets/tidings-top200.opml');
  const original = parseOpmlFile(file, 'en-US').categories;
  const translated = parseOpmlFile(file, 'zh-CN').categories;
  assert.deepEqual(original.map(name => categoryLabel(name, 'zh-CN')), translated);
  assert.deepEqual(translated.map(name => categoryLabel(name, 'zh-CN')), translated);
  for (const locale of ['en-US', 'ja-JP', 'fr-FR']) {
    assert.deepEqual(original.map(name => categoryLabel(name, locale)), original);
  }
  assert.equal(categoryLabel('🤖 Artificial Intelligence', 'zh-CN'), '🤖 人工智能');
  assert.equal(categoryLabel('  Engineering  AND Technology ', 'zh-CN'), '工程与技术');
  assert.equal(categoryLabel('📮 Tech Newsletters & Weeklies', 'zh-CN'), '📮 技术通讯与周刊');
  assert.equal(categoryLabel('🛡Security', 'zh-CN'), '🛡网络安全');
  assert.equal(categoryLabel('Programming / Design', 'zh-CN'), '编程与设计');
  for (const name of ['', '新闻', 'Hacker News', 'News & Acme', '自选 Tech', 'Research 2026', 'constructor']) {
    assert.equal(categoryLabel(name, 'zh-CN'), name);
  }
  const names = ['News', '新闻', '新闻（2）', 'NEWS', 'News'];
  const categories = names.map((name, id) => Object.freeze({ name, id }));
  const labels = displayNames(categories, 'zh-CN');
  assert.deepEqual(names.map(name => labels.get(name)), ['新闻（3）', '新闻', '新闻（2）', '新闻（4）', '新闻（3）']);
  assert.deepEqual(categories.map(item => item.name), names);
});

test('catalog adds keep categories, deduplicate batches and leave other subscriptions alone', async (t) => {
  const service = await readerFixture(t, { parseFeed: async (url) => ({
    title: 'Publisher title', entries: [{ id: url, title: '内容', link: url, type: 'articles' }], feedUrl: url
  }) });
  const first = directory.feeds[0];
  const second = directory.feeds.at(-1);
  const result = await service.addFeeds({ urls: [first.url, second.url, first.url], catalog: 'china' });
  assert.equal(result.added, 2);
  assert.equal(result.duplicates, 1);
  for (const item of [first, second]) {
    const feed = service.data.feeds.find((feed) => feed.xmlUrl === item.url);
    assert.equal(feed.title, item.title);
    assert.equal(service.data.entries.find((entry) => entry.feedId === feed.id).sourceTitle, item.title);
    assert.equal(service.data.categories.find((c) => c.id === feed.categoryId)?.name, directory.groupName(item.group, 'zh-CN'));
  }
  assert.equal((await service.addFeeds({ urls: [first.url], catalog: 'china' })).duplicates, 1);
  const other = await service.addFeeds({ urls: ['https://example.org/feed'], category: '个人', catalog: 'china' });
  assert.equal(other.added, 1);
  const feed = service.data.feeds.find((item) => item.xmlUrl === 'https://example.org/feed');
  assert.equal(feed.title, 'Publisher title');
  service.updateFeed(feed.id, { title: '自己的名称' });
  await service.refreshFeed(feed.id, { source: 'manual', fetchIcon: false });
  assert.equal(feed.title, '自己的名称');
  assert.ok(service.data.categories.some((c) => c.name === '个人'));
});

test('catalog remote batch keeps its explicit account and per-topic categories', async (t) => {
  const service = await readerFixture(t);
  const first = directory.feeds[0];
  const last = directory.feeds.at(-1);
  const inputs = [];
  service.syncAccountService.importSubscriptions = async (id, rows) => {
    inputs.push(id, rows);
    return { total: 2, added: 2, duplicates: 0, abnormal: 0, results: [] };
  };
  await service.addFeeds({ urls: [first.url, last.url], catalog: 'china', accountId: 'account' });
  assert.deepEqual(inputs, ['account', [first, last].map((item) => ({
    xmlUrl: item.url, title: item.title, category: directory.groupName(item.group, 'zh-CN')
  }))]);
  assert.equal(service.data.feeds.length, 0);
});

test('share prose is never split into bogus feeds and lookalike hosts do not gain platform privileges', () => {
  assert.deepEqual(splitTargets('42 分享笔记「冬天」 https://xhslink.com/a/demo，复制打开小红书\n【B站】https://b23.tv/test。'),
    ['https://xhslink.com/a/demo', 'https://b23.tv/test']);
  assert.deepEqual(splitTargets('weibo.com/u/123456'), ['https://weibo.com/u/123456']);
  assert.deepEqual(splitTargets('分享内容 https://b23.tv/demo，打开客户端\nweibo.com/u/123456\nhttps://example.org/feed?key=own'),
    ['https://b23.tv/demo', 'https://weibo.com/u/123456', 'https://example.org/feed?key=own']);
  assert.deepEqual(splitTargets('https://example.org/feed,https://example.org/a.xml'), ['https://example.org/feed', 'https://example.org/a.xml']);
  for (const url of ['https://weibo.com.example.org/u/1', 'https://notweibo.com/', 'https://user@weibo.com/', 'file://weibo.com/u/1']) {
    assert.equal(platformUrl(url), null);
  }
});

test('share tokens do not persist in failed subscriptions or reach a remote import', async (t) => {
  const service = await readerFixture(t);
  const bad = 'https://weibo.com/u/not-a-user?share=temporarySecret#temporarySecret';
  const result = await service.addAndRefreshFeed({ xmlUrl: bad, title: bad });
  assert.equal(result.disposition, 'abnormal');
  assert.equal(result.feed.xmlUrl, 'https://weibo.com/u/not-a-user');
  const other = 'https://m.weibo.cn/u/wrong?xsec_token=temporarySecret';
  assert.equal((await service.addFeeds({ text: other })).abnormal, 1);
  assert.doesNotMatch(JSON.stringify(service.data.feeds), /temporarySecret/);
  for (const url of ['https://example.org/private?key=owned', 'https://weibo.com/test.xml?key=owned',
    'https://www.zhihu.com/feed?key=owned']) assert.equal(publicShareAddress(url), url);
  const inputs = [];
  service.syncAccountService.importSubscriptions = async (_id, rows) => {
    inputs.push(...rows);
    return { total: 2, added: 2, duplicates: 0, abnormal: 0, results: [] };
  };
  await service.addFeeds({ accountId: 'account', urls: [bad, other] });
  assert.equal(inputs.length, 2);
  assert.doesNotMatch(JSON.stringify(inputs), /temporarySecret/);
});

test('public platform pages resolve without carrying mobile sharing secrets into feed names or URLs', async () => {
  const examples = [
    ['https://m.bilibili.com/space/123', '/bilibili/user/video/123'],
    ['https://space.bilibili.com/123/dynamic', '/bilibili/user/dynamic/123'],
    ['https://space.bilibili.com/123/upload/article', '/bilibili/user/article/123'],
    ['https://www.bilibili.com/v/popular/all', '/bilibili/popular/all'],
    ['https://mp.weixin.qq.com/mp/msgalbum?__biz=MzABC%3D%3D&amp;albumid=432', '/wechat/mp/msgalbum/MzABC==/432'],
    ['https://www.zhihu.com/hot', '/zhihu/hot'],
    ['https://daily.zhihu.com/story/12', '/zhihu/daily'],
    ['https://link.zhihu.com/?target=https%3A%2F%2Fwww.zhihu.com%2Ftopic%2F123', '/zhihu/topic/123'],
    ['https://www.zhihu.com/question/100/answer/200', '/zhihu/question/100'],
    ['https://m.weibo.cn/profile/123', '/weibo/user/123'],
    ['https://weibo.com/123/abc', '/weibo/user/123'],
    ['https://m.weibo.cn/u/123', '/weibo/user/123'],
    ['https://s.weibo.com/top/summary', '/weibo/search/hot'],
    ['https://www.xiaohongshu.com/user/profile/abcdef000000000000000004', '/xiaohongshu/user/abcdef000000000000000004/notes']
  ];
  for (const [url, route] of examples) {
    const xmlUrl = url + (url.includes('?') ? '&' : '?') + 'xsec_token=secretShare';
    const result = await resolveFeedInput({ xmlUrl, text: xmlUrl, title: xmlUrl });
    assert.equal(new URL(result.xmlUrl).pathname, route, url);
    assert.doesNotMatch(JSON.stringify(result), /secretShare/);
  }
  await assert.rejects(resolveFeedInput({ xmlUrl: 'https://weibo.com/u/no-id' }), /微博 UID/);
  await assert.rejects(resolveFeedInput({ xmlUrl: 'https://link.zhihu.com/?target=https://example.org' }), /知乎站内/);
});

test('short links use only matching platform destinations and reuse the final public note response', async () => {
  let calls = 0;
  const options = (url, text) => ({
    networkClient: { fetchBounded: async () => {
      calls += 1;
      return { status: 200, ok: true, url, headers: {}, body: new TextEncoder().encode(text).buffer };
    } }
  });
  const xhs = await resolveFeedInput({ xmlUrl: 'https://xhslink.com/test' },
    options('https://www.xiaohongshu.com/discovery/item/111', '{"userId":"abcdef000000000000000004"}'));
  assert.equal(calls, 1);
  assert.equal(xhs.type, 'pictures');
  const bili = await resolveFeedInput({ xmlUrl: '来自 B站 https://b23.tv/demo' }, options('https://m.bilibili.com/space/123', ''));
  assert.match(bili.xmlUrl, /\/video\/123$/);
  const wechat = await resolveFeedInput({ xmlUrl: 'https://mp.weixin.qq.com/s/id' },
    options('https://mp.weixin.qq.com/s/id', 'var biz = "MzcAA=="; {"album_id":"9000000000000000002"}'));
  assert.match(wechat.xmlUrl, /msgalbum\/MzcAA==\/9000000000000000002$/);
  for (const xmlUrl of ['https://b23.tv/id', 'https://xhslink.com/id']) {
    await assert.rejects(resolveFeedInput({ xmlUrl }, options('https://other.example/', '')), /短链/);
  }
});

test('mainland mode preserves subscription identity and never forwards credentials, queries, validators or non-public routes', async () => {
  const network = { mainlandMode: true, rsshubBase: 'https://example.org/myhub/' };
  const url = 'https://rsshub.app/zhihu/hotlist';
  for (const candidate of [url + '?key=abc', url + '?q=ai', url + '#private', 'https://rsshub.app/private/test',
    'https://user@rsshub.app/weibo/search/hot', 'https://elsewhere.example/weibo/user/123',
    'https://rsshub.app/zhihu/people/answers/aa%2Fsecret', 'https://rsshub.app/weibo/user/123/private']) {
    assert.equal(mainlandRequest(candidate, network), null, candidate);
  }
  for (const input of ['http://example.org', 'https://127.0.0.2', 'https://example.org?token=abc',
    'https://abc:secret@example.org', 'file:///anything', 'javascript:alert(1)', 'https://a.local', 'https://x.test/../../oops']) {
    assert.equal(normalizeHubBase(input), '', input);
  }
  assert.equal(normalizeNetworkSettings({ mainlandMode: true, rsshubBase: 'bad' }).mainlandMode, false);
  assert.equal(normalizeHubBase('http://127.0.0.1:1200/'), 'http://127.0.0.1:1200');
  assert.equal(normalizeHubBase('http://[::1]:1200/'), 'http://[::1]:1200');
  const output = await parseLocalSubscription(async (target, options) => {
    assert.equal(target, 'https://example.org/myhub/zhihu/hot');
    assert.equal(options.identityFeedUrl, url);
    assert.equal(options.networkPolicy.mode, 'derived-public');
    assert.equal(options.allowDiscovery, false);
    assert.equal(options.timeoutMs, 30000);
    assert.deepEqual(options.requestHeaders, {});
    return { feedUrl: target, htmlUrl: target, entries: [], etag: 'secret', lastModified: 'date', discoveredFromHtml: true };
  }, url, { timeoutMs: 60000, requestHeaders: { 'if-none-match': 'validator' } }, network);
  assert.equal(output.feedUrl, url);
  assert.equal(output.etag + output.lastModified + output.htmlUrl, '');
  assert.equal(output.discoveredFromHtml, false);
});

test('icon and article policies skip the original hub and limit explicit private access to the chosen local service', async () => {
  const url = 'https://rsshub.app/weibo/user/87654';
  const network = { mainlandMode: true, rsshubBase: 'https://example.org/rss' };
  const inspected = [];
  const inspect = async (root) => { inspected.push(root); };
  const publicPolicy = await subscriptionChildPolicy(url, network, {}, inspect);
  assert.equal(publicPolicy.mode, 'derived-public');
  assert.deepEqual(inspected, []);
  network.rsshubBase = 'http://127.0.0.1:1200/hub';
  await subscriptionChildPolicy(url, network, {}, inspect);
  await subscriptionChildPolicy(url, null, {}, inspect);
  await subscriptionChildPolicy('https://example.org/feed', network, {}, inspect);
  assert.deepEqual(inspected, ['http://127.0.0.1:1200/hub/weibo/user/87654', url, 'https://example.org/feed']);
});

test('network mode applies to adds and refreshes, disables alternate probes and tests without subscribing', async (t) => {
  const calls = [];
  const service = await readerFixture(t, { parseFeed: async (url) => {
    calls.push(url);
    return { feedUrl: url, entries: [{ id: url, title: 'sample', type: 'articles', link: 'https://publisher.example/article' }] };
  } });
  await assert.rejects(service.checkMainlandNetwork(), { code: 'RSSHUB_MODE_DISABLED' });
  assert.throws(() => service.updateSettings({ network: { rsshubBase: 'http://unsafe.example' } }), { code: 'RSSHUB_BASE_INVALID' });
  service.updateSettings({ network: { mainlandMode: true, rsshubBase: 'https://my.example/hub/' } });
  const added = await service.addFeeds({ text: '分享作者 https://weibo.com/u/123456，来自微博' });
  assert.equal(added.added, 1);
  const feed = service.data.feeds[0];
  assert.equal(feed.xmlUrl, 'https://rsshub.rssforever.com/weibo/user/123456');
  assert.equal(calls.at(-1), 'https://my.example/hub/weibo/user/123456');
  service.updateSettings({ network: { rsshubBase: 'http://127.0.0.1:1200' } });
  await service.refreshFeed(feed.id, { source: 'manual', fetchIcon: false });
  assert.equal(calls.at(-1), 'http://127.0.0.1:1200/weibo/user/123456');
  assert.equal(await service.detectRssHubFallback('https://rsshub.app/weibo/search/hot'), null);
  assert.deepEqual(await service.checkMainlandNetwork(), { direct: 'ok', hub: 'ok' });
  assert.equal(service.data.feeds.length, 1);
  const native = await service.addAndRefreshFeed({ xmlUrl: 'https://sspai.com/' });
  assert.equal(native.feed.xmlUrl, 'https://sspai.com/feed');
  const pkg = buildConfigPackage(service.data);
  assert.equal(pkg.settings.network, undefined);
  pkg.settings.network = { mainlandMode: true, rsshubBase: 'https://untrusted.example' };
  mergeConfigPackage(service.data, pkg);
  assert.equal(service.data.settings.network.rsshubBase, 'http://127.0.0.1:1200');
  service.updateSettings({ network: { mainlandMode: false } });
  await service.refreshFeed(feed.id, { source: 'manual', fetchIcon: false });
  assert.equal(calls.at(-1), feed.xmlUrl);
});

test('mainland AI presets issue compatible requests to their own endpoint with caller credentials', async (t) => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../renderer/provider-catalog.js'), 'utf8'), { window });
  const providers = window.TIDINGS_PROVIDER_CATALOG.filter((p) => p.group === 'china' || p.mainland);
  assert.equal(providers.length, 7);
  let request;
  ai.configureProviderFetch(async (url, init) => {
    request = { url, init };
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  });
  t.after(() => ai.configureProviderFetch(null));
  for (const preset of providers) {
    const provider = { ...preset, id: 'test', provider: preset.value, apiKey: 'fake-key' };
    const settings = { ai: { providers: [provider], activeProviderId: 'test' } };
    if (provider.provider === 'doubao') {
      await assert.rejects(ai.testConnection(settings), { code: 'AI_PROVIDER_CONFIG_INCOMPLETE' });
      provider.model = 'ep-user-defined';
    }
    assert.equal((await ai.testConnection(settings)).message, 'ok');
    assert.equal(request.url, preset.endpoint + '/chat/completions');
    assert.equal(request.init.headers.authorization, 'Bearer fake-key');
    assert.equal(JSON.parse(request.init.body).model, provider.model);
  }
});
