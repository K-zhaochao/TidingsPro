const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FreshRssClient,
  ITEM_TAGS,
  STREAMS,
  normalizeFreshRssEndpoint
} = require('../../src/main/freshrss-client');

function response(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function authorizedClient(fetchImpl, options = {}) {
  return new FreshRssClient({
    endpoint: 'https://rss.example.test/freshrss',
    username: 'alice',
    auth: 'alice/session-token',
    fetchImpl,
    ...options
  });
}

test('normalizes server roots, API URLs and embedded API paths without retaining query data', () => {
  assert.equal(normalizeFreshRssEndpoint('rss.example.test'), 'https://rss.example.test/api/greader.php');
  assert.equal(
    normalizeFreshRssEndpoint('https://rss.example.test/freshrss/'),
    'https://rss.example.test/freshrss/api/greader.php'
  );
  assert.equal(
    normalizeFreshRssEndpoint('https://rss.example.test/freshrss/api/greader.php/reader/api/0/token?secret=x#hash'),
    'https://rss.example.test/freshrss/api/greader.php'
  );
  assert.equal(
    normalizeFreshRssEndpoint('http://127.0.0.1:8080/api'),
    'http://127.0.0.1:8080/api/greader.php'
  );
  assert.throws(
    () => normalizeFreshRssEndpoint('https://alice:secret@rss.example.test'),
    (error) => error.code === 'FRESHRSS_ENDPOINT_INVALID' && !error.message.includes('secret')
  );
  assert.throws(() => normalizeFreshRssEndpoint('file:///tmp/rss'), (error) => error.code === 'FRESHRSS_ENDPOINT_INVALID');
  assert.throws(
    () => normalizeFreshRssEndpoint('http://rss.example.test'),
    (error) => error.code === 'FRESHRSS_ENDPOINT_INSECURE'
  );
  assert.equal(
    normalizeFreshRssEndpoint('http://localhost:8080/freshrss'),
    'http://localhost:8080/freshrss/api/greader.php'
  );
});

test('renews an expired session with the API password and reports the replacement session', async () => {
  const sessions = [];
  let protectedCalls = 0;
  const client = new FreshRssClient({
    endpoint: 'https://rss.example.test',
    username: 'alice',
    auth: 'expired-session',
    credentialProvider: async () => ({ username: 'alice', password: 'api-password' }),
    onSession: (session) => sessions.push(session),
    fetchImpl: async (url, options) => {
      if (url.includes('/accounts/ClientLogin')) return response('SID=fresh-session\nAuth=fresh-session');
      if (url.includes('/subscription/list')) {
        protectedCalls += 1;
        if (protectedCalls === 1) return response('Expired', 401);
        assert.equal(options.headers.authorization, 'GoogleLogin auth=fresh-session');
        return response({ subscriptions: [] });
      }
      if (url.includes('/tag/list')) return response({ tags: [] });
      if (url.includes('/stream/items/ids')) return response({ itemRefs: [] });
      return response({}, 404);
    }
  });

  assert.deepEqual((await client.pull()).subscriptions, []);
  assert.equal(protectedCalls, 2);
  assert.equal(sessions.at(-1).auth, 'fresh-session');
});

test('ClientLogin posts credentials, keeps only session metadata and authenticates later calls', async () => {
  const calls = [];
  const client = new FreshRssClient({
    endpoint: 'https://rss.example.test',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.includes('/accounts/ClientLogin')) {
        return response('SID=alice/session\nLSID=\nAuth=alice/session\n');
      }
      return response({ subscriptions: [] });
    }
  });
  const session = await client.login('alice', 'api-password');
  assert.deepEqual(session, {
    endpoint: 'https://rss.example.test/api/greader.php',
    username: 'alice',
    auth: 'alice/session',
    sid: 'alice/session'
  });
  assert.equal(Object.hasOwn(client, 'password'), false);
  assert.equal(new URL(calls[0].url).searchParams.has('Passwd'), false);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(new URLSearchParams(calls[0].options.body).get('Passwd'), 'api-password');
  assert.equal(calls[0].options.headers.authorization, undefined);
  assert.equal(calls[0].options.headers['content-length'], undefined);

  await client.listSubscriptions();
  assert.equal(calls[1].options.headers.authorization, 'GoogleLogin auth=alice/session');
});

