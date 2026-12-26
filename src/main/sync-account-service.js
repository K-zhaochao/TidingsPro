const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { stableId, MAX_SYNC_MUTATIONS } = require('./store');
const { sanitizeUrl } = require('./config-package');
const {
  accountNextRefreshAt,
  isAccountRefreshDue,
  nextRefreshBackoffAt,
  nextServerRetryAt,
  safeTimeMs,
  normalizeRefreshIntervalMinutes
} = require('./feed-refresh-scheduler');

const PROVIDER_FRESHRSS = 'freshrss';
const DEFAULT_RETRY_MS = 30 * 1000;
const MAX_RETRY_MS = 6 * 60 * 60 * 1000;
const MAX_ACCOUNT_SYNC_CONCURRENCY = 4;
const DEFAULT_IMPORT_RECONCILE_ATTEMPTS = 6;
const DEFAULT_IMPORT_RECONCILE_DELAY_MS = 1000;
const SNAPSHOT_YIELD_INTERVAL = 250;

const ERROR_CODES = new Set([
  'SYNC_ACCOUNT_NOT_FOUND',
  'SYNC_ACCOUNT_DISABLED',
  'SYNC_ACCOUNT_BUSY',
  'SYNC_ACCOUNT_DUPLICATE',
  'SYNC_ACCOUNT_INVALID',
  'SYNC_PROVIDER_UNSUPPORTED',
  'SYNC_AUTH_FAILED',
  'SYNC_RATE_LIMITED',
  'SYNC_NETWORK_ERROR',
  'SYNC_TEST_FAILED',
  'SYNC_PULL_FAILED',
  'SYNC_PUSH_FAILED',
  'SYNC_IMPORT_PARTIAL',
  'SYNC_IMPORT_TIMEOUT',
  'SYNC_MUTATION_INVALID',
  'SYNC_QUEUE_FULL',
  'SYNC_MIGRATION_INVALID',
  'SYNC_MIGRATION_PREVIEW_EXPIRED',
  'SYNC_MIGRATION_FAILED'
]);

const MUTATION_ALIASES = Object.freeze({
  'entry.read': 'entry.read',
  'entry.star': 'entry.star',
  'subscription.add': 'subscription.add',
  'subscription.update': 'subscription.update',
  'subscription.remove': 'subscription.remove',
  markRead: 'entry.read',
  star: 'entry.star',
  subscribe: 'subscription.add',
  updateSubscription: 'subscription.update',
  unsubscribe: 'subscription.remove'
});

class SyncAccountError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'SyncAccountError';
    this.code = code;
    if (Number.isFinite(Number(details.retryAfterMs))) this.retryAfterMs = Math.max(0, Number(details.retryAfterMs));
    for (const key of ['total', 'confirmed', 'missing']) {
      if (Number.isFinite(Number(details[key]))) this[key] = Math.max(0, Math.trunc(Number(details[key])));
    }
  }
}

function text(value, limit = 500) {
  return String(value || '').trim().slice(0, limit);
}

function normalizeUrl(value) {
  try {
    const url = new URL(sanitizeUrl(text(value, 4096)));
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return '';
  }
}

