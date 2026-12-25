const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchText } = require('../../src/main/feed-service');

function scheduler() {
  return require('../../src/main/feed-refresh-scheduler');
}

test('normalizes refresh intervals to one finite persisted scheduling contract', () => {
  const {
    normalizeRefreshIntervalMinutes,
    DEFAULT_REFRESH_INTERVAL_MINUTES,
    MIN_REFRESH_INTERVAL_MINUTES,
    MAX_REFRESH_INTERVAL_MINUTES
  } = scheduler();

  assert.equal(normalizeRefreshIntervalMinutes(undefined), DEFAULT_REFRESH_INTERVAL_MINUTES);
  assert.equal(normalizeRefreshIntervalMinutes('not-a-number'), DEFAULT_REFRESH_INTERVAL_MINUTES);
  assert.equal(normalizeRefreshIntervalMinutes(Infinity), DEFAULT_REFRESH_INTERVAL_MINUTES);
  assert.equal(normalizeRefreshIntervalMinutes(0), MIN_REFRESH_INTERVAL_MINUTES);
  assert.equal(normalizeRefreshIntervalMinutes(-7), MIN_REFRESH_INTERVAL_MINUTES);
  assert.equal(normalizeRefreshIntervalMinutes(1), MIN_REFRESH_INTERVAL_MINUTES);
  assert.equal(normalizeRefreshIntervalMinutes(15.4), 15);
  assert.equal(normalizeRefreshIntervalMinutes(Number.MAX_SAFE_INTEGER), MAX_REFRESH_INTERVAL_MINUTES);
});

test('assigns a stable bounded refresh phase per feed', () => {
  const { stableRefreshJitterMs } = scheduler();
  const intervalMs = 30 * 60 * 1000;
  const first = stableRefreshJitterMs('feed-a', intervalMs);
  assert.equal(first, stableRefreshJitterMs('feed-a', intervalMs));
  assert.ok(first >= 0 && first < intervalMs);
  assert.ok(stableRefreshJitterMs('feed-b', intervalMs) >= 0);
  assert.notEqual(first, stableRefreshJitterMs('feed-b', intervalMs));
});

test('keeps scheduled refreshes on a stable phase without stretching the interval', () => {
  const { nextScheduledRefreshAt } = scheduler();
  const intervalMs = 30 * 60 * 1000;
  const nowMs = Date.parse('2026-08-24T10:07:12.000Z');
  const first = Date.parse(nextScheduledRefreshAt({ id: 'feed-a' }, { nowMs, intervalMs }));
  const second = Date.parse(nextScheduledRefreshAt({ id: 'feed-a' }, { nowMs: first + 1234, intervalMs }));

  assert.ok(first > nowMs);
  assert.ok(first - nowMs <= intervalMs);
  assert.equal(second - first, intervalMs);
});

test('checks account cadence against the latest stable phase slot', () => {
  const { accountNextRefreshAt, isAccountRefreshDue, isScheduledRefreshDue, nextScheduledRefreshAt } = scheduler();
  const account = { id: 'account-a' };
  const intervalMs = 30 * 60 * 1000;
  const nowMs = Date.parse('2026-08-24T10:07:12.000Z');
  const currentSlotMs = Date.parse(nextScheduledRefreshAt(account, { nowMs, intervalMs })) - intervalMs;

  assert.equal(isScheduledRefreshDue(account, { nowMs, intervalMs }), true);
  assert.equal(isScheduledRefreshDue(account, {
    nowMs,
    intervalMs,
    lastRefreshAt: new Date(currentSlotMs - 1).toISOString()
  }), true);
  assert.equal(isScheduledRefreshDue(account, {
    nowMs,
    intervalMs,
    lastRefreshAt: new Date(currentSlotMs).toISOString()
  }), false);

  assert.equal(accountNextRefreshAt(account, { intervalMs }), '');
  const syncedAccount = { ...account, lastSyncAt: new Date(currentSlotMs).toISOString() };
  const nextAccountRefreshMs = Date.parse(accountNextRefreshAt(syncedAccount, { intervalMs }));
  assert.ok(nextAccountRefreshMs > currentSlotMs);
  assert.ok(nextAccountRefreshMs - currentSlotMs <= intervalMs);
  assert.equal(isAccountRefreshDue(syncedAccount, { nowMs: nextAccountRefreshMs - 1, intervalMs }), false);
  assert.equal(isAccountRefreshDue(syncedAccount, { nowMs: nextAccountRefreshMs, intervalMs }), true);

  const deferredAccount = { ...syncedAccount, nextSyncAt: new Date(nextAccountRefreshMs + intervalMs).toISOString() };
  assert.equal(isAccountRefreshDue(deferredAccount, { nowMs: nextAccountRefreshMs, intervalMs }), false);
  assert.equal(isAccountRefreshDue(deferredAccount, { nowMs: nextAccountRefreshMs, intervalMs, manual: true }), true);
  const rateLimitedAccount = { ...deferredAccount, serverRetryAt: new Date(nextAccountRefreshMs + 2 * intervalMs).toISOString() };
  assert.equal(isAccountRefreshDue(rateLimitedAccount, { nowMs: nextAccountRefreshMs, intervalMs, manual: true }), false);
});