test('uses stable sanitized errors for authentication and malformed login responses', async () => {
  const password = 'never-leak-this-password';
  const denied = new FreshRssClient({
    endpoint: 'https://rss.example.test',
    fetchImpl: async () => response('Denied', 401)
  });
  await assert.rejects(
    denied.login('alice', password),
    (error) => error.code === 'FRESHRSS_AUTH_FAILED'
      && error.status === 401
      && !JSON.stringify(error).includes(password)
      && !error.message.includes(password)
  );

  const malformed = new FreshRssClient({
    endpoint: 'https://rss.example.test',
    fetchImpl: async () => response('SID=present-but-no-auth')
  });
  await assert.rejects(
    malformed.login('alice', password),
    (error) => error.code === 'FRESHRSS_AUTH_RESPONSE_INVALID' && !error.message.includes(password)
  );
});

test('reads subscriptions, labels and unread counts with validated response shapes', async () => {
  const client = authorizedClient(async (url) => {
    if (url.includes('/subscription/list')) return response({ subscriptions: [{ id: 'feed/1' }] });
    if (url.includes('/tag/list')) return response({ tags: [{ id: 'user/-/label/Tech' }] });
    if (url.includes('/unread-count')) return response({ max: '7', unreadcounts: [{ id: 'feed/1', count: 2 }] });
    return response({}, 404);
  });
  assert.deepEqual(await client.listSubscriptions(), [{ id: 'feed/1' }]);
  assert.deepEqual(await client.listTags(), [{ id: 'user/-/label/Tech' }]);
  assert.equal((await client.getUnreadCounts()).unreadcounts[0].count, 2);

  client.fetchImpl = async () => response({ subscriptions: {} });
  await assert.rejects(client.listSubscriptions(), (error) => error.code === 'FRESHRSS_RESPONSE_INVALID');
});

test('paginates stream contents with continuation and stops at configured item bounds', async () => {
  const queries = [];
  const client = authorizedClient(async (url) => {
    const query = new URL(url).searchParams;
    queries.push(query);
    const continuation = query.get('c');
    if (!continuation) return response({ items: [{ id: '1' }, { id: '2' }, { id: 'ignored-overflow' }], continuation: '20' });
    return response({ items: [{ id: '3' }], continuation: '30' });
  });
  const result = await client.listStreamContents(STREAMS.READING_LIST, {
    maxItems: 3,
    maxPages: 2,
    pageSize: 2,
    olderThan: 1700000000,
    exclude: ITEM_TAGS.READ
  });
  assert.deepEqual(result, {
    items: [{ id: '1' }, { id: '2' }, { id: '3' }],
    continuation: '30',
    pages: 2,
    hasMore: true
  });
  assert.equal(queries[0].get('s'), STREAMS.READING_LIST);
  assert.equal(queries[0].get('n'), '2');
  assert.equal(queries[0].get('ot'), '1700000000');
  assert.equal(queries[1].get('c'), '20');
  assert.equal(queries[1].get('n'), '1');
});

test('rejects repeated continuation tokens instead of looping forever', async () => {
  const client = authorizedClient(async () => response({ items: [], continuation: 'same' }));
  await assert.rejects(
    client.listStreamContents(STREAMS.READING_LIST, { continuation: 'same', maxPages: 5 }),
    (error) => error.code === 'FRESHRSS_CONTINUATION_INVALID'
  );
});

test('normalizes 64-bit item IDs as strings and posts bounded item-content requests', async () => {
  const calls = [];
  const client = authorizedClient(async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/items/ids')) return response({ itemRefs: [{ id: 1572638017615972 }], continuation: 12 });
    return response({ items: [{ id: 'one' }, { id: 'two' }] });
  });
  const ids = await client.getItemIds();
  assert.equal(ids.itemRefs[0].id, '1572638017615972');
  assert.equal(ids.continuation, '12');
  assert.deepEqual((await client.getItemContents(['one', 'two'])).items.map((item) => item.id), ['one', 'two']);
  const form = new URLSearchParams(calls[1].options.body);
  assert.equal(calls[1].options.method, 'POST');
  assert.deepEqual(form.getAll('i'), ['one', 'two']);
  assert.equal(form.has('T'), false);
});