function syncMediaKind(attachment = {}) {
  const type = String(attachment.type || '').toLowerCase();
  const url = String(attachment.url || '');
  if (/\.(?:mp3|m4a|m4b|aac|wav|flac|oga|opus)(?:[?#]|$)/i.test(url) || /^audio\//i.test(type)) return 'audio';
  if (/\.(?:mp4|webm|ogg|ogv|m4v)(?:[?#]|$)/i.test(url) || /^video\/(?:mp4|webm|ogg|x-m4v)$/i.test(type)) return 'videos';
  return '';
}

function migrationEntryLinkKey(entry = {}) {
  try {
    const url = new URL(entry.link || '');
    url.hash = '';
    return `${url.hostname.toLowerCase()}${url.port ? `:${url.port}` : ''}${url.pathname.replace(/\/+$/, '') || '/'}${url.search}`;
  } catch {
    return '';
  }
}

function migrationEntryTitle(entry = {}) {
  return String(entry.title || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

function uniqueEntryLookup(entries, keyFor) {
  const result = new Map();
  for (const entry of entries) {
    const key = keyFor(entry);
    if (!key) continue;
    result.set(key, result.has(key) ? null : entry);
  }
  return result;
}

function accountProjection(account = {}, pendingMutations = 0) {
  const queuedMutations = Math.max(0, Number(pendingMutations) || 0);
  return {
    id: text(account.id, 200),
    provider: text(account.provider, 64),
    displayName: text(account.displayName, 200),
    serverUrl: normalizeUrl(account.serverUrl),
    username: text(account.username, 320),
    enabled: account.enabled !== false,
    showOnlyThisAccount: account.showOnlyThisAccount === true,
    status: ['idle', 'syncing', 'ok', 'error', 'disabled'].includes(account.status) ? account.status : 'idle',
    lastSyncAt: text(account.lastSyncAt || account.lastSyncedAt, 64),
    lastAttemptAt: timestamp(account.lastAttemptAt),
    nextSyncAt: timestamp(account.nextSyncAt),
    serverRetryAt: timestamp(account.serverRetryAt),
    syncFailureCount: Math.max(0, Math.floor(Number(account.syncFailureCount) || 0)),
    lastErrorCode: ERROR_CODES.has(account.lastErrorCode) ? account.lastErrorCode : '',
    hasCredentials: !!(account.credentials && Object.values(account.credentials).some(Boolean)),
    queuedMutations,
    pendingMutations: queuedMutations
  };
}

function connectionErrorCode(error, fallback) {
  if (ERROR_CODES.has(error?.code)) return error.code;
  const status = Number(error?.statusCode || error?.status || error?.response?.status);
  if (status === 401 || status === 403) return 'SYNC_AUTH_FAILED';
  if (status === 429) return 'SYNC_RATE_LIMITED';
  if (['FRESHRSS_AUTH_FAILED', 'FRESHRSS_AUTH_INVALID', 'FRESHRSS_AUTH_REQUIRED', 'FRESHRSS_AUTH_RESPONSE_INVALID',
    'FRESHRSS_CREDENTIALS_INVALID', 'FRESHRSS_UNAUTHORIZED'].includes(error?.code)) {
    return 'SYNC_AUTH_FAILED';
  }
  if (['FRESHRSS_ENDPOINT_INVALID', 'FRESHRSS_ENDPOINT_INSECURE'].includes(error?.code)) return 'SYNC_ACCOUNT_INVALID';
  if (error?.code === 'FRESHRSS_RATE_LIMITED') return 'SYNC_RATE_LIMITED';
  if (['FRESHRSS_NETWORK_ERROR', 'FRESHRSS_TIMEOUT', 'FRESHRSS_ABORTED'].includes(error?.code)) return 'SYNC_NETWORK_ERROR';
  if (error?.name === 'AbortError' || ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT'].includes(error?.code)) {
    return 'SYNC_NETWORK_ERROR';
  }
  return fallback;
}

function asSyncError(error, fallback) {
  if (error instanceof SyncAccountError) return error;
  return new SyncAccountError(connectionErrorCode(error, fallback), { retryAfterMs: error?.retryAfterMs });
}

function timestamp(value) {
  if (!value) return '';
  if (typeof value === 'string' && /\D/.test(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
  }
  let number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '';
  if (number > 1e14) number /= 1000;
  else if (number < 1e11) number *= 1000;
  const parsed = new Date(number);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
}

function htmlText(value) {
  return text(String(value || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' '), 20000);
}

function syncCopy(store, key) {
  const language = String(store.getData().settings?.general?.language || 'zh-CN');
  const english = language !== 'zh-CN';
  if (key === 'defaultCategory') return english ? 'Default category' : '默认分类';
  if (key === 'untitled') return english ? '(Untitled)' : '(无标题)';
  return '';
}

function accountSnapshot(data, accountId, options = {}) {
  const feeds = (data.feeds || []).filter((feed) => feed.accountId === accountId);
  const feedIds = new Set(feeds.map((feed) => feed.id));
  const categories = (data.categories || []).filter((category) => category.accountId === accountId);
  return {
    categories: options.cloneMetadata ? structuredClone(categories) : categories,
    feeds: options.cloneMetadata ? structuredClone(feeds) : feeds,
    entries: (data.entries || []).filter((entry) => entry.accountId === accountId || feedIds.has(entry.feedId))
  };
}

function mergeRollbackRecord(previous, applied, current) {
  if (!current || current === applied) return previous;
  const restored = { ...previous };
  const keys = new Set([...Object.keys(previous || {}), ...Object.keys(applied || {})]);
  for (const key of keys) {
    if (isDeepStrictEqual(current[key], applied?.[key])) continue;
    restored[key] = current[key];
  }
  for (const [key, value] of Object.entries(current)) {
    if (!Object.hasOwn(applied || {}, key)) restored[key] = value;
  }
  return restored;
}

function restoreAccountSnapshot(data, accountId, previous, applied) {
  const feedIds = new Set((data.feeds || [])
    .filter((feed) => feed.accountId === accountId)
    .map((feed) => feed.id));
  const restore = (currentItems, previousItems, appliedItems, owns, copyOnWrite = false) => {
    const previousById = new Map(previousItems.map((item) => [item.id, item]));
    const appliedById = new Map(appliedItems.map((item) => [item.id, item]));
    const restored = currentItems.filter((item) => !owns(item));
    const currentById = new Map(currentItems
      .filter(owns)
      .map((item) => [item.id, item]));
    for (const [id, before] of previousById) {
      const after = appliedById.get(id);
      const current = currentById.get(id);
      if (!current) {
        if (!after) restored.push(before);
        continue;
      }
      const unchanged = copyOnWrite ? current === after : isDeepStrictEqual(current, after);
      restored.push(unchanged ? before : mergeRollbackRecord(before, after, current));
    }
    for (const [id, current] of currentById) {
      if (previousById.has(id)) continue;
      const after = appliedById.get(id);
      const unchanged = copyOnWrite ? current === after : isDeepStrictEqual(current, after);
      if (!after || !unchanged) restored.push(current);
    }
    return restored;
  };
  const ownsEntry = (entry) => entry.accountId === accountId || feedIds.has(entry.feedId);
  data.categories = restore(
    data.categories || [], previous.categories, applied.categories, (category) => category.accountId === accountId
  );
  data.feeds = restore(data.feeds || [], previous.feeds, applied.feeds, (feed) => feed.accountId === accountId);
  data.entries = restore(data.entries || [], previous.entries, applied.entries, ownsEntry, true);
}

function repairAccountEntries(store, accountId, baseline = { entries: [] }) {
  const persistence = store.entryPersistenceTarget?.();
  if (!persistence) return;
  const current = accountSnapshot(store.getData(), accountId);
  const currentIds = new Set(current.entries.map((entry) => entry.id));
  const removedIds = baseline.entries.map((entry) => entry.id).filter((id) => !currentIds.has(id));
  persistence.clearFailure?.();
  persistence.removeEntries?.(removedIds);
  if (typeof persistence.upsertPreparedEntries === 'function') persistence.upsertPreparedEntries(current.entries);
  else persistence.upsertEntries?.(current.entries);
}

async function mapAccountsWithConcurrency(accounts, mapper) {
  const results = new Array(accounts.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < accounts.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(accounts[index], index);
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(MAX_ACCOUNT_SYNC_CONCURRENCY, accounts.length) },
    () => worker()
  ));
  return results;
}

function subscriptionUrl(subscription = {}) {
  const direct = subscription.url || subscription.xmlUrl || subscription.feedUrl;
  if (direct) return normalizeUrl(direct);
  const id = text(subscription.id || subscription.remoteId, 4096);
  return id.startsWith('feed/') ? normalizeUrl(id.slice(5)) : '';
}

function categoryIds(value) {
  return (Array.isArray(value) ? value : [])
    .map((item) => text(typeof item === 'object' ? (item.id || item.label) : item, 500))
    .filter(Boolean);
}

function itemCategorySet(item = {}) {
  return new Set(categoryIds(item.categories));
}

function remoteState(item, state, fallback = false) {
  if (typeof item[state] === 'boolean') return item[state];
  const categories = itemCategorySet(item);
  const suffix = state === 'read' ? '/state/com.google/read' : '/state/com.google/starred';
  return [...categories].some((value) => value.endsWith(suffix)) || fallback;
}

function firstLink(item = {}) {
  return text(item.link
    || item.url
    || item.canonical?.[0]?.href
    || item.alternate?.find((candidate) => candidate?.href)?.href, 4096);
}

function itemFeedId(item = {}) {
  return text(item.subscriptionId || item.feedId || item.origin?.streamId || item.origin?.id, 4096);
}

function itemHtml(item = {}) {
  return String(item.contentHtml || item.content?.content || item.summaryHtml || item.summary?.content || item.description || '');
}

function xml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function migrationOpml(feeds = []) {
  const groups = new Map();
  for (const feed of feeds) {
    const category = text(feed.category, 500);
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(feed);
  }
  const outlines = [...groups].map(([category, items]) => {
    const children = items.map((feed) => `    <outline type="rss" text="${xml(feed.title || feed.xmlUrl)}" title="${xml(feed.title || feed.xmlUrl)}" xmlUrl="${xml(feed.xmlUrl)}"/>`).join('\n');
    return category
      ? `  <outline text="${xml(category)}" title="${xml(category)}">\n${children}\n  </outline>`
      : children;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n<head><title>Tidings FreshRSS import</title></head>\n<body>\n${outlines}\n</body>\n</opml>`;
}

function normalizeMutation(type, payload = {}) {
  const normalizedType = MUTATION_ALIASES[type];
  if (!normalizedType || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new SyncAccountError('SYNC_MUTATION_INVALID');
  }
  if (normalizedType === 'entry.read') {
    const remoteId = text(payload.remoteId, 4096);
    if (!remoteId || typeof payload.read !== 'boolean') throw new SyncAccountError('SYNC_MUTATION_INVALID');
    return { type: normalizedType, payload: { remoteId, read: payload.read }, resourceType: 'entry', resourceId: remoteId };
  }
  if (normalizedType === 'entry.star') {
    const remoteId = text(payload.remoteId, 4096);
    if (!remoteId || typeof payload.starred !== 'boolean') throw new SyncAccountError('SYNC_MUTATION_INVALID');
    return { type: normalizedType, payload: { remoteId, starred: payload.starred }, resourceType: 'entry', resourceId: remoteId };
  }
  if (normalizedType === 'subscription.add') {
    const url = normalizeUrl(payload.url || payload.xmlUrl);
    if (!url) throw new SyncAccountError('SYNC_MUTATION_INVALID');
    return {
      type: normalizedType,
      payload: { url, title: text(payload.title, 500), categoryId: text(payload.categoryId, 500) },
      resourceType: 'subscription',
      resourceId: url
    };
  }
  const remoteId = text(payload.remoteId, 4096);
  if (!remoteId) throw new SyncAccountError('SYNC_MUTATION_INVALID');
  if (normalizedType === 'subscription.remove') {
    return { type: normalizedType, payload: { remoteId }, resourceType: 'subscription', resourceId: remoteId };
  }
  const normalizedPayload = { remoteId };
  if (Object.hasOwn(payload, 'title')) normalizedPayload.title = text(payload.title, 500);
  if (Object.hasOwn(payload, 'categoryId')) normalizedPayload.categoryId = text(payload.categoryId, 500);
  const removeCategoryIds = [...new Set([
    ...(Array.isArray(payload.removeCategoryIds) ? payload.removeCategoryIds : []),
    payload.removeCategoryId
  ].map((value) => text(value, 500)).filter(Boolean))];
  if (removeCategoryIds.length) normalizedPayload.removeCategoryIds = removeCategoryIds;
  return {
    type: normalizedType,
    payload: normalizedPayload,
    resourceType: 'subscription',
    resourceId: remoteId
  };
}

class SyncAccountService {
  constructor(options = {}) {
    if (!options.store) throw new TypeError('store is required');
    this.store = options.store;
    this.now = options.now || (() => Date.now());
    this.randomUUID = options.randomUUID || (() => crypto.randomUUID());
    this.maxQueueSize = Math.min(MAX_SYNC_MUTATIONS, Math.max(1, Number(options.maxQueueSize) || MAX_SYNC_MUTATIONS));
    this.baseRetryMs = Math.max(1000, Number(options.baseRetryMs) || DEFAULT_RETRY_MS);
    this.maxRetryConcurrency = Math.min(MAX_ACCOUNT_SYNC_CONCURRENCY,
      Math.max(1, Number(options.maxRetryConcurrency) || MAX_ACCOUNT_SYNC_CONCURRENCY));
    this.importReconcileAttempts = Math.min(10, Math.max(1, Math.trunc(
      Number(options.importReconcileAttempts) || DEFAULT_IMPORT_RECONCILE_ATTEMPTS
    )));
    this.importReconcileDelayMs = Number.isFinite(Number(options.importReconcileDelayMs))
      ? Math.min(5000, Math.max(0, Number(options.importReconcileDelayMs)))
      : DEFAULT_IMPORT_RECONCILE_DELAY_MS;
    this.sleep = typeof options.sleep === 'function'
      ? options.sleep
      : ((delay) => new Promise((resolve) => setTimeout(resolve, delay)));
    this.logger = options.logger || null;
    this.setTimer = options.setTimer || ((callback, delay) => setTimeout(callback, delay));
    this.clearTimer = options.clearTimer || ((timer) => clearTimeout(timer));
    this.onQueueChanged = typeof options.onQueueChanged === 'function' ? options.onQueueChanged : null;
    this.onBackgroundError = typeof options.onBackgroundError === 'function' ? options.onBackgroundError : null;
    this.yieldForMain = typeof options.yieldForMain === 'function' ? options.yieldForMain : null;
    this.networkEnabled = options.networkEnabled !== false;
    this.networkController = new AbortController();
    if (!this.networkEnabled) this.networkController.abort();
    this.providers = new Map();
    this.syncPromises = new Map();
    this.syncSources = new Map();
    this.flushPromises = new Map();
    this.retryTimers = new Map();
    this.retryActiveCount = 0;
    this.retryWaiters = [];
    this.pullMutationIntents = new Map();
    this.flushRequested = new Set();
    this.migrationPreviews = new Map();
    if (options.clientFactory) this.registerProvider(PROVIDER_FRESHRSS, options.clientFactory);
  }

  registerProvider(providerId, factory) {
    const provider = text(providerId, 64).toLowerCase();
    if (!provider || typeof factory !== 'function') throw new TypeError('provider factory is required');
    this.providers.set(provider, factory);
    return this;
  }

  setNetworkEnabled(enabled) {
    const next = enabled === true;
    if (next === this.networkEnabled && !(next && this.networkController.signal.aborted)) return this.networkEnabled;
    this.networkEnabled = next;
    if (!next) {
      this.networkController.abort();
      for (const accountId of [...this.retryTimers.keys()]) this._clearRetryTimer(accountId);
      this.flushRequested.clear();
    } else {
      this.networkController = new AbortController();
    }
    return this.networkEnabled;
  }

  _assertNetworkEnabled() {
    if (!this.networkEnabled) throw new SyncAccountError('SYNC_ACCOUNT_DISABLED');
  }

  _networkSignal() {
    this._assertNetworkEnabled();
    return this.networkController.signal;
  }

  _assertOperationActive(signal) {
    if (!this.networkEnabled || signal?.aborted) throw new SyncAccountError('SYNC_ACCOUNT_DISABLED');
  }

  async _yieldForMain(context, signal) {
    if (!this.yieldForMain) return;
    this._assertOperationActive(signal);
    await this.yieldForMain(context);
    this._assertOperationActive(signal);
  }

  async _sleepWhileActive(delay, signal) {
    this._assertOperationActive(signal);
    let abort;
    const cancelled = new Promise((resolve, reject) => {
      abort = () => reject(new SyncAccountError('SYNC_ACCOUNT_DISABLED'));
      signal?.addEventListener?.('abort', abort, { once: true });
    });
    try {
      await Promise.race([this.sleep(delay), cancelled]);
      this._assertOperationActive(signal);
    } finally {
      signal?.removeEventListener?.('abort', abort);
    }
  }

  _clearRetryTimer(accountId) {
    const id = text(accountId, 200);
    const timer = this.retryTimers.get(id);
    if (timer === undefined) return;
    this.retryTimers.delete(id);
    this.clearTimer(timer);
  }

  async _withRetrySlot(operation) {
    if (this.retryActiveCount >= this.maxRetryConcurrency) {
      await new Promise((resolve) => this.retryWaiters.push(resolve));
    }
    this.retryActiveCount += 1;
    try {
      return await operation();
    } finally {
      this.retryActiveCount -= 1;
      this.retryWaiters.shift()?.();
    }
  }

  _scheduleRetry(accountId) {
    const id = text(accountId, 200);
    this._clearRetryTimer(id);
    if (!this.networkEnabled) return false;
    const account = this._accounts().find((candidate) => candidate.id === id);
    if (!account || account.enabled === false) return false;
    const pending = (this.store.getData().syncMutationQueue || [])
      .filter((mutation) => mutation.accountId === id)
      .map((mutation) => Date.parse(mutation.nextAttemptAt) || this.now());
    if (!pending.length) return false;
    const delay = Math.min(0x7fffffff, Math.max(0, Math.min(...pending) - this.now()));
    const run = () => {
      this.retryTimers.delete(id);
      return Promise.resolve(this.flush(id)).catch((error) => {
        this.onBackgroundError?.(error, { phase: 'sync-mutation-retry', accountId: id });
      }).finally(() => {
        this.onQueueChanged?.(id);
        this._scheduleRetry(id);
      });
    };
    const timer = this.setTimer(run, delay);
    timer?.unref?.();
    this.retryTimers.set(id, timer);
    return true;
  }

  resumePendingMutations() {
    if (!this.networkEnabled) return 0;
    let scheduled = 0;
    for (const account of this._accounts()) {
      if (this._scheduleRetry(account.id)) scheduled += 1;
    }
    return scheduled;
  }

  recoverIncompleteMigrations() {
    if (typeof this.store.listFeedMigrations !== 'function'
        || typeof this.store.restoreFeedMigrationBackup !== 'function') {
      return { recovered: 0, failed: 0, results: [] };
    }
    const active = this.store.listFeedMigrations({
      statuses: ['pending', 'remote-confirmed', 'local-bound']
    });
    const results = [];
    const restoreAsync = !!this.store.entryPersistence?.worker
      && typeof this.store.restoreFeedMigrationBackupAsync === 'function';
    const recover = (migration) => {
      const restored = () => {
        results.push({ migrationId: migration.id, recovered: true });
      };
      const failed = (error) => {
        // Feed metadata can survive a crash after SQLite rows were removed.
        // Keep the journal active until backup restoration actually succeeds.
        this.onBackgroundError?.(asSyncError(error, 'SYNC_MIGRATION_FAILED'), {
          phase: 'sync-migration-recovery', migrationId: migration.id
        });
        results.push({ migrationId: migration.id, recovered: false, errorCode: 'SYNC_MIGRATION_FAILED' });
      };
      try {
        const restoredResult = restoreAsync
          ? this.store.restoreFeedMigrationBackupAsync(migration.id)
          : this.store.restoreFeedMigrationBackup(migration.id);
        return restoredResult?.then ? restoredResult.then(restored, failed) : restored();
      } catch (error) {
        return failed(error);
      }
    };
    const summary = () => ({
      recovered: results.filter((item) => item.recovered).length,
      failed: results.filter((item) => !item.recovered).length,
      results
    });
    if (restoreAsync) return (async () => {
      for (const migration of active) await recover(migration);
      return summary();
    })();
    for (const migration of active) recover(migration);
    return summary();
  }

  dispose() {
    this.networkController.abort();
    for (const accountId of [...this.retryTimers.keys()]) this._clearRetryTimer(accountId);
  }

  listAccounts() {
    const data = this.store.getData();
    const pending = new Map();
    for (const mutation of data.syncMutationQueue || []) {
      pending.set(mutation.accountId, (pending.get(mutation.accountId) || 0) + 1);
    }
    return (data.settings.sync?.accounts || []).map((account) => accountProjection({
      ...account,
      status: account.status === 'syncing' && !this.syncPromises.has(account.id)
        ? (account.enabled === false ? 'disabled' : (account.lastSyncAt && !account.lastErrorCode ? 'ok' : 'idle'))
        : account.status
    }, pending.get(account.id)));
  }

  async addAccount(input = {}) {
    const signal = this._networkSignal();
    const candidate = this._normalizeAccountInput(input, { requireCredentials: true });
    const duplicate = this._accounts().find((account) => account.provider === candidate.provider
      && normalizeUrl(account.serverUrl) === candidate.serverUrl
      && account.username === candidate.username);
    if (duplicate) throw new SyncAccountError('SYNC_ACCOUNT_DUPLICATE');
    candidate.id = text(input.id, 200) || `sync:${candidate.provider}:${this.randomUUID()}`;
    await this._testCandidate(candidate, signal);
    this._assertOperationActive(signal);
    this.store.upsertSyncAccount(candidate);
    await this.store.flushEntryPersistence?.();
    try {
      return await this.syncNow(candidate.id, { initial: true });
    } catch (error) {
      if (!this.networkEnabled || signal.aborted || error?.code === 'SYNC_ACCOUNT_DISABLED') throw new SyncAccountError('SYNC_ACCOUNT_DISABLED');
      const feedIds = this.store.getData().feeds
        .filter((feed) => feed.accountId === candidate.id)
        .map((feed) => feed.id);
      await this.store.withDurableEntryDelete(() => {
        if (feedIds.length) this.store.removeFeeds(feedIds);
        this.store.removeSyncAccount(candidate.id);
      });
      throw asSyncError(error, 'SYNC_PULL_FAILED');
    }
  }

  async updateAccount(accountId, patch = {}) {
    const signal = this._networkSignal();
    const current = this._account(accountId);
    if (this.syncPromises.has(current.id) || this.flushPromises.has(current.id)) {
      throw new SyncAccountError('SYNC_ACCOUNT_BUSY');
    }
    const credentials = patch.credentials && Object.keys(patch.credentials).length
      ? patch.credentials
      : current.credentials;
    const candidate = this._normalizeAccountInput({ ...current, ...patch, id: current.id, credentials });
    const identityChanged = (Object.hasOwn(patch, 'serverUrl') && normalizeUrl(patch.serverUrl) !== normalizeUrl(current.serverUrl))
      || (Object.hasOwn(patch, 'username') && text(patch.username, 320) !== current.username)
      || (Object.hasOwn(patch, 'provider') && text(patch.provider, 64).toLowerCase() !== current.provider);
    if (identityChanged) throw new SyncAccountError('SYNC_ACCOUNT_INVALID');
    const duplicate = this._accounts().find((account) => account.id !== current.id
      && account.provider === candidate.provider
      && normalizeUrl(account.serverUrl) === candidate.serverUrl
      && account.username === candidate.username);
    if (duplicate) throw new SyncAccountError('SYNC_ACCOUNT_DUPLICATE');
    const connectionChanged = Object.hasOwn(patch, 'credentials')
      || ((Object.hasOwn(patch, 'password') || Object.hasOwn(patch, 'apiPassword'))
        && String(patch.password ?? patch.apiPassword ?? '') !== '');
    if (connectionChanged) delete candidate.credentials.auth;
    if (connectionChanged) await this._testCandidate(candidate, signal);
    this._assertOperationActive(signal);
    const saved = this.store.withSaveBatchSync(() => {
      if (candidate.showOnlyThisAccount) {
        for (const account of this._accounts()) {
          if (account.id !== candidate.id && account.showOnlyThisAccount) {
            this.store.upsertSyncAccount({ ...account, showOnlyThisAccount: false });
          }
        }
      }
      return this.store.upsertSyncAccount({
        ...candidate,
        status: candidate.enabled
          ? (connectionChanged
              ? 'ok'
              : (current.enabled === false
                  ? (current.lastSyncAt && !current.lastErrorCode ? 'ok' : 'idle')
                  : (current.status === 'syncing' ? (current.lastSyncAt ? 'ok' : 'idle') : current.status)))
          : 'disabled',
        lastErrorCode: candidate.enabled
          ? (connectionChanged ? '' : current.lastErrorCode)
          : current.lastErrorCode
      });
    });
    await this.store.flushEntryPersistence?.();
    this._scheduleRetry(saved.id);
    return accountProjection(saved, this._pendingCount(saved.id));
  }

  async removeAccount(accountId) {
    const account = this._account(accountId);
    if (this.syncPromises.has(account.id) || this.flushPromises.has(account.id)) {
      throw new SyncAccountError('SYNC_ACCOUNT_BUSY');
    }
    const activeMigrations = typeof this.store.listFeedMigrations === 'function'
      ? this.store.listFeedMigrations({
          accountId: account.id,
          statuses: ['pending', 'remote-confirmed', 'local-bound']
        })
      : [];
    if (activeMigrations.length) throw new SyncAccountError('SYNC_ACCOUNT_BUSY');
    this._clearRetryTimer(account.id);
    let result;
    try {
      result = await this.store.withDurableEntryDelete(
        () => this.store.removeSyncAccountData(account.id)
      );
    } catch (error) {
      this._scheduleRetry(account.id);
      throw error;
    }
    for (const [token, preview] of this.migrationPreviews) {
      if (preview.accountId === account.id) this.migrationPreviews.delete(token);
    }
    try {
      this.store.removeFeedMigrationBackups(result.migrations);
    } catch (error) {
      this.onBackgroundError?.(error, { phase: 'sync-account-backup-cleanup', accountId: account.id });
    }
    return { removed: result.removed, id: account.id, removedFeeds: result.removedFeeds };
  }

  async testAccount(accountOrId) {
    const signal = this._networkSignal();
    const candidate = typeof accountOrId === 'string'
      ? this._account(accountOrId)
      : this._normalizeAccountInput(accountOrId, { requireCredentials: true });
    try {
      await this._testCandidate(candidate, signal);
      this._assertOperationActive(signal);
      const completed = typeof accountOrId === 'string'
        ? this._saveState(candidate, { status: 'ok', lastErrorCode: '' })
        : candidate;
      return { ok: true, account: accountProjection(completed, this._pendingCount(candidate.id)) };
    } catch (error) {
      const syncError = asSyncError(error, 'SYNC_TEST_FAILED');
      if (typeof accountOrId === 'string') this._saveState(candidate, { status: 'error', lastErrorCode: syncError.code });
      throw syncError;
    }
  }

  async syncAll() {
    this._assertNetworkEnabled();
    const accounts = this._accounts().filter((account) => account.enabled !== false);
    const results = await mapAccountsWithConcurrency(accounts, async (account) => {
      try {
        return await this.syncNow(account.id);
      } catch (error) {
        return { accountId: account.id, ok: false, errorCode: asSyncError(error, 'SYNC_PULL_FAILED').code };
      }
    });
    return { ok: results.every((result) => result.ok !== false), results };
  }

  syncNow(accountId, options = {}) {
    const signal = this._networkSignal();
    const id = text(accountId, 200);
    if (this.syncPromises.has(id)) {
      const running = this.syncPromises.get(id);
      const manualAfterAutomatic = !['startup', 'scheduled'].includes(options.source)
        && this.syncSources.get(id) === 'automatic';
      if (manualAfterAutomatic) {
        return running.then((result) => (result?.skipped
          ? this.syncNow(id, options)
          : result));
      }
      return running;
    }
    const operation = Promise.resolve().then(() => this._syncNow(id, options, signal));
    const tracked = operation.finally(() => {
      this.syncPromises.delete(id);
      this.syncSources.delete(id);
    });
    this.syncPromises.set(id, tracked);
    this.syncSources.set(id, ['startup', 'scheduled'].includes(options.source) ? 'automatic' : 'manual');
    return tracked;
  }

  enqueue(accountId, type, payload = {}) {
    return this.enqueueBatch([{ accountId, type, payload }])[0];
  }

  enqueueBatch(changes = []) {
    const data = this.store.getData();
    const planned = (Array.isArray(changes) ? changes : []).map((change) => {
      const account = this._account(change?.accountId);
      const normalized = normalizeMutation(change?.type, change?.payload);
      return {
        idempotencyKey: `${account.id}:${normalized.type}:${normalized.resourceId}`,
        accountId: account.id,
        type: normalized.type,
        resourceType: normalized.resourceType,
        resourceId: normalized.resourceId,
        remoteId: normalized.payload.remoteId || '',
        payload: normalized.payload,
        nextAttemptAt: new Date(this.now()).toISOString()
      };
    });
    const latest = new Map((data.syncMutationQueue || []).map((mutation) => [mutation.idempotencyKey, mutation]));
    for (const candidate of planned) {
      const current = latest.get(candidate.idempotencyKey);
      if (candidate.type === 'subscription.update' && current?.type === candidate.type) {
        const removeCategoryIds = [...new Set([
          ...(current.payload?.removeCategoryIds || []),
          ...(candidate.payload?.removeCategoryIds || [])
        ])];
        candidate.payload = { ...current.payload, ...candidate.payload };
        if (removeCategoryIds.length) candidate.payload.removeCategoryIds = removeCategoryIds;
      }
      latest.set(candidate.idempotencyKey, candidate);
    }
    if (latest.size > this.maxQueueSize) throw new SyncAccountError('SYNC_QUEUE_FULL');
    const mutations = this.store.enqueueSyncMutations(planned)
      .map((mutation) => ({ ...mutation, payload: { ...mutation.payload } }));
    for (const mutation of mutations) {
      const activeIntents = this.pullMutationIntents.get(mutation.accountId);
      if (activeIntents) activeIntents.set(mutation.idempotencyKey, mutation);
    }
    return mutations;
  }

  flush(accountId) {
    const signal = this._networkSignal();
    const id = text(accountId, 200);
    this.flushRequested.add(id);
    if (this.flushPromises.has(id)) return this.flushPromises.get(id);
    const operation = this._withRetrySlot(async () => {
      this._assertOperationActive(signal);
      let result = { flushed: 0, pending: this._pendingCount(id) };
      do {
        this.flushRequested.delete(id);
        const pass = await this._flush(id, signal);
        result = { flushed: result.flushed + pass.flushed, pending: pass.pending };
      } while (this.flushRequested.has(id));
      return result;
    });
    const tracked = operation.finally(() => this.flushPromises.delete(id));
    this.flushPromises.set(id, tracked);
    return tracked;
  }

  async _flush(accountId, signal) {
    this._assertOperationActive(signal);
    await this.store.flushEntryPersistence?.();
    const account = this._account(accountId);
    if (account.enabled === false) throw new SyncAccountError('SYNC_ACCOUNT_DISABLED');
    const client = this._client(account);
    let flushed = 0;
    while (true) {
      const mutations = this.store.dueSyncMutations({ accountId: account.id, now: this.now(), limit: 200 });
      if (!mutations.length) break;
      for (let index = 0; index < mutations.length;) {
        const first = mutations[index];
        let end = index + 1;
        // Combine only consecutive identical tag operations. Subscription edits
        // and changes of direction stay ordered, even during a concurrent pull.
        const field = first.type === 'entry.read' ? 'read' : first.type === 'entry.star' ? 'starred' : '';
        if (field && typeof client.applyEntryStateBatch === 'function') {
          while (end < mutations.length && mutations[end].type === first.type
            && mutations[end].payload[field] === first.payload[field]) end += 1;
        }
        const batch = mutations.slice(index, end);
        index = end;
        try {
          if (batch.length > 1) await client.applyEntryStateBatch(structuredClone(batch), { signal });
          else await this._applyMutation(client, first, signal);
          this._assertOperationActive(signal);
          flushed += this.store.completeSyncMutations(new Map(batch.map((item) => [item.idempotencyKey, item])));
          await this.store.flushEntryPersistence?.();
        } catch (error) {
          this._assertOperationActive(signal);
          const syncError = asSyncError(error, 'SYNC_PUSH_FAILED');
          let failed = 0;
          this.store.withSaveBatchSync(() => {
            for (const mutation of batch) {
              const backoff = Math.min(MAX_RETRY_MS, this.baseRetryMs * (2 ** Math.min(10, Number(mutation.attempts) || 0)));
              const delay = Math.max(backoff, Number(syncError.retryAfterMs) || 0);
              if (this.store.failSyncMutation(mutation.idempotencyKey, {
                lastErrorCode: syncError.code,
                nextAttemptAt: new Date(this.now() + delay).toISOString()
              }, mutation)) failed += 1;
            }
            if (failed) this._saveState(this._account(account.id), { status: 'error', lastErrorCode: syncError.code });
          });
          if (!failed) continue;
          await this.store.flushEntryPersistence?.();
          this._scheduleRetry(account.id);
          throw syncError;
        }
      }
    }
    const pending = this._pendingCount(account.id);
    if (!this.syncPromises.has(account.id) && flushed > 0) {
      this._saveState(this._account(account.id), { status: 'ok', lastErrorCode: '' });
    }
    this._scheduleRetry(account.id);
    return { flushed, pending };
  }

  async _syncNow(accountId, options = {}, signal) {
    this._assertOperationActive(signal);
    let account = this._account(accountId);
    if (account.enabled === false) throw new SyncAccountError('SYNC_ACCOUNT_DISABLED');
    const intervalMs = this._refreshIntervalMs();
    const startedAtMs = this.now();
    const serverRetryAtMs = safeTimeMs(account.serverRetryAt);
    if (serverRetryAtMs && serverRetryAtMs > startedAtMs) {
      throw new SyncAccountError('SYNC_RATE_LIMITED', { retryAfterMs: serverRetryAtMs - startedAtMs });
    }
    if (['startup', 'scheduled'].includes(options.source)
        && !isAccountRefreshDue(account, { nowMs: startedAtMs, intervalMs })) {
      return {
        ok: true,
        skipped: true,
        id: account.id,
        account: accountProjection(account, this._pendingCount(account.id))
      };
    }
    const lastAttemptAt = new Date(startedAtMs).toISOString();
    account = this._saveState(account, { status: 'syncing', lastErrorCode: '', lastAttemptAt });
    const pullIntents = new Map();
    if (!options.initial) {
      for (const mutation of this.store.getData().syncMutationQueue || []) {
        if (mutation.accountId === account.id) pullIntents.set(mutation.idempotencyKey, structuredClone(mutation));
      }
    }
    this.pullMutationIntents.set(account.id, pullIntents);
    try {
      const client = this._client(account);
      const pushed = options.initial ? { flushed: 0, pending: this._pendingCount(account.id) } : await this.flush(account.id);
      let pulled;
      try {
        const source = options.source || 'manual';
        const snapshot = await this._pull(client, account, signal, { source });
        this._assertOperationActive(signal);
        pulled = await this._applySnapshot(account, snapshot, { source, signal });
      } finally {
        if (this.pullMutationIntents.get(account.id) === pullIntents) this.pullMutationIntents.delete(account.id);
      }
      account = this._account(account.id);
      const completedAtMs = this.now();
      const lastSyncAt = new Date(completedAtMs).toISOString();
      const completed = this._saveState(account, {
        status: 'ok',
        lastSyncAt,
        nextSyncAt: accountNextRefreshAt({
          ...account,
          lastSyncAt,
          syncFailureCount: 0
        }, { nowMs: completedAtMs, intervalMs: this._refreshIntervalMs() }),
        serverRetryAt: '',
        syncFailureCount: 0,
        lastErrorCode: ''
      });
      await this.store.flushEntryPersistence?.();
      return { ok: true, id: completed.id, account: accountProjection(completed, this._pendingCount(account.id)), pushed, pulled };
    } catch (error) {
      this._assertOperationActive(signal);
      const syncError = asSyncError(error, 'SYNC_PULL_FAILED');
      account = this._accounts().find((item) => item.id === accountId) || account;
      const failedAtMs = this.now();
      const syncFailureCount = Math.max(0, Math.floor(Number(account.syncFailureCount) || 0)) + 1;
      this._saveState(account, {
        status: 'error',
        lastAttemptAt,
        nextSyncAt: nextRefreshBackoffAt({ refreshFailureCount: syncFailureCount }, {
          nowMs: failedAtMs,
          intervalMs: this._refreshIntervalMs()
        }),
        serverRetryAt: nextServerRetryAt({ nowMs: failedAtMs, retryAfterMs: syncError.retryAfterMs }),
        syncFailureCount,
        lastErrorCode: syncError.code
      });
      await this.store.flushEntryPersistence?.();
      this._log(syncError, 'sync');
      throw syncError;
    } finally {
      if (this.pullMutationIntents.get(account.id) === pullIntents) this.pullMutationIntents.delete(account.id);
    }
  }

  async _applySnapshot(account, value = {}, options = {}) {
    const snapshot = value?.snapshot || value || {};
    if ((snapshot.hasMore || text(snapshot.continuation, 4096)) && snapshot.stateSets?.complete !== true) {
      throw new SyncAccountError('SYNC_PULL_FAILED');
    }
    if (Array.isArray(snapshot.subscriptions)
        && snapshot.subscriptions.some((subscription) => !text(subscription?.remoteId || subscription?.id, 4096)
          || !subscriptionUrl(subscription))) {
      throw new SyncAccountError('SYNC_PULL_FAILED');
    }
    const items = Array.isArray(snapshot.items) ? snapshot.items : [];
    const preparedItems = [];
    const untitled = syncCopy(this.store, 'untitled');
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const remoteId = text(item.remoteId || item.id, 4096);
      const remoteSubscriptionId = itemFeedId(item);
      if (remoteId && remoteSubscriptionId) {
        const contentHtml = itemHtml(item);
        const media = (Array.isArray(item.enclosures) ? item.enclosures : (Array.isArray(item.enclosure) ? item.enclosure : []))
          .map((attachment) => ({
            url: text(attachment.url || attachment.href, 4096),
            type: text(attachment.type, 200),
            length: Number(attachment.length) || 0
          }))
          .filter((attachment) => attachment.url);
        const audio = media.find((attachment) => syncMediaKind(attachment) === 'audio');
        const video = media.find((attachment) => syncMediaKind(attachment) === 'videos');
        preparedItems.push({
          remoteSubscriptionId,
          origin: item.origin ? {
            feedUrl: item.origin.feedUrl || item.origin.url,
            title: item.origin.title,
            htmlUrl: item.origin.htmlUrl
          } : null,
          entry: {
            id: stableId(`sync-entry:${account.id}:${remoteId}`),
            accountId: account.id,
            provider: account.provider,
            remoteId,
            title: text(item.title || untitled, 1000),
            link: firstLink(item),
            author: text(item.author, 500),
            contentHtml,
            text: htmlText(contentHtml),
            summary: htmlText(item.summaryHtml || item.summary?.content || item.description || ''),
            body: [],
            publishedAt: timestamp(item.publishedAt || item.published || item.timestampUsec || item.crawlTimeMsec),
            updatedAt: timestamp(item.updatedAt || item.updated || item.publishedAt || item.published),
            attachments: {},
            media,
            type: video ? 'videos' : (audio ? 'audio' : 'articles'),
            videoUrl: video?.url || '',
            audioUrl: audio?.url || '',
            audioMime: audio?.type || '',
            audioBytes: Math.max(0, Number(audio?.length) || 0),
            feedId: '',
            sourceTitle: '',
            publishedAtInferred: false,
            updatedAtInferred: false,
            aiSummary: '',
            translations: {},
            imageUrl: '',
            read: remoteState(item, 'read'),
            starred: remoteState(item, 'starred')
          }
        });
      }
      const completed = index + 1;
      if (completed % SNAPSHOT_YIELD_INTERVAL === 0) {
        await this._yieldForMain({
          phase: 'snapshot-items',
          source: options.source || 'manual',
          completed,
          total: items.length
        }, options.signal);
      }
    }
    const pendingMutationMap = new Map((this.store.getData().syncMutationQueue || [])
      .filter((mutation) => mutation.accountId === account.id)
      .map((mutation) => [mutation.idempotencyKey, mutation]));
    for (const mutation of this.pullMutationIntents.get(account.id)?.values() || []) {
      pendingMutationMap.set(mutation.idempotencyKey, mutation);
    }
    const pendingMutations = [...pendingMutationMap.values()];
    const pendingSubscriptionRemovals = new Set(pendingMutations
      .filter((mutation) => mutation.type === 'subscription.remove')
      .map((mutation) => text(mutation.payload?.remoteId, 4096)));
    const pendingSubscriptionUpdates = new Map(pendingMutations
      .filter((mutation) => mutation.type === 'subscription.update')
      .map((mutation) => [text(mutation.payload?.remoteId, 4096), mutation.payload || {}]));
    const pendingSubscriptionAdds = pendingMutations
      .filter((mutation) => mutation.type === 'subscription.add')
      .map((mutation) => mutation.payload || {});
    const subscriptions = (Array.isArray(snapshot.subscriptions) ? snapshot.subscriptions : [])
      .filter((subscription) => !pendingSubscriptionRemovals.has(text(subscription.remoteId || subscription.id, 4096)))
      .map((subscription) => {
        const update = pendingSubscriptionUpdates.get(text(subscription.remoteId || subscription.id, 4096));
        if (!update) return subscription;
        return {
          ...subscription,
          title: update.title || subscription.title,
          categoryIds: update.categoryId ? [update.categoryId] : subscription.categoryIds
        };
      });
    const subscriptionUrls = new Set(subscriptions.map(subscriptionUrl));
    for (const pending of pendingSubscriptionAdds) {
      const xmlUrl = normalizeUrl(pending.url || pending.xmlUrl);
      if (!xmlUrl || subscriptionUrls.has(xmlUrl)) continue;
      subscriptions.push({
        id: `feed/${xmlUrl}`,
        remoteId: `feed/${xmlUrl}`,
        url: xmlUrl,
        title: text(pending.title || xmlUrl, 500),
        categoryIds: pending.categoryId ? [pending.categoryId] : []
      });
      subscriptionUrls.add(xmlUrl);
    }
    const categories = Array.isArray(snapshot.categories) ? snapshot.categories : [];
    const categoryNames = new Map(categories.map((category) => [
      text(category.id || category.remoteId, 500),
      text(category.label || category.name || category.title || String(category.id || '').split('/label/').pop(), 500)
    ]));
    for (const mutation of pendingSubscriptionUpdates.values()) {
      if (mutation.categoryId) categoryNames.set(text(mutation.categoryId, 500), text(mutation.categoryId, 500));
    }
    const pendingRead = new Map(pendingMutations
      .filter((mutation) => mutation.type === 'entry.read')
      .map((mutation) => [text(mutation.payload?.remoteId, 4096), !!mutation.payload?.read]));
    const pendingStar = new Map(pendingMutations
      .filter((mutation) => mutation.type === 'entry.star')
      .map((mutation) => [text(mutation.payload?.remoteId, 4096), !!mutation.payload?.starred]));
    const explicitStates = new Map((Array.isArray(snapshot.stateChanges) ? snapshot.stateChanges : [])
      .filter((change) => text(change?.remoteId, 4096) && change.present !== false)
      .map((change) => [text(change.remoteId, 4096), change]));
    const stateSets = snapshot.stateSets && snapshot.stateSets.complete === true ? snapshot.stateSets : null;
    const allIds = stateSets ? new Set((stateSets.all || []).map((id) => text(id, 4096)).filter(Boolean)) : null;
    const unreadIds = stateSets ? new Set((stateSets.unread || []).map((id) => text(id, 4096)).filter(Boolean)) : null;
    const starredIds = stateSets ? new Set((stateSets.starred || []).map((id) => text(id, 4096)).filter(Boolean)) : null;
    const stateByRemoteId = new Map(preparedItems.map(({ entry }) => [entry.remoteId, {
      read: pendingRead.has(entry.remoteId) ? pendingRead.get(entry.remoteId) : entry.read,
      starred: pendingStar.has(entry.remoteId) ? pendingStar.get(entry.remoteId) : entry.starred
    }]));
    for (const remoteId of new Set([...(allIds || []), ...explicitStates.keys()])) {
      const explicit = explicitStates.get(remoteId);
      stateByRemoteId.set(remoteId, {
        read: pendingRead.has(remoteId)
          ? pendingRead.get(remoteId)
          : (explicit ? !!explicit.read : !unreadIds.has(remoteId)),
        starred: pendingStar.has(remoteId)
          ? pendingStar.get(remoteId)
          : (explicit ? !!explicit.starred : starredIds.has(remoteId))
      });
    }
    for (const subscription of subscriptions) {
      for (const category of Array.isArray(subscription.categories) ? subscription.categories : []) {
        if (!category || typeof category !== 'object') continue;
        categoryNames.set(text(category.id, 500), text(category.label || category.name || String(category.id || '').split('/label/').pop(), 500));
      }
    }
    const data = this.store.getData();
    const authoritativeSubscriptions = Array.isArray(snapshot.subscriptions);
    const currentFeedByRemoteId = new Map(data.feeds
      .filter((feed) => feed.accountId === account.id && feed.provider === account.provider && feed.remoteId)
      .map((feed) => [feed.remoteId, feed]));
    const remoteFeedIds = new Set();
    const subscriptionPlans = subscriptions.map((subscription) => {
      const remoteId = text(subscription.remoteId || subscription.id, 4096);
      const xmlUrl = subscriptionUrl(subscription);
      remoteFeedIds.add(remoteId);
      const current = currentFeedByRemoteId.get(remoteId) || null;
      const remoteCategoryIds = categoryIds(subscription.categoryIds || subscription.categories);
      const category = remoteCategoryIds.map((id) => categoryNames.get(id)).find(Boolean)
        || syncCopy(this.store, 'defaultCategory');
      const serverIconUrl = normalizeUrl(subscription.iconUrl || '');
      const iconSourceChanged = !!current && current.iconSourceUrl !== serverIconUrl;
      const patch = {
        accountId: account.id,
        provider: account.provider,
        remoteId,
        remoteCategoryIds,
        category,
        title: text(subscription.title || subscription.name || xmlUrl, 500),
        text: text(subscription.title || subscription.name || xmlUrl, 500),
        htmlUrl: normalizeUrl(subscription.htmlUrl || subscription.website || ''),
        iconSourceUrl: serverIconUrl,
        status: 'ok',
        error: ''
      };
      if (iconSourceChanged) {
        Object.assign(patch, {
          iconUrl: '', iconFetchedAt: '', iconLastAttemptAt: '', iconFailureCount: 0,
          iconRetryAt: serverIconUrl ? new Date(this.now()).toISOString() : ''
        });
      } else if (!current?.iconUrl && serverIconUrl && !current?.iconRetryAt) {
        patch.iconRetryAt = new Date(this.now()).toISOString();
      }
      const planned = { ...(current || {}), ...patch, id: current?.id || stableId(`sync-feed:${account.id}:${remoteId}`), xmlUrl };
      currentFeedByRemoteId.set(remoteId, planned);
      return { current, remoteId, xmlUrl, patch };
    });
    if (authoritativeSubscriptions) {
      for (const [remoteId, feed] of currentFeedByRemoteId) {
        if (!remoteFeedIds.has(remoteId)) currentFeedByRemoteId.delete(remoteId);
      }
    }
    const originPlans = new Map();
    const entriesByFeed = new Map();
    for (const prepared of preparedItems) {
      const { remoteSubscriptionId, origin } = prepared;
      let feed = currentFeedByRemoteId.get(remoteSubscriptionId) || null;
      if (!feed && origin) {
        const xmlUrl = subscriptionUrl({ id: remoteSubscriptionId, url: origin.feedUrl });
        if (xmlUrl) {
          feed = {
            id: stableId(`sync-feed:${account.id}:${remoteSubscriptionId}`),
            accountId: account.id,
            provider: account.provider,
            remoteId: remoteSubscriptionId,
            xmlUrl,
            title: text(origin.title || xmlUrl, 500),
            htmlUrl: normalizeUrl(origin.htmlUrl || '')
          };
          currentFeedByRemoteId.set(remoteSubscriptionId, feed);
          originPlans.set(remoteSubscriptionId, feed);
        }
      }
      if (!feed) continue;
      // These records are owned by this pull and have not been published.
      // Bind them in place before the single atomic store update.
      const entry = prepared.entry;
      const state = stateByRemoteId.get(entry.remoteId);
      entry.feedId = feed.id;
      entry.sourceTitle = feed.title;
      entry.read = state?.read ?? entry.read;
      entry.starred = state?.starred ?? entry.starred;
      if (!entriesByFeed.has(feed.id)) entriesByFeed.set(feed.id, []);
      entriesByFeed.get(feed.id).push(entry);
    }
    let removedFeeds = 0;
    let insertedEntries = 0;
    const previousProjection = accountSnapshot(data, account.id, { cloneMetadata: true });
    let appliedProjection = previousProjection;
    let rolledBack = false;
    const rollback = () => {
      if (rolledBack) return;
      if (appliedProjection === previousProjection) appliedProjection = accountSnapshot(data, account.id);
      restoreAccountSnapshot(data, account.id, previousProjection, appliedProjection);
      rolledBack = true;
    };

    try {
      await this.store.withDurableEntryDelete(() => {
      try {
      for (const plan of subscriptionPlans) {
        if (plan.current) {
          if (plan.current.xmlUrl !== plan.xmlUrl) this.store.updateFeedUrl(plan.current.id, plan.xmlUrl);
          if (typeof this.store.updateRemoteFeedProjection === 'function') {
            this.store.updateRemoteFeedProjection(plan.current.id, plan.patch);
          } else {
            this.store.updateFeed(plan.current.id, plan.patch);
          }
        } else {
          this.store.upsertFeed({ ...plan.patch, xmlUrl: plan.xmlUrl });
        }
      }

      if (authoritativeSubscriptions) {
        const stale = this.store.getData().feeds.filter((feed) => feed.accountId === account.id
          && feed.provider === account.provider
          && feed.remoteId
          && !remoteFeedIds.has(feed.remoteId));
        removedFeeds = this.store.removeFeeds(stale.map((feed) => feed.id));
      }

      const usedCategoryIds = new Set(this.store.getData().feeds
        .filter((feed) => feed.accountId === account.id)
        .map((feed) => feed.categoryId)
        .filter(Boolean));
      const authoritativeRemoteCategoryIds = new Set(categoryNames.keys());
      data.categories = data.categories.filter((category) => (
        category.accountId !== account.id
        || !category.remoteId
        || authoritativeRemoteCategoryIds.has(category.remoteId)
        || usedCategoryIds.has(category.id)
      ));

      for (const plan of originPlans.values()) this.store.upsertFeed(plan);

      const result = this.store.upsertEntriesBatch(entriesByFeed, { accountId: account.id, stateByRemoteId });
      insertedEntries = result.inserted || 0;
      } finally {
      appliedProjection = accountSnapshot(data, account.id, { cloneMetadata: true });
      }
      }, { rollback, repair: false });
    } catch (error) {
      rollback();
      try {
        repairAccountEntries(this.store, account.id, appliedProjection);
        this.store.writeNow();
        if (typeof this.store.flushEntryPersistenceWithoutRepair === 'function') {
          await this.store.flushEntryPersistenceWithoutRepair();
        } else {
          await this.store.flushEntryPersistence?.();
        }
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
      throw error;
    }
    return {
      subscriptions: subscriptions.length,
      items: items.length,
      insertedEntries,
      removedFeeds,
      pendingContentCount: Math.max(0, Number(snapshot.pendingContentCount) || 0)
    };
  }

  async _reconcileImportedSubscriptions(client, feeds, signal) {
    const expected = new Set(feeds.map((feed) => normalizeUrl(feed.xmlUrl)).filter(Boolean));
    let confirmed = new Set();
    for (let attempt = 0; attempt < this.importReconcileAttempts; attempt += 1) {
      this._assertOperationActive(signal);
      try {
        const subscriptions = typeof client.listSubscriptions === 'function'
          ? await client.listSubscriptions({ signal })
          : [];
        this._assertOperationActive(signal);
        const inventory = new Set((Array.isArray(subscriptions) ? subscriptions : [])
          .map(subscriptionUrl)
          .filter(Boolean));
        const current = new Set([...expected].filter((url) => inventory.has(url)));
        if (current.size > confirmed.size) confirmed = current;
        if (confirmed.size === expected.size) break;
      } catch {
        this._assertOperationActive(signal);
        // A failed inventory read is still an uncertain import outcome. The bounded
        // loop retries reconciliation only; it never submits the OPML again.
      }
      if (attempt + 1 < this.importReconcileAttempts) {
        await this._sleepWhileActive(this.importReconcileDelayMs, signal);
      }
    }
    return {
      total: expected.size,
      confirmed: confirmed.size,
      missing: Math.max(0, expected.size - confirmed.size)
    };
  }

  async _importOpmlWithReconciliation(client, feeds, signal) {
    const importOpml = typeof client.importOpml === 'function'
      ? client.importOpml.bind(client)
      : (typeof client.importSubscriptions === 'function' ? client.importSubscriptions.bind(client) : null);
    if (!importOpml) return false;
    try {
      await importOpml(migrationOpml(feeds), { signal });
      this._assertOperationActive(signal);
      return true;
    } catch (error) {
      this._assertOperationActive(signal);
      if (!['FRESHRSS_TIMEOUT', 'FRESHRSS_NETWORK_ERROR', 'FRESHRSS_ABORTED',
        'FRESHRSS_SERVER_ERROR', 'FRESHRSS_RESPONSE_TOO_LARGE'].includes(error?.code)) {
        throw asSyncError(error, 'SYNC_PUSH_FAILED');
      }
      const outcome = await this._reconcileImportedSubscriptions(client, feeds, signal);
      if (outcome.confirmed === outcome.total) return true;
      throw new SyncAccountError(
        outcome.confirmed > 0 ? 'SYNC_IMPORT_PARTIAL' : 'SYNC_IMPORT_TIMEOUT',
        outcome
      );
    }
  }

  async importSubscriptions(accountId, feeds = []) {
    const signal = this._networkSignal();
    const account = this._account(accountId);
    if (account.enabled === false) throw new SyncAccountError('SYNC_ACCOUNT_DISABLED');
    // Preserve a result for every input row, while uploading each URL once.
    const unique = new Map();
    const candidates = (Array.isArray(feeds) ? feeds : []).map((item, index) => {
      const source = item?.xmlUrl || item?.url || item?.text;
      const xmlUrl = normalizeUrl(source);
      if (!xmlUrl) return { index, input: text(source, 4096), xmlUrl: '' };
      const first = unique.get(xmlUrl);
      if (!first) unique.set(xmlUrl, {
        index, xmlUrl,
        title: text(item?.title || item?.text || xmlUrl, 500),
        category: text(item?.category || item?.categoryName, 500)
      });
      return { index, input: xmlUrl, xmlUrl, duplicateOf: first?.index };
    });
    const invalidResult = ({ index, input }) => ({
      index, input, feed: null, disposition: 'abnormal',
      result: { ok: false, errorCode: 'FEED_INVALID', error: 'FEED_INVALID' }
    });
    if (!unique.size) return {
      total: candidates.length, added: 0, duplicates: 0, abnormal: candidates.length,
      ok: 0, failed: candidates.length, results: candidates.map(invalidResult)
    };
    const client = this._client(account);
    let current;
    try {
      current = typeof client.listSubscriptions === 'function' ? await client.listSubscriptions({ signal }) : [];
      this._assertOperationActive(signal);
    } catch (error) {
      this._assertOperationActive(signal);
      throw asSyncError(error, 'SYNC_PULL_FAILED');
    }
    const existing = new Map((Array.isArray(current) ? current : []).map((subscription) => [
      normalizeUrl(subscriptionUrl(subscription)),
      subscription
    ]).filter(([url]) => url));
    const additions = [...unique.values()].filter((feed) => !existing.has(feed.xmlUrl));
    if (additions.length) {
      if (!await this._importOpmlWithReconciliation(client, additions, signal)) {
        for (const feed of additions) {
          if (typeof client.subscribe !== 'function') throw new SyncAccountError('SYNC_PUSH_FAILED');
          try {
            await client.subscribe(feed.xmlUrl, { title: feed.title, label: feed.category }, { signal });
            this._assertOperationActive(signal);
          } catch (error) {
            this._assertOperationActive(signal);
            throw asSyncError(error, 'SYNC_PUSH_FAILED');
          }
        }
      }
    }
    await this.syncNow(account.id);
    const byUrl = new Map();
    for (const feed of this.store.getData().feeds) {
      if (feed.accountId !== account.id) continue;
      const url = normalizeUrl(feed.xmlUrl);
      if (url && !byUrl.has(url)) byUrl.set(url, feed);
    }
    const results = candidates.map((candidate) => {
      if (!candidate.xmlUrl) return invalidResult(candidate);
      const feed = byUrl.get(candidate.xmlUrl);
      const duplicate = candidate.duplicateOf !== undefined || existing.has(candidate.xmlUrl);
      return {
        index: candidate.index,
        input: candidate.input,
        ...(candidate.duplicateOf !== undefined ? { duplicateOf: candidate.duplicateOf } : {}),
        feed: feed || null,
        disposition: feed ? (duplicate ? 'duplicate' : 'added') : 'abnormal',
        result: feed
          ? { ok: true, remote: true, feedId: feed.id, title: feed.title, xmlUrl: feed.xmlUrl }
          : { ok: false, errorCode: 'SYNC_PULL_FAILED', error: 'SYNC_PULL_FAILED' }
      };
    });
    const added = results.filter((item) => item.disposition === 'added').length;
    const duplicates = results.filter((item) => item.disposition === 'duplicate').length;
    const abnormal = results.filter((item) => item.disposition === 'abnormal').length;
    return { total: results.length, added, duplicates, abnormal, ok: added, failed: abnormal, results };
  }

  async previewFeedMigration(input = {}) {
    const signal = this._networkSignal();
    const account = this._account(text(input.targetAccountId, 200));
    if (account.enabled === false) throw new SyncAccountError('SYNC_ACCOUNT_DISABLED');
    const requested = [...new Set((Array.isArray(input.feedIds) ? input.feedIds : []).map((id) => text(id, 200)).filter(Boolean))];
    if (!requested.length || requested.length > 2000) throw new SyncAccountError('SYNC_MIGRATION_INVALID');
    const data = this.store.getData();
    const byId = new Map(data.feeds.map((feed) => [feed.id, feed]));
    const feeds = requested.map((id) => byId.get(id));
    if (feeds.some((feed) => !feed || feed.accountId || feed.remoteId)) throw new SyncAccountError('SYNC_MIGRATION_INVALID');
    const client = this._client(account);
    let subscriptions;
    try {
      subscriptions = typeof client.listSubscriptions === 'function' ? await client.listSubscriptions({ signal }) : [];
      this._assertOperationActive(signal);
    } catch (error) {
      this._assertOperationActive(signal);
      throw asSyncError(error, 'SYNC_PULL_FAILED');
    }
    const remoteByUrl = new Map((Array.isArray(subscriptions) ? subscriptions : []).map((subscription) => [
      normalizeUrl(subscriptionUrl(subscription)),
      subscription
    ]).filter(([url]) => url));
    const categoryById = new Map((data.categories || []).map((category) => [category.id, category]));
    const items = feeds.map((feed) => {
      const xmlUrl = normalizeUrl(feed.xmlUrl);
      const remote = remoteByUrl.get(xmlUrl);
      const category = categoryById.get(feed.categoryId)?.name || '';
      return {
        localFeedId: feed.id,
        title: feed.title,
        xmlUrl,
        category,
        disposition: remote ? 'existing' : 'upload',
        remoteId: text(remote?.remoteId || remote?.id, 4096),
        localEntriesAtRisk: data.entries.filter((entry) => entry.feedId === feed.id).length
      };
    });
    const confirmationToken = this.randomUUID();
    const expiresAt = this.now() + (10 * 60 * 1000);
    this.migrationPreviews.set(confirmationToken, {
      accountId: account.id,
      feedIds: requested,
      items: structuredClone(items),
      expiresAt
    });
    for (const [token, preview] of this.migrationPreviews) {
      if (preview.expiresAt <= this.now()) this.migrationPreviews.delete(token);
    }
    return {
      confirmationToken,
      expiresAt: new Date(expiresAt).toISOString(),
      targetAccount: accountProjection(account, this._pendingCount(account.id)),
      summary: {
        total: items.length,
        upload: items.filter((item) => item.disposition === 'upload').length,
        existing: items.filter((item) => item.disposition === 'existing').length,
        localEntriesAtRisk: items.reduce((sum, item) => sum + item.localEntriesAtRisk, 0)
      },
      items
    };
  }

  _migrationRollbackMutations(accountId, items = []) {
    const remoteByUrl = new Map(this.store.getData().feeds
      .filter((feed) => feed.accountId === accountId && feed.remoteId)
      .map((feed) => [normalizeUrl(feed.xmlUrl), feed]));
    return items
      .filter((item) => item.disposition === 'upload')
      .map((item) => {
        const remote = remoteByUrl.get(normalizeUrl(item.xmlUrl));
        const syntheticId = item.xmlUrl.length <= 4091 ? `feed/${item.xmlUrl}` : '';
        const remoteId = text(remote?.remoteId || item.remoteId || syntheticId, 4096);
        return remoteId ? { accountId, type: 'subscription.remove', payload: { remoteId } } : null;
      })
      .filter(Boolean);
  }

  async migrateFeedsToAccount(input = {}) {
    const signal = this._networkSignal();
    const token = text(input.confirmationToken, 200);
    const preview = this.migrationPreviews.get(token);
    const accountId = text(input.targetAccountId, 200);
    const feedIds = [...new Set((Array.isArray(input.feedIds) ? input.feedIds : []).map((id) => text(id, 200)).filter(Boolean))];
    if (!preview || preview.expiresAt <= this.now()) throw new SyncAccountError('SYNC_MIGRATION_PREVIEW_EXPIRED');
    if (preview.accountId !== accountId || JSON.stringify(preview.feedIds) !== JSON.stringify(feedIds)) {
      throw new SyncAccountError('SYNC_MIGRATION_INVALID');
    }
    this.migrationPreviews.delete(token);
    const account = this._account(accountId);
    if (account.enabled === false) throw new SyncAccountError('SYNC_ACCOUNT_DISABLED');
    const migrationInput = {
      accountId,
      provider: account.provider,
      feedIds,
      preview: { summary: { total: preview.items.length }, items: preview.items }
    };
    const journal = await (this.store.beginFeedMigrationAsync
      ? this.store.beginFeedMigrationAsync(migrationInput)
      : this.store.beginFeedMigration(migrationInput));
    const migrationId = journal.id;
    try {
      const uploadItems = preview.items.filter((item) => item.disposition === 'upload');
      if (uploadItems.length) {
        const client = this._client(account);
        if (!await this._importOpmlWithReconciliation(client, uploadItems, signal)) {
          for (const item of uploadItems) {
            if (typeof client.subscribe !== 'function') throw new SyncAccountError('SYNC_PUSH_FAILED');
            await client.subscribe(item.xmlUrl, { title: item.title, label: item.category }, { signal });
            this._assertOperationActive(signal);
          }
        }
      }
      for (const item of preview.items) {
        this._assertOperationActive(signal);
        this.store.updateFeedMigration(migrationId, {
          item: { localFeedId: item.localFeedId, status: 'remote-confirmed', remoteFeedId: item.remoteId || '' }
        });
      }
      await this.syncNow(account.id);
      this._assertOperationActive(signal);
      const results = [];
      for (const item of preview.items) {
        this._assertOperationActive(signal);
        const remoteFeed = this.store.getData().feeds.find((feed) => feed.accountId === account.id
          && normalizeUrl(feed.xmlUrl) === item.xmlUrl);
        if (!remoteFeed) {
          this.store.updateFeedMigration(migrationId, {
            item: { localFeedId: item.localFeedId, status: 'failed', errorCode: 'SYNC_PULL_FAILED' }
          });
          results.push({ ...item, disposition: 'failed', errorCode: 'SYNC_PULL_FAILED' });
          continue;
        }
        const stateChanges = this._migrationEntryStateChanges(account.id, item.localFeedId, remoteFeed.id);
        for (let offset = 0; offset < stateChanges.length; offset += 200) {
          const chunk = stateChanges.slice(offset, offset + 200);
          this.enqueueBatch(chunk.map((change) => ({
            accountId: account.id,
            type: change.type,
            payload: change.payload
          })));
          const readIds = chunk.filter((change) => change.type === 'entry.read').map((change) => change.entryId);
          const starred = chunk.filter((change) => change.type === 'entry.star');
          for (const change of chunk.filter((candidate) => candidate.type === 'entry.read')) {
            this.store.updateEntriesRead([change.entryId], change.payload.read);
          }
          for (const change of starred) this.store.updateEntries([change.entryId], { starred: change.payload.starred });
          if (readIds.length || starred.length) await this.flush(account.id);
          this._assertOperationActive(signal);
        }
        this.store.updateFeedMigration(migrationId, {
          item: { localFeedId: item.localFeedId, status: 'local-bound', remoteFeedId: remoteFeed.id }
        });
        const reconciliationInput = {
          migrationId,
          localFeedId: item.localFeedId,
          remoteFeedId: remoteFeed.id
        };
        const stats = await (this.store.entryPersistence?.worker && this.store.reconcileFeedMigrationAsync
          ? this.store.reconcileFeedMigrationAsync(reconciliationInput)
          : this.store.reconcileFeedMigration(reconciliationInput));
        results.push({ ...item, remoteFeedId: remoteFeed.id, disposition: 'migrated', stats });
      }
      const failed = results.filter((item) => item.disposition === 'failed').length;
      if (failed) {
        const causeErrorCode = results.find((item) => item.disposition === 'failed')?.errorCode
          || 'SYNC_MIGRATION_FAILED';
        const rollbackMutations = this._migrationRollbackMutations(account.id, preview.items);
        const restoreOptions = {
          removeUploadedRemoteProjections: true,
          causeErrorCode
        };
        const restored = await (this.store.entryPersistence?.worker && this.store.restoreFeedMigrationBackupAsync
          ? this.store.restoreFeedMigrationBackupAsync(migrationId, restoreOptions)
          : this.store.restoreFeedMigrationBackup(migrationId, restoreOptions));
        if (rollbackMutations.length) this.enqueueBatch(rollbackMutations);
        return {
          migrationId,
          backup: restored.backup || null,
          summary: { total: results.length, migrated: 0, failed: results.length },
          items: preview.items.map((item) => ({
            ...item,
            disposition: 'failed',
            errorCode: 'SYNC_MIGRATION_RESTORED',
            localKept: true
          }))
        };
      }
      this.store.updateFeedMigration(migrationId, { status: 'reconciled' });
      return {
        migrationId,
        backup: this.store.getFeedMigration(migrationId)?.backup || null,
        summary: { total: results.length, migrated: results.length - failed, failed },
        items: results
      };
    } catch (error) {
      const syncError = (!this.networkEnabled || signal.aborted)
        ? new SyncAccountError('SYNC_ACCOUNT_DISABLED')
        : asSyncError(error, 'SYNC_MIGRATION_FAILED');
      const rollbackMutations = this._migrationRollbackMutations(account.id, preview.items);
      try {
        const restoreOptions = {
          removeUploadedRemoteProjections: true,
          causeErrorCode: syncError.code
        };
        await (this.store.entryPersistence?.worker && this.store.restoreFeedMigrationBackupAsync
          ? this.store.restoreFeedMigrationBackupAsync(migrationId, restoreOptions)
          : this.store.restoreFeedMigrationBackup(migrationId, restoreOptions));
        if (rollbackMutations.length) this.enqueueBatch(rollbackMutations);
      } catch (restoreError) {
        restoreError.causeCode = syncError.code;
        throw asSyncError(restoreError, 'SYNC_MIGRATION_FAILED');
      }
      throw syncError;
    }
  }

  _migrationEntryStateChanges(accountId, localFeedId, remoteFeedId) {
    const entries = this.store.getData().entries || [];
    const locals = entries.filter((entry) => entry.feedId === localFeedId);
    const remotes = entries.filter((entry) => entry.feedId === remoteFeedId && entry.accountId === accountId && entry.remoteId);
    const byLinkAndTitle = uniqueEntryLookup(locals, (entry) => {
      const link = migrationEntryLinkKey(entry);
      return link ? `${link}\u0000${migrationEntryTitle(entry)}` : '';
    });
    const byLink = uniqueEntryLookup(locals, migrationEntryLinkKey);
    const byGuid = uniqueEntryLookup(locals, (entry) => text(entry.guid, 4096));
    const changes = [];
    for (const remote of remotes) {
      const link = migrationEntryLinkKey(remote);
      const local = byLinkAndTitle.get(link ? `${link}\u0000${migrationEntryTitle(remote)}` : '')
        || byLink.get(link)
        || byGuid.get(text(remote.guid, 4096));
      if (!local) continue;
      if (!!local.read !== !!remote.read) {
        changes.push({ entryId: remote.id, type: 'entry.read', payload: { remoteId: remote.remoteId, read: !!local.read } });
      }
      if (!!local.starred !== !!remote.starred) {
        changes.push({ entryId: remote.id, type: 'entry.star', payload: { remoteId: remote.remoteId, starred: !!local.starred } });
      }
    }
    return changes;
  }

  _normalizeAccountInput(input = {}, options = {}) {
    const provider = text(input.provider || PROVIDER_FRESHRSS, 64).toLowerCase();
    const serverUrl = normalizeUrl(input.serverUrl);
    const username = text(input.username, 320);
    const credentials = input.credentials && typeof input.credentials === 'object' && !Array.isArray(input.credentials)
      ? structuredClone(input.credentials)
      : {};
    const password = input.password ?? input.apiPassword;
    if (password !== undefined && String(password)) credentials.password = String(password);
    if (!provider || !serverUrl || !username || (options.requireCredentials && !Object.values(credentials).some(Boolean))) {
      throw new SyncAccountError('SYNC_ACCOUNT_INVALID');
    }
    if (!this.providers.has(provider)) throw new SyncAccountError('SYNC_PROVIDER_UNSUPPORTED');
    return {
      id: text(input.id, 200),
      provider,
      displayName: text(input.displayName || username || provider, 200),
      serverUrl,
      username,
      enabled: input.enabled !== false,
      showOnlyThisAccount: options.requireCredentials ? false : input.showOnlyThisAccount === true,
      status: input.enabled === false ? 'disabled' : 'idle',
      lastSyncAt: text(input.lastSyncAt || input.lastSyncedAt, 64),
      lastAttemptAt: timestamp(input.lastAttemptAt),
      nextSyncAt: timestamp(input.nextSyncAt),
      serverRetryAt: timestamp(input.serverRetryAt),
      syncFailureCount: Math.max(0, Math.floor(Number(input.syncFailureCount) || 0)),
      lastErrorCode: '',
      credentials
    };
  }

  _accounts() {
    return this.store.getData().settings.sync?.accounts || [];
  }

  _account(accountId) {
    const account = this._accounts().find((item) => item.id === accountId);
    if (!account) throw new SyncAccountError('SYNC_ACCOUNT_NOT_FOUND');
    return account;
  }

  _pendingCount(accountId) {
    return (this.store.getData().syncMutationQueue || []).filter((mutation) => mutation.accountId === accountId).length;
  }

  _refreshIntervalMs() {
    return normalizeRefreshIntervalMinutes(
      this.store.getData().settings.general?.refreshIntervalMinutes
    ) * 60 * 1000;
  }

  _client(account, options = {}) {
    const factory = this.providers.get(account.provider);
    if (!factory) throw new SyncAccountError('SYNC_PROVIDER_UNSUPPORTED');
    return factory(structuredClone(account), options);
  }

  async _testCandidate(account, signal) {
    try {
      const client = this._client(account, { persistSession: false });
      let result;
      if (typeof client.testConnection === 'function') {
        result = await client.testConnection({ signal });
        this._assertOperationActive(signal);
        if (result?.session?.auth) account.credentials = { ...account.credentials, auth: String(result.session.auth) };
      } else if (typeof client.login === 'function' && account.credentials?.password) {
        result = await client.login(account.username, account.credentials.password, { signal });
        this._assertOperationActive(signal);
        if (result?.auth) account.credentials = { ...account.credentials, auth: String(result.auth) };
        if (typeof client.listSubscriptions === 'function') await client.listSubscriptions({ signal });
        if (typeof client.listTags === 'function') await client.listTags({ signal });
      } else if (typeof client.listSubscriptions === 'function') {
        await client.listSubscriptions({ signal });
        if (typeof client.listTags === 'function') await client.listTags({ signal });
        result = { ok: true };
      } else {
        throw new Error('Provider has no connection test');
      }
      if (result === false || result?.ok === false) throw new Error('Connection rejected');
      return result;
    } catch (error) {
      this._assertOperationActive(signal);
      throw asSyncError(error, 'SYNC_TEST_FAILED');
    }
  }

  async _pull(client, account, signal, options = {}) {
    if (typeof client.pull === 'function') {
      const entries = this.store.getData().entries;
      const knownItems = [];
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (entry.accountId === account.id
            && entry.remoteId
            && (entry.__tidingsHasContent === true || entry.contentHtml || entry.text || entry.body?.length)) {
          knownItems.push({
            remoteId: entry.remoteId,
            read: !!entry.read,
            starred: !!entry.starred,
            publishedAt: entry.publishedAt || entry.updatedAt || ''
          });
        }
        const completed = index + 1;
        if (completed % SNAPSHOT_YIELD_INTERVAL === 0) {
          await this._yieldForMain({
            phase: 'known-items',
            source: options.source || 'manual',
            completed,
            total: entries.length
          }, signal);
        }
      }
      const snapshot = await client.pull({
        account: accountProjection(account),
        since: account.lastSyncAt || '',
        knownItems,
        maxItems: 10000,
        maxPages: 100,
        signal
      });
      if ((snapshot?.hasMore || text(snapshot?.continuation, 4096)) && snapshot?.stateSets?.complete !== true) {
        throw new SyncAccountError('SYNC_PULL_FAILED');
      }
      return snapshot;
    }
    if (typeof client.fetchSnapshot === 'function') return client.fetchSnapshot({ since: account.lastSyncAt || '', signal });
    if (typeof client.pullSnapshot === 'function') return client.pullSnapshot({ since: account.lastSyncAt || '', signal });
    if (typeof client.listSubscriptions === 'function' && typeof client.listStreamContents === 'function') {
      const [subscriptions, categories, stream] = await Promise.all([
        client.listSubscriptions({ signal }),
        typeof client.listTags === 'function' ? client.listTags({ signal }) : [],
        client.listStreamContents({ signal })
      ]);
      return { subscriptions, categories, items: stream?.items || [], continuation: stream?.continuation || '' };
    }
    throw new SyncAccountError('SYNC_PULL_FAILED');
  }

  async _applyMutation(client, mutation, signal) {
    const options = { signal };
    if (typeof client.applyMutation === 'function') return client.applyMutation(structuredClone(mutation), options);
    if (typeof client.pushMutation === 'function') return client.pushMutation(structuredClone(mutation), options);
    const payload = mutation.payload || {};
    if (mutation.type === 'entry.read') {
      const method = payload.read ? client.markRead : client.markUnread;
      if (typeof method === 'function') return method.call(client, [payload.remoteId], options);
    }
    if (mutation.type === 'entry.star' && typeof client.setStarred === 'function') {
      return client.setStarred([payload.remoteId], payload.starred, options);
    }
    if (mutation.type === 'subscription.add' && typeof client.subscribe === 'function') {
      return client.subscribe(payload.url, { title: payload.title, label: payload.categoryId }, options);
    }
    if (mutation.type === 'subscription.update' && typeof client.updateSubscription === 'function') {
      return client.updateSubscription(payload.remoteId, {
        title: payload.title,
        addLabel: payload.categoryId,
        removeLabels: payload.removeCategoryIds || payload.removeCategoryId
      }, options);
    }
    if (mutation.type === 'subscription.remove' && typeof client.unsubscribe === 'function') {
      return client.unsubscribe(payload.remoteId, options);
    }
    throw new SyncAccountError('SYNC_PUSH_FAILED');
  }

  _saveState(account, patch) {
    return this.store.upsertSyncAccount({ ...account, ...patch, credentials: account.credentials });
  }

  _log(error, phase) {
    try {
      this.logger?.warn?.('Sync account operation failed', { phase, code: error.code });
    } catch {}
  }
}

module.exports = {
  SyncAccountService,
  SyncAccountError,
  accountProjection,
  normalizeMutation,
  PROVIDER_FRESHRSS
};