test('derives failed account retries from the last attempt and exponential failure count', () => {
  const { accountNextRefreshAt } = scheduler();
  const intervalMs = 30 * 60 * 1000;
  const lastAttemptMs = Date.parse('2026-08-24T10:07:12.000Z');

  assert.equal(accountNextRefreshAt({
    id: 'account-a',
    lastAttemptAt: new Date(lastAttemptMs).toISOString(),
    syncFailureCount: 1
  }, { nowMs: lastAttemptMs, intervalMs }), new Date(lastAttemptMs + intervalMs).toISOString());
  assert.equal(accountNextRefreshAt({
    id: 'account-a',
    lastAttemptAt: new Date(lastAttemptMs).toISOString(),
    syncFailureCount: 2
  }, { nowMs: lastAttemptMs, intervalMs }), new Date(lastAttemptMs + 2 * intervalMs).toISOString());
});

test('selects only due feeds for automatic refresh and prioritizes the visible scope', () => {
  const { selectDueFeeds } = scheduler();
  const nowMs = Date.parse('2026-08-24T10:00:00.000Z');
  const feeds = [
    { id: 'later', nextRefreshAt: '2026-08-24T10:05:00.000Z' },
    { id: 'due-background', nextRefreshAt: '2026-08-24T09:59:00.000Z' },
    { id: 'due-visible', nextRefreshAt: '2026-08-24T09:58:00.000Z' },
    { id: 'backing-off', nextRefreshAt: '2026-08-24T10:10:00.000Z' },
    { id: 'rate-limited', nextRefreshAt: '2026-08-24T09:00:00.000Z', serverRetryAt: '2026-08-24T10:10:00.000Z' },
    { id: 'legacy-backoff', nextRefreshAt: '2026-08-24T09:00:00.000Z', refreshRetryAt: '2026-08-24T10:10:00.000Z' }
  ];
  assert.deepEqual(
    selectDueFeeds(feeds, { nowMs, visibleFeedIds: ['due-visible'] }).map((feed) => feed.id),
    ['due-visible', 'due-background']
  );
});

test('automatic refresh pump drains 718 feeds in bounded rounds and coalesces reentry', async () => {
  const { createAutomaticRefreshPump } = scheduler();
  const feedIds = Array.from({ length: 718 }, (_, index) => `feed-${index}`);
  const batches = [];
  let active = 0;
  let maxActive = 0;
  let releaseFirstBatch;
  const firstBatchGate = new Promise((resolve) => { releaseFirstBatch = resolve; });
  const pump = createAutomaticRefreshPump({
    batchSize: 24,
    runBatch: async ({ excludeFeedIds }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const excluded = new Set(excludeFeedIds);
      const batch = feedIds.filter((feedId) => !excluded.has(feedId)).slice(0, 24);
      batches.push(batch);
      if (batches.length === 1) await firstBatchGate;
      active -= 1;
      return batch.map((feedId) => ({ ok: true, feedId }));
    },
    yieldToEventLoop: async () => {}
  });

  const first = pump.run({ source: 'scheduled' });
  await Promise.resolve();
  const overlapping = pump.run({ source: 'scheduled' });
  assert.equal(overlapping, first);
  releaseFirstBatch();
  const results = await first;

  assert.equal(results.length, 718);
  assert.equal(batches.length, 30);
  assert.equal(Math.max(...batches.map((batch) => batch.length)), 24);
  assert.equal(new Set(results.map((result) => result.feedId)).size, 718);
  assert.equal(maxActive, 1);
});

test('automatic refresh pump stays silent when no work is due', async () => {
  const { createAutomaticRefreshPump } = scheduler();
  const calls = [];
  const pump = createAutomaticRefreshPump({
    shouldStart: async () => false,
    onStart: async () => calls.push('start'),
    runBatch: async () => { calls.push('batch'); return []; },
    onFinish: async () => calls.push('finish')
  });

  assert.deepEqual(await pump.run({ source: 'scheduled' }), []);
  assert.deepEqual(calls, []);
});