test('paginates item ID sets independently from the content limit', async () => {
  const calls = [];
  const client = authorizedClient(async (url) => {
    calls.push(url);
    const continuation = new URL(url).searchParams.get('c');
    if (!continuation) return response({ itemRefs: [{ id: 1 }, { id: 2 }], continuation: 'next' });
    return response({ itemRefs: [{ id: 2 }, { id: 3 }] });
  });

  const result = await client.listItemIds(STREAMS.READING_LIST, { pageSize: 2 });
  assert.deepEqual(result.ids, ['1', '2', '3']);
  assert.equal(result.pages, 2);
  assert.equal(result.hasMore, false);
  assert.equal(new URL(calls[0]).searchParams.get('n'), '2');
  assert.equal(new URL(calls[1]).searchParams.get('c'), 'next');
});

test('writes read, unread, starred and subscription mutations with one cached token', async () => {
  const calls = [];
  const client = authorizedClient(async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/token?client=Tidings')) return response('write-token');
    return response('OK');
  });
  await client.markRead(['one', 'two']);
  await client.markUnread('three');
  await client.setStarred('four', true);
  await client.setStarred('five', false);
  await client.subscribe('https://feeds.example/rss.xml', { title: 'News', label: 'Tech' });
  await client.updateSubscription('feed/12', {
    title: 'Renamed', addLabel: 'Work', removeLabels: ['Old', 'user/-/label/Archive']
  });
  await client.unsubscribe('feed/12');

  assert.equal(calls.filter((call) => call.url.includes('/token?')).length, 1);
  const editForms = calls.filter((call) => call.url.includes('/edit-tag')).map((call) => new URLSearchParams(call.options.body));
  assert.deepEqual(editForms[0].getAll('i'), ['one', 'two']);
  assert.equal(editForms[0].get('a'), ITEM_TAGS.READ);
  assert.equal(editForms[1].get('r'), ITEM_TAGS.READ);
  assert.equal(editForms[2].get('a'), ITEM_TAGS.STARRED);
  assert.equal(editForms[3].get('r'), ITEM_TAGS.STARRED);
  assert.ok(editForms.every((form) => form.get('T') === 'write-token'));

  const subscriptionForms = calls
    .filter((call) => call.url.includes('/subscription/edit'))
    .map((call) => new URLSearchParams(call.options.body));
  assert.deepEqual(subscriptionForms.map((form) => form.get('ac')), ['subscribe', 'edit', 'unsubscribe']);
  assert.equal(subscriptionForms[0].get('s'), 'feed/https://feeds.example/rss.xml');
  assert.equal(subscriptionForms[0].get('a'), 'user/-/label/Tech');
  assert.equal(subscriptionForms[1].get('a'), 'user/-/label/Work');
  assert.deepEqual(subscriptionForms[1].getAll('r'), ['user/-/label/Old', 'user/-/label/Archive']);
});

test('subscription category round trips never remove the final label they add', async () => {
  const calls = [];
  const client = authorizedClient(async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/token?client=Tidings')) return response('write-token');
    return response('OK');
  });

  await client.updateSubscription('feed/roundtrip', {
    addLabel: 'A', removeLabels: ['A', 'B']
  });

  const form = new URLSearchParams(calls.find((call) => call.url.includes('/subscription/edit')).options.body);
  assert.equal(form.get('a'), 'user/-/label/A');
  assert.deepEqual(form.getAll('r'), ['user/-/label/B']);
});

test('imports OPML as the raw official FreshRSS subscription/import request body', async () => {
  const calls = [];
  const opml = '<?xml version="1.0"?><opml version="2.0"><body><outline text="Tech"><outline text="News" xmlUrl="https://feeds.example/rss"/></outline></body></opml>';
  const client = authorizedClient(async (url, options) => {
    calls.push({ url, options });
    return response('OK');
  });

  assert.equal(await client.importSubscriptions(opml), true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes('/reader/api/0/subscription/import?client=Tidings'));
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.body, opml);
  assert.equal(calls[0].options.headers['content-type'], 'application/xml;charset=UTF-8');
  assert.equal(calls[0].options.headers.authorization, 'GoogleLogin auth=alice/session-token');
  assert.equal(new URLSearchParams(calls[0].options.body).has('T'), false);
  await assert.rejects(
    client.importSubscriptions('  '),
    (error) => error.code === 'FRESHRSS_SUBSCRIPTION_INVALID'
  );
});

