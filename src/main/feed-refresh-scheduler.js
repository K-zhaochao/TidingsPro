const crypto = require('crypto');

const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;
const AUTOMATIC_REFRESH_BATCH_SIZE = 24;
const DEFAULT_REFRESH_INTERVAL_MINUTES = 30;
const MIN_REFRESH_INTERVAL_MINUTES = 5;
const MAX_REFRESH_INTERVAL_MINUTES = 365 * 24 * 60;

function normalizeRefreshIntervalMinutes(value) {
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return DEFAULT_REFRESH_INTERVAL_MINUTES;
  return Math.max(
    MIN_REFRESH_INTERVAL_MINUTES,
    Math.min(MAX_REFRESH_INTERVAL_MINUTES, Math.round(minutes))
  );
}

function stableHash(input) {
  return crypto.createHash('sha1').update(String(input || '')).digest('hex').slice(0, 16);
}

function safeIsoTime(value) {
  const time = Date.parse(String(value || ''));
  return Number.isFinite(time) ? new Date(time).toISOString() : '';
}

function safeTimeMs(value) {
  const time = Date.parse(String(value || ''));
  return Number.isFinite(time) ? time : 0;
}

function sanitizeHeaderValue(value = '') {
  const source = String(value || '');
  if (/[\r\n]/.test(source)) return '';
  const clean = source.trim();
  return clean && clean.length <= 1024 ? clean : '';
}

function stableRefreshJitterMs(feedId, intervalMs) {
  const boundedIntervalMs = Math.max(1, Math.round(Number(intervalMs) || 0));
  const hash = stableHash(`refresh-jitter:${String(feedId || '')}`);
  const jitterSeed = Number.parseInt(hash.slice(0, 12), 16);
  if (!Number.isFinite(jitterSeed)) return 0;
  return jitterSeed % boundedIntervalMs;
}

function refreshIdentity(item = {}) {
  return item.id || item.xmlUrl || item.accountId || '';
}

function latestScheduledRefreshAt(item = {}, { nowMs = Date.now(), intervalMs = 0 } = {}) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const baseIntervalMs = Math.max(60_000, Math.round(Number(intervalMs) || 0));
  const phaseMs = stableRefreshJitterMs(refreshIdentity(item), baseIntervalMs);
  const slotMs = Math.floor((now - phaseMs) / baseIntervalMs) * baseIntervalMs + phaseMs;
  return new Date(slotMs).toISOString();
}

function isScheduledRefreshDue(item = {}, { nowMs = Date.now(), intervalMs = 0, lastRefreshAt } = {}) {
  const completedAtMs = safeTimeMs(
    lastRefreshAt === undefined
      ? (item.lastSyncAt || item.lastFetchedAt || '')
      : lastRefreshAt
  );
  if (!completedAtMs) return true;
  return completedAtMs < safeTimeMs(latestScheduledRefreshAt(item, { nowMs, intervalMs }));
}

function accountNextRefreshAt(account = {}, { nowMs, intervalMs = 0 } = {}) {
  const failureCount = Math.max(0, Math.floor(Number(account.syncFailureCount) || 0));
  if (failureCount) {
    const lastAttemptMs = safeTimeMs(account.lastAttemptAt)
      || (Number.isFinite(Number(nowMs)) ? Number(nowMs) : 0);
    if (!lastAttemptMs) return '';
    return nextRefreshBackoffAt({ refreshFailureCount: failureCount }, {
      nowMs: lastAttemptMs,
      intervalMs
    });
  }
  const lastSyncMs = safeTimeMs(account.lastSyncAt);
  if (!lastSyncMs) return '';
  return nextScheduledRefreshAt(account, { nowMs: lastSyncMs, intervalMs });
}

function isAccountRefreshDue(account = {}, { nowMs = Date.now(), intervalMs = 0, manual = false } = {}) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const serverRetryAtMs = safeTimeMs(account.serverRetryAt);
  if (serverRetryAtMs && serverRetryAtMs > now) return false;
  if (manual) return true;
  const nextRefreshAtMs = safeTimeMs(account.nextSyncAt)
    || safeTimeMs(accountNextRefreshAt(account, { nowMs: now, intervalMs }));
  return !nextRefreshAtMs || nextRefreshAtMs <= now;
}