test('automatic refresh pump stops when a full batch makes no new progress', async () => {
  const { createAutomaticRefreshPump } = scheduler();
  const repeatedBatch = Array.from({ length: 24 }, (_, index) => ({ ok: true, feedId: `feed-${index}` }));
  let calls = 0;
  const pump = createAutomaticRefreshPump({
    batchSize: 24,
    runBatch: async () => {
      calls += 1;
      return repeatedBatch;
    },
    yieldToEventLoop: async () => {}
  });

  const results = await pump.run({ source: 'scheduled' });

  assert.equal(calls, 2);
  assert.equal(results.length, 24);
});

test('automatic refresh pump attempts each remote account only once across local-feed rounds', async () => {
  const { createAutomaticRefreshPump } = scheduler();
  const feedIds = Array.from({ length: 25 }, (_, index) => 'feed-' + index);
  let accountAttempts = 0;
  const pump = createAutomaticRefreshPump({
    batchSize: 24,
    runBatch: async ({ excludeFeedIds, excludeAccountIds }) => {
      const excludedFeeds = new Set(excludeFeedIds);
      const excludedAccounts = new Set(excludeAccountIds);
      const batch = feedIds
        .filter((feedId) => !excludedFeeds.has(feedId))
        .slice(0, 24)
        .map((feedId) => ({ ok: true, feedId }));
      if (!excludedAccounts.has('account-1')) {
        accountAttempts += 1;
        batch.push({ ok: false, remote: true, accountId: 'account-1' });
      }
      return batch;
    },
    yieldToEventLoop: async () => {}
  });

  const results = await pump.run({ source: 'scheduled' });

  assert.equal(accountAttempts, 1);
  assert.equal(results.filter((result) => result.accountId === 'account-1').length, 1);
  assert.equal(results.filter((result) => result.feedId).length, 25);
});

test('automatic refresh pump exposes one lifecycle around all bounded rounds', async () => {
  const { createAutomaticRefreshPump } = scheduler();
  const calls = [];
  let batches = 0;
  const pump = createAutomaticRefreshPump({
    batchSize: 2,
    onStart: ({ source }) => {
      calls.push('start:' + source);
      return 'operation-1';
    },
    runBatch: async ({ context }) => {
      calls.push('batch:' + context);
      batches += 1;
      return batches === 1
        ? [{ ok: true, feedId: 'feed-1' }, { ok: true, feedId: 'feed-2' }]
        : [{ ok: true, feedId: 'feed-3' }];
    },
    onFinish: ({ context }) => calls.push('finish:' + context),
    yieldToEventLoop: async () => {}
  });

  await pump.run({ source: 'scheduled' });

  assert.deepEqual(calls, [
    'start:scheduled',
    'batch:operation-1',
    'batch:operation-1',
    'finish:operation-1'
  ]);
});

test('automatic refresh pump keeps one trailing wake without overlapping the active run', async () => {
  const { createAutomaticRefreshPump } = scheduler();
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const sources = [];
  const pump = createAutomaticRefreshPump({
    runBatch: async ({ source }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      calls += 1;
      sources.push(source);
      if (calls === 1) await firstGate;
      active -= 1;
      return [];
    }
  });

  const first = pump.run({ source: 'startup' });
  await new Promise((resolve) => setImmediate(resolve));
  const wakeOne = pump.wake({ source: 'scheduled-old' });
  const wakeTwo = pump.wake({ source: 'scheduled-latest' });
  releaseFirst();
  await Promise.all([first, wakeOne, wakeTwo]);

  assert.equal(maxActive, 1);
  assert.equal(calls, 2);
  assert.deepEqual(sources, ['startup', 'scheduled-latest']);
});

test('manual full refresh ignores client backoff but respects an active server Retry-After window', () => {
  const { selectDueFeeds } = scheduler();
  const nowMs = Date.parse('2026-08-24T10:00:00.000Z');
  const feeds = [
    { id: 'not-due', nextRefreshAt: '2026-08-24T11:00:00.000Z' },
    { id: 'available', nextRefreshAt: '2026-08-24T09:00:00.000Z' },
    { id: 'client-backoff', nextRefreshAt: '2026-08-24T10:10:00.000Z' },
    { id: 'legacy-client-backoff', refreshRetryAt: '2026-08-24T10:10:00.000Z' },
    { id: 'rate-limited', serverRetryAt: '2026-08-24T10:10:00.000Z' }
  ];
  assert.deepEqual(
    selectDueFeeds(feeds, { nowMs, manual: true }).map((feed) => feed.id).sort(),
    ['available', 'client-backoff', 'legacy-client-backoff', 'not-due']
  );
});