test('uses a bounded import-specific timeout instead of the shorter request timeout', async () => {
  const opml = '<opml version="2.0"><body/></opml>';
  const delayedOk = async (_url, options) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(response('OK')), 25);
    options.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }, { once: true });
  });
  const client = authorizedClient(delayedOk, { timeoutMs: 5 });

  assert.equal(await client.importSubscriptions(opml), true);
  const bounded = authorizedClient(delayedOk, { timeoutMs: 100, importTimeoutMs: 5 });
  await assert.rejects(bounded.importSubscriptions(opml), (error) => error.code === 'FRESHRSS_TIMEOUT');
});

test('re-authenticates and retries a rejected OPML import without changing its body', async () => {
  const opml = '<opml version="2.0"><body/></opml>';
  const imports = [];
  const client = new FreshRssClient({
    endpoint: 'https://rss.example.test',
    username: 'alice',
    auth: 'expired-session',
    credentialProvider: async () => ({ username: 'alice', password: 'api-password' }),
    fetchImpl: async (url, options) => {
      if (url.includes('/accounts/ClientLogin')) return response('SID=fresh-session\nAuth=fresh-session');
      if (url.includes('/subscription/import')) {
        imports.push({ body: options.body, authorization: options.headers.authorization });
        return imports.length === 1 ? response('Expired', 401) : response('OK');
      }
      return response({}, 404);
    }
  });

  assert.equal(await client.importSubscriptions(opml), true);
  assert.deepEqual(imports, [
    { body: opml, authorization: 'GoogleLogin auth=expired-session' },
    { body: opml, authorization: 'GoogleLogin auth=fresh-session' }
  ]);
});

test('applies subscription batches with one reusable subscription index and no localized default label', async () => {
  const calls = [];
  const client = authorizedClient(async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/subscription/list')) {
      return response({ subscriptions: [
        { id: 'feed/1', url: 'https://existing.example/rss' },
        { id: 'feed/https://id-only.example/rss' }
      ] });
    }
    if (url.includes('/token?')) return response('write-token');
    return response('OK');
  });

  const result = await client.applyMutations([
    { type: 'subscription.add', idempotencyKey: 'existing', payload: { url: 'https://existing.example/rss' } },
    { type: 'subscription.add', idempotencyKey: 'id-only', payload: { url: 'https://id-only.example/rss' } },
    { type: 'subscription.add', idempotencyKey: 'first', payload: { url: 'https://new.example/rss', categoryId: '默认分类' } },
    { type: 'subscription.add', idempotencyKey: 'duplicate-in-batch', payload: { url: 'https://new.example/rss', categoryId: 'Tech' } },
    { type: 'subscription.add', idempotencyKey: 'second', payload: { url: 'https://work.example/rss', categoryId: 'Work' } }
  ], { batchSize: 2 });

  assert.equal(result.ok, true);
  assert.equal(result.succeeded, 5);
  assert.equal(result.failed, 0);
  assert.deepEqual(result.results.map((item) => item.alreadyApplied), [true, true, false, true, false]);
  assert.equal(calls.filter((call) => call.url.includes('/subscription/list')).length, 1);
  assert.equal(calls.filter((call) => call.url.includes('/token?')).length, 1);
  const edits = calls
    .filter((call) => call.url.includes('/subscription/edit'))
    .map((call) => new URLSearchParams(call.options.body));
  assert.equal(edits.length, 2);
  assert.equal(edits[0].get('s'), 'feed/https://new.example/rss');
  assert.equal(edits[0].has('a'), false);
  assert.equal(edits[1].get('a'), 'user/-/label/Work');
});

test('reports per-item errors and continues a bounded subscription batch', async () => {
  const calls = [];
  const client = authorizedClient(async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/subscription/list')) return response({ subscriptions: [] });
    if (url.includes('/token?')) return response('write-token');
    if (url.includes('/subscription/edit')) {
      const feed = new URLSearchParams(options.body).get('s');
      if (feed === 'feed/https://broken.example/rss') return response('Failure', 500);
      return response('OK');
    }
    return response({}, 404);
  });

  const result = await client.applyMutations([
    { type: 'subscription.add', idempotencyKey: 'broken', payload: { url: 'https://broken.example/rss' } },
    { type: 'subscription.add', idempotencyKey: 'healthy', payload: { url: 'https://healthy.example/rss' } }
  ], { batchSize: 1 });

  assert.equal(result.ok, false);
  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.results[0], {
    ok: false,
    index: 0,
    idempotencyKey: 'broken',
    code: 'FRESHRSS_SERVER_ERROR'
  });
  assert.equal(result.results[1].ok, true);
  assert.equal(calls.filter((call) => call.url.includes('/subscription/list')).length, 1);
  assert.equal(calls.filter((call) => call.url.includes('/subscription/edit')).length, 2);
});