function conditionalFeedHeaders(feed = {}) {
  const etag = sanitizeHeaderValue(feed.httpEtag || '');
  const lastModified = sanitizeHeaderValue(feed.httpLastModified || '');
  const headers = {};
  if (etag) headers['if-none-match'] = etag;
  if (Number.isFinite(Date.parse(lastModified))) headers['if-modified-since'] = lastModified;
  return headers;
}

function feedValidatorPatch(feed = {}, response = {}) {
  const etag = sanitizeHeaderValue(response.etag || '');
  const lastModified = sanitizeHeaderValue(response.lastModified || '');
  const notModified = Number(response.status) === 304 || response.notModified === true;
  return {
    httpEtag: notModified && !etag ? sanitizeHeaderValue(feed.httpEtag || '') : etag,
    httpLastModified: notModified && !lastModified
      ? sanitizeHeaderValue(feed.httpLastModified || '')
      : lastModified
  };
}

function parseRetryAfterMs(value, nowMs = Date.now()) {
  const source = sanitizeHeaderValue(value);
  if (!source) return 0;
  if (/^\d+(?:\.\d+)?$/.test(source)) {
    const delayMs = Math.round(Number(source) * 1000);
    return Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
  }
  const retryAt = Date.parse(source);
  if (!Number.isFinite(retryAt)) return 0;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return Math.max(0, retryAt - now);
}

function nextRefreshBackoffAt(feed = {}, { nowMs = Date.now(), intervalMs = 0 } = {}) {
  const baseIntervalMs = Math.max(60_000, Math.round(Number(intervalMs) || 0));
  const failureCount = Math.max(1, Math.floor(Number(feed.refreshFailureCount) || 0));
  const exponentialMs = Math.min(MAX_BACKOFF_MS, baseIntervalMs * (2 ** (failureCount - 1)));
  return new Date(Number(nowMs || Date.now()) + exponentialMs).toISOString();
}

function nextServerRetryAt({ nowMs = Date.now(), retryAfterMs = 0 } = {}) {
  const delayMs = Number(retryAfterMs);
  if (!Number.isFinite(delayMs) || delayMs <= 0) return '';
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return new Date(now + delayMs).toISOString();
}

function nextScheduledRefreshAt(feed = {}, { nowMs = Date.now(), intervalMs = 0 } = {}) {
  const baseIntervalMs = Math.max(60_000, Math.round(Number(intervalMs) || 0));
  const latestSlotMs = safeTimeMs(latestScheduledRefreshAt(feed, { nowMs, intervalMs: baseIntervalMs }));
  return new Date(latestSlotMs + baseIntervalMs).toISOString();
}

function selectDueFeeds(feeds = [], { nowMs = Date.now(), manual = false, visibleFeedIds = [] } = {}) {
  const now = Number(nowMs || Date.now());
  const visible = new Set((Array.isArray(visibleFeedIds) ? visibleFeedIds : []).map((id) => String(id || '')));
  const eligible = (Array.isArray(feeds) ? feeds : []).filter((feed) => {
    const serverRetryAtMs = safeTimeMs(feed.serverRetryAt);
    if (serverRetryAtMs && serverRetryAtMs > now) return false;
    if (manual) return true;
    if (['FEED_LOGIN_REQUIRED', 'FEED_ACCESS_EXPIRED', 'FEED_ACCESS_REVOKED', 'HTTP_401'].includes(feed.errorCode)) return false;
    const dueAtMs = Math.max(safeTimeMs(feed.nextRefreshAt), safeTimeMs(feed.refreshRetryAt));
    return !dueAtMs || dueAtMs <= now;
  });
  return eligible.sort((left, right) => {
    const visibleDelta = Number(visible.has(right.id)) - Number(visible.has(left.id));
    if (visibleDelta) return visibleDelta;
    return Math.max(safeTimeMs(left.nextRefreshAt), safeTimeMs(left.refreshRetryAt))
      - Math.max(safeTimeMs(right.nextRefreshAt), safeTimeMs(right.refreshRetryAt));
  });
}

