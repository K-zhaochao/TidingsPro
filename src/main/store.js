const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { performance } = require('node:perf_hooks');
const { DEFAULT_SETTINGS, DEFAULT_AI_PROVIDER_ID, VIEW_DEFS, createDefaultSettings } = require('./defaults');
const { findConflict, normalizeSpec, parseSpec, isReservedChord } = require('../shared/shortcut-utils');
const { normalizeBriefSettings, dateKeyFor } = require('./brief-service');
const { EntryStateDb } = require('./entry-state-db');
const { hasUrlSecretParameters, isSecretKey, sanitizeUrl } = require('./config-package');
const {
  safeIsoTime,
  safeTimeMs,
  nextRefreshBackoffAt,
  nextScheduledRefreshAt,
  accountNextRefreshAt,
  normalizeRefreshIntervalMinutes
} = require('./feed-refresh-scheduler');
const { entryCacheBytes } = require('./entry-query-shared');
const { DEFERRED_ENTRY_MARKER, DEFERRED_ENTRY_FIELDS, projectEntry } = require('./entry-projection');
const { verifyFeedMigrationBackup } = require('./feed-migration-backup');
const { normalizeNetworkSettings } = require('./mainland-network');
const { normalizeUpdateSettings } = require('./windows-updater');

const MAX_SYNC_MUTATIONS = 2000;
const MAX_DUE_SYNC_MUTATIONS = 200;
const CACHE_ENFORCEMENT_STEP_ITEMS = 256;
const CACHE_ENFORCEMENT_STEP_CLEARS = 64;
const CACHE_ENFORCEMENT_STEP_BYTES = 512 * 1024;
const CACHE_ENFORCEMENT_STEP_MS = 8;
const SYNC_MIGRATION_STATUSES = new Set(['pending', 'remote-confirmed', 'local-bound', 'reconciled', 'failed']);
const entryReplacements = new WeakMap();

function emptyDeferredValue(value) {
  return value === undefined || value === null || value === ''
    || (Array.isArray(value) && value.length === 0)
    || (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);
}


function currentEntryRecord(entry) {
  let current = entry;
  const chain = [];
  while (current && entryReplacements.has(current)) {
    chain.push(current);
    current = entryReplacements.get(current);
  }
  for (const stale of chain) entryReplacements.set(stale, current);
  return current;
}

function deepMerge(base, override) {
  if (!override || typeof override !== 'object') return structuredClone(base);
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key]) {
      out[key] = deepMerge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function stableId(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 16);
}

function entryLinkKey(entry = {}) {
  let url = '';
  try {
    const parsed = new URL(entry.link || '');
    parsed.hash = '';
    url = `${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ''}${parsed.pathname.replace(/\/+$/, '') || '/'}${parsed.search}`;
  } catch {}
  return url;
}

function entryIdentityKey(entry = {}, feedId = entry.feedId || '', url = entryLinkKey(entry)) {
  const title = String(entry.title || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  return `${feedId}\u0000${url}\u0000${title}`;
}

function ensureUniqueEntryIds(data = {}) {
  const seen = new Set();
  let changed = false;
  (data.entries || []).forEach((entry, index) => {
    if (entry.id && !seen.has(entry.id)) {
      seen.add(entry.id);
      return;
    }
    const base = `entry:${entryIdentityKey(entry)}:${entry.publishedAt || entry.updatedAt || ''}:${index}`;
    let id = stableId(base);
    let suffix = 0;
    while (seen.has(id)) id = stableId(`${base}:${suffix += 1}`);
    entry.id = id;
    seen.add(id);
    changed = true;
  });
  return changed;
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeSyncAccount(account = {}, index = 0) {
  const provider = String(account.provider || '').trim().toLowerCase();
  const serverUrl = sanitizeUrl(account.serverUrl || '');
  const username = String(account.username || '').trim();
  return {
    id: String(account.id || stableId(`sync-account:${provider}:${serverUrl}:${username}:${index}`)),
    provider,
    displayName: String(account.displayName || username || provider).trim(),
    serverUrl,
    username,
    enabled: account.enabled !== false,
    showOnlyThisAccount: account.showOnlyThisAccount === true,
    status: ['idle', 'syncing', 'ok', 'error', 'disabled'].includes(account.status) ? account.status : 'idle',
    lastSyncAt: String(account.lastSyncAt || account.lastSyncedAt || ''),
    lastAttemptAt: safeIsoTime(account.lastAttemptAt || ''),
    nextSyncAt: safeIsoTime(account.nextSyncAt || ''),
    serverRetryAt: safeIsoTime(account.serverRetryAt || ''),
    syncFailureCount: Math.max(0, Number(account.syncFailureCount) || 0),
    lastErrorCode: String(account.lastErrorCode || ''),
    credentials: account.credentials && typeof account.credentials === 'object' && !Array.isArray(account.credentials)
      ? account.credentials
      : {}
  };
}

function sanitizeSyncMutationPayload(value) {
  if (Array.isArray(value)) return value.map((item) => sanitizeSyncMutationPayload(item));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !isSecretKey(key))
    .map(([key, item]) => [key, sanitizeSyncMutationPayload(item)]));
}

function normalizeSyncMutation(mutation = {}, index = 0) {
  const idempotencyKey = String(mutation.idempotencyKey || mutation.key || '').trim();
  if (!idempotencyKey) return null;
  const createdAt = String(mutation.createdAt || nowIso());
  return {
    idempotencyKey,
    accountId: String(mutation.accountId || ''),
    type: String(mutation.type || ''),
    resourceType: String(mutation.resourceType || ''),
    resourceId: String(mutation.resourceId || ''),
    remoteId: String(mutation.remoteId || ''),
    payload: mutation.payload && typeof mutation.payload === 'object'
      ? sanitizeSyncMutationPayload(mutation.payload)
      : {},
    attempts: clampNumber(mutation.attempts, 0, 0, 1000),
    nextAttemptAt: String(mutation.nextAttemptAt || createdAt),
    lastErrorCode: String(mutation.lastErrorCode || ''),
    createdAt,
    updatedAt: String(mutation.updatedAt || createdAt),
    order: Number.isFinite(Number(mutation.order)) ? Number(mutation.order) : index
  };
}

function normalizeSyncMutationQueue(value = []) {
  const byKey = new Map();
  (Array.isArray(value) ? value : []).forEach((mutation, index) => {
    const normalized = normalizeSyncMutation(mutation, index);
    if (normalized) byKey.set(normalized.idempotencyKey, normalized);
  });
  return [...byKey.values()]
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.order - right.order)
    .slice(-MAX_SYNC_MUTATIONS)
    .map(({ order, ...mutation }) => mutation);
}

function categoryScope(input = {}) {
  return {
    accountId: String(input.accountId || '').trim(),
    provider: String(input.provider || '').trim().toLowerCase(),
    remoteId: String(input.remoteId || '').trim()
  };
}

function scopedCategoryId(name, scope = {}) {
  const normalized = categoryScope(scope);
  if (!normalized.accountId && !normalized.remoteId) return stableId(`cat:${String(name || '默认分类')}`);
  return stableId(`cat:${normalized.accountId || 'local'}:${normalized.remoteId || String(name || '默认分类')}`);
}

function normalizeCategory(category = {}, index = 0) {
  const name = String(category.name || '默认分类').trim() || '默认分类';
  const scope = categoryScope(category);
  return {
    id: String(category.id || scopedCategoryId(name, scope)),
    name,
    order: Number.isFinite(Number(category.order)) ? Number(category.order) : index,
    ...scope
  };
}

function normalizeMigrationItem(item = {}, index = 0) {
  const status = SYNC_MIGRATION_STATUSES.has(item.status) ? item.status : 'pending';
  return {
    localFeedId: String(item.localFeedId || item.feedId || '').trim(),
    remoteFeedId: String(item.remoteFeedId || '').trim(),
    canonicalUrl: String(item.canonicalUrl || '').trim(),
    status,
    errorCode: String(item.errorCode || ''),
    createdAt: String(item.createdAt || nowIso()),
    updatedAt: String(item.updatedAt || item.createdAt || nowIso()),
    order: Number.isFinite(Number(item.order)) ? Number(item.order) : index
  };
}

function normalizeFeedMigration(migration = {}, index = 0) {
  const createdAt = String(migration.createdAt || nowIso());
  const status = SYNC_MIGRATION_STATUSES.has(migration.status) ? migration.status : 'pending';
  const rawItems = Array.isArray(migration.items)
    ? migration.items
    : (migration.feedIds || []).map((localFeedId) => ({ localFeedId }));
  const items = rawItems
    .map((item, itemIndex) => normalizeMigrationItem(item, itemIndex))
    .filter((item) => item.localFeedId)
    .map(({ order, ...item }) => item);
  const backup = migration.backup && typeof migration.backup === 'object'
    ? {
        file: String(migration.backup.file || ''),
        sha256: String(migration.backup.sha256 || ''),
        feedCount: Math.max(0, Number(migration.backup.feedCount) || 0),
        categoryCount: Math.max(0, Number(migration.backup.categoryCount) || 0),
        entryCount: Math.max(0, Number(migration.backup.entryCount) || 0),
        createdAt: String(migration.backup.createdAt || createdAt)
      }
    : null;
  return {
    id: String(migration.id || stableId(`feed-migration:${createdAt}:${index}`)),
    accountId: String(migration.accountId || '').trim(),
    provider: String(migration.provider || 'freshrss').trim().toLowerCase(),
    status,
    feedIds: items.map((item) => item.localFeedId),
    items,
    preview: migration.preview && typeof migration.preview === 'object' ? structuredClone(migration.preview) : {},
    backup,
    errorCode: String(migration.errorCode || ''),
    error: String(migration.error || ''),
    createdAt,
    updatedAt: String(migration.updatedAt || createdAt)
  };
}

function normalizeFeedMigrations(value = []) {
  const seen = new Set();
  return (Array.isArray(value) ? value : [])
    .map((migration, index) => normalizeFeedMigration(migration, index))
    .filter((migration) => migration.id && !seen.has(migration.id) && seen.add(migration.id));
}

function canTransitionMigrationStatus(from, to) {
  if (from === to) return true;
  if (from === 'reconciled') return false;
  if (from === 'failed') return ['pending', 'remote-confirmed'].includes(to);
  return {
    pending: ['remote-confirmed', 'failed'],
    'remote-confirmed': ['local-bound', 'reconciled', 'failed'],
    'local-bound': ['reconciled', 'failed']
  }[from]?.includes(to) || false;
}

function migrationAggregateStatus(items = [], fallback = 'pending') {
  if (!items.length) return fallback;
  if (items.every((item) => item.status === 'reconciled')) return 'reconciled';
  if (items.some((item) => item.status === 'failed')) return 'failed';
  if (items.some((item) => item.status === 'local-bound')) return 'local-bound';
  if (items.some((item) => item.status === 'remote-confirmed')) return 'remote-confirmed';
  return 'pending';
}