test('bounds responses, enforces timeouts and honors caller cancellation', async () => {
  const oversized = authorizedClient(async () => response('x'.repeat(1025)), { maxResponseBytes: 1024 });
  await assert.rejects(oversized.listSubscriptions(), (error) => error.code === 'FRESHRSS_RESPONSE_TOO_LARGE');

  const waitingFetch = async (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      error.code = 'ABORT_ERR';
      reject(error);
    }, { once: true });
  });
  const timed = authorizedClient(waitingFetch, { timeoutMs: 5 });
  await assert.rejects(timed.listSubscriptions(), (error) => error.code === 'FRESHRSS_TIMEOUT');

  const cancelled = authorizedClient(waitingFetch, { timeoutMs: 1000 });
  const controller = new AbortController();
  const pending = cancelled.listSubscriptions({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error) => error.code === 'FRESHRSS_ABORTED');
});

test('parses an HTTP-date Retry-After value for rate limits', async () => {
  const retryAt = new Date(Date.now() + 60000).toUTCString();
  const client = authorizedClient(async () => response('', 429, { 'retry-after': retryAt }));

  await assert.rejects(client.listSubscriptions(), (error) => (
    error.code === 'FRESHRSS_RATE_LIMITED'
      && error.retryAfterMs >= 58000
      && error.retryAfterMs <= 60000
  ));
});

test('adapter contract logs in without retaining password and returns normalized pull data', async () => {
  const password = 'api-only-secret';
  const calls = [];
  const client = new FreshRssClient({
    serverUrl: 'https://rss.example.test',
    username: 'alice',
    credentialProvider: async () => ({ username: 'alice', password }),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.includes('/ClientLogin')) return response('SID=alice/session\nAuth=alice/session');
      if (url.includes('/subscription/list')) return response({ subscriptions: [{
        id: 'feed/9', url: 'https://feeds.example/rss', title: 'Example', iconUrl: 'https://rss.example.test/f.php?hash=server-icon', categories: [{ id: 'user/-/label/Tech' }]
      }] });
      if (url.includes('/tag/list')) return response({ tags: [{ id: 'user/-/label/Tech', label: 'Tech' }] });
      if (url.includes('/stream/items/ids')) {
        const query = new URL(url).searchParams;
        if (query.get('s') === STREAMS.STARRED) return response({ itemRefs: [{ id: '42' }] });
        if (query.get('xt') === ITEM_TAGS.READ) return response({ itemRefs: [] });
        return response({ itemRefs: [{ id: '42' }] });
      }
      if (url.includes('/stream/items/contents')) return response({ items: [{
        id: '42', title: 'Hello', author: 'Alice', published: 1700000000,
        canonical: [{ href: 'https://example.test/post' }],
        categories: [ITEM_TAGS.READ, ITEM_TAGS.STARRED, 'user/-/label/Tech'],
        origin: { streamId: 'feed/9', title: 'Example' },
        content: { content: '<p>Full text</p>' },
        summary: { content: '<p>Summary</p>' },
        enclosure: [{ href: 'https://cdn.example/audio.mp3', type: 'audio/mpeg', length: '123' }]
      }] });
      return response({}, 404);
    }
  });

  const connected = await client.testConnection();
  assert.equal(connected.ok, true);
  assert.equal(Object.hasOwn(client, 'password'), false);
  assert.equal(JSON.stringify(client).includes(password), false);
  const snapshot = await client.pull({ since: '2023-11-14T00:00:00.000Z' });
  assert.deepEqual(snapshot.categories[0], {
    remoteId: 'user/-/label/Tech', id: 'user/-/label/Tech', name: 'Tech', label: 'Tech'
  });
  assert.equal(snapshot.subscriptions[0].remoteId, 'feed/9');
  assert.equal(snapshot.subscriptions[0].categoryIds[0], 'user/-/label/Tech');
  assert.equal(snapshot.subscriptions[0].iconUrl, 'https://rss.example.test/f.php?hash=server-icon');
  assert.deepEqual(snapshot.items[0], {
    remoteId: '42',
    subscriptionId: 'feed/9',
    title: 'Hello',
    url: 'https://example.test/post',
    author: 'Alice',
    publishedAt: 1700000000,
    updatedAt: 1700000000,
    contentHtml: '<p>Full text</p>',
    summaryHtml: '<p>Summary</p>',
    read: true,
    starred: true,
    categories: [ITEM_TAGS.READ, ITEM_TAGS.STARRED, 'user/-/label/Tech'],
    enclosures: [{ url: 'https://cdn.example/audio.mp3', type: 'audio/mpeg', length: 123 }],
    origin: { streamId: 'feed/9', title: 'Example' }
  });
  assert.deepEqual(snapshot.stateSets, { all: ['42'], unread: [], starred: ['42'], complete: true });
  assert.equal(snapshot.pendingContentCount, 0);
});