function createAutomaticRefreshPump(options = {}) {
  if (typeof options.runBatch !== 'function') throw new TypeError('runBatch must be a function');
  const batchSize = Math.max(1, Math.floor(Number(options.batchSize) || AUTOMATIC_REFRESH_BATCH_SIZE));
  const yieldToEventLoop = options.yieldToEventLoop
    || (() => new Promise((resolve) => setImmediate(resolve)));
  let inFlight = null;
  let stopped = false;
  let queuedWake = null;

  const run = (runOptions = {}) => {
    if (stopped) return Promise.resolve([]);
    if (inFlight) return inFlight;
    const task = (async () => {
      if (typeof options.shouldStart === 'function' && !(await options.shouldStart(runOptions))) return [];
      const excludedFeedIds = new Set(
        (Array.isArray(runOptions.excludeFeedIds) ? runOptions.excludeFeedIds : [])
          .map((feedId) => String(feedId || '').trim())
          .filter(Boolean)
      );
      const excludedAccountIds = new Set(
        (Array.isArray(runOptions.excludeAccountIds) ? runOptions.excludeAccountIds : [])
          .map((accountId) => String(accountId || '').trim())
          .filter(Boolean)
      );
      const seenResults = new Set();
      const results = [];
      const context = typeof options.onStart === 'function'
        ? await options.onStart(runOptions)
        : undefined;
      try {
        while (!stopped) {
          const batch = await options.runBatch({
            ...runOptions,
            context,
            excludeFeedIds: [...excludedFeedIds],
            excludeAccountIds: [...excludedAccountIds],
            automaticBatchSize: batchSize
          });
          if (!Array.isArray(batch) || !batch.length) break;
          let newFeedCount = 0;
          for (const result of batch) {
            const feedId = String(result?.sourceFeedId || result?.feedId || '').trim();
            const accountId = String(result?.accountId || '').trim();
            const resultKey = feedId ? 'feed:' + feedId : (accountId ? 'account:' + accountId : '');
            if (resultKey && seenResults.has(resultKey)) continue;
            if (resultKey) seenResults.add(resultKey);
            results.push(result);
            if (feedId && !excludedFeedIds.has(feedId)) {
              excludedFeedIds.add(feedId);
              newFeedCount += 1;
            }
            if (accountId) excludedAccountIds.add(accountId);
          }
          if (newFeedCount < batchSize) break;
          await yieldToEventLoop();
        }
        return results;
      } finally {
        if (typeof options.onFinish === 'function') {
          await options.onFinish({ ...runOptions, context, results });
        }
      }
    })();
    const tracked = task.finally(() => {
      if (inFlight === tracked) inFlight = null;
    });
    inFlight = tracked;
    return tracked;
  };

  const wake = (runOptions = {}) => {
    if (stopped) return Promise.resolve([]);
    if (!inFlight) return run(runOptions);
    queuedWake = runOptions;
    const current = inFlight;
    const runQueued = () => {
      if (stopped) return [];
      if (inFlight && inFlight !== current) return inFlight;
      const next = queuedWake;
      queuedWake = null;
      return next ? run(next) : [];
    };
    return current.then(runQueued, runQueued);
  };

  return {
    run,
    wake,
    stop() {
      stopped = true;
      queuedWake = null;
    },
    get inFlight() { return inFlight; }
  };
}

module.exports = {
  MAX_BACKOFF_MS,
  AUTOMATIC_REFRESH_BATCH_SIZE,
  DEFAULT_REFRESH_INTERVAL_MINUTES,
  MIN_REFRESH_INTERVAL_MINUTES,
  MAX_REFRESH_INTERVAL_MINUTES,
  normalizeRefreshIntervalMinutes,
  stableRefreshJitterMs,
  latestScheduledRefreshAt,
  isScheduledRefreshDue,
  accountNextRefreshAt,
  isAccountRefreshDue,
  selectDueFeeds,
  createAutomaticRefreshPump,
  conditionalFeedHeaders,
  feedValidatorPatch,
  parseRetryAfterMs,
  nextRefreshBackoffAt,
  nextServerRetryAt,
  nextScheduledRefreshAt,
  sanitizeHeaderValue,
  safeIsoTime,
  safeTimeMs
};