function normalizedEntryTitle(entry = {}) {
  return String(entry.title || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

function uniqueEntryLookup(entries = [], keyFor) {
  const result = new Map();
  for (const candidate of entries) {
    const entry = currentEntryRecord(candidate);
    const key = keyFor(entry);
    if (!key) continue;
    result.set(key, result.has(key) ? null : entry);
  }
  return result;
}

function preserveLocalEntryPrivateState(remoteEntry, localEntry) {
  if (!remoteEntry || !localEntry) return;
  for (const key of ['aiSummary', 'translations', 'attachments', 'subtitles', 'subtitleStatus']) {
    const value = localEntry[key];
    if (value === undefined || value === null || value === '') continue;
    if ((key === 'translations' || key === 'attachments') && !Object.keys(value || {}).length) continue;
    if (key === 'subtitles' && !Array.isArray(value)) continue;
    remoteEntry[key] = structuredClone(value);
  }
  if (localEntry.fullTextStatus === 'full') {
    for (const key of [
      'contentHtml', 'text', 'body', 'bodyExpected', 'fullTextStatus', 'fullTextError',
      'fullTextVersion', 'fullTextFetchedAt'
    ]) {
      if (localEntry[key] !== undefined) remoteEntry[key] = structuredClone(localEntry[key]);
    }
  }
}

function normalizeFeedRecord(feed = {}, index = 0) {
  return {
    ...feed,
    id: String(feed.id || stableId(`feed:${feed.xmlUrl || feed.url || index}`)),
    title: String(feed.title || feed.text || feed.xmlUrl || ''),
    text: String(feed.text || feed.title || feed.xmlUrl || ''),
    xmlUrl: String(feed.xmlUrl || feed.url || ''),
    htmlUrl: String(feed.htmlUrl || ''),
    iconUrl: String(feed.iconUrl || ''),
    iconSourceUrl: String(feed.iconSourceUrl || ''),
    iconFetchedAt: safeIsoTime(feed.iconFetchedAt || ''),
    iconLastAttemptAt: safeIsoTime(feed.iconLastAttemptAt || ''),
    iconRetryAt: safeIsoTime(feed.iconRetryAt || ''),
    iconFailureCount: Math.max(0, Number(feed.iconFailureCount) || 0),
    httpEtag: String(feed.httpEtag || ''),
    httpLastModified: String(feed.httpLastModified || ''),
    nextRefreshAt: safeIsoTime(feed.nextRefreshAt || feed.refreshRetryAt || ''),
    refreshRetryAt: '',
    serverRetryAt: safeIsoTime(feed.serverRetryAt || ''),
    refreshFailureCount: Math.max(0, Number(feed.refreshFailureCount) || 0),
    status: feed.status || 'idle',
    error: String(feed.error || ''),
    errorCode: String(feed.errorCode || ''),
    errorAt: safeIsoTime(feed.errorAt || ''),
    errorDiagnostic: feed.errorDiagnostic || null,
    type: String(feed.type || 'articles'),
    declaredType: ['articles', 'audio', 'videos'].includes(String(feed.declaredType || ''))
      ? String(feed.declaredType)
      : '',
    manualType: feed.manualType === true,
    tags: Array.isArray(feed.tags) ? feed.tags : String(feed.tags || '').split(',').map((item) => item.trim()).filter(Boolean),
    accountId: String(feed.accountId || ''),
    provider: String(feed.provider || ''),
    remoteId: String(feed.remoteId || ''),
    remoteCategoryIds: Array.isArray(feed.remoteCategoryIds) ? feed.remoteCategoryIds : [],
    unreadCount: Math.max(0, Number(feed.unreadCount) || 0),
    itemCount: Math.max(0, Number(feed.itemCount) || 0),
    createdAt: safeIsoTime(feed.createdAt || '') || nowIso(),
    lastFetchedAt: safeIsoTime(feed.lastFetchedAt || ''),
    lastAttemptAt: safeIsoTime(feed.lastAttemptAt || '')
  };
}

function migrateScopedCategories(data = {}) {
  const legacyCategories = new Map((data.categories || []).map((category) => [category.id, category]));
  const categories = [];
  const byIdentity = new Map();
  const ensureCategory = (name, scope = {}) => {
    const clean = String(name || '默认分类').trim() || '默认分类';
    const normalizedScope = categoryScope(scope);
    const key = `${normalizedScope.accountId}\u0000${normalizedScope.remoteId || clean}`;
    let category = byIdentity.get(key);
    if (!category) {
      category = normalizeCategory({
        id: scopedCategoryId(clean, normalizedScope),
        name: clean,
        order: categories.length,
        ...normalizedScope
      }, categories.length);
      categories.push(category);
      byIdentity.set(key, category);
    }
    return category;
  };
  for (const feed of data.feeds || []) {
    const legacy = legacyCategories.get(feed.categoryId);
    const scope = {
      accountId: feed.accountId || '',
      provider: feed.provider || '',
      remoteId: Array.isArray(feed.remoteCategoryIds) ? feed.remoteCategoryIds[0] || '' : ''
    };
    feed.categoryId = ensureCategory(legacy?.name || '默认分类', scope).id;
  }
  for (const category of legacyCategories.values()) ensureCategory(category.name, {});
  data.categories = categories.map((category, order) => ({ ...category, order }));
}

function sameSyncMutation(left, right) {
  if (!left || !right) return false;
  return left.idempotencyKey === right.idempotencyKey
    && left.type === right.type
    && left.remoteId === right.remoteId
    && isDeepStrictEqual(left.payload, right.payload);
}

function entryPatchChanges(previous, next) {
  return Object.entries(next).some(([key, value]) => !isDeepStrictEqual(previous[key], value));
}

function entryIndexes(entries = []) {
  const byId = new Map();
  const byIdentity = new Map();
  const byRemoteIdentity = new Map();
  const corruptedByLink = new Map();
  let itemCount = 0;
  let unreadCount = 0;
  for (const candidate of entries) {
    const entry = currentEntryRecord(candidate);
    itemCount += 1;
    if (!entry.read) unreadCount += 1;
    byId.set(entry.id, entry);
    byIdentity.set(entryIdentityKey(entry), entry);
    if (entry.accountId && entry.remoteId) {
      byRemoteIdentity.set(`${entry.accountId}\u0000${entry.remoteId}`, entry);
    }
    const link = entryLinkKey(entry);
    if (link && String(entry.title || '').includes('\uFFFD')) {
      corruptedByLink.set(link, corruptedByLink.has(link) ? null : entry);
    }
  }
  return { byId, byIdentity, byRemoteIdentity, corruptedByLink, itemCount, unreadCount };
}

function remoteEntryIndexes(entries = []) {
  const byId = new Map();
  const byRemoteIdentity = new Map();
  for (const entry of entries) {
    byId.set(entry.id, entry);
    if (entry.accountId && entry.remoteId) {
      byRemoteIdentity.set(`${entry.accountId}\u0000${entry.remoteId}`, entry);
    }
  }
  return { byId, byIdentity: new Map(), byRemoteIdentity, corruptedByLink: new Map() };
}

function mergeEntriesIntoFeed(data, feedId, entries, options = {}) {
  const indexes = options.indexes || entryIndexes(data.entries.filter((entry) => entry.feedId === feedId));
  const feed = options.feed || data.feeds.find((item) => item.id === feedId);
  const stateByRemoteId = options.stateByRemoteId instanceof Map ? options.stateByRemoteId : null;
  const initialReadCutoff = Number(options.initialReadCutoff) || 0;
  const feedType = feed?.type || 'articles';
  const inferredFeedType = feed && !feed.manualType
    ? inferFeedViewFromMetadata(feed, options.categoryName ?? categoryNameFor(data, feed))
    : '';
  const feedOwnsEntryType = feed?.manualType || (!!inferredFeedType && feedType !== 'articles');
  let inserted = 0;
  let autoRead = 0;
  const insertedEntries = [];
  const changedEntries = [];
  let contentChanged = false;
  for (const entry of entries) {
    const requestedId = entry.id || stableId(`${feedId}:${entry.link || entry.title}`);
    const remoteIdentity = entry.accountId && entry.remoteId ? `${entry.accountId}\u0000${entry.remoteId}` : '';
    let previous = indexes.byId.get(requestedId) || indexes.byRemoteIdentity.get(remoteIdentity);
    let link = '';
    let identity = '';
    if (!previous && !options.remoteIdentityOnly) {
      link = entryLinkKey(entry);
      identity = entryIdentityKey(entry, feedId, link);
      previous = indexes.byIdentity.get(identity) || indexes.corruptedByLink.get(link);
    }
    const id = previous?.id || requestedId;
    const remoteState = stateByRemoteId?.get(entry.remoteId);
    if (!previous && options.reuseNewEntries) {
      Object.assign(entry, {
        id,
        feedId,
        accountId: entry.accountId ?? feed?.accountId ?? '',
        provider: entry.provider ?? feed?.provider ?? '',
        remoteId: entry.remoteId ?? '',
        publishedAtInferred: !!entry.publishedAtInferred,
        updatedAtInferred: !!entry.updatedAtInferred,
        type: feedOwnsEntryType ? feedType : (entry.type || 'articles'),
        read: remoteState && Object.hasOwn(remoteState, 'read') ? !!remoteState.read : false,
        starred: remoteState && Object.hasOwn(remoteState, 'starred') ? !!remoteState.starred : false,
        aiSummary: entry.aiSummary || '',
        translations: entry.translations || {},
        imageUrl: entry.imageUrl || ''
      });
      if (!feedOwnsEntryType) clearInvalidVideoTarget(entry);
      data.entries.push(entry);
      indexes.byId.set(entry.id, entry);
      if (entry.accountId && entry.remoteId) indexes.byRemoteIdentity.set(remoteIdentity, entry);
      inserted += 1;
      indexes.itemCount = (indexes.itemCount || 0) + 1;
      if (!entry.read) indexes.unreadCount = (indexes.unreadCount || 0) + 1;
      insertedEntries.push(entry);
      changedEntries.push(entry);
      contentChanged = true;
      continue;
    }
    const keepFullText = !entry.accountId && previous?.fullTextStatus === 'full' && entry.bodyExpected !== false;
    const keepAttachments = previous?.attachments && Object.keys(previous.attachments).length && !entry.attachments;
    const entryType = feedOwnsEntryType ? feedType : (entry.type || previous?.type || 'articles');
    let initiallyRead = false;
    if (!previous && initialReadCutoff > 0) {
      const publishedTime = new Date(entry.publishedAt || entry.updatedAt || 0).getTime();
      initiallyRead = Number.isFinite(publishedTime) && publishedTime > 0 && publishedTime < initialReadCutoff;
    }
    const projection = {
      id,
      feedId,
      accountId: entry.accountId ?? previous?.accountId ?? feed?.accountId ?? '',
      provider: entry.provider ?? previous?.provider ?? feed?.provider ?? '',
      remoteId: entry.remoteId ?? previous?.remoteId ?? '',
      publishedAt: entry.publishedAtInferred && previous?.publishedAt ? previous.publishedAt : entry.publishedAt,
      updatedAt: entry.updatedAtInferred && previous?.updatedAt ? previous.updatedAt : entry.updatedAt,
      publishedAtInferred: entry.publishedAtInferred && previous?.publishedAt
        ? !!previous.publishedAtInferred : !!entry.publishedAtInferred,
      updatedAtInferred: entry.updatedAtInferred && previous?.updatedAt
        ? !!previous.updatedAtInferred : !!entry.updatedAtInferred,
      type: entryType,
      read: remoteState && Object.hasOwn(remoteState, 'read')
        ? !!remoteState.read : (previous ? !!previous.read : initiallyRead),
      starred: remoteState && Object.hasOwn(remoteState, 'starred')
        ? !!remoteState.starred : (previous?.starred || false),
      aiSummary: previous?.aiSummary || entry.aiSummary || '',
      translations: previous?.translations || entry.translations || {},
      contentHtml: keepFullText ? previous.contentHtml : entry.contentHtml,
      text: keepFullText ? previous.text : entry.text,
      body: keepFullText ? previous.body : entry.body,
      imageUrl: entry.imageUrl || previous?.imageUrl || '',
      bodyExpected: keepFullText ? previous.bodyExpected : entry.bodyExpected,
      fullTextStatus: keepFullText ? previous.fullTextStatus : entry.fullTextStatus,
      fullTextError: keepFullText ? previous.fullTextError : entry.fullTextError,
      fullTextVersion: keepFullText ? previous.fullTextVersion : entry.fullTextVersion,
      fullTextFetchedAt: keepFullText ? previous.fullTextFetchedAt : entry.fullTextFetchedAt,
      attachments: keepAttachments ? previous.attachments : entry.attachments
    };
    const next = previous || !options.reuseNewEntries ? { ...entry, ...projection } : Object.assign(entry, projection);
    if (previous?.[DEFERRED_ENTRY_MARKER] === true) {
      next[DEFERRED_ENTRY_MARKER] = true;
      next.__tidingsHasContent = !!(previous.__tidingsHasContent || entry.contentHtml || entry.text
        || (Array.isArray(entry.body) && entry.body.length));
      next.__tidingsTextLength = previous.__tidingsTextLength || 0;
      next.__tidingsHtmlLength = previous.__tidingsHtmlLength || 0;
      next.__tidingsHasImage = !!previous.__tidingsHasImage;
      next.__tidingsMediaEvidence = previous.__tidingsMediaEvidence || '';
      for (const field of DEFERRED_ENTRY_FIELDS) {
        if (emptyDeferredValue(next[field])) delete next[field];
      }
      if (previous.__tidingsMinimalProjection) {
        next.__tidingsMinimalProjection = true;
        for (const field of ['media', 'title', 'link', 'guid', 'sourceTitle', 'author',
          'imageUrl', 'audioUrl', 'videoUrl', 'embedUrl']) {
          if (!Object.hasOwn(previous, field) && emptyDeferredValue(next[field])) delete next[field];
        }
      }
    }
    if (!feedOwnsEntryType) clearInvalidVideoTarget(next);
    let stored = next;
    if (previous) {
      const changed = entryPatchChanges(previous, next);
      if (changed) {
        if (!!previous.read !== !!next.read) {
          indexes.unreadCount = (indexes.unreadCount || 0) + (next.read ? -1 : 1);
        }
        contentChanged ||= Object.entries(next).some(([key, value]) => (
          !['read', 'starred'].includes(key) && !isDeepStrictEqual(previous[key], value)
        ));
        stored = options.copyOnWrite ? next : Object.assign(previous, next);
        if (options.copyOnWrite) {
          const position = options.entryPositions?.get(previous.id);
          if (position !== undefined) data.entries[position] = stored;
        }
        changedEntries.push(stored);
      }
      if (!changed) stored = previous;
      if (link) indexes.corruptedByLink.delete(link);
    } else {
      contentChanged = true;
      data.entries.push(next);
      inserted += 1;
      indexes.itemCount = (indexes.itemCount || 0) + 1;
      if (!next.read) indexes.unreadCount = (indexes.unreadCount || 0) + 1;
      if (initiallyRead) autoRead += 1;
      insertedEntries.push(next);
      changedEntries.push(next);
    }
    indexes.byId.set(stored.id, stored);
    if (identity) indexes.byIdentity.set(identity, stored);
    if (stored.accountId && stored.remoteId) {
      indexes.byRemoteIdentity.set(`${stored.accountId}\u0000${stored.remoteId}`, stored);
    }
  }
  if (feed) {
    feed.lastFetchedAt = nowIso();
    feed.lastAttemptAt = feed.lastFetchedAt;
    feed.status = 'ok';
    feed.error = '';
    feed.errorCode = '';
    feed.errorAt = '';
    feed.errorDiagnostic = null;
    feed.refreshFailureCount = 0;
    feed.refreshRetryAt = '';
    feed.serverRetryAt = '';
  }
  return { inserted, autoRead, insertedEntries, changedEntries, contentChanged };
}

function normalizeScheduledRadarState(value = {}) {
  const completed = value?.completed && typeof value.completed === 'object' && !Array.isArray(value.completed)
    ? value.completed
    : {};
  const records = Object.entries(completed)
    .filter(([key, record]) => /^\d{4}-\d{2}-\d{2}:(?:all|articles)$/.test(key) && record && typeof record === 'object')
    .sort((left, right) => String(right[1].completedAt || '').localeCompare(String(left[1].completedAt || '')))
    .slice(0, 90);
  return { completed: Object.fromEntries(records) };
}

function scheduledRadarKey(dateKey, view) {
  return `${dateKey}:${view}`;
}

function sanitizeLegacyAiEndpoint(value = '') {
  const source = String(value || '').trim();
  if (!source) return source;
  try {
    const parsed = new URL(source);
    if (!parsed.username && !parsed.password && !hasUrlSecretParameters(parsed.href)) return source;
    return sanitizeUrl(parsed.href);
  } catch {
    return source;
  }
}

function migrateLegacyAiEndpointCredentials(settings = {}) {
  const ai = settings.ai;
  if (!ai || typeof ai !== 'object') return false;
  let changed = false;
  const clean = (value) => {
    const sanitized = sanitizeLegacyAiEndpoint(value);
    if (sanitized !== value) changed = true;
    return sanitized;
  };
  ai.endpoint = clean(ai.endpoint || '');
  if (Array.isArray(ai.providers)) {
    for (const provider of ai.providers) provider.endpoint = clean(provider.endpoint || '');
  }
  return changed;
}

function backupCorruptJson(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (let suffix = 0; suffix < 1000; suffix += 1) {
    const discriminator = suffix ? `-${suffix}` : '';
    const backup = file.replace(/\.json$/i, `.corrupt-${stamp}${discriminator}.json`);
    try {
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(backup, 0o600);
      return backup;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('Unable to allocate a backup filename for corrupt Tidings data');
}

function clampNumber(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function cacheLimitMb(settings = {}) {
  return clampNumber(settings.data?.cacheLimitMb, DEFAULT_SETTINGS.data.cacheLimitMb, 50, 5120);
}

function normalizeShortcutSettings(settings = {}) {
  if (!settings.shortcuts || typeof settings.shortcuts !== 'object' || Array.isArray(settings.shortcuts)) {
    settings.shortcuts = structuredClone(DEFAULT_SETTINGS.shortcuts);
    return;
  }
  settings.shortcuts = {
    ...DEFAULT_SETTINGS.shortcuts,
    ...settings.shortcuts
  };
  if (settings.shortcuts.readingMode === 'r') {
    settings.shortcuts.readingMode = DEFAULT_SETTINGS.shortcuts.readingMode;
  }
  for (const key of Object.keys(DEFAULT_SETTINGS.shortcuts)) {
    const normalized = normalizeSpec(settings.shortcuts[key]);
    if (!normalized || parseSpec(normalized).some(isReservedChord)) settings.shortcuts[key] = DEFAULT_SETTINGS.shortcuts[key];
  }
  const conflicts = new Set();
  for (const key of Object.keys(DEFAULT_SETTINGS.shortcuts)) {
    const conflict = findConflict(settings.shortcuts, key, settings.shortcuts[key]);
    if (conflict) {
      conflicts.add(key);
      conflicts.add(conflict);
    }
  }
  conflicts.forEach((key) => {
    settings.shortcuts[key] = DEFAULT_SETTINGS.shortcuts[key];
  });
}

function cacheLimitBytes(settings = {}) {
  return cacheLimitMb(settings) * 1024 * 1024;
}

function byteSize(value) {
  if (value === undefined || value === null || value === '') return 0;
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function estimateCacheBytes(data = {}) {
  const lastContent = {};
  const entryBytes = (data.entries || []).reduce((total, entry) => total + entryCacheBytes(entry, lastContent), 0);
  return entryBytes + (Array.isArray(data.smokeReports) && data.smokeReports.length ? byteSize(data.smokeReports) : 0);
}

function clearEntryCache(entry = {}, knownBytes) {
  const before = knownBytes === undefined ? entryCacheBytes(entry) : knownBytes;
  if (!before) return 0;
  entry.contentHtml = '';
  entry.fullTextStatus = '';
  entry.fullTextError = '';
  entry.fullTextVersion = 0;
  entry.fullTextFetchedAt = '';
  entry.attachments = {};
  entry.aiSummary = '';
  entry.translations = {};
  entry.subtitles = [];
  entry.subtitleStatus = 'missing';
  return before;
}

function cacheSortTime(entry = {}) {
  const value = entry.fullTextFetchedAt || entry.publishedAt || entry.createdAt || 0;
  const time = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? Math.trunc(time) : 0;
}

// Keep only array indexes on the heap. Object-per-entry heaps can force a
// long GC pause even when the scanner itself yields every few milliseconds.
function cacheCandidateBefore(times, left, right) {
  return times[left] < times[right] || (times[left] === times[right] && left < right);
}

function pushCacheCandidate(state, order) {
  const { heap, times } = state;
  times[order] = cacheSortTime(state.entries[order]);
  let index = state.heapSize++;
  while (index > 0) {
    const parentIndex = Math.floor((index - 1) / 2);
    const parent = heap[parentIndex];
    if (!cacheCandidateBefore(times, order, parent)) break;
    heap[index] = parent;
    index = parentIndex;
  }
  heap[index] = order;
}

function popCacheCandidate(state) {
  const { heap, times } = state;
  const first = heap[0];
  const last = heap[--state.heapSize];
  if (!state.heapSize) return first;
  let index = 0;
  while (true) {
    const leftIndex = index * 2 + 1;
    if (leftIndex >= state.heapSize) break;
    const rightIndex = leftIndex + 1;
    const childIndex = rightIndex < state.heapSize
      && cacheCandidateBefore(times, heap[rightIndex], heap[leftIndex])
      ? rightIndex
      : leftIndex;
    if (!cacheCandidateBefore(times, heap[childIndex], last)) break;
    heap[index] = heap[childIndex];
    index = childIndex;
  }
  heap[index] = last;
  return first;
}

function createCacheEnforcementState(data = {}, options = {}) {
  const limit = cacheLimitBytes(data.settings || {});
  const smokeReportBytes = Array.isArray(data.smokeReports) && data.smokeReports.length
    ? byteSize(data.smokeReports)
    : 0;
  return {
    entries: data.entries || [],
    entryCount: (data.entries || []).length,
    data,
    protectDurableEntries: options.protectDurableEntries === true,
    index: 0,
    sizes: null,
    heapSize: 0,
    total: smokeReportBytes,
    smokeReportBytes,
    phase: 'scan',
    dirty: false,
    cancelled: false,
    finalizedBySync: false,
    result: {
      limit,
      bytesBefore: smokeReportBytes,
      bytesAfter: smokeReportBytes,
      entries: 0,
      smokeReports: 0,
      clearedEntries: []
    }
  };
}

function advanceCacheEnforcement(state, options = {}) {
  const maxItems = Math.max(1, Number(options.maxItems) || Number.MAX_SAFE_INTEGER);
  const maxClears = Math.max(1, Number(options.maxClears) || Number.MAX_SAFE_INTEGER);
  const maxBytes = Math.max(1, Number(options.maxBytes) || Number.MAX_SAFE_INTEGER);
  const maxMs = Math.max(0, Number(options.maxMs) || Number.MAX_SAFE_INTEGER);
  const startedAt = performance.now();
  let processed = 0;
  let scannedBytes = 0;
  const lastContent = { share: true };
  const clearedEntries = [];
  const shouldYield = () => processed >= maxItems || scannedBytes >= maxBytes
    || (processed > 0 && options.maxMs && performance.now() - startedAt >= maxMs);

  while (state.phase === 'scan' && state.index < state.entryCount && !shouldYield()) {
    const order = state.index;
    const entry = state.entries[state.index++];
    // Production entries contain durable article and generated content on disk.
    // The projection cannot prove that historical content is re-fetchable.
    const bytes = state.protectDurableEntries || entry?.[DEFERRED_ENTRY_MARKER]
      ? 0 : entryCacheBytes(entry, lastContent);
    // UTF-8 sizing can flatten large V8 strings. Limit the bytes inspected
    // in a turn as well as item count, always finishing at least one entry.
    scannedBytes += bytes;
    state.total += bytes;
    if (bytes > 0) {
      state.sizes ??= new Float64Array(state.entryCount);
      state.sizes[order] = bytes;
    }
    processed += 1;
  }
  if (state.phase === 'scan' && state.index >= state.entryCount) {
    state.result.bytesBefore = state.total;
    state.result.bytesAfter = state.total;
    if (state.total <= state.result.limit) {
      state.phase = 'done';
    } else {
      if (state.smokeReportBytes) {
        state.result.smokeReports = state.data.smokeReports.length;
        state.total -= state.smokeReportBytes;
        state.data.smokeReports = [];
        state.dirty = true;
      }
      // Most scans finish under budget. Only parse timestamps and build
      // the eviction queue when dropping old reports was insufficient.
      if (state.total <= state.result.limit) {
        state.phase = 'done';
      } else {
        state.phase = 'order';
        state.index = 0;
        state.heap = new Uint32Array(state.entryCount);
        state.times = new Float64Array(state.entryCount);
      }
    }
  }
  while (state.phase === 'order' && state.index < state.entryCount && !shouldYield()) {
    const order = state.index++;
    if (state.sizes[order]) pushCacheCandidate(state, order);
    processed += 1;
  }
  if (state.phase === 'order' && state.index >= state.entryCount) state.phase = 'clear';
  while (state.phase === 'clear'
    && state.total > state.result.limit
    && state.heapSize
    && clearedEntries.length < maxClears
    && !shouldYield()) {
    const order = popCacheCandidate(state);
    const entry = state.entries[order];
    state.total -= clearEntryCache(entry, state.sizes[order]);
    state.result.entries += 1;
    state.result.clearedEntries.push(entry);
    clearedEntries.push(entry);
    state.dirty = true;
    processed += 1;
  }
  if (state.phase === 'clear'
    && (state.total <= state.result.limit || !state.heapSize)) {
    state.phase = 'done';
  }
  state.result.bytesAfter = Math.max(0, state.total);
  return { done: state.phase === 'done', clearedEntries };
}

function enforceCacheLimit(data = {}, options = {}) {
  const state = createCacheEnforcementState(data, options);
  while (state.phase !== 'done') advanceCacheEnforcement(state);
  return state.result;
}

function categoryNameFor(data, feed) {
  return data.categories.find((category) => category.id === feed.categoryId)?.name || '';
}

function inferFeedViewFromMetadata(feed = {}, categoryName = '') {
  if (/\/bilibili\/user\/(?:article|dynamic)\//.test(feed.xmlUrl)) return 'articles';
  if (['articles', 'audio', 'videos'].includes(feed.declaredType)) return feed.declaredType;
  const categoryText = `${categoryName} ${feed.category || feed.categoryName || ''}`.toLowerCase();
  const urlText = `${feed.xmlUrl || ''} ${feed.htmlUrl || ''}`.toLowerCase();
  const nameText = `${feed.title || ''} ${feed.text || ''}`.toLowerCase();
  const haystack = `${categoryText} ${nameText} ${urlText}`;
  if (haystack.includes('app.folo.is/share/feeds') || haystack.includes('folo.is/share/feeds') || haystack.includes('follow.is/share/feeds')) {
    if (haystack.includes('view=1')) return 'x';
    if (haystack.includes('view=2')) return 'pictures';
  }
  if (haystack.includes('youtube') || haystack.includes('bilibili') || haystack.includes('视频') || haystack.includes('/feeds/videos')) return 'videos';
  if (categoryText.includes('图片') || urlText.includes('apod') || urlText.includes('unsplash') || urlText.includes('freezystock') || urlText.includes('1x.com') || nameText.includes('apod')) return 'pictures';
  if (haystack.includes('论坛') || haystack.includes('社区') || haystack.includes('community') || haystack.includes('v2ex') || haystack.includes('lobste.rs') || haystack.includes('linux.do') || haystack.includes('news.ycombinator.com') || haystack.includes('twitter') || haystack.includes('x.com') || haystack.includes('rsshub.app/x/') || haystack.includes('rsshub.app/twitter/')) return 'x';
  return '';
}

function entryMediaViewEvidence(entry = {}) {
  if (entry.__tidingsMediaEvidence) return entry.__tidingsMediaEvidence;
  const media = Array.isArray(entry.media) ? entry.media : [];
  if (entry.type === 'audio' && (entry.audioUrl || media.some((item) => item.url && (/^audio\//i.test(item.type || '')
    || /\.(?:mp3|m4a|m4b|aac|wav|flac|oga|opus)(?:[?#]|$)/i.test(item.url))))) return 'audio';
  if (entry.type === 'videos' && entryHasVideoTarget(entry)) return 'videos';
  if (entry.type === 'pictures' && (entry.imageUrl || media.some((item) => item.url && (item.role === 'image' || /^image\//i.test(item.type || ''))))) return 'pictures';
  return '';
}

function inferDominantMediaView(entries = []) {
  const recent = Array.from(entries)
    .sort((left, right) => Date.parse(right.publishedAt || right.updatedAt || '') - Date.parse(left.publishedAt || left.updatedAt || ''))
    .slice(0, 25);
  if (!recent.length) return '';
  const evidence = recent.map(entryMediaViewEvidence);
  if (evidence.every((type) => type === 'pictures')) return 'pictures';
  const mediaTypes = new Set(evidence.filter((type) => type === 'audio' || type === 'videos'));
  if (mediaTypes.size !== 1) return '';
  const [inferred] = mediaTypes;
  const matching = evidence.filter((type) => type === inferred).length;
  return matching >= 2 && matching / recent.length >= 0.8 ? inferred : '';
}

function assignAutoFeedViews(data, feedIds, newGroups = null) {
  const ids = feedIds instanceof Set ? feedIds : new Set(feedIds || []);
  if (!ids.size) return;
  const entriesByFeed = newGroups || new Map([...ids].map((feedId) => [feedId, []]));
  if (!newGroups) {
    for (const entry of data.entries) entriesByFeed.get(entry.feedId)?.push(entry);
  }
  for (const feed of data.feeds) {
    if (!ids.has(feed.id) || feed.manualType) continue;
    feed.type = inferFeedViewFromMetadata(feed, categoryNameFor(data, feed))
      || inferDominantMediaView(entriesByFeed.get(feed.id) || [])
      || 'articles';
  }
}

function isPlayableVideoMime(type = '') {
  return /^(video\/(mp4|webm|ogg|x-m4v)|application\/ogg)$/i.test(String(type || ''));
}

function isPlayableDirectVideoUrl(url = '') {
  return /\.(mp4|webm|ogg|ogv|m4v)(\?|#|$)/i.test(String(url || ''));
}

function isKnownVideoPageUrl(url = '') {
  const value = String(url || '');
  return /(?:youtube\.com\/watch\?|youtu\.be\/)/i.test(value) || /bilibili\.com\/video\/(?:BV[\w-]+|av\d+)/i.test(value);
}

function entryHasVideoTarget(entry = {}) {
  if (entry.__tidingsMediaEvidence === 'videos') return true;
  if (entry.embedUrl) return true;
  const media = Array.isArray(entry.media) ? entry.media : [];
  if (media.some((item) => item.url && (isPlayableVideoMime(item.type || '') || isPlayableDirectVideoUrl(item.url)))) return true;
  const urls = [
    entry.videoUrl,
    entry.link,
    ...media.map((item) => item.url)
  ].filter(Boolean);
  return urls.some((url) => isKnownVideoPageUrl(url) || isPlayableDirectVideoUrl(url));
}

function clearInvalidVideoTarget(entry) {
  if (entry.type !== 'videos' || entryHasVideoTarget(entry)) return false;
  entry.type = 'articles';
  entry.videoUrl = '';
  entry.embedUrl = '';
  entry.subtitleStatus = '';
  return true;
}

function retagFeedEntries(data, feedId, type) {
  let changed = false;
  data.entries.filter((entry) => entry.feedId === feedId).forEach((entry) => {
    if (entry.type !== type) {
      entry.type = type;
      changed = true;
    }
  });
  return changed;
}

function repairAutoEntryTypes(data, feedId) {
  let changed = false;
  data.entries.filter((entry) => entry.feedId === feedId).forEach((entry) => {
    if (clearInvalidVideoTarget(entry)) changed = true;
  });
  return changed;
}

function ensureFeedViewAssignments(data) {
  let changed = false;
  const entriesByFeed = new Map();
  for (const entry of data.entries) {
    if (!entriesByFeed.has(entry.feedId)) entriesByFeed.set(entry.feedId, []);
    entriesByFeed.get(entry.feedId).push(entry);
  }
  for (const feed of data.feeds) {
    if (!feed.type) {
      feed.type = 'articles';
      changed = true;
    }
    let inferred = '';
    if (!feed.manualType) {
      if (repairAutoEntryTypes(data, feed.id)) changed = true;
      const metadataInferred = inferFeedViewFromMetadata(feed, categoryNameFor(data, feed));
      inferred = metadataInferred || inferDominantMediaView(entriesByFeed.get(feed.id) || []);
      if (inferred && feed.type !== inferred) {
        feed.type = inferred;
        changed = true;
      }
      if (!inferred && feed.type !== 'articles') {
        feed.type = 'articles';
        changed = true;
      }
    }
    const feedOwnsEntryType = feed.manualType
      || (!!inferFeedViewFromMetadata(feed, categoryNameFor(data, feed)) && feed.type !== 'articles');
    if (feedOwnsEntryType && retagFeedEntries(data, feed.id, feed.type || 'articles')) {
      changed = true;
    }
  }
  return changed;
}

function ensureFeedHealthStates(data) {
  let changed = false;
  const totals = new Map();
  const unread = new Map();
  for (const entry of data.entries || []) {
    totals.set(entry.feedId, (totals.get(entry.feedId) || 0) + 1);
    if (!entry.read) unread.set(entry.feedId, (unread.get(entry.feedId) || 0) + 1);
  }
  for (const feed of data.feeds || []) {
    const itemCount = totals.get(feed.id) || 0;
    const unreadCount = unread.get(feed.id) || 0;
    if (feed.itemCount !== itemCount) {
      feed.itemCount = itemCount;
      changed = true;
    }
    if (feed.unreadCount !== unreadCount) {
      feed.unreadCount = unreadCount;
      changed = true;
    }
    const nextStatus = feed.status === 'error' && unreadCount > 0
      ? 'stale'
      : (feed.status === 'stale' && unreadCount === 0 ? 'error' : feed.status);
    if (nextStatus !== feed.status) {
      feed.status = nextStatus;
      changed = true;
    }
  }
  return changed;
}

function ensureSettingsShape(settings) {
  settings.network = normalizeNetworkSettings(settings.network);
  settings.windowsUpdates = normalizeUpdateSettings(settings.windowsUpdates);
  const performanceMode = ['low', 'balanced', 'performance'].includes(settings.general?.performanceMode)
    ? settings.general.performanceMode
    : DEFAULT_SETTINGS.general.performanceMode;
  const categoryDisplayMode = ['collapsed', 'expanded'].includes(settings.general?.categoryDisplayMode)
    ? settings.general.categoryDisplayMode
    : DEFAULT_SETTINGS.general.categoryDisplayMode;
  settings.general = {
    ...DEFAULT_SETTINGS.general,
    ...(settings.general || {}),
    performanceMode,
    categoryDisplayMode,
    pinyinSearch: settings.general?.pinyinSearch !== false,
    refreshIntervalMinutes: normalizeRefreshIntervalMinutes(settings.general?.refreshIntervalMinutes),
    initialUnreadWindowDays: clampNumber(
      settings.general?.initialUnreadWindowDays,
      DEFAULT_SETTINGS.general.initialUnreadWindowDays,
      1,
      365
    )
  };
  const readerProgressMode = ['auto', 'compact', 'full'].includes(settings.appearance?.readerProgressMode)
    ? settings.appearance.readerProgressMode
    : DEFAULT_SETTINGS.appearance.readerProgressMode;
  const unreadDisplayMode = ['compact', 'exact', 'dot'].includes(settings.appearance?.unreadDisplayMode)
    ? settings.appearance.unreadDisplayMode
    : DEFAULT_SETTINGS.appearance.unreadDisplayMode;
  const theme = ['system', 'light', 'dark'].includes(settings.appearance?.theme)
    ? settings.appearance.theme
    : DEFAULT_SETTINGS.appearance.theme;
  const appearance = { ...(settings.appearance || {}) };
  const knownViews = VIEW_DEFS.map((view) => view.key);
  const normalizedViewOrder = [];
  for (const view of Array.isArray(appearance.viewOrder) ? appearance.viewOrder : knownViews) {
    if (knownViews.includes(view) && !normalizedViewOrder.includes(view)) normalizedViewOrder.push(view);
  }
  for (const view of knownViews) {
    if (!normalizedViewOrder.includes(view)) normalizedViewOrder.push(view);
  }
  const hiddenViews = [...new Set((Array.isArray(appearance.hiddenViews) ? appearance.hiddenViews : [])
    .filter((view) => knownViews.includes(view)))];
  if (hiddenViews.length === knownViews.length) hiddenViews.splice(hiddenViews.indexOf(normalizedViewOrder[0]), 1);
  delete appearance.showUnreadCount;
  settings.appearance = {
    ...DEFAULT_SETTINGS.appearance,
    ...appearance,
    theme,
    hideEmptyUnreadFeeds: appearance.hideEmptyUnreadFeeds === true,
    readingFont: ['system', 'sans', 'serif', 'kai'].includes(appearance.readingFont) ? appearance.readingFont : 'system',
    readingSize: Math.round(clampNumber(appearance.readingSize, DEFAULT_SETTINGS.appearance.readingSize, 13, 24)),
    readingSpacing: ['compact', 'relaxed'].includes(appearance.readingSpacing) ? appearance.readingSpacing : 'regular',
    readerProgressMode,
    unreadDisplayMode,
    viewOrder: normalizedViewOrder,
    hiddenViews
  };
  const ai = settings.ai || {};
  const legacyProviderType = ai.provider === 'custom' ? 'openai-compatible' : (ai.provider || 'openai-compatible');
  const legacyProvider = {
    id: ai.activeProviderId || DEFAULT_AI_PROVIDER_ID,
    name: legacyProviderType,
    provider: legacyProviderType,
    enabled: true,
    endpoint: ai.endpoint || '',
    apiKey: ai.apiKey || '',
    model: ai.model || '',
    providerOptions: {}
  };
  const hasLegacyProviderConfig = !!String(ai.endpoint || '').trim()
    || !!String(ai.apiKey || '').trim()
    || !!String(ai.model || '').trim();
  const providerSource = Array.isArray(ai.providers) && ai.providers.length
    ? ai.providers
    : (hasLegacyProviderConfig ? [legacyProvider] : []);
  const providers = providerSource.map((provider, index) => {
      const hasName = typeof provider.name === 'string';
      return {
        id: provider.id || (index === 0 ? legacyProvider.id : `provider:${index + 1}`),
        name: hasName ? provider.name.trim() : (provider.provider || `自定义 AI ${index + 1}`),
        provider: provider.provider === 'custom' ? 'openai-compatible' : (provider.provider || 'openai-compatible'),
        enabled: provider.enabled !== false,
        endpoint: provider.endpoint || '',
        apiKey: provider.apiKey || '',
        model: provider.model || '',
        temperature: Number.isFinite(provider.temperature) ? provider.temperature : null,
        providerOptions: provider.providerOptions && typeof provider.providerOptions === 'object' && !Array.isArray(provider.providerOptions)
          ? provider.providerOptions
          : {},
        headers: provider.headers && typeof provider.headers === 'object' && !Array.isArray(provider.headers)
          ? provider.headers
          : undefined
      };
    });

  const first = providers[0] || null;
  const activeProviderId = ai.activeProviderId && providers.some((provider) => provider.id === ai.activeProviderId)
    ? ai.activeProviderId
    : (first?.id || '');
  const activeProvider = providers.find((provider) => provider.id === activeProviderId) || first;
  const sceneProviders = { ...(ai.sceneProviders || {}) };
  for (const key of ['summary', 'translate', 'chat', 'brief']) {
    if (!providers.some((provider) => provider.id === sceneProviders[key])) sceneProviders[key] = activeProviderId;
  }
  settings.ai = {
    ...ai,
    activeProviderId,
    providers,
    sceneProviders,
    provider: activeProvider?.provider || 'openai-compatible',
    endpoint: activeProvider?.endpoint || '',
    apiKey: activeProvider?.apiKey || '',
    model: activeProvider?.model || ''
  };
  settings.about = {
    ...DEFAULT_SETTINGS.about,
    version: settings.about?.version || DEFAULT_SETTINGS.about.version
  };
  const legacyObsidianPath = String(settings.export?.obsidianPath || '');
  settings.integrations = {
    ...DEFAULT_SETTINGS.integrations,
    ...(settings.integrations || {}),
    obsidian: {
      ...DEFAULT_SETTINGS.integrations.obsidian,
      ...(settings.integrations?.obsidian || {})
    }
  };
  if (!settings.integrations.obsidian.path && legacyObsidianPath) {
    settings.integrations.obsidian.path = legacyObsidianPath;
    settings.integrations.obsidian.enabled = true;
  }
  delete settings.export;
  settings.brief = normalizeBriefSettings({
    ...DEFAULT_SETTINGS.brief,
    ...(settings.brief || {})
  });
  settings.data = {
    ...DEFAULT_SETTINGS.data,
    ...(settings.data || {}),
    radarHistoryLimit: clampNumber(settings.data?.radarHistoryLimit, DEFAULT_SETTINGS.data.radarHistoryLimit, 1, 500),
    cacheLimitMb: cacheLimitMb(settings)
  };
  settings.privacy = {
    ...DEFAULT_SETTINGS.privacy,
    ...(settings.privacy || {}),
    aiProviderConsents: settings.privacy?.aiProviderConsents && typeof settings.privacy.aiProviderConsents === 'object' && !Array.isArray(settings.privacy.aiProviderConsents)
      ? settings.privacy.aiProviderConsents
      : {},
    aiInsecureHttpConsents: settings.privacy?.aiInsecureHttpConsents && typeof settings.privacy.aiInsecureHttpConsents === 'object' && !Array.isArray(settings.privacy.aiInsecureHttpConsents)
      ? settings.privacy.aiInsecureHttpConsents
      : {}
  };
  settings.sync = {
    ...DEFAULT_SETTINGS.sync,
    ...(settings.sync || {}),
    accounts: (Array.isArray(settings.sync?.accounts) ? settings.sync.accounts : [])
      .map((account, index) => normalizeSyncAccount(account, index))
  };
  settings.toolbar = normalizeToolbarSettings(settings.toolbar || {});
  normalizeShortcutSettings(settings);
  return settings;
}

function rescheduleAutomaticRefresh(data, intervalMinutes) {
  const intervalMs = normalizeRefreshIntervalMinutes(intervalMinutes) * 60 * 1000;
  for (const feed of (data.feeds || []).filter((item) => !item.accountId)) {
    const lastAttemptMs = safeTimeMs(feed.lastAttemptAt);
    const lastFetchedMs = safeTimeMs(feed.lastFetchedAt);
    const failureAnchorMs = lastAttemptMs || lastFetchedMs;
    feed.nextRefreshAt = feed.refreshFailureCount > 0 && failureAnchorMs
      ? nextRefreshBackoffAt(feed, { nowMs: failureAnchorMs, intervalMs })
      : (lastFetchedMs ? nextScheduledRefreshAt(feed, { nowMs: lastFetchedMs, intervalMs }) : '');
  }
  for (const account of data.settings.sync?.accounts || []) {
    account.nextSyncAt = accountNextRefreshAt(account, { intervalMs });
  }
}

function normalizeToolbarSettings(toolbar = {}) {
  const known = new Set([...DEFAULT_SETTINGS.toolbar.articleQuick, ...DEFAULT_SETTINGS.toolbar.articleMore]);
  const unique = (list, fallback) => {
    const out = [];
    for (const item of Array.isArray(list) ? list : fallback) {
      if (known.has(item) && !out.includes(item)) out.push(item);
    }
    return out;
  };
  const quick = unique(toolbar.articleQuick, DEFAULT_SETTINGS.toolbar.articleQuick);
  const more = unique(toolbar.articleMore, DEFAULT_SETTINGS.toolbar.articleMore).filter((item) => !quick.includes(item));
  for (const item of known) {
    if (!quick.includes(item) && !more.includes(item)) more.push(item);
  }
  return { articleQuick: quick, articleMore: more };
}

function pruneBriefs(data) {
  const before = (data.briefs || []).length;
  const briefSettings = normalizeBriefSettings(data.settings?.brief || {});
  if (briefSettings.retentionDays > 0) {
    const cutoff = Date.now() - briefSettings.retentionDays * 24 * 60 * 60 * 1000;
    data.briefs = (data.briefs || []).filter((brief) => {
      const createdAt = new Date(brief.createdAt || 0).getTime();
      return Number.isNaN(createdAt) || createdAt >= cutoff;
    });
  }
  const historyLimit = clampNumber(data.settings?.data?.radarHistoryLimit, DEFAULT_SETTINGS.data.radarHistoryLimit, 1, 500);
  data.briefs = (data.briefs || [])
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, historyLimit);
  return data.briefs.length !== before;
}

function defaultData(initialLocale) {
  const data = {
    schemaVersion: 8,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    settings: createDefaultSettings(initialLocale),
    categories: [],
    feeds: [],
    entries: [],
    smokeReports: [],
    briefs: [],
    scheduledRadar: { completed: {} },
    syncMutationQueue: [],
    syncMigrations: []
  };
  return data;
}

class JsonStore {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'tidings-data.json');
    this.backupFile = path.join(dataDir, 'tidings-data.backup.json');
    this.data = null;
    this.saveBatchDepth = 0;
    this.pendingSave = false;
    this.cacheEnforcementTimer = null;
    this.cacheEnforcementTask = null;
    this.cacheEnforcementState = null;
    this.cacheEnforcementRerun = false;
    this.secretCodec = options.secretCodec || null;
    this.initialLocale = options.initialLocale || DEFAULT_SETTINGS.general.language;
    this.persistedAiDisk = {};
    this.persistedAiRuntime = {};
    this.persistedSyncDisk = {};
    this.persistedSyncRuntime = {};
    this.canonicalEntryRevision = 0;
    this.migrationEntryWriteBlocked = false;
    this.dataRevision = 0;
    this.lastLoadRecovery = null;
    this.entryPersistence = null;
    this.pendingEntryPersistenceRepair = false;
    this.deferEntryStateDb = options.deferEntryStateDb === true;
    this.pendingLegacyEntries = [];
    this.pendingInitialSave = false;
    this.pendingInitialBackup = false;
    this.onBackgroundError = typeof options.onBackgroundError === 'function' ? options.onBackgroundError : null;
    this.cacheEnforcementDelayMs = Math.max(0, Number(options.cacheEnforcementDelayMs) || 1000);
  }

  load(options = {}) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (!this.deferEntryStateDb) this.entryStateDb ||= new EntryStateDb(this.dataDir);
    if (!fs.existsSync(this.file)) {
      this.data = defaultData(this.initialLocale);
      if (options.deferSave) this.pendingInitialSave = true;
      else this.save();
      return this.data;
    }
    const raw = fs.readFileSync(this.file, 'utf8');
    let diskData;
    let recoveredJson = false;
    try {
      diskData = JSON.parse(raw);
      if (!diskData || typeof diskData !== 'object' || Array.isArray(diskData)) {
        throw new Error('Tidings data root must be a JSON object');
      }
    } catch (error) {
      const backupFile = backupCorruptJson(this.file);
      let restoredFromJsonBackup = false;
      if (fs.existsSync(this.backupFile)) {
        try {
          diskData = JSON.parse(fs.readFileSync(this.backupFile, 'utf8'));
          if (!diskData || typeof diskData !== 'object' || Array.isArray(diskData)) throw new Error('Invalid backup root');
          restoredFromJsonBackup = true;
        } catch {}
      }
      this.lastLoadRecovery = {
        corruptJsonBackup: backupFile,
        corruptJsonError: error.message || String(error),
        restoredFromJsonBackup,
        quarantinedEntries: 0
      };
      diskData ||= defaultData(this.initialLocale);
      recoveredJson = true;
    }
    const plaintextSecrets = !!this.secretCodec?.hasPlaintextSensitiveData?.(diskData);
    const sanitizePlaintextSecrets = plaintextSecrets && !this.secretCodec?.isAvailable?.();
    const migrateSecrets = !!this.secretCodec?.needsMigration?.(diskData);
    const parsed = this.secretCodec?.revealData?.(diskData) || diskData;
    const sourceSchemaVersion = Number(parsed.schemaVersion || 1);
    const migrateObsidianDefaultEnabled = sourceSchemaVersion < 2;
    const migrateProductDefaults = sourceSchemaVersion < 3;
    const migrateDailyRadarDefaults = sourceSchemaVersion < 4;
    const migratePaidDownloadModel = sourceSchemaVersion < 5;
    const migrateFavoriteShortcut = sourceSchemaVersion < 6;
    const migrateSyncAccountScopes = sourceSchemaVersion < 7;
    const migrateAiTemperatureDefault = sourceSchemaVersion < 8;
    const hasPersistedRefreshInterval = Object.prototype.hasOwnProperty.call(
      parsed.settings?.general || {},
      'refreshIntervalMinutes'
    );
    const persistedRefreshInterval = parsed.settings?.general?.refreshIntervalMinutes;
    const normalizedPersistedRefreshInterval = normalizeRefreshIntervalMinutes(persistedRefreshInterval);
    const migrateRefreshInterval = hasPersistedRefreshInterval
      && persistedRefreshInterval !== normalizedPersistedRefreshInterval;
    const legacyEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
    this.pendingLegacyEntries = options.deferSave ? structuredClone(legacyEntries) : [];
    const migratedEntries = legacyEntries.length > 0;
    const externalEntries = options.entries;
    const entries = externalEntries === undefined
      ? this.entryStateDb.loadEntries(legacyEntries)
      : externalEntries;
    if (this.entryStateDb) {
      this.lastLoadRecovery = {
        ...(this.lastLoadRecovery || {}),
        quarantinedEntries: this.entryStateDb.lastLoadRecovery?.quarantinedEntries || 0
      };
    }
    this.data = {
      ...defaultData(this.initialLocale),
      ...parsed,
      settings: deepMerge(createDefaultSettings(this.initialLocale), parsed.settings || {}),
      categories: (parsed.categories || []).map((category, index) => normalizeCategory(category, index)),
      feeds: (parsed.feeds || []).map((feed, index) => normalizeFeedRecord(feed, index)),
      entries,
      smokeReports: parsed.smokeReports || [],
      briefs: parsed.briefs || [],
      scheduledRadar: normalizeScheduledRadarState(parsed.scheduledRadar),
      syncMutationQueue: normalizeSyncMutationQueue(parsed.syncMutationQueue),
      syncMigrations: normalizeFeedMigrations(parsed.syncMigrations)
    };
    if (migrateObsidianDefaultEnabled) {
      this.data.settings.integrations.obsidian.enabled = true;
    }
    if (migrateProductDefaults) {
      this.data.schemaVersion = 3;
      const ai = this.data.settings.ai || {};
      const providers = Array.isArray(ai.providers) ? ai.providers : [];
      const builtIn = providers.find((provider) => provider.id === DEFAULT_AI_PROVIDER_ID);
      if (builtIn) {
        const signature = (provider) => JSON.stringify({
          provider: provider.provider || 'openai-compatible',
          endpoint: String(provider.endpoint || '').trim(),
          apiKey: String(provider.apiKey || ''),
          model: String(provider.model || '').trim(),
          temperature: provider.temperature ?? 0.2,
          providerOptions: provider.providerOptions || {}
        });
        const replacement = providers.find((provider) => provider.id !== DEFAULT_AI_PROVIDER_ID && signature(provider) === signature(builtIn));
        const configured = !!String(builtIn.endpoint || '').trim() || !!String(builtIn.apiKey || '').trim() || !!String(builtIn.model || '').trim();
        if (!configured || replacement) {
          ai.providers = providers.filter((provider) => provider.id !== DEFAULT_AI_PROVIDER_ID);
          const nextId = replacement?.id || ai.providers[0]?.id || '';
          if (ai.activeProviderId === DEFAULT_AI_PROVIDER_ID) ai.activeProviderId = nextId;
          for (const scene of ['summary', 'translate', 'chat', 'brief']) {
            if (ai.sceneProviders?.[scene] === DEFAULT_AI_PROVIDER_ID) ai.sceneProviders[scene] = nextId;
          }
        }
      }
      if (Number(this.data.settings.data?.cacheLimitMb) === 500) this.data.settings.data.cacheLimitMb = 800;
    }
    if (migrateDailyRadarDefaults) {
      this.data.schemaVersion = 4;
      this.data.settings.brief ||= {};
      if (!this.data.settings.brief.dailyTime || this.data.settings.brief.dailyTime === '08:30') {
        this.data.settings.brief.dailyTime = '09:00';
      }
      if (this.data.settings.brief.autoGenerateEnabled === undefined) {
        this.data.settings.brief.autoGenerateEnabled = true;
      }
    }
    if (migratePaidDownloadModel) this.data.schemaVersion = 5;
    if (migrateFavoriteShortcut) {
      if (normalizeSpec(this.data.settings.shortcuts?.star) === 'S') {
        this.data.settings.shortcuts.star = DEFAULT_SETTINGS.shortcuts.star;
      }
      this.data.schemaVersion = 6;
    }
    if (migrateSyncAccountScopes) {
      migrateScopedCategories(this.data);
      this.data.schemaVersion = 7;
    }
    ensureSettingsShape(this.data.settings);
    if (migrateAiTemperatureDefault) {
      for (const provider of this.data.settings.ai.providers) {
        if (provider.temperature === 0.2) provider.temperature = null;
      }
      this.data.schemaVersion = 8;
    }
    if (migrateRefreshInterval) {
      rescheduleAutomaticRefresh(this.data, normalizedPersistedRefreshInterval);
    }
    const migratedAiEndpointCredentials = migrateLegacyAiEndpointCredentials(this.data.settings);
    if (migrateProductDefaults) {
      const toolbar = this.data.settings.toolbar;
      const exportActions = new Set(['exportPdf', 'exportMarkdown', 'exportObsidian']);
      toolbar.articleQuick = toolbar.articleQuick.filter((action) => !exportActions.has(action));
      toolbar.articleMore = [
        ...toolbar.articleMore.filter((action) => !exportActions.has(action)),
        'exportPdf',
        'exportMarkdown',
        'exportObsidian'
      ];
    }
    const pruned = pruneBriefs(this.data);
    const feedViewsChanged = ensureFeedViewAssignments(this.data);
    const feedHealthChanged = ensureFeedHealthStates(this.data);
    const entryIdsChanged = ensureUniqueEntryIds(this.data);
    this.persistedAiDisk = structuredClone(diskData.settings?.ai || {});
    this.persistedAiRuntime = structuredClone(this.data.settings?.ai || {});
    this.persistedSyncDisk = structuredClone(diskData.settings?.sync || {});
    this.persistedSyncRuntime = structuredClone(this.data.settings?.sync || {});
    this.canonicalEntryRevision += 1;
    if (entryIdsChanged) this.entryPersistenceTarget()?.replaceEntries(this.data.entries);
    if (!options.deferSave && !recoveredJson && !migrateSecrets && !migratedAiEndpointCredentials && !sanitizePlaintextSecrets) {
      fs.copyFileSync(this.file, this.backupFile);
      fs.chmodSync(this.backupFile, 0o600);
    }
    const shouldSave = recoveredJson || feedViewsChanged || feedHealthChanged || entryIdsChanged || pruned
      || migrateSecrets || sanitizePlaintextSecrets || migratedEntries || migratedAiEndpointCredentials
      || migrateObsidianDefaultEnabled || migrateProductDefaults || migrateDailyRadarDefaults
      || migratePaidDownloadModel || migrateFavoriteShortcut || migrateSyncAccountScopes
      || migrateAiTemperatureDefault || migrateRefreshInterval;
    if (options.deferSave) this.pendingInitialSave = this.pendingInitialSave || shouldSave;
    else if (shouldSave) this.save();
    if (!options.deferSave && (migrateSecrets || sanitizePlaintextSecrets || migratedAiEndpointCredentials)) {
      fs.copyFileSync(this.file, this.backupFile);
      fs.chmodSync(this.backupFile, 0o600);
    }
    if (options.deferSave) {
      this.pendingInitialBackup = migrateSecrets || sanitizePlaintextSecrets || migratedAiEndpointCredentials;
    }
    return this.data;
  }

  loadMetadata() {
    if (!this.deferEntryStateDb) throw new Error('Deferred entry persistence is not enabled');
    return this.load({ entries: [], deferSave: true });
  }

  async installLoadedEntries(entries = [], recovery = {}) {
    if (!this.data) throw new Error('Store metadata must be loaded first');
    const feedIds = new Set((this.data.feeds || []).map((feed) => feed.id));
    for (const migration of this.data.syncMigrations || []) {
      if (!['pending', 'remote-confirmed', 'local-bound'].includes(migration.status)) continue;
      for (const item of migration.items || []) {
        if (item.localFeedId) feedIds.add(item.localFeedId);
      }
    }
    const filteredEntries = entries.filter((entry) => feedIds.has(entry.feedId));
    this.data.entries = filteredEntries;
    this.lastLoadRecovery = {
      ...(this.lastLoadRecovery || {}),
      quarantinedEntries: Number(recovery.quarantinedEntries) || 0,
      skippedOversizedEntries: Number(recovery.skippedOversizedEntries) || 0
    };
    const feedViewsChanged = ensureFeedViewAssignments(this.data);
    const feedHealthChanged = ensureFeedHealthStates(this.data);
    const entryIdsChanged = ensureUniqueEntryIds(this.data);
    this.canonicalEntryRevision += 1;
    const entriesChanged = filteredEntries.length !== entries.length || feedViewsChanged || entryIdsChanged;
    if (entriesChanged) this.queueEntryPersistenceRepair();
    if (entriesChanged) await this.flushEntryPersistence();
    if (this.pendingInitialSave || recovery.migratedLegacyEntries || entriesChanged || feedHealthChanged) this.writeNow();
    if (this.pendingInitialBackup) {
      fs.copyFileSync(this.file, this.backupFile);
      fs.chmodSync(this.backupFile, 0o600);
    }
    this.pendingLegacyEntries = [];
    this.pendingInitialSave = false;
    this.pendingInitialBackup = false;
    if (recovery.migratedLegacyEntries) this.scheduleCacheEnforcement();
    return this.data;
  }

  save(options = {}) {
    if (!this.data) return;
    if (this.saveBatchDepth > 0 && options.immediate !== true) {
      this.pendingSave = true;
      return;
    }
    this.writeNow();
  }

  writeNow() {
    if (!this.data) return;
    this.dataRevision += 1;
    const updatedAt = nowIso();
    const tmp = `${this.file}.tmp`;
    const jsonData = { ...this.data, updatedAt, entries: [] };
    const diskData = this.secretCodec?.protectData?.(jsonData, {
      previousAiDisk: this.persistedAiDisk,
      previousAiRuntime: this.persistedAiRuntime,
      previousSyncDisk: this.persistedSyncDisk,
      previousSyncRuntime: this.persistedSyncRuntime
    }) || jsonData;
    try {
      fs.writeFileSync(tmp, JSON.stringify(diskData, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, this.file);
      this.data.updatedAt = updatedAt;
      this.persistedAiDisk = structuredClone(diskData.settings?.ai || {});
      this.persistedAiRuntime = structuredClone(this.data.settings?.ai || {});
      this.persistedSyncDisk = structuredClone(diskData.settings?.sync || {});
      this.persistedSyncRuntime = structuredClone(this.data.settings?.sync || {});
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw error;
    }
  }

  credentialStorageStatus() {
    return this.secretCodec?.credentialStorageStatus?.() || 'persistent';
  }

  entryPersistenceTarget() {
    return this.entryPersistence || this.entryStateDb || null;
  }

  assertEntryPersistenceWritable() {
    if (this.migrationEntryWriteBlocked) {
      const error = new Error('Entry changes are paused while feed migration commits');
      error.code = 'ENTRY_MIGRATION_BUSY';
      throw error;
    }
    this.entryPersistence?.assertWritable?.();
  }

  assertMigratedFeedWritable(feedId) {
    if (this.data?.feeds.some((feed) => feed.id === feedId)) return;
    if (!this.data?.syncMigrations.some((migration) => migration.items?.some((item) =>
      item.localFeedId === feedId && item.status === 'reconciled'))) return;
    const error = new Error('The local feed has already been migrated');
    error.code = 'ENTRY_MIGRATION_BUSY';
    throw error;
  }

  compactPersistedEntries(entries = []) {
    if (!this.entryPersistence?.worker?.queryEntryPayload || !entries.length) return;
    for (const entry of entries) {
      const compact = projectEntry(entry, null, { inPlace: true });
      if (compact !== entry) {
        for (const field of Object.keys(entry)) {
          if (!Object.hasOwn(compact, field)) delete entry[field];
        }
        Object.assign(entry, compact);
      }
    }
  }

  attachEntryPersistence(adapter) {
    if (!adapter || typeof adapter.upsertEntries !== 'function' || typeof adapter.flush !== 'function') {
      throw new TypeError('entry persistence adapter is required');
    }
    if (this.entryPersistence) throw new Error('Entry persistence is already attached');
    this.entryStateDb?.close?.();
    this.entryStateDb = null;
    this.entryPersistence = adapter;
    return adapter;
  }

  queueEntryPersistenceRepair() {
    const entries = this.data?.entries || [];
    if (this.entryPersistence?.worker?.queryEntryPayload
        && typeof this.entryPersistence.replaceEntriesPrepared === 'function') {
      this.entryPersistence.replaceEntriesPrepared(entries.slice());
    } else {
      this.entryPersistenceTarget()?.replaceEntries(entries);
    }
  }

  requeueFailedEntryWrites() {
    this.entryPersistence.clearFailure?.();
    if (this.entryPersistence.worker?.queryEntryPayload) {
      this.entryPersistence.replayFailedCommands?.();
    } else {
      this.entryPersistence.discardFailedCommands?.();
    }
  }

  async flushEntryPersistence() {
    if (!this.entryPersistence) return;
    try {
      await this.entryPersistence.flush();
      this.pendingEntryPersistenceRepair = false;
    } catch (error) {
      try {
        this.requeueFailedEntryWrites();
        this.queueEntryPersistenceRepair();
        await this.entryPersistence.flush();
        this.pendingEntryPersistenceRepair = false;
      } catch (recoveryError) {
        error.recoveryError = recoveryError;
      }
      throw error;
    }
  }

  async flushEntryPersistenceWithoutRepair() {
    if (!this.entryPersistence) return;
    await this.entryPersistence.flush();
    this.pendingEntryPersistenceRepair = false;
  }

  async repairEntryPersistenceAfterRestart() {
    if (!this.entryPersistence) return;
    this.pendingEntryPersistenceRepair = true;
    await this.entryPersistence.settlePendingWrites?.();
    this.requeueFailedEntryWrites();
    this.queueEntryPersistenceRepair();
    await this.entryPersistence.flush();
    this.pendingEntryPersistenceRepair = false;
  }

  scheduleCacheEnforcement() {
    clearTimeout(this.cacheEnforcementTimer);
    if (this.cacheEnforcementTask) {
      if (this.cacheEnforcementState) this.cacheEnforcementState.cancelled = true;
      this.cacheEnforcementRerun = true;
      return this.cacheEnforcementTask;
    }
    this.cacheEnforcementTimer = setTimeout(() => {
      this.cacheEnforcementTimer = null;
      try {
        this.startCacheEnforcementTask();
      } catch (error) {
        try { this.onBackgroundError?.(error, { phase: 'cache-enforcement' }); } catch {}
      }
    }, this.cacheEnforcementDelayMs);
    this.cacheEnforcementTimer.unref?.();
    return null;
  }

  startCacheEnforcementTask() {
    if (this.cacheEnforcementTask) return this.cacheEnforcementTask;
    if (this.entryPersistence?.worker?.enforceCacheLimit) {
      return this.startWorkerCacheEnforcementTask();
    }
    const state = createCacheEnforcementState(this.data, {
      protectDurableEntries: !!this.entryPersistence?.worker?.queryEntryPayload
    });
    const revision = this.canonicalEntryRevision;
    this.cacheEnforcementState = state;
    const task = (async () => {
      while (!state.cancelled) {
        if (this.data.entries !== state.entries || this.canonicalEntryRevision !== revision) {
          state.invalidated = true;
          this.cacheEnforcementRerun = true;
          break;
        }
        const progress = advanceCacheEnforcement(state, {
          maxItems: CACHE_ENFORCEMENT_STEP_ITEMS,
          maxClears: CACHE_ENFORCEMENT_STEP_CLEARS,
          maxBytes: CACHE_ENFORCEMENT_STEP_BYTES,
          maxMs: CACHE_ENFORCEMENT_STEP_MS
        });
        this.persistClearedCacheEntries(progress.clearedEntries);
        if (progress.done) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (state.cancelled) return state.result;
      if (state.dirty) this.writeNow();
      await this.flushEntryPersistence();
      return state.result;
    })().catch((error) => {
      try { this.onBackgroundError?.(error, { phase: 'cache-enforcement' }); } catch {}
      return state.result;
    }).finally(() => {
      if (this.cacheEnforcementTask !== task) return;
      this.cacheEnforcementTask = null;
      if (this.cacheEnforcementState === state) this.cacheEnforcementState = null;
      if (this.cacheEnforcementRerun && !state.finalizedBySync) {
        this.cacheEnforcementRerun = false;
        this.scheduleCacheEnforcement();
      }
    });
    this.cacheEnforcementTask = task;
    return task;
  }

  startWorkerCacheEnforcementTask() {
    if (this.cacheEnforcementTask) return this.cacheEnforcementTask;
    const worker = this.entryPersistence.worker;
    const state = { cancelled: false, finalizedBySync: false, error: null };
    this.lastCacheEnforcementError = null;
    this.cacheEnforcementState = state;
    const task = (async () => {
      await this.flushEntryPersistence();
      const limit = cacheLimitBytes(this.data.settings || {});
      let smokeReports = 0;
      const smokeReportBytes = Array.isArray(this.data.smokeReports) && this.data.smokeReports.length
        ? byteSize(this.data.smokeReports) : 0;
      if (smokeReportBytes) {
        const aggregate = await worker.queryShellAggregate({ smokeReportBytes });
        if (aggregate.cacheBytes > limit) {
          smokeReports = this.data.smokeReports.length;
          this.data.smokeReports = [];
          this.writeNow();
        }
      }
      const positions = new Map(this.data.entries.map((entry, index) => [entry.id, index]));
      const result = await worker.enforceCacheLimit(limit, {
        onPage: async ({ clearedIds }) => {
          if (!clearedIds?.length) return;
          for (const id of clearedIds) {
            const index = positions.get(id);
            const entry = this.data.entries[index]?.id === id
              ? this.data.entries[index]
              : this.data.entries.find((candidate) => candidate.id === id);
            if (!entry) continue;
            entry.fullTextStatus = '';
            entry.fullTextError = '';
            entry.fullTextVersion = 0;
            entry.fullTextFetchedAt = '';
            entry.subtitleStatus = 'missing';
            entry.__tidingsHtmlLength = 0;
            entry.__tidingsRichnessScore = (entry.__tidingsTextLength || 0)
              + (entry.__tidingsHasImage ? 500 : 0);
          }
          this.canonicalEntryRevision += 1;
        }
      });
      return { ...result, smokeReports };
    })().catch((error) => {
      state.error = error;
      this.lastCacheEnforcementError = error;
      if (error.code === 'ENTRY_CACHE_SCAN_STALE') this.cacheEnforcementRerun = true;
      else {
        try { this.onBackgroundError?.(error, { phase: 'cache-enforcement' }); } catch {}
      }
      return { limit: cacheLimitBytes(this.data.settings || {}), entries: 0, smokeReports: 0 };
    }).finally(() => {
      if (this.cacheEnforcementTask !== task) return;
      this.cacheEnforcementTask = null;
      if (this.cacheEnforcementState === state) this.cacheEnforcementState = null;
      if (this.cacheEnforcementRerun && !state.finalizedBySync) {
        this.cacheEnforcementRerun = false;
        this.scheduleCacheEnforcement();
      }
    });
    this.cacheEnforcementTask = task;
    return task;
  }

  persistClearedCacheEntries(entries = []) {
    if (!entries.length) return;
    const persistence = this.entryPersistenceTarget();
    if (typeof persistence?.upsertPreparedEntries === 'function') {
      persistence.upsertPreparedEntries(entries);
    } else {
      persistence?.upsertEntries(entries);
    }
  }

  enforceCacheLimitNow() {
    const result = enforceCacheLimit(this.data, {
      protectDurableEntries: !!this.entryPersistence?.worker?.queryEntryPayload
    });
    this.persistClearedCacheEntries(result.clearedEntries);
    if (result.entries || result.smokeReports) this.writeNow();
    return result;
  }

  hasPendingCacheEnforcement() {
    return !!this.cacheEnforcementTimer || !!this.cacheEnforcementTask;
  }

  getCacheEnforcementTask() {
    return this.cacheEnforcementTask;
  }

  flushCacheEnforcement() {
    if (!this.cacheEnforcementTimer && !this.cacheEnforcementTask) {
      if (this.entryPersistence?.worker?.enforceCacheLimit && this.lastCacheEnforcementError) {
        return Promise.reject(this.lastCacheEnforcementError);
      }
      return null;
    }
    clearTimeout(this.cacheEnforcementTimer);
    this.cacheEnforcementTimer = null;
    if (this.entryPersistence?.worker?.enforceCacheLimit) {
      this.cacheEnforcementRerun = false;
      const task = this.cacheEnforcementTask || this.startCacheEnforcementTask();
      const state = this.cacheEnforcementState;
      if (state) state.finalizedBySync = true;
      return task.then((result) => {
        if (state?.error) throw state.error;
        return result;
      });
    }
    if (this.cacheEnforcementState) {
      this.cacheEnforcementState.cancelled = true;
      this.cacheEnforcementState.finalizedBySync = true;
    }
    this.cacheEnforcementState = null;
    this.cacheEnforcementRerun = false;
    return this.enforceCacheLimitNow();
  }

  async withSaveBatch(fn) {
    this.saveBatchDepth += 1;
    let completed = false;
    try {
      const persistence = this.entryPersistenceTarget();
      const result = persistence
        ? await persistence.withBatch(fn)
        : await fn();
      completed = true;
      return result;
    } finally {
      this.saveBatchDepth -= 1;
      if (this.saveBatchDepth === 0) {
        const shouldWrite = completed && this.pendingSave;
        this.pendingSave = false;
        if (shouldWrite) this.writeNow();
      }
    }
  }

  beginSaveBatch() {
    this.saveBatchDepth += 1;
  }

  endSaveBatch() {
    if (this.saveBatchDepth <= 0) throw new Error('Store save batch is not active');
    this.saveBatchDepth -= 1;
    if (this.saveBatchDepth !== 0) return;
    const shouldWrite = this.pendingSave;
    this.pendingSave = false;
    if (shouldWrite) this.writeNow();
  }

  withSaveBatchSync(fn, options = {}) {
    const durableDelete = options.persistJsonBeforeEntryCommit === true;
    const scopedRollback = durableDelete && typeof options.rollback === 'function'
      ? options.rollback
      : null;
    const previous = durableDelete && !scopedRollback ? {
      data: structuredClone(this.data),
      pendingSave: this.pendingSave,
      canonicalEntryRevision: this.canonicalEntryRevision,
      dataRevision: this.dataRevision,
      persistedAiDisk: structuredClone(this.persistedAiDisk),
      persistedAiRuntime: structuredClone(this.persistedAiRuntime),
      persistedSyncDisk: structuredClone(this.persistedSyncDisk),
      persistedSyncRuntime: structuredClone(this.persistedSyncRuntime)
    } : null;
    this.saveBatchDepth += 1;
    let completed = false;
    let result;
    let operationResult;
    let jsonPersisted = false;
    try {
      const persistence = this.entryPersistenceTarget();
      result = persistence
        ? persistence.withBatchSync(() => {
            operationResult = fn();
            return operationResult;
          }, durableDelete ? {
            beforeCommit: () => {
              if (!this.pendingSave) return;
              this.pendingSave = false;
              this.writeNow();
              jsonPersisted = true;
            }
          } : {})
        : fn();
      if (durableDelete && this.entryPersistence && jsonPersisted) {
        this.pendingEntryPersistenceRepair = true;
      }
      completed = true;
      return result;
    } catch (error) {
      if (durableDelete && jsonPersisted) {
        try {
          this.queueEntryPersistenceRepair();
          completed = true;
          return operationResult;
        } catch (recoveryError) {
          error.recoveryError = recoveryError;
        }
      } else if (durableDelete) {
        if (scopedRollback) {
          scopedRollback();
        } else if (previous) {
          this.data = previous.data;
          this.pendingSave = previous.pendingSave;
          this.canonicalEntryRevision = previous.canonicalEntryRevision;
          this.dataRevision = previous.dataRevision;
          this.persistedAiDisk = previous.persistedAiDisk;
          this.persistedAiRuntime = previous.persistedAiRuntime;
          this.persistedSyncDisk = previous.persistedSyncDisk;
          this.persistedSyncRuntime = previous.persistedSyncRuntime;
        }
      }
      throw error;
    } finally {
      this.saveBatchDepth -= 1;
      if (this.saveBatchDepth === 0) {
        const shouldWrite = completed && this.pendingSave;
        this.pendingSave = false;
        if (shouldWrite) this.writeNow();
      }
    }
  }

  async withDurableEntryDelete(fn, options = {}) {
    const result = this.withSaveBatchSync(fn, {
      persistJsonBeforeEntryCommit: true,
      rollback: options.rollback
    });
    try {
      if (options.repair === false) await this.flushEntryPersistenceWithoutRepair();
      else await this.flushEntryPersistence();
    } catch (error) {
      if (this.pendingEntryPersistenceRepair) throw error;
      try { this.onBackgroundError?.(error, { phase: 'durable-entry-delete-repaired' }); } catch {}
    }
    return result;
  }

  getData() {
    if (!this.data) return this.load();
    return this.data;
  }

  updateSettings(patch) {
    const data = this.getData();
    const previousSettings = data.settings;
    const previousRefreshIntervalMinutes = normalizeRefreshIntervalMinutes(
      data.settings.general?.refreshIntervalMinutes
    );
    const previousSyncAccounts = new Map((data.settings.sync?.accounts || []).map((account) => [account.id, account]));
    const previousFeedRefreshSchedules = new Map((data.feeds || []).map((feed) => [feed.id, feed.nextRefreshAt]));
    const previousBriefs = [...(data.briefs || [])];
    const previousUpdatedAt = data.updatedAt;
    const previousPendingSave = this.pendingSave;
    try {
      data.settings = deepMerge(data.settings, patch);
      if (Object.hasOwn(patch?.privacy || {}, 'aiProviderConsents')) {
        data.settings.privacy.aiProviderConsents = structuredClone(patch.privacy.aiProviderConsents || {});
      }
      if (Object.hasOwn(patch?.privacy || {}, 'aiInsecureHttpConsents')) {
        data.settings.privacy.aiInsecureHttpConsents = structuredClone(patch.privacy.aiInsecureHttpConsents || {});
      }
      ensureSettingsShape(data.settings);
      data.settings.sync.accounts = data.settings.sync.accounts.map((account) => {
        const previous = previousSyncAccounts.get(account.id);
        if (!previous || Object.keys(account.credentials).length) return account;
        return { ...account, credentials: previous.credentials };
      });
      const refreshIntervalMinutes = normalizeRefreshIntervalMinutes(
        data.settings.general?.refreshIntervalMinutes
      );
      if (refreshIntervalMinutes !== previousRefreshIntervalMinutes) {
        rescheduleAutomaticRefresh(data, refreshIntervalMinutes);
      }
      pruneBriefs(data);
      this.save({ immediate: true });
    } catch (error) {
      data.settings = previousSettings;
      for (const feed of data.feeds || []) feed.nextRefreshAt = previousFeedRefreshSchedules.get(feed.id) || '';
      data.briefs = previousBriefs;
      data.updatedAt = previousUpdatedAt;
      this.pendingSave = previousPendingSave;
      throw error;
    }
    this.scheduleCacheEnforcement();
    return data.settings;
  }

  upsertSyncAccount(account = {}) {
    const data = this.getData();
    const normalized = normalizeSyncAccount(account, data.settings.sync.accounts.length);
    const current = data.settings.sync.accounts.find((item) => item.id === normalized.id);
    if (current) {
      const credentials = Object.keys(normalized.credentials).length ? normalized.credentials : current.credentials;
      Object.assign(current, normalized, { credentials });
    } else {
      data.settings.sync.accounts.push(normalized);
    }
    this.save();
    return current || normalized;
  }

  removeSyncAccount(accountId) {
    const data = this.getData();
    const before = data.settings.sync.accounts.length;
    data.settings.sync.accounts = data.settings.sync.accounts.filter((account) => account.id !== accountId);
    data.syncMutationQueue = data.syncMutationQueue.filter((mutation) => mutation.accountId !== accountId);
    this.save();
    return before !== data.settings.sync.accounts.length;
  }

  removeSyncAccountData(accountId) {
    this.assertEntryPersistenceWritable();
    const data = this.getData();
    const feedIds = new Set(data.feeds
      .filter((feed) => feed.accountId === accountId)
      .map((feed) => feed.id));
    const entryIds = data.entries
      .filter((entry) => entry.accountId === accountId || feedIds.has(entry.feedId))
      .map((entry) => entry.id)
      .filter(Boolean);
    const migrations = data.syncMigrations.filter((migration) => migration.accountId === accountId);
    const beforeAccounts = data.settings.sync.accounts.length;
    data.settings.sync.accounts = data.settings.sync.accounts.filter((account) => account.id !== accountId);
    data.feeds = data.feeds.filter((feed) => feed.accountId !== accountId);
    data.entries = data.entries.filter((entry) => entry.accountId !== accountId && !feedIds.has(entry.feedId));
    data.categories = data.categories
      .filter((category) => category.accountId !== accountId)
      .map((category, order) => ({ ...category, order }));
    data.syncMutationQueue = data.syncMutationQueue.filter((mutation) => mutation.accountId !== accountId);
    data.syncMigrations = data.syncMigrations.filter((migration) => migration.accountId !== accountId);
    this.entryPersistenceTarget()?.removeFeedEntries([...feedIds]);
    this.entryPersistenceTarget()?.removeEntries(entryIds);
    if (feedIds.size || entryIds.length) this.canonicalEntryRevision += 1;
    this.save();
    return {
      removed: beforeAccounts !== data.settings.sync.accounts.length,
      removedFeeds: feedIds.size,
      removedEntries: entryIds.length,
      migrations: structuredClone(migrations)
    };
  }

  removeFeedMigrationBackups(migrations = []) {
    let removed = 0;
    for (const migration of migrations) {
      const backupPath = this._migrationBackupPath(migration);
      if (!backupPath || !fs.existsSync(backupPath)) continue;
      fs.rmSync(backupPath, { force: true });
      removed += 1;
    }
    return removed;
  }

  enqueueSyncMutation(mutation = {}) {
    return this.enqueueSyncMutations([mutation])[0];
  }

  enqueueSyncMutations(mutations) {
    if (!mutations.length) return [];
    const data = this.getData();
    const byKey = new Map(data.syncMutationQueue.map((item) => [item.idempotencyKey, item]));
    // Build a new queue first so an invalid or over-capacity batch is atomic.
    const accepted = mutations.map((mutation) => {
      const item = normalizeSyncMutation(mutation, byKey.size);
      if (!item) throw new Error('Sync mutation idempotencyKey is required');
      const previous = byKey.get(item.idempotencyKey);
      if (previous) {
        item.createdAt = previous.createdAt;
        item.attempts = 0;
        item.lastErrorCode = '';
      } else if (byKey.size >= MAX_SYNC_MUTATIONS) {
        const error = new Error('Sync mutation queue is full');
        error.code = 'SYNC_QUEUE_FULL';
        throw error;
      }
      delete item.order;
      byKey.set(item.idempotencyKey, item);
      return item;
    });
    data.syncMutationQueue = [...byKey.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    this.save();
    return accepted;
  }

  dueSyncMutations(options = {}) {
    const dueAt = new Date(options.now || Date.now()).getTime();
    const limit = clampNumber(options.limit, MAX_DUE_SYNC_MUTATIONS, 1, MAX_DUE_SYNC_MUTATIONS);
    return this.getData().syncMutationQueue
      .filter((mutation) => !options.accountId || mutation.accountId === options.accountId)
      .filter((mutation) => {
        const next = new Date(mutation.nextAttemptAt || 0).getTime();
        return Number.isNaN(next) || next <= dueAt;
      })
      .sort((left, right) => left.nextAttemptAt.localeCompare(right.nextAttemptAt) || left.createdAt.localeCompare(right.createdAt))
      .slice(0, limit)
      .map((mutation) => structuredClone(mutation));
  }

  failSyncMutation(idempotencyKey, failure = {}, expected = null) {
    const mutation = this.getData().syncMutationQueue.find((item) => item.idempotencyKey === idempotencyKey);
    if (!mutation || (expected && !sameSyncMutation(mutation, expected))) return null;
    mutation.attempts = clampNumber(mutation.attempts + 1, 1, 1, 1000);
    mutation.nextAttemptAt = String(failure.nextAttemptAt || mutation.nextAttemptAt || nowIso());
    mutation.lastErrorCode = String(failure.lastErrorCode || 'SYNC_FAILED');
    mutation.updatedAt = nowIso();
    this.save();
    return mutation;
  }

  completeSyncMutation(idempotencyKey, expected = null) {
    return this.completeSyncMutations(new Map([[idempotencyKey, expected]])) > 0;
  }

  completeSyncMutations(expectedByKey) {
    const data = this.getData();
    const remaining = data.syncMutationQueue.filter((item) => {
      if (!expectedByKey.has(item.idempotencyKey)) return true;
      const expected = expectedByKey.get(item.idempotencyKey);
      return expected && !sameSyncMutation(item, expected);
    });
    const completed = data.syncMutationQueue.length - remaining.length;
    if (completed) {
      data.syncMutationQueue = remaining;
      this.save();
    }
    return completed;
  }

  _migrationBackupPath(migration) {
    const file = path.basename(String(migration?.backup?.file || ''));
    if (!file) return '';
    return path.join(this.dataDir, 'sync-migration-backups', file);
  }

  prepareFeedMigration(input = {}) {
    const data = this.getData();
    const accountId = String(input.accountId || '').trim();
    if (!accountId) {
      const error = new Error('Target sync account is required');
      error.code = 'SYNC_MIGRATION_ACCOUNT_REQUIRED';
      throw error;
    }
    const feedIds = [...new Set((input.feedIds || []).map((item) => String(item || '').trim()).filter(Boolean))];
    if (!feedIds.length) {
      const error = new Error('At least one local feed is required');
      error.code = 'SYNC_MIGRATION_FEEDS_REQUIRED';
      throw error;
    }
    const feeds = feedIds.map((feedId) => data.feeds.find((feed) => feed.id === feedId));
    if (feeds.some((feed) => !feed || feed.accountId || feed.remoteId)) {
      const error = new Error('Only local feeds can be migrated');
      error.code = 'SYNC_MIGRATION_LOCAL_FEED_REQUIRED';
      throw error;
    }
    const activeFeedIds = new Set(data.syncMigrations
      .filter((migration) => ['pending', 'remote-confirmed', 'local-bound'].includes(migration.status))
      .flatMap((migration) => migration.items.map((item) => item.localFeedId)));
    if (feedIds.some((feedId) => activeFeedIds.has(feedId))) {
      const error = new Error('A selected feed already has an active migration');
      error.code = 'SYNC_MIGRATION_INVALID';
      throw error;
    }
    const createdAt = nowIso();
    const id = String(input.id || `migration:${crypto.randomUUID()}`);
    if (data.syncMigrations.some((migration) => migration.id === id)) {
      const error = new Error('Feed migration already exists');
      error.code = 'SYNC_MIGRATION_EXISTS';
      throw error;
    }
    const categoryIds = new Set(feeds.map((feed) => feed.categoryId).filter(Boolean));
    return { data, accountId, feedIds, feeds, createdAt, id, categoryIds };
  }

  beginFeedMigration(input = {}, preparedBackup = null) {
    const { data, accountId, feedIds, feeds, createdAt, id, categoryIds } = this.prepareFeedMigration(input);
    const effectiveCreatedAt = preparedBackup?.createdAt || createdAt;
    const snapshot = {
      version: 1,
      migrationId: id,
      createdAt: effectiveCreatedAt,
      categories: structuredClone(data.categories.filter((category) => categoryIds.has(category.id))),
      feeds: structuredClone(feeds),
      ...(!preparedBackup ? { entries: structuredClone(data.entries.filter((entry) => feedIds.includes(entry.feedId))) } : {})
    };
    const serialized = preparedBackup ? null : JSON.stringify(snapshot);
    const backupDir = path.join(this.dataDir, 'sync-migration-backups');
    const backupFile = `${stableId(`migration-backup:${id}`)}.json`;
    const backupPath = path.join(backupDir, backupFile);
    const tmp = `${backupPath}.tmp`;
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(backupDir, 0o700);
    if (!preparedBackup) {
      fs.writeFileSync(tmp, serialized, { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, backupPath);
    } else if (preparedBackup.file !== backupFile || !fs.existsSync(backupPath)) {
      throw new Error('Prepared migration backup is missing');
    }
    const migration = normalizeFeedMigration({
      id,
      accountId,
      provider: input.provider || 'freshrss',
      status: 'pending',
      items: feeds.map((feed) => ({
        localFeedId: feed.id,
        canonicalUrl: feed.xmlUrl || '',
        status: 'pending',
        createdAt: effectiveCreatedAt,
        updatedAt: effectiveCreatedAt
      })),
      preview: input.preview || {},
      backup: {
        file: backupFile,
        sha256: preparedBackup?.sha256 || crypto.createHash('sha256').update(serialized).digest('hex'),
        feedCount: snapshot.feeds.length,
        categoryCount: snapshot.categories.length,
        entryCount: preparedBackup?.entryCount ?? snapshot.entries.length,
        createdAt: effectiveCreatedAt
      },
      createdAt: effectiveCreatedAt,
      updatedAt: effectiveCreatedAt
    }, data.syncMigrations.length);
    data.syncMigrations.push(migration);
    try {
      this.save();
    } catch (error) {
      data.syncMigrations = data.syncMigrations.filter((item) => item.id !== id);
      try { fs.rmSync(backupPath, { force: true }); } catch {}
      throw error;
    }
    return structuredClone(migration);
  }

  async beginFeedMigrationAsync(input = {}) {
    const worker = this.entryPersistence?.worker;
    if (!worker?.queryEntriesByFeed) return this.beginFeedMigration(input);
    const { data, feedIds, feeds, categoryIds, id, createdAt } = this.prepareFeedMigration(input);
    await this.flushEntryPersistence();
    const revision = this.canonicalEntryRevision;
    const backupDir = path.join(this.dataDir, 'sync-migration-backups');
    const backupFile = `${stableId(`migration-backup:${id}`)}.json`;
    const backupPath = path.join(backupDir, backupFile);
    const tmp = `${backupPath}.tmp`;
    const hash = crypto.createHash('sha256');
    const header = JSON.stringify({
      version: 1,
      migrationId: id,
      createdAt,
      categories: structuredClone(data.categories.filter((category) => categoryIds.has(category.id))),
      feeds: structuredClone(feeds)
    });
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(backupDir, 0o700);
    const file = await fs.promises.open(tmp, 'wx', 0o600);
    let entryCount = 0;
    let expectedRevision = null;
    const write = async (value) => {
      const bytes = Buffer.from(value);
      hash.update(bytes);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset);
        if (bytesWritten <= 0) throw new Error('Migration backup write made no progress');
        offset += bytesWritten;
      }
    };
    try {
      await write(`${header.slice(0, -1)},"entries":[`);
      for (const feedId of feedIds) {
        let afterRowid = 0;
        do {
          const page = await worker.queryEntriesByFeed(feedId, { afterRowid, limit: 8 });
          if (expectedRevision === null) expectedRevision = page.revision;
          if (page.revision !== expectedRevision || this.canonicalEntryRevision !== revision) {
            const error = new Error('Entries changed while preparing migration backup');
            error.code = 'ENTRY_SNAPSHOT_STALE';
            throw error;
          }
          for (const entry of page.entries) {
            await write(`${entryCount ? ',' : ''}${JSON.stringify(entry)}`);
            entryCount += 1;
          }
          afterRowid = page.nextRowid;
          if (afterRowid !== null) await new Promise((resolve) => setImmediate(resolve));
        } while (afterRowid !== null);
      }
      await write(']}');
      await file.sync();
      await file.close();
      await fs.promises.rename(tmp, backupPath);
      const finalRevision = worker.queryEntryRevision
        ? await worker.queryEntryRevision()
        : (await worker.queryEntriesByFeed(feedIds[0], { limit: 1 })).revision;
      if (finalRevision !== expectedRevision || this.canonicalEntryRevision !== revision) {
        const error = new Error('Entries changed while preparing migration backup');
        error.code = 'ENTRY_SNAPSHOT_STALE';
        throw error;
      }
      return this.beginFeedMigration({ ...input, id }, {
        file: backupFile,
        sha256: hash.digest('hex'),
        entryCount,
        createdAt
      });
    } catch (error) {
      try { await file.close(); } catch {}
      try { await fs.promises.rm(tmp, { force: true }); } catch {}
      try { await fs.promises.rm(backupPath, { force: true }); } catch {}
      throw error;
    }
  }

  getFeedMigration(id) {
    const migration = this.getData().syncMigrations.find((item) => item.id === id);
    return migration ? structuredClone(migration) : null;
  }

  listFeedMigrations(options = {}) {
    const statuses = new Set(Array.isArray(options.statuses) ? options.statuses : []);
    return this.getData().syncMigrations
      .filter((migration) => !options.accountId || migration.accountId === options.accountId)
      .filter((migration) => !statuses.size || statuses.has(migration.status))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map((migration) => structuredClone(migration));
  }

  updateFeedMigration(id, patch = {}) {
    const migration = this.getData().syncMigrations.find((item) => item.id === id);
    if (!migration) {
      const error = new Error('Feed migration not found');
      error.code = 'SYNC_MIGRATION_NOT_FOUND';
      throw error;
    }
    if (patch.item) {
      const localFeedId = String(patch.item.localFeedId || '').trim();
      const item = migration.items.find((candidate) => candidate.localFeedId === localFeedId);
      if (!item) {
        const error = new Error('Feed migration item not found');
        error.code = 'SYNC_MIGRATION_ITEM_NOT_FOUND';
        throw error;
      }
      if (patch.item.status !== undefined) {
        const status = String(patch.item.status);
        if (!SYNC_MIGRATION_STATUSES.has(status) || !canTransitionMigrationStatus(item.status, status)) {
          const error = new Error(`Invalid feed migration transition: ${item.status} -> ${status}`);
          error.code = 'SYNC_MIGRATION_STATE_INVALID';
          throw error;
        }
        item.status = status;
      }
      for (const key of ['remoteFeedId', 'canonicalUrl', 'errorCode']) {
        if (patch.item[key] !== undefined) item[key] = String(patch.item[key] || '').trim();
      }
      item.updatedAt = nowIso();
      migration.status = migrationAggregateStatus(migration.items, migration.status);
    }
    if (patch.status !== undefined) {
      const status = String(patch.status);
      if (!SYNC_MIGRATION_STATUSES.has(status) || !canTransitionMigrationStatus(migration.status, status)) {
        const error = new Error(`Invalid feed migration transition: ${migration.status} -> ${status}`);
        error.code = 'SYNC_MIGRATION_STATE_INVALID';
        throw error;
      }
      migration.status = status;
    }
    for (const key of ['errorCode', 'error']) {
      if (patch[key] !== undefined) migration[key] = String(patch[key] || '');
    }
    migration.updatedAt = nowIso();
    this.save();
    return structuredClone(migration);
  }

  readFeedMigrationBackup(id) {
    const migration = this.getData().syncMigrations.find((item) => item.id === id);
    if (!migration) {
      const error = new Error('Feed migration not found');
      error.code = 'SYNC_MIGRATION_NOT_FOUND';
      throw error;
    }
    const backupPath = this._migrationBackupPath(migration);
    if (!backupPath || !fs.existsSync(backupPath)) {
      const error = new Error('Feed migration backup is missing');
      error.code = 'SYNC_MIGRATION_BACKUP_MISSING';
      throw error;
    }
    const serialized = fs.readFileSync(backupPath, 'utf8');
    const digest = crypto.createHash('sha256').update(serialized).digest('hex');
    if (!migration.backup?.sha256 || digest !== migration.backup.sha256) {
      const error = new Error('Feed migration backup integrity check failed');
      error.code = 'SYNC_MIGRATION_BACKUP_CORRUPT';
      throw error;
    }
    const snapshot = JSON.parse(serialized);
    if (snapshot?.migrationId !== migration.id || !Array.isArray(snapshot.feeds) || !Array.isArray(snapshot.entries)) {
      const error = new Error('Feed migration backup is invalid');
      error.code = 'SYNC_MIGRATION_BACKUP_CORRUPT';
      throw error;
    }
    return structuredClone(snapshot);
  }

  async readMigrationFeedProjection(feedId, expectedRevision = null) {
    const worker = this.entryPersistence?.worker;
    const entries = [];
    let afterRowid = 0;
    let revision = expectedRevision;
    do {
      const page = await worker.queryEntriesByFeed(feedId, {
        afterRowid, limit: 128, lightweight: true
      });
      if (revision === null) revision = page.revision;
      if (page.revision !== revision) {
        const error = new Error('Entries changed while reading feed migration state');
        error.code = 'ENTRY_SNAPSHOT_STALE';
        throw error;
      }
      entries.push(...page.entries);
      afterRowid = page.nextRowid;
      if (afterRowid !== null) await new Promise((resolve) => setImmediate(resolve));
    } while (afterRowid !== null);
    return { entries, revision };
  }

  async reconcileFeedMigrationAsync(input = {}) {
    this.assertEntryPersistenceWritable();
    const worker = this.entryPersistence?.worker;
    if (!worker?.queryMigrationIdentityPage) return this.reconcileFeedMigration(input);
    const data = this.getData();
    const migration = data.syncMigrations.find((candidate) => candidate.id === input.migrationId);
    if (!migration) {
      const error = new Error('Feed migration not found');
      error.code = 'SYNC_MIGRATION_NOT_FOUND';
      throw error;
    }
    const localFeedId = String(input.localFeedId || '').trim();
    const remoteFeedId = String(input.remoteFeedId || '').trim();
    const item = migration.items.find((candidate) => candidate.localFeedId === localFeedId);
    const localFeed = data.feeds.find((feed) => feed.id === localFeedId);
    const remoteFeed = data.feeds.find((feed) => feed.id === remoteFeedId);
    if (!item || !localFeed || localFeed.accountId || localFeed.remoteId) {
      const error = new Error('Local feed migration source is invalid');
      error.code = 'SYNC_MIGRATION_LOCAL_FEED_REQUIRED';
      throw error;
    }
    if (!remoteFeed || remoteFeed.accountId !== migration.accountId || !remoteFeed.remoteId) {
      const error = new Error('Remote feed migration target is invalid');
      error.code = 'SYNC_MIGRATION_REMOTE_FEED_REQUIRED';
      throw error;
    }
    if (!['remote-confirmed', 'local-bound'].includes(item.status)
        && !['remote-confirmed', 'local-bound'].includes(migration.status)) {
      const error = new Error('Remote subscription must be confirmed before reconciliation');
      error.code = 'SYNC_MIGRATION_STATE_INVALID';
      throw error;
    }
    const backupPath = this._migrationBackupPath(migration);
    await verifyFeedMigrationBackup(backupPath, migration.backup?.sha256);
    await this.flushEntryPersistence();
    const canonicalRevision = this.canonicalEntryRevision;
    let storageRevision = null;
    const unique = (map, key, id) => {
      if (key) map.set(key, map.has(key) ? null : id);
    };
    const localByLinkAndTitle = new Map();
    const localByLink = new Map();
    const localByGuid = new Map();
    let localCount = 0;
    let afterRowid = 0;
    do {
      const page = await worker.queryMigrationIdentityPage(localFeedId, { afterRowid });
      if (storageRevision === null) storageRevision = page.revision;
      if (storageRevision !== page.revision || canonicalRevision !== this.canonicalEntryRevision) {
        const error = new Error('Entries changed while preparing feed reconciliation');
        error.code = 'ENTRY_SNAPSHOT_STALE';
        throw error;
      }
      for (const identity of page.identities) {
        localCount += 1;
        unique(localByLinkAndTitle, identity.linkAndTitle, identity.id);
        unique(localByLink, identity.link, identity.id);
        unique(localByGuid, identity.guid, identity.id);
      }
      afterRowid = page.nextRowid;
      if (afterRowid !== null) await new Promise((resolve) => setImmediate(resolve));
    } while (afterRowid !== null);

    const remoteLinks = new Map(data.entries
      .filter((entry) => entry.feedId === remoteFeedId)
      .map((entry) => [entry.id, entry.link || '']));
    const entryMappings = [];
    const pairs = [];
    let remoteCount = 0;
    afterRowid = 0;
    do {
      const page = await worker.queryMigrationIdentityPage(remoteFeedId, { afterRowid });
      if (storageRevision !== page.revision || canonicalRevision !== this.canonicalEntryRevision) {
        const error = new Error('Entries changed while preparing feed reconciliation');
        error.code = 'ENTRY_SNAPSHOT_STALE';
        throw error;
      }
      for (const identity of page.identities) {
        remoteCount += 1;
        const localEntryId = localByLinkAndTitle.get(identity.linkAndTitle)
          || localByLink.get(identity.link)
          || localByGuid.get(identity.guid);
        if (!localEntryId) continue;
        pairs.push({ localEntryId, remoteEntryId: identity.id });
        entryMappings.push({ localEntryId, remoteEntryId: identity.id,
          link: remoteLinks.get(identity.id) || '' });
      }
      afterRowid = page.nextRowid;
      if (afterRowid !== null) await new Promise((resolve) => setImmediate(resolve));
    } while (afterRowid !== null);

    if (canonicalRevision !== this.canonicalEntryRevision) {
      const error = new Error('Entries changed while preparing feed reconciliation');
      error.code = 'ENTRY_SNAPSHOT_STALE';
      throw error;
    }
    const remoteBeforeCommit = new Map(data.entries
      .filter((entry) => entry.feedId === remoteFeedId)
      .map((entry) => [entry.id, entry]));
    const localBeforeCommit = data.entries.filter((entry) => entry.feedId === localFeedId);
    await worker.applyEntryCommands([
      { method: 'assertRevision', args: [storageRevision] },
      { method: 'mergeMigrationEntries', args: [pairs, localFeedId, remoteFeedId,
        localFeed.manualType ? localFeed.type : ''] },
      ...(localFeed.manualType
        ? [{ method: 'setMigrationFeedType', args: [remoteFeedId, localFeed.type] }]
        : [])
    ]);
    const projected = await this.readMigrationFeedProjection(remoteFeedId);
    const assertLocalUnchanged = (revision, baselineLocal, baselineRemote) => {
      const currentLocal = data.entries.filter((entry) => entry.feedId === localFeedId);
      const currentRemote = data.entries.filter((entry) => entry.feedId === remoteFeedId);
      const localReferencesChanged = currentLocal.length !== baselineLocal.length
        || currentLocal.some((entry, index) => entry !== baselineLocal[index]);
      const isolatedRemoteUpdate = this.canonicalEntryRevision === revision + 1
        && currentRemote.length === baselineRemote.size
        && currentRemote.some((entry) => entry !== baselineRemote.get(entry.id));
      if (localReferencesChanged || (this.canonicalEntryRevision !== revision && !isolatedRemoteUpdate)) {
        const error = new Error('Local entries changed during feed reconciliation');
        error.code = 'ENTRY_SNAPSHOT_STALE';
        throw error;
      }
      return { currentLocal, currentRemote };
    };
    const beforeDelete = assertLocalUnchanged(canonicalRevision, localBeforeCommit, remoteBeforeCommit);
    this.migrationEntryWriteBlocked = true;
    this.canonicalEntryRevision += 1;
    try {
      const revisionBeforeDelete = this.canonicalEntryRevision;
      const remoteBeforeDelete = new Map(beforeDelete.currentRemote.map((entry) => [entry.id, entry]));
      await worker.applyEntryCommands([{ method: 'removeFeedEntries', args: [[localFeedId]] }]);
      assertLocalUnchanged(revisionBeforeDelete, beforeDelete.currentLocal, remoteBeforeDelete);
      const latestRemote = data.entries.filter((entry) => entry.feedId === remoteFeedId);
      const latestById = new Map(latestRemote.map((entry) => [entry.id, entry]));
      const projectedIds = new Set(projected.entries.map((entry) => entry.id));
      const remoteProjection = projected.entries
        .map((entry) => {
          const latest = latestById.get(entry.id);
          if (!latest && remoteBeforeCommit.has(entry.id)) return null;
          return latest && latest !== remoteBeforeCommit.get(entry.id) ? latest : entry;
        })
        .filter(Boolean);
      for (const entry of latestRemote) {
        if (!projectedIds.has(entry.id)) remoteProjection.push(entry);
      }
      const updatedFeed = {
        ...remoteFeed,
        ...(localFeed.manualType ? { type: localFeed.type, manualType: true } : {}),
        tags: [...new Set([...(remoteFeed.tags || []), ...(localFeed.tags || [])])],
        itemCount: remoteProjection.length,
        unreadCount: remoteProjection.filter((entry) => !entry.read).length
      };
      const updatedMigration = structuredClone(migration);
      const updatedItem = updatedMigration.items.find((candidate) => candidate.localFeedId === localFeedId);
      updatedItem.remoteFeedId = remoteFeedId;
      updatedItem.status = 'reconciled';
      updatedItem.errorCode = '';
      updatedItem.updatedAt = nowIso();
      updatedMigration.status = migrationAggregateStatus(updatedMigration.items, 'reconciled');
      updatedMigration.errorCode = '';
      updatedMigration.error = '';
      updatedMigration.updatedAt = nowIso();
      const previous = {
        feeds: data.feeds, entries: data.entries, syncMigrations: data.syncMigrations,
        pendingSave: this.pendingSave
      };
      try {
        data.feeds = data.feeds.filter((feed) => feed.id !== localFeedId)
          .map((feed) => feed.id === remoteFeedId ? updatedFeed : feed);
        data.entries = data.entries.filter((entry) => entry.feedId !== localFeedId && entry.feedId !== remoteFeedId)
          .concat(remoteProjection);
        data.syncMigrations = data.syncMigrations.map((candidate) =>
          candidate.id === migration.id ? updatedMigration : candidate);
        this.canonicalEntryRevision += 1;
        this.writeNow();
      } catch (error) {
        Object.assign(data, { feeds: previous.feeds, entries: previous.entries,
          syncMigrations: previous.syncMigrations });
        this.pendingSave = previous.pendingSave;
        throw error;
      }
      return {
        migrationId: migration.id, localFeedId, remoteFeedId,
        localEntries: localCount, remoteEntries: remoteCount,
        matchedEntries: pairs.length, entryMappings,
        removedLocalHistory: localCount - pairs.length,
        status: updatedItem.status
      };
    } finally {
      this.migrationEntryWriteBlocked = false;
    }
  }

  reconcileFeedMigration(input = {}) {
    const data = this.getData();
    const migration = data.syncMigrations.find((item) => item.id === input.migrationId);
    if (!migration) {
      const error = new Error('Feed migration not found');
      error.code = 'SYNC_MIGRATION_NOT_FOUND';
      throw error;
    }
    const localFeedId = String(input.localFeedId || '').trim();
    const remoteFeedId = String(input.remoteFeedId || '').trim();
    const item = migration.items.find((candidate) => candidate.localFeedId === localFeedId);
    const localFeed = data.feeds.find((feed) => feed.id === localFeedId);
    const remoteFeed = data.feeds.find((feed) => feed.id === remoteFeedId);
    if (!item || !localFeed || localFeed.accountId || localFeed.remoteId) {
      const error = new Error('Local feed migration source is invalid');
      error.code = 'SYNC_MIGRATION_LOCAL_FEED_REQUIRED';
      throw error;
    }
    if (!remoteFeed || remoteFeed.accountId !== migration.accountId || !remoteFeed.remoteId) {
      const error = new Error('Remote feed migration target is invalid');
      error.code = 'SYNC_MIGRATION_REMOTE_FEED_REQUIRED';
      throw error;
    }
    if (!['remote-confirmed', 'local-bound'].includes(item.status)
        && !['remote-confirmed', 'local-bound'].includes(migration.status)) {
      const error = new Error('Remote subscription must be confirmed before reconciliation');
      error.code = 'SYNC_MIGRATION_STATE_INVALID';
      throw error;
    }
    this.readFeedMigrationBackup(migration.id);
    const previousData = structuredClone(data);
    const previousPendingSave = this.pendingSave;
    const localEntries = data.entries.filter((entry) => entry.feedId === localFeedId);
    const remoteEntries = data.entries.filter((entry) => entry.feedId === remoteFeedId);
    const byLinkAndTitle = uniqueEntryLookup(localEntries, (entry) => {
      const link = entryLinkKey(entry);
      return link ? `${link}\u0000${normalizedEntryTitle(entry)}` : '';
    });
    const byLink = uniqueEntryLookup(localEntries, entryLinkKey);
    const byGuid = uniqueEntryLookup(localEntries, (entry) => String(entry.guid || '').trim());
    let matchedEntries = 0;
    const entryMappings = [];
    try {
      const perform = () => {
        for (const remoteEntry of remoteEntries) {
          const link = entryLinkKey(remoteEntry);
          const localEntry = byLinkAndTitle.get(link ? `${link}\u0000${normalizedEntryTitle(remoteEntry)}` : '')
            || byLink.get(link)
            || byGuid.get(String(remoteEntry.guid || '').trim());
          if (!localEntry) continue;
          preserveLocalEntryPrivateState(remoteEntry, localEntry);
          entryMappings.push({
            localEntryId: localEntry.id,
            remoteEntryId: remoteEntry.id,
            link: remoteEntry.link || localEntry.link || ''
          });
          matchedEntries += 1;
        }
        if (localFeed.manualType) {
          remoteFeed.type = localFeed.type;
          remoteFeed.manualType = true;
          remoteEntries.forEach((entry) => { entry.type = localFeed.type; });
        }
        remoteFeed.tags = [...new Set([...(remoteFeed.tags || []), ...(localFeed.tags || [])])];
        data.feeds = data.feeds.filter((feed) => feed.id !== localFeedId);
        data.entries = data.entries.filter((entry) => entry.feedId !== localFeedId);
        remoteFeed.itemCount = remoteEntries.length;
        remoteFeed.unreadCount = remoteEntries.filter((entry) => !entry.read).length;
        item.remoteFeedId = remoteFeedId;
        item.status = 'reconciled';
        item.errorCode = '';
        item.updatedAt = nowIso();
        migration.status = migrationAggregateStatus(migration.items, 'reconciled');
        migration.errorCode = '';
        migration.error = '';
        migration.updatedAt = nowIso();
        this.entryPersistenceTarget()?.upsertEntries(remoteEntries);
        this.entryPersistenceTarget()?.removeFeedEntries([localFeedId]);
        this.writeNow();
      };
      const persistence = this.entryPersistenceTarget();
      if (persistence) persistence.withBatchSync(perform);
      else perform();
      this.canonicalEntryRevision += 1;
    } catch (error) {
      this.data = previousData;
      this.pendingSave = previousPendingSave;
      try {
        this.entryPersistenceTarget()?.replaceEntries(previousData.entries || []);
        this.writeNow();
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
      throw error;
    }
    return {
      migrationId: migration.id,
      localFeedId,
      remoteFeedId,
      localEntries: localEntries.length,
      remoteEntries: remoteEntries.length,
      matchedEntries,
      entryMappings,
      removedLocalHistory: localEntries.length - matchedEntries,
      status: item.status
    };
  }

  restoreFeedMigrationBackup(id, options = {}) {
    const data = this.getData();
    const migration = data.syncMigrations.find((item) => item.id === id);
    const snapshot = this.readFeedMigrationBackup(id);
    const previousData = structuredClone(data);
    try {
      const restore = () => {
        const feedIds = new Set(snapshot.feeds.map((feed) => feed.id));
        const uploadedUrls = new Set(options.removeUploadedRemoteProjections
          ? (migration.preview?.items || [])
            .filter((item) => item.disposition === 'upload')
            .map((item) => String(item.xmlUrl || '').trim())
            .filter(Boolean)
          : []);
        const remoteFeedIds = new Set(data.feeds
          .filter((feed) => feed.accountId === migration.accountId
            && uploadedUrls.has(String(feed.xmlUrl || '').trim()))
          .map((feed) => feed.id));
        const remoteResourceIds = new Set([
          ...data.feeds.filter((feed) => remoteFeedIds.has(feed.id)).map((feed) => feed.remoteId).filter(Boolean),
          ...data.entries.filter((entry) => remoteFeedIds.has(entry.feedId)).map((entry) => entry.remoteId).filter(Boolean)
        ]);
        data.categories = [
          ...data.categories.filter((category) => !snapshot.categories.some((item) => item.id === category.id)),
          ...structuredClone(snapshot.categories)
        ].map((category, order) => ({ ...category, order }));
        data.feeds = [
          ...data.feeds.filter((feed) => !feedIds.has(feed.id) && !remoteFeedIds.has(feed.id)),
          ...structuredClone(snapshot.feeds)
        ];
        data.entries = [
          ...data.entries.filter((entry) => !feedIds.has(entry.feedId) && !remoteFeedIds.has(entry.feedId)),
          ...structuredClone(snapshot.entries)
        ];
        if (remoteResourceIds.size) {
          data.syncMutationQueue = data.syncMutationQueue.filter((mutation) => mutation.accountId !== migration.accountId
            || !remoteResourceIds.has(String(mutation.resourceId || mutation.remoteId || mutation.payload?.remoteId || '')));
        }
        migration.status = 'failed';
        migration.errorCode = 'SYNC_MIGRATION_RESTORED';
        migration.error = String(options.causeErrorCode || '');
        migration.updatedAt = nowIso();
        migration.items.forEach((item) => {
          item.status = 'failed';
          item.errorCode = 'SYNC_MIGRATION_RESTORED';
          item.updatedAt = migration.updatedAt;
        });
        this.entryPersistenceTarget()?.removeFeedEntries([...feedIds, ...remoteFeedIds]);
        this.entryPersistenceTarget()?.upsertEntries(snapshot.entries);
        this.writeNow();
      };
      const persistence = this.entryPersistenceTarget();
      if (persistence) persistence.withBatchSync(restore);
      else restore();
      this.canonicalEntryRevision += 1;
    } catch (error) {
      this.data = previousData;
      try {
        this.entryPersistenceTarget()?.replaceEntries(previousData.entries || []);
        this.writeNow();
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
      throw error;
    }
    return structuredClone(migration);
  }

  async restoreFeedMigrationBackupAsync(id, options = {}) {
    const worker = this.entryPersistence?.worker;
    if (!worker?.restoreMigrationBackup) return this.restoreFeedMigrationBackup(id, options);
    const data = this.getData();
    const migration = data.syncMigrations.find((item) => item.id === id);
    if (!migration) {
      const error = new Error('Feed migration not found');
      error.code = 'SYNC_MIGRATION_NOT_FOUND';
      throw error;
    }
    const feedIds = new Set(migration.items.map((item) => item.localFeedId));
    const uploadedUrls = new Set(options.removeUploadedRemoteProjections
      ? (migration.preview?.items || [])
        .filter((item) => item.disposition === 'upload')
        .map((item) => String(item.xmlUrl || '').trim())
        .filter(Boolean)
      : []);
    const remoteFeedIds = new Set(data.feeds
      .filter((feed) => feed.accountId === migration.accountId
        && uploadedUrls.has(String(feed.xmlUrl || '').trim()))
      .map((feed) => feed.id));
    const remoteResourceIds = new Set([
      ...data.feeds.filter((feed) => remoteFeedIds.has(feed.id)).map((feed) => feed.remoteId).filter(Boolean),
      ...data.entries.filter((entry) => remoteFeedIds.has(entry.feedId)).map((entry) => entry.remoteId).filter(Boolean)
    ]);
    await this.flushEntryPersistence();
    const snapshot = await worker.restoreMigrationBackup({
      backupFile: migration.backup?.file,
      sha256: migration.backup?.sha256,
      migrationId: migration.id,
      feedIds: [...feedIds],
      remoteFeedIds: [...remoteFeedIds],
      entryCount: migration.backup?.entryCount,
      testCrashAfterEntries: options.testCrashAfterEntries
    });
    const projectedEntries = [];
    let expectedRevision = null;
    for (const feed of snapshot.feeds) {
      const projected = await this.readMigrationFeedProjection(feed.id, expectedRevision);
      if (expectedRevision === null) expectedRevision = projected.revision;
      projectedEntries.push(...projected.entries);
    }
    const updatedMigration = structuredClone(migration);
    updatedMigration.status = 'failed';
    updatedMigration.errorCode = 'SYNC_MIGRATION_RESTORED';
    updatedMigration.error = String(options.causeErrorCode || '');
    updatedMigration.updatedAt = nowIso();
    updatedMigration.items.forEach((item) => {
      item.status = 'failed';
      item.errorCode = 'SYNC_MIGRATION_RESTORED';
      item.updatedAt = updatedMigration.updatedAt;
    });
    const previous = {
      categories: data.categories, feeds: data.feeds, entries: data.entries,
      syncMutationQueue: data.syncMutationQueue, syncMigrations: data.syncMigrations,
      pendingSave: this.pendingSave
    };
    try {
      const restoredCategoryIds = new Set(snapshot.categories.map((category) => category.id));
      data.categories = [
        ...data.categories.filter((category) => !restoredCategoryIds.has(category.id)),
        ...snapshot.categories
      ].map((category, order) => ({ ...category, order }));
      data.feeds = [
        ...data.feeds.filter((feed) => !feedIds.has(feed.id) && !remoteFeedIds.has(feed.id)),
        ...snapshot.feeds
      ];
      data.entries = data.entries.filter((entry) => !feedIds.has(entry.feedId) && !remoteFeedIds.has(entry.feedId))
        .concat(projectedEntries);
      if (remoteResourceIds.size) {
        data.syncMutationQueue = data.syncMutationQueue.filter((mutation) => mutation.accountId !== migration.accountId
          || !remoteResourceIds.has(String(mutation.resourceId || mutation.remoteId || mutation.payload?.remoteId || '')));
      }
      data.syncMigrations = data.syncMigrations.map((candidate) =>
        candidate.id === migration.id ? updatedMigration : candidate);
      this.canonicalEntryRevision += 1;
      this.writeNow();
    } catch (error) {
      Object.assign(data, previous);
      throw error;
    }
    return structuredClone(updatedMigration);
  }

  replaceData(nextData) {
    this.assertEntryPersistenceWritable();
    const previous = this.getData();
    const previousRefreshIntervalMinutes = normalizeRefreshIntervalMinutes(
      previous.settings?.general?.refreshIntervalMinutes
    );
    this.data = nextData;
    try {
      ensureSettingsShape(this.data.settings);
      const refreshIntervalMinutes = normalizeRefreshIntervalMinutes(
        this.data.settings.general?.refreshIntervalMinutes
      );
      if (refreshIntervalMinutes !== previousRefreshIntervalMinutes) {
        rescheduleAutomaticRefresh(this.data, refreshIntervalMinutes);
      }
      pruneBriefs(this.data);
      ensureUniqueEntryIds(this.data);
      this.entryPersistenceTarget()?.replaceEntries(this.data.entries || []);
      this.writeNow();
      this.canonicalEntryRevision += 1;
      return this.data;
    } catch (error) {
      this.data = previous;
      try {
        this.entryPersistenceTarget()?.replaceEntries(previous.entries || []);
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
      throw error;
    }
  }

  upsertCategory(name, scope = {}) {
    const data = this.getData();
    const clean = String(name || '默认分类').trim() || '默认分类';
    const normalizedScope = categoryScope(typeof scope === 'string' ? { accountId: scope } : scope);
    const id = scopedCategoryId(clean, normalizedScope);
    let category = normalizedScope.remoteId
      ? data.categories.find((item) => item.accountId === normalizedScope.accountId && item.remoteId === normalizedScope.remoteId)
      : data.categories.find((item) => item.accountId === normalizedScope.accountId && !item.remoteId && item.name === clean);
    category ||= data.categories.find((item) => item.id === id);
    if (!category) {
      category = { id, name: clean, order: data.categories.length, ...normalizedScope };
      data.categories.push(category);
    } else {
      category.name = clean;
      category.provider = normalizedScope.provider || category.provider || '';
      category.remoteId = normalizedScope.remoteId || category.remoteId || '';
    }
    return category;
  }

  // This index belongs to one synchronous, append-only local import.
  // It must not be retained across an await, a feed removal or a remote sync.
  localFeedWriteIndex() {
    return new Map(this.getData().feeds.filter((item) => !item.accountId && !item.remoteId)
      .map((item) => [item.id, item]));
  }

  upsertFeed(feed, { localIndex, beforeUpdate } = {}) {
    const data = this.getData();
    const category = this.upsertCategory(feed.category || feed.categoryName || '默认分类', {
      accountId: feed.accountId || '',
      provider: feed.provider || '',
      remoteId: Array.isArray(feed.remoteCategoryIds) ? feed.remoteCategoryIds[0] || '' : ''
    });
    const xmlUrl = feed.xmlUrl || feed.url || '';
    const remoteIdentity = !!(feed.accountId && feed.remoteId);
    const urlId = stableId(`feed:${xmlUrl}`);
    const identityId = remoteIdentity
      ? stableId(`sync-feed:${feed.accountId}:${feed.remoteId}`)
      : urlId;
    let current = remoteIdentity
      ? data.feeds.find((item) => item.accountId === feed.accountId && item.remoteId === feed.remoteId)
      : null;
    if (!remoteIdentity) current = localIndex
      ? localIndex.get(urlId)
      : data.feeds.find((item) => item.id === urlId && !item.accountId && !item.remoteId);
    if (current) beforeUpdate?.(current);
    const id = current?.id || identityId;
    const inferredType = feed.type || inferFeedViewFromMetadata({ ...feed, categoryName: category.name }, category.name) || 'articles';
    const next = {
      id,
      categoryId: category.id,
      title: current?.manualTitle ? current.title : (feed.title || feed.text || xmlUrl),
      ...(!remoteIdentity && (feed.manualTitle === true || current?.manualTitle) ? { manualTitle: true } : {}),
      text: feed.text || feed.title || xmlUrl,
      xmlUrl,
      htmlUrl: feed.htmlUrl || '',
      iconUrl: feed.iconUrl || current?.iconUrl || '',
      iconSourceUrl: feed.iconSourceUrl || current?.iconSourceUrl || '',
      iconFetchedAt: feed.iconFetchedAt || current?.iconFetchedAt || '',
      iconLastAttemptAt: feed.iconLastAttemptAt || current?.iconLastAttemptAt || '',
      iconRetryAt: feed.iconRetryAt || current?.iconRetryAt || '',
      iconFailureCount: Number(feed.iconFailureCount ?? current?.iconFailureCount) || 0,
      httpEtag: feed.httpEtag ?? current?.httpEtag ?? '',
      httpLastModified: feed.httpLastModified ?? current?.httpLastModified ?? '',
      nextRefreshAt: feed.nextRefreshAt ?? current?.nextRefreshAt ?? '',
      refreshRetryAt: feed.refreshRetryAt ?? current?.refreshRetryAt ?? '',
      serverRetryAt: feed.serverRetryAt ?? current?.serverRetryAt ?? '',
      refreshFailureCount: Math.max(0, Number(feed.refreshFailureCount ?? current?.refreshFailureCount) || 0),
      status: feed.status ?? current?.status ?? 'idle',
      error: feed.error ?? current?.error ?? '',
      errorCode: current?.errorCode || '',
      errorAt: current?.errorAt || '',
      errorDiagnostic: current?.errorDiagnostic || null,
      type: inferredType,
      declaredType: ['articles', 'audio', 'videos'].includes(feed.declaredType)
        ? feed.declaredType
        : (current?.declaredType || ''),
      manualType: feed.manualType ?? current?.manualType ?? false,
      tags: Array.isArray(feed.tags) ? feed.tags : String(feed.tags || '').split(',').map((item) => item.trim()).filter(Boolean),
      accountId: feed.accountId ?? current?.accountId ?? '',
      provider: feed.provider ?? current?.provider ?? '',
      remoteId: feed.remoteId ?? current?.remoteId ?? '',
      remoteCategoryIds: Array.isArray(feed.remoteCategoryIds) ? feed.remoteCategoryIds : (current?.remoteCategoryIds || []),
      unreadCount: current?.unreadCount || 0,
      itemCount: current?.itemCount || 0,
      createdAt: current?.createdAt || feed.createdAt || nowIso(),
      lastFetchedAt: current?.lastFetchedAt || feed.lastFetchedAt || '',
      lastAttemptAt: feed.lastAttemptAt ?? current?.lastAttemptAt ?? ''
    };
    if (current) Object.assign(current, next);
    else data.feeds.push(next);
    if (!next.accountId && !next.remoteId) localIndex?.set(id, current || next);
    this.save();
    return current || next;
  }

  removeFeed(feedId) {
    this.assertEntryPersistenceWritable();
    const data = this.getData();
    data.feeds = data.feeds.filter((feed) => feed.id !== feedId);
    data.entries = data.entries.filter((entry) => entry.feedId !== feedId);
    this.canonicalEntryRevision += 1;
    this.entryPersistenceTarget()?.removeFeedEntries([feedId]);
    this.save();
  }

  removeFeeds(feedIds = []) {
    this.assertEntryPersistenceWritable();
    const data = this.getData();
    const ids = new Set((feedIds || []).filter(Boolean));
    if (!ids.size) return 0;
    const before = data.feeds.length;
    data.feeds = data.feeds.filter((feed) => !ids.has(feed.id));
    data.entries = data.entries.filter((entry) => !ids.has(entry.feedId));
    this.canonicalEntryRevision += 1;
    this.entryPersistenceTarget()?.removeFeedEntries([...ids]);
    this.save();
    return before - data.feeds.length;
  }

  categoryForFeedMove(feed, name) {
    const accountId = feed.accountId || '';
    const clean = String(name).trim();
    // The existing remote label belongs to the source category. Reusing it
    // as the destination's identity would rename every sibling subscription.
    return this.getData().categories.find((item) => (item.accountId || '') === accountId && item.name === clean)
      || this.upsertCategory(clean, { accountId, provider: feed.provider || '' });
  }

  retagFeedEntries(feedIds, type) {
    if (!feedIds.size) return 0;
    const entries = this.getData().entries;
    const changes = [];
    for (const entry of entries) {
      if (feedIds.has(entry.feedId) && entry.type !== type) changes.push(entry);
    }
    if (!changes.length) return 0;
    for (const entry of changes) entry.type = type;
    this.canonicalEntryRevision += 1;
    this.entryPersistenceTarget()?.upsertEntries(changes);
    return changes.length;
  }

  moveFeeds(feeds, { category, type }) {
    const destinations = new Map();
    const retag = new Set();
    if (type !== undefined) this.assertEntryPersistenceWritable();
    for (const feed of feeds) {
      if (category) {
        const key = feed.accountId || '';
        if (!destinations.has(key)) destinations.set(key, this.categoryForFeedMove(feed, category));
        feed.categoryId = destinations.get(key).id;
      }
      if (type !== undefined) {
        if (feed.type !== type) retag.add(feed.id);
        feed.type = type;
        feed.manualType = true;
      }
    }
    const updatedEntries = this.retagFeedEntries(retag, type);
    this.save();
    return { updatedFeeds: feeds.length, updatedEntries };
  }

  updateFeed(feedId, patch = {}) {
    const data = this.getData();
    const feed = data.feeds.find((item) => item.id === feedId);
    if (!feed) throw new Error('订阅源不存在');
    if (patch.type !== undefined && patch.type !== feed.type && patch.retagEntries !== false) {
      this.assertEntryPersistenceWritable();
    }
    if (patch.category || patch.categoryName) {
      feed.categoryId = this.categoryForFeedMove(feed, patch.category || patch.categoryName).id;
    }
    const changingType = patch.type !== undefined && patch.type !== feed.type;
    if (!feed.accountId && !feed.remoteId && patch.title !== undefined && patch.title !== feed.title) {
      feed.manualTitle = !!String(patch.title || '').trim();
    }
    for (const key of ['title', 'text', 'htmlUrl', 'iconUrl', 'iconSourceUrl', 'iconFetchedAt', 'iconLastAttemptAt', 'iconRetryAt', 'iconFailureCount', 'httpEtag', 'httpLastModified', 'nextRefreshAt', 'refreshRetryAt', 'serverRetryAt', 'refreshFailureCount', 'lastFetchedAt', 'lastAttemptAt', 'type', 'declaredType', 'status', 'error', 'manualType']) {
      if (patch[key] !== undefined) feed[key] = patch[key];
    }
    if (patch.type !== undefined && patch.manualType !== false) feed.manualType = true;
    if (changingType && patch.retagEntries !== false) {
      this.retagFeedEntries(new Set([feedId]), patch.type);
    }
    if (patch.tags !== undefined) {
      feed.tags = Array.isArray(patch.tags)
        ? patch.tags.map((item) => String(item).trim()).filter(Boolean)
        : String(patch.tags || '').split(',').map((item) => item.trim()).filter(Boolean);
    }
    this.save();
    return feed;
  }

  updateRemoteFeedProjection(feedId, patch = {}) {
    const data = this.getData();
    const feed = data.feeds.find((item) => item.id === feedId);
    if (!feed) throw new Error('订阅源不存在');
    const accountId = String(patch.accountId ?? feed.accountId ?? '').trim();
    const provider = String(patch.provider ?? feed.provider ?? '').trim().toLowerCase();
    const remoteId = String(patch.remoteId ?? feed.remoteId ?? '').trim();
    if (!accountId || !provider || !remoteId) {
      const error = new Error('Remote feed identity is incomplete');
      error.code = 'REMOTE_FEED_IDENTITY_INVALID';
      throw error;
    }
    const duplicate = data.feeds.find((item) => item.id !== feedId && item.accountId === accountId && item.remoteId === remoteId);
    if (duplicate) {
      const error = new Error('Remote feed identity already exists');
      error.code = 'REMOTE_FEED_IDENTITY_CONFLICT';
      throw error;
    }
    const remoteCategoryIds = patch.remoteCategoryIds === undefined
      ? (feed.remoteCategoryIds || [])
      : (Array.isArray(patch.remoteCategoryIds)
          ? patch.remoteCategoryIds.map((item) => String(item).trim()).filter(Boolean)
          : []);
    if (patch.category || patch.categoryName) {
      const category = this.upsertCategory(patch.category || patch.categoryName, {
        accountId,
        provider,
        remoteId: remoteCategoryIds[0] || ''
      });
      feed.categoryId = category.id;
    }
    Object.assign(feed, { accountId, provider, remoteId, remoteCategoryIds });
    for (const key of ['title', 'text', 'htmlUrl', 'iconUrl', 'iconSourceUrl', 'iconFetchedAt', 'iconLastAttemptAt', 'iconRetryAt', 'iconFailureCount', 'type', 'status', 'error', 'manualType']) {
      if (patch[key] !== undefined) feed[key] = patch[key];
    }
    if (patch.tags !== undefined) {
      feed.tags = Array.isArray(patch.tags)
        ? patch.tags.map((item) => String(item).trim()).filter(Boolean)
        : String(patch.tags || '').split(',').map((item) => item.trim()).filter(Boolean);
    }
    this.save();
    return feed;
  }

  updateCategory(categoryId, patch = {}) {
    const data = this.getData();
    const category = data.categories.find((item) => item.id === categoryId);
    if (!category) throw new Error('Category not found');
    if (patch.type !== undefined) this.assertEntryPersistenceWritable();
    const feeds = data.feeds.filter((feed) => feed.categoryId === categoryId);
    if (patch.name !== undefined) category.name = String(patch.name).trim();

    let updatedEntries = 0;
    if (patch.type !== undefined) {
      const feedIds = new Set(feeds.map((feed) => feed.id));
      feeds.forEach((feed) => {
        feed.type = patch.type;
        feed.manualType = true;
      });
      updatedEntries = this.retagFeedEntries(feedIds, patch.type);
    }
    this.save();
    return {
      category,
      feedCount: feeds.length,
      updatedFeeds: patch.type === undefined ? 0 : feeds.length,
      updatedEntries
    };
  }

  removeCategory(categoryId, options = {}) {
    const data = this.getData();
    const category = data.categories.find((item) => item.id === categoryId);
    if (!category) throw new Error('Category not found');
    if (options.feedAction === 'unsubscribe-all') this.assertEntryPersistenceWritable();
    const feeds = data.feeds.filter((feed) => feed.categoryId === categoryId);
    const feedIds = new Set(feeds.map((feed) => feed.id));
    const removedEntries = data.entries.filter((entry) => feedIds.has(entry.feedId)).length;
    let movedFeeds = 0;
    let removedFeeds = 0;

    if (options.feedAction === 'move-to-default') {
      const target = this.upsertCategory(options.defaultCategoryName || '默认分类', categoryScope(category));
      feeds.forEach((feed) => {
        feed.categoryId = target.id;
      });
      movedFeeds = feeds.length;
    } else if (options.feedAction === 'unsubscribe-all') {
      data.feeds = data.feeds.filter((feed) => !feedIds.has(feed.id));
      data.entries = data.entries.filter((entry) => !feedIds.has(entry.feedId));
      this.canonicalEntryRevision += 1;
      this.entryPersistenceTarget()?.removeFeedEntries([...feedIds]);
      removedFeeds = feeds.length;
    } else {
      throw new Error('Unsupported category removal action');
    }

    data.categories = data.categories
      .filter((item) => item.id !== categoryId)
      .map((item, order) => ({ ...item, order }));
    this.save();
    return {
      category,
      movedFeeds,
      removedFeeds,
      removedEntries: removedFeeds ? removedEntries : 0
    };
  }

  updateFeedUrl(feedId, xmlUrl) {
    const data = this.getData();
    const feed = data.feeds.find((item) => item.id === feedId);
    if (!feed) throw new Error('订阅源不存在');
    const previous = feed.xmlUrl;
    try {
      feed.xmlUrl = xmlUrl;
      this.save();
      return feed;
    } catch (error) {
      feed.xmlUrl = previous;
      throw error;
    }
  }

  upsertEntries(feedId, entries, options = {}) {
    this.assertEntryPersistenceWritable();
    const data = this.getData();
    this.assertMigratedFeedWritable(feedId);
    const feed = data.feeds.find((f) => f.id === feedId);
    const existing = options.existingById instanceof Map
      ? options.existingById
      : new Map(data.entries.filter((entry) => entry.feedId === feedId).map((entry) => [entry.id, entry]));
    const indexes = entryIndexes(existing.values());
    const result = mergeEntriesIntoFeed(data, feedId, entries, {
      indexes,
      feed,
      initialReadCutoff: options.initialReadCutoff
    });
    const { inserted, autoRead, changedEntries } = result;
    if (changedEntries.length) this.canonicalEntryRevision += 1;
    if (feed) {
      if (!feed.manualType) {
        const inferredType = inferFeedViewFromMetadata(feed, categoryNameFor(data, feed))
          || inferDominantMediaView(indexes.byId.values())
          || 'articles';
        feed.type = inferredType;
      }
      feed.itemCount = indexes.itemCount;
      feed.unreadCount = indexes.unreadCount;
      feed.lastFetchedAt = nowIso();
      feed.lastAttemptAt = feed.lastFetchedAt;
      feed.status = 'ok';
      feed.error = '';
      feed.errorCode = '';
      feed.errorAt = '';
      feed.errorDiagnostic = null;
      feed.refreshFailureCount = 0;
      feed.refreshRetryAt = '';
      feed.serverRetryAt = '';
    }
    const persistence = this.entryPersistenceTarget();
    if (options.persistenceEntryIds instanceof Set) {
      for (const entry of changedEntries) options.persistenceEntryIds.add(entry.id);
    } else if (options.preparedPersistence && typeof persistence?.upsertPreparedEntries === 'function') {
      persistence.upsertPreparedEntries(changedEntries);
    } else {
      persistence?.upsertEntries(changedEntries);
    }
    if (!(options.persistenceEntryIds instanceof Set)) {
      // A batch of entirely new local entries has no published references.
      // Once the writer has its snapshot, keep only the compact metadata in
      // the appended slots. Existing entries must retain their identity.
      if (inserted === changedEntries.length && this.entryPersistence?.worker?.queryEntryPayload) {
        const start = data.entries.length - inserted;
        for (let i = 0; i < inserted; i++) data.entries[start + i] = projectEntry(changedEntries[i]);
      } else {
        this.compactPersistedEntries(changedEntries);
      }
    }
    this.scheduleCacheEnforcement();
    this.save();
    return { inserted, autoRead };
  }

  persistEntriesById(entryIds) {
    this.assertEntryPersistenceWritable();
    const ids = entryIds instanceof Set ? entryIds : new Set(entryIds || []);
    if (!ids.size) return 0;
    const entries = this.data.entries.filter((entry) => ids.has(entry.id));
    const persistence = this.entryPersistenceTarget();
    if (typeof persistence?.upsertPreparedEntries === 'function') persistence.upsertPreparedEntries(entries);
    else persistence?.upsertEntries(entries);
    this.compactPersistedEntries(entries);
    return entries.length;
  }

  async persistEntriesByIdAsync(entryIds, options = {}) {
    if (this.entryPersistence?.failure) await this.flushEntryPersistence();
    this.assertEntryPersistenceWritable();
    const ids = entryIds instanceof Set ? entryIds : new Set(entryIds || []);
    if (!ids.size) return 0;
    const chunkSize = Math.max(1, Number(options.chunkSize) || 256);
    const maxAttempts = Math.max(1, Number(options.maxAttempts) || 3);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this.entryPersistence?.failure) await this.flushEntryPersistence();
      const revision = this.canonicalEntryRevision;
      const entriesSource = this.data.entries;
      const entries = [];
      for (let offset = 0; offset < entriesSource.length; offset += chunkSize) {
        const end = Math.min(entriesSource.length, offset + chunkSize);
        for (let index = offset; index < end; index += 1) {
          const entry = entriesSource[index];
          if (ids.has(entry.id)) entries.push(entry);
        }
        if (end < entriesSource.length) await new Promise((resolve) => setImmediate(resolve));
      }
      const isCurrent = () => (
        this.data.entries === entriesSource && this.canonicalEntryRevision === revision
      );
      if (!isCurrent()) continue;
      const persistence = this.entryPersistenceTarget();
      if (typeof persistence?.upsertPreparedEntriesAsync === 'function') {
        try {
          if (!await persistence.upsertPreparedEntriesAsync(entries, { chunkSize: 32, maxSliceMs: 6, isCurrent })) {
            continue;
          }
        } catch (error) {
          if (this.entryPersistence?.failure) {
            try { await this.flushEntryPersistence(); }
            catch (repairError) {
              if (repairError.recoveryError) error.recoveryError ||= repairError.recoveryError;
              else if (repairError !== error) error.recoveryError ||= repairError;
            }
          }
          throw error;
        }
      } else if (typeof persistence?.upsertPreparedEntries === 'function') {
        persistence.upsertPreparedEntries(entries);
      } else {
        persistence?.upsertEntries(entries);
      }
      this.compactPersistedEntries(entries);
      return entries.length;
    }
    const error = new Error('Entry snapshot changed while preparing refresh persistence');
    error.code = 'ENTRY_SNAPSHOT_STALE';
    throw error;
  }

  upsertEntriesBatch(entryGroups, options = {}) {
    this.assertEntryPersistenceWritable();
    const data = this.getData();
    const groups = entryGroups instanceof Map ? entryGroups : new Map();
    for (const feedId of groups.keys()) this.assertMigratedFeedWritable(feedId);
    const affectedFeedIds = new Set(groups.keys());
    const accountId = String(options.accountId || '');
    const stateByRemoteId = options.stateByRemoteId instanceof Map ? options.stateByRemoteId : new Map();
    const feedById = new Map();
    const accountFeedIds = accountId ? new Set() : null;
    for (const feed of data.feeds) {
      if (affectedFeedIds.has(feed.id)) feedById.set(feed.id, feed);
      if (feed.accountId === accountId) accountFeedIds?.add(feed.id);
    }
    const allRemoteEntriesNew = [...groups.values()]
      .every((entries) => entries.every((entry) => entry.accountId && entry.remoteId));
    let accountHasNoEntries = true;
    if (accountId) {
      for (const entry of data.entries) {
        if (entry.accountId === accountId || accountFeedIds.has(entry.feedId)) {
          accountHasNoEntries = false;
          break;
        }
      }
    } else {
      accountHasNoEntries = data.entries.length === 0;
    }
    if (accountHasNoEntries && allRemoteEntriesNew) {
      let inserted = 0;
      const insertedEntries = [];
      for (const [feedId, entries] of groups) {
        const feed = feedById.get(feedId);
        const feedType = feed?.type || 'articles';
        const inferredFeedType = feed && !feed.manualType
          ? inferFeedViewFromMetadata(
              feed, data.categories.find((category) => category.id === feed.categoryId)?.name || ''
            )
          : '';
        const feedOwnsEntryType = feed?.manualType || (!!inferredFeedType && feedType !== 'articles');
        let unreadCount = 0;
        for (const entry of entries) {
          const state = stateByRemoteId.get(entry.remoteId);
          entry.feedId = feedId;
          entry.type = feedOwnsEntryType ? feedType : (entry.type || 'articles');
          entry.read = state && Object.hasOwn(state, 'read') ? !!state.read : false;
          entry.starred = state && Object.hasOwn(state, 'starred') ? !!state.starred : false;
          entry.publishedAtInferred = !!entry.publishedAtInferred;
          entry.updatedAtInferred = !!entry.updatedAtInferred;
          entry.aiSummary ||= '';
          entry.translations ||= {};
          entry.imageUrl ||= '';
          if (!feedOwnsEntryType) clearInvalidVideoTarget(entry);
          if (!entry.read) unreadCount += 1;
        }
        data.entries.push(...entries);
        insertedEntries.push(...entries);
        inserted += entries.length;
        if (feed) {
          feed.itemCount = entries.length;
          feed.unreadCount = unreadCount;
          feed.lastFetchedAt = nowIso();
          feed.lastAttemptAt = feed.lastFetchedAt;
          feed.status = 'ok';
          feed.error = '';
          feed.errorCode = '';
          feed.errorAt = '';
          feed.errorDiagnostic = null;
          feed.refreshFailureCount = 0;
          feed.refreshRetryAt = '';
          feed.serverRetryAt = '';
        }
      }
      assignAutoFeedViews(data, affectedFeedIds, groups);
      this.canonicalEntryRevision += inserted ? 1 : 0;
      const persistence = this.entryPersistenceTarget();
      if (typeof persistence?.upsertPreparedEntries === 'function') persistence.upsertPreparedEntries(insertedEntries);
      else persistence?.upsertEntries(insertedEntries);
      this.compactPersistedEntries(insertedEntries);
      if (groups.size) this.scheduleCacheEnforcement();
      if (groups.size) this.save();
      return { inserted, autoRead: 0, updated: inserted };
    }
    if (accountId && stateByRemoteId.size) {
      for (const feedId of accountFeedIds) affectedFeedIds.add(feedId);
    }
    const existingByFeedId = new Map([...affectedFeedIds].map((feedId) => [feedId, new Map()]));
    const entryPositions = new Map();
    const changedById = new Map();
    const countsByFeedId = new Map([...affectedFeedIds].map((feedId) => [feedId, { itemCount: 0, unreadCount: 0 }]));
    let inserted = 0;
    let autoRead = 0;
    let contentChanged = false;
    let stateUpdates = 0;
    for (let index = 0; index < data.entries.length; index += 1) {
      let entry = data.entries[index];
      entryPositions.set(entry.id, index);
      existingByFeedId.get(entry.feedId)?.set(entry.id, entry);
      if (entry.accountId === accountId && entry.remoteId) {
        const state = stateByRemoteId.get(entry.remoteId);
        if (state) {
          let next = entry;
          if (Object.hasOwn(state, 'read') && entry.read !== !!state.read) {
            next = { ...next, read: !!state.read };
          }
          if (Object.hasOwn(state, 'starred') && entry.starred !== !!state.starred) {
            next = { ...next, starred: !!state.starred };
          }
          if (next !== entry) {
            data.entries[index] = next;
            existingByFeedId.get(entry.feedId)?.set(next.id, next);
            entry = next;
            stateUpdates += 1;
            changedById.set(entry.id, entry);
          }
        }
      }
      const counts = countsByFeedId.get(entry.feedId);
      if (counts) {
        counts.itemCount += 1;
        if (!entry.read) counts.unreadCount += 1;
      }
    }
    for (const [feedId, entries] of groups) {
      const feed = feedById.get(feedId);
      const result = mergeEntriesIntoFeed(data, feedId, entries, {
        indexes: remoteEntryIndexes([...existingByFeedId.get(feedId).values()]),
        feed,
        categoryName: data.categories.find((category) => category.id === feed?.categoryId)?.name || '',
        initialReadCutoff: options.initialReadCutoff,
        stateByRemoteId,
        remoteIdentityOnly: true,
        reuseNewEntries: true,
        copyOnWrite: true,
        entryPositions
      });
      inserted += result.inserted;
      autoRead += result.autoRead;
      contentChanged ||= result.contentChanged;
      for (const entry of result.changedEntries) changedById.set(entry.id, entry);
      const counts = countsByFeedId.get(feedId);
      for (const entry of result.insertedEntries) {
        counts.itemCount += 1;
        if (!entry.read) counts.unreadCount += 1;
      }
    }
    for (const [feedId, counts] of countsByFeedId) {
      const feed = feedById.get(feedId);
      if (feed) Object.assign(feed, counts);
    }
    assignAutoFeedViews(data, affectedFeedIds);

    if (contentChanged || stateUpdates) this.canonicalEntryRevision += 1;
    const changedEntries = [...changedById.values()];
    const persistence = this.entryPersistenceTarget();
    if (typeof persistence?.upsertPreparedEntries === 'function') persistence.upsertPreparedEntries(changedEntries);
    else persistence?.upsertEntries(changedEntries);
    this.compactPersistedEntries(changedEntries);
    if (groups.size) this.scheduleCacheEnforcement();
    if (groups.size || stateUpdates) this.save();
    return { inserted, autoRead, updated: changedEntries.length };
  }

  setFeedError(feedId, message, diagnostic = null) {
    const data = this.getData();
    const feed = data.feeds.find((f) => f.id === feedId);
    if (feed) {
      const hasUnread = (feed.unreadCount || 0) > 0 || data.entries.some((entry) => entry.feedId === feedId && !entry.read);
      feed.status = hasUnread ? 'stale' : 'error';
      feed.error = String(message || 'Feed refresh failed');
      feed.errorCode = String(diagnostic?.code || '');
      feed.errorAt = String(diagnostic?.at || nowIso());
      feed.errorDiagnostic = diagnostic ? structuredClone(diagnostic) : null;
      feed.lastAttemptAt = safeIsoTime(feed.errorAt) || nowIso();
      this.save();
    }
  }

  updateEntry(entryId, patch) {
    const data = this.getData();
    const index = data.entries.findIndex((item) => item.id === entryId);
    if (index < 0) return null;
    this.assertEntryPersistenceWritable();
    const previous = data.entries[index];
    const entry = { ...previous, ...patch };
    entryReplacements.set(previous, entry);
    data.entries[index] = entry;
    this.canonicalEntryRevision += 1;
    this.entryPersistenceTarget()?.upsertEntries([entry]);
    const returned = this.entryPersistence?.worker?.queryEntryPayload ? { ...entry } : entry;
    this.compactPersistedEntries([entry]);
    this.scheduleCacheEnforcement();
    const feed = data.feeds.find((f) => f.id === entry.feedId);
    if (feed) {
      const feedEntries = data.entries.filter((item) => item.feedId === feed.id);
      feed.unreadCount = feedEntries.filter((item) => !item.read).length;
    }
    this.save();
    return returned;
  }

  updateEntries(entryIds, patch = {}) {
    const ids = new Set((entryIds || []).filter(Boolean));
    const data = this.getData();
    if (ids.size) this.assertEntryPersistenceWritable();
    const changed = [];
    for (let index = 0; index < data.entries.length; index += 1) {
      const entry = data.entries[index];
      if (!ids.has(entry.id)) continue;
      const next = { ...entry, ...patch };
      entryReplacements.set(entry, next);
      data.entries[index] = next;
      changed.push(next);
    }
    if (changed.length) this.canonicalEntryRevision += 1;
    this.entryPersistenceTarget()?.upsertEntries(changed);
    this.compactPersistedEntries(changed);
    if (changed.length) this.save();
    return changed;
  }

  updateEntriesRead(entryIds, read = true) {
    const data = this.getData();
    const ids = new Set((Array.isArray(entryIds) ? entryIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean));
    if (!ids.size) return { updated: 0 };
    this.assertEntryPersistenceWritable();

    const nextRead = !!read;
    const affectedFeedIds = new Set();
    let updated = 0;
    const changedEntries = [];
    data.entries.forEach((entry, index) => {
      if (!ids.has(entry.id) || entry.read === nextRead) return;
      const next = { ...entry, read: nextRead };
      entryReplacements.set(entry, next);
      data.entries[index] = next;
      updated += 1;
      if (entry.feedId) affectedFeedIds.add(entry.feedId);
      changedEntries.push(next);
    });

    if (!updated) return { updated: 0 };

    const unreadByFeed = new Map([...affectedFeedIds].map((feedId) => [feedId, 0]));
    data.entries.forEach((entry) => {
      if (affectedFeedIds.has(entry.feedId) && !entry.read) {
        unreadByFeed.set(entry.feedId, (unreadByFeed.get(entry.feedId) || 0) + 1);
      }
    });
    data.feeds.forEach((feed) => {
      if (affectedFeedIds.has(feed.id)) feed.unreadCount = unreadByFeed.get(feed.id) || 0;
    });
    this.canonicalEntryRevision += 1;
    this.entryPersistenceTarget()?.upsertEntries(changedEntries);
    this.save();
    return { updated };
  }

  saveSmokeReport(report) {
    const data = this.getData();
    data.smokeReports.unshift({ ...report, createdAt: nowIso() });
    data.smokeReports = data.smokeReports.slice(0, 20);
    this.save();
  }

  saveBrief(brief, options = {}) {
    const data = this.getData();
    const settings = normalizeBriefSettings(data.settings?.brief || {});
    const sameDayMode = options.sameDayMode || settings.sameDayMode;
    const createdAt = brief.createdAt || nowIso();
    const dateKey = brief.dateKey || dateKeyFor(createdAt);
    const next = { ...brief, dateKey, createdAt };
    if (sameDayMode === 'replaceLatest') {
      data.briefs = (data.briefs || []).filter((item) => item.view !== next.view || item.dateKey !== next.dateKey);
    }
    data.briefs.unshift(next);
    if (next.generationTrigger === 'scheduled' && next.scheduledForDate && ['all', 'articles'].includes(next.view)) {
      data.scheduledRadar = normalizeScheduledRadarState(data.scheduledRadar);
      data.scheduledRadar.completed[scheduledRadarKey(next.scheduledForDate, next.view)] = {
        completedAt: next.createdAt,
        briefId: next.id
      };
      data.scheduledRadar = normalizeScheduledRadarState(data.scheduledRadar);
    }
    pruneBriefs(data);
    this.save();
    return data.briefs[0];
  }

  hasScheduledRadarSuccess(dateKey, view) {
    const state = normalizeScheduledRadarState(this.getData().scheduledRadar);
    return !!state.completed[scheduledRadarKey(dateKey, view)];
  }

  updateBriefRead(briefId, read = true) {
    const data = this.getData();
    const brief = (data.briefs || []).find((item) => item.id === briefId);
    if (!brief) return null;
    brief.read = !!read;
    this.save();
    return brief;
  }
}

module.exports = {
  JsonStore,
  stableId,
  nowIso,
  deepMerge,
  ensureSettingsShape,
  estimateCacheBytes,
  enforceCacheLimit,
  clearEntryCache,
  normalizeSyncAccount,
  normalizeSyncMutationQueue,
  MAX_SYNC_MUTATIONS
};