test('pull returns authoritative states and detects old unread and star reversals without refetching known content', async () => {
  const contentRequests = [];
  const client = authorizedClient(async (url, options) => {
    if (url.includes('/subscription/list')) return response({ subscriptions: [] });
    if (url.includes('/tag/list')) return response({ tags: [] });
    if (url.includes('/stream/items/ids')) {
      const query = new URL(url).searchParams;
      if (query.get('s') === STREAMS.STARRED) return response({ itemRefs: [{ id: '2' }, { id: '1' }] });
      if (query.get('xt') === ITEM_TAGS.READ) return response({ itemRefs: [{ id: '1' }, { id: '2' }] });
      return response({ itemRefs: [{ id: '1' }, { id: '2' }, { id: '3' }] });
    }
    if (url.includes('/stream/items/contents')) {
      const ids = new URLSearchParams(options.body).getAll('i');
      contentRequests.push(ids);
      return response({ items: ids.map((id) => ({ id, title: `Item ${id}` })) });
    }
    return response({}, 404);
  });

  const snapshot = await client.pull({
    knownItems: [
      { remoteId: '1', read: true, starred: false },
      { remoteId: '2', read: false, starred: true },
      { remoteId: '4', read: true, starred: false }
    ]
  });

  assert.deepEqual(snapshot.stateSets, {
    all: ['1', '2', '3'],
    unread: ['1', '2'],
    starred: ['2', '1'],
    complete: true
  });
  assert.deepEqual(snapshot.stateChanges, [
    { remoteId: '1', present: true, read: false, starred: true },
    { remoteId: '4', present: false, read: true, starred: false }
  ]);
  assert.deepEqual(contentRequests, [['3']]);
  assert.deepEqual(snapshot.items.map((item) => item.remoteId), ['3']);
  assert.equal(snapshot.hasMore, false);
});

test('pull completes state discovery beyond ten thousand IDs while bounding content hydration', async () => {
  const allIds = Array.from({ length: 10001 }, (_, index) => String(10001 - index));
  let contentCalls = 0;
  const client = authorizedClient(async (url, options) => {
    if (url.includes('/subscription/list')) return response({ subscriptions: [] });
    if (url.includes('/tag/list')) return response({ tags: [] });
    if (url.includes('/stream/items/ids')) {
      const query = new URL(url).searchParams;
      if (query.get('s') === STREAMS.STARRED || query.get('xt') === ITEM_TAGS.READ) {
        return response({ itemRefs: [] });
      }
      const offset = Number(query.get('c') || 0);
      const page = allIds.slice(offset, offset + 1000);
      const next = offset + page.length < allIds.length ? String(offset + page.length) : '';
      return response({ itemRefs: page.map((id) => ({ id })), continuation: next });
    }
    if (url.includes('/stream/items/contents')) {
      contentCalls += 1;
      const ids = new URLSearchParams(options.body).getAll('i');
      return response({ items: ids.map((id) => ({ id })) });
    }
    return response({}, 404);
  });

  const hydratedSnapshot = await client.pull({ maxItems: 2 });
  assert.equal(hydratedSnapshot.stateSets.all.length, 10001);
  assert.equal(hydratedSnapshot.stateSets.complete, true);
  assert.equal(hydratedSnapshot.items.length, 2);
  assert.equal(hydratedSnapshot.pendingContentCount, 9999);
  assert.equal(hydratedSnapshot.hasMore, true);
  assert.equal(contentCalls, 1);

  contentCalls = 0;
  const snapshot = await client.pull({
    maxItems: 2,
    knownItems: allIds.map((remoteId) => ({ remoteId, read: false, starred: false }))
  });
  assert.equal(snapshot.stateSets.all.length, 10001);
  assert.equal(snapshot.stateSets.complete, true);
  assert.equal(snapshot.items.length, 0);
  assert.equal(snapshot.pendingContentCount, 0);
  assert.equal(snapshot.hasMore, false);
  assert.equal(snapshot.stateChanges.length, 10001);
  assert.deepEqual(snapshot.stateChanges[0], { remoteId: '10001', present: true, read: true, starred: false });
  assert.deepEqual(snapshot.stateChanges.at(-1), { remoteId: '1', present: true, read: true, starred: false });
  assert.equal(contentCalls, 0);
});