test('builds CRLF-safe conditional request headers from persisted validators', () => {
  const { conditionalFeedHeaders } = scheduler();
  assert.deepEqual(conditionalFeedHeaders({
    httpEtag: '"revision-7"',
    httpLastModified: 'Sun, 23 Aug 2026 08:00:00 GMT'
  }), {
    'if-none-match': '"revision-7"',
    'if-modified-since': 'Sun, 23 Aug 2026 08:00:00 GMT'
  });
  assert.deepEqual(conditionalFeedHeaders({
    httpEtag: '"unsafe"\r\nx-injected: yes',
    httpLastModified: 'invalid date'
  }), {});
});

test('parses both Retry-After forms and caps exponential failure backoff', () => {
  const { parseRetryAfterMs, nextRefreshBackoffAt, nextServerRetryAt } = scheduler();
  const nowMs = Date.parse('2026-08-24T10:00:00.000Z');
  assert.equal(parseRetryAfterMs('120', nowMs), 120_000);
  assert.equal(parseRetryAfterMs('Mon, 24 Aug 2026 10:03:00 GMT', nowMs), 180_000);
  assert.equal(parseRetryAfterMs(String(72 * 60 * 60), nowMs), 72 * 60 * 60 * 1000);
  assert.equal(parseRetryAfterMs('Thu, 27 Aug 2026 10:00:00 GMT', nowMs), 72 * 60 * 60 * 1000);
  assert.equal(parseRetryAfterMs('invalid', nowMs), 0);
  const first = Date.parse(nextRefreshBackoffAt({ refreshFailureCount: 1 }, { nowMs, intervalMs: 60_000 }));
  const second = Date.parse(nextRefreshBackoffAt({ refreshFailureCount: 2 }, { nowMs, intervalMs: 60_000 }));
  const capped = Date.parse(nextRefreshBackoffAt({ refreshFailureCount: 99 }, { nowMs, intervalMs: 60_000 }));
  assert.equal(first, nowMs + 60_000);
  assert.equal(second, nowMs + 120_000);
  assert.ok(capped <= nowMs + 24 * 60 * 60 * 1000);
  assert.equal(
    Date.parse(nextServerRetryAt({ nowMs, retryAfterMs: 72 * 60 * 60 * 1000 })),
    nowMs + 72 * 60 * 60 * 1000
  );
  assert.equal(nextServerRetryAt({ nowMs, retryAfterMs: 0 }), '');
});

test('clears validators omitted by a fresh response but retains them on 304', () => {
  const { feedValidatorPatch } = scheduler();
  const feed = {
    httpEtag: '"revision-7"',
    httpLastModified: 'Sun, 23 Aug 2026 08:00:00 GMT'
  };

  assert.deepEqual(feedValidatorPatch(feed, { status: 200, etag: '', lastModified: '' }), {
    httpEtag: '',
    httpLastModified: ''
  });
  assert.deepEqual(feedValidatorPatch(feed, { status: 304, etag: '', lastModified: '' }), feed);
  assert.deepEqual(feedValidatorPatch(feed, {
    status: 304,
    etag: '"revision-8"',
    lastModified: ''
  }), {
    httpEtag: '"revision-8"',
    httpLastModified: 'Sun, 23 Aug 2026 08:00:00 GMT'
  });
});

test('treats HTTP 304 as a successful no-body result instead of a feed failure', async () => {
  const calls = [];
  const result = await fetchText('https://example.com/feed.xml', {
    headers: { 'if-none-match': '"revision-7"' },
    fetchImpl: async (_url, options) => {
      calls.push(options);
      return {
        ok: false,
        status: 304,
        url: 'https://example.com/feed.xml',
        headers: {
          get(name) {
            return ({ etag: '"revision-7"', 'last-modified': 'Sun, 23 Aug 2026 08:00:00 GMT' })[String(name).toLowerCase()] || '';
          }
        },
        body: null
      };
    }
  });
  assert.equal(calls[0].headers['if-none-match'], '"revision-7"');
  assert.deepEqual(result, {
    url: 'https://example.com/feed.xml',
    status: 304,
    notModified: true,
    contentType: '',
    charset: '',
    text: '',
    etag: '"revision-7"',
    lastModified: 'Sun, 23 Aug 2026 08:00:00 GMT',
    network: result.network
  });
});