test('adapter mutation contract is idempotent for add/remove and routes entry changes', async () => {
  const calls = [];
  const client = authorizedClient(async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/subscription/list')) return response({ subscriptions: [
      { id: 'feed/1', url: 'https://existing.example/rss' }
    ] });
    if (url.includes('/token?')) return response('write-token');
    return response('OK');
  });
  assert.equal((await client.applyMutation({
    type: 'subscription.add', idempotencyKey: 'add:1', payload: { url: 'https://existing.example/rss' }
  })).alreadyApplied, true);
  assert.equal((await client.applyMutation({
    type: 'subscription.remove', idempotencyKey: 'remove:missing', payload: { remoteId: 'feed/404' }
  })).alreadyApplied, true);
  await client.applyMutation({ type: 'entry.read', payload: { remoteId: '42', read: false } });
  await client.applyMutation({ type: 'entry.star', payload: { remoteId: '42', starred: true } });
  const editForms = calls.filter((call) => call.url.includes('/edit-tag')).map((call) => new URLSearchParams(call.options.body));
  assert.equal(editForms[0].get('r'), ITEM_TAGS.READ);
  assert.equal(editForms[1].get('a'), ITEM_TAGS.STARRED);
  await assert.rejects(
    client.applyMutation({ type: 'unsupported', payload: {} }),
    (error) => error.code === 'FRESHRSS_MUTATION_INVALID'
  );
});

test('entry state batches send all ids in one edit, retry expired sessions and reject mixed operations', async () => {
  const calls = [];
  let tokens = 0;
  const client = authorizedClient(async (url, options) => {
    if (url.includes('/accounts/ClientLogin')) return response('SID=updated\nAuth=new-session');
    if (url.includes('/api/0/token')) return response('T' + ++tokens);
    if (!url.includes('/edit-tag')) return response({}, 404);
    calls.push(new URLSearchParams(options.body));
    return calls.length === 1 ? response('Expired', 401) : response('OK');
  }, { credentialProvider: async () => ({ username: 'alice', password: 'secret' }) });
  const rows = (type, state) => ['one', 'two', 'three'].map((remoteId) => ({ type, payload: { remoteId, ...state } }));
  await client.applyEntryStateBatch(rows('entry.read', { read: true }));
  await client.applyEntryStateBatch(rows('entry.read', { read: false }));
  await client.applyEntryStateBatch(rows('entry.star', { starred: true }));
  await client.applyEntryStateBatch(rows('entry.star', { starred: false }));
  assert.equal(calls.length, 5);
  assert.equal(calls[0].get('T'), 'T1');
  assert.equal(calls[1].get('T'), 'T2');
  for (const form of calls) assert.deepEqual(form.getAll('i'), ['one', 'two', 'three']);
  assert.equal(calls[1].get('a'), ITEM_TAGS.READ);
  assert.equal(calls[2].get('r'), ITEM_TAGS.READ);
  assert.equal(calls[3].get('a'), ITEM_TAGS.STARRED);
  assert.equal(calls[4].get('r'), ITEM_TAGS.STARRED);
  const mixed = rows('entry.read', { read: true });
  mixed[1].payload.read = false;
  await assert.rejects(client.applyEntryStateBatch(mixed), { code: 'FRESHRSS_MUTATION_INVALID' });
  await assert.rejects(client.applyEntryStateBatch([]), { code: 'FRESHRSS_MUTATION_INVALID' });
  assert.equal(calls.length, 5);
});
