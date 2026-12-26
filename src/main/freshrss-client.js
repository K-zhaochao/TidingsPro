const {
  explicitFeedRootPolicy,
  fetchWithPolicy,
  readTextBounded,
  discardResponseBody
} = require('./network-policy');

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_IMPORT_TIMEOUT_MS = 120000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const SMALL_RESPONSE_BYTES = 64 * 1024;
const MAX_PAGE_SIZE = 1000;
const MAX_PAGES = 100;
const MAX_ITEMS = 10000;
const MAX_STATE_ITEMS = 1000000;
const MAX_STATE_PAGES = 1000;
const MAX_MUTATION_ITEMS = 10000;
const MUTATION_BATCH_SIZE = 1000;
const MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_CATEGORY_LABELS = new Set([
  '默认分类',
  'default category',
  'defaultcategory'
]);

const STREAMS = Object.freeze({
  READING_LIST: 'user/-/state/com.google/reading-list',
  READ: 'user/-/state/com.google/read',
  STARRED: 'user/-/state/com.google/starred'
});

const ITEM_TAGS = Object.freeze({
  READ: 'user/-/state/com.google/read',
  STARRED: 'user/-/state/com.google/starred'
});

function freshRssError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  for (const [key, value] of Object.entries(details)) {
    if (value !== undefined && value !== '') error[key] = value;
  }
  return error;
}

function isLoopbackHostname(value) {
  const hostname = String(value || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '::1') return true;
  const parts = hostname.split('.').map(Number);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) && parts[0] === 127;
}

function normalizeFreshRssEndpoint(value) {
  let raw = String(value || '').trim();
  if (!raw) throw freshRssError('FRESHRSS_ENDPOINT_INVALID', 'FreshRSS endpoint is required');
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;

  let endpoint;
  try {
    endpoint = new URL(raw);
  } catch {
    throw freshRssError('FRESHRSS_ENDPOINT_INVALID', 'FreshRSS endpoint is invalid');
  }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw freshRssError('FRESHRSS_ENDPOINT_INVALID', 'FreshRSS endpoint is invalid');
  }
  if (endpoint.protocol === 'http:' && !isLoopbackHostname(endpoint.hostname)) {
    throw freshRssError('FRESHRSS_ENDPOINT_INSECURE', 'FreshRSS requires HTTPS except on this device');
  }

  endpoint.search = '';
  endpoint.hash = '';
  endpoint.pathname = endpoint.pathname.replace(/\/{2,}/g, '/');
  const apiPath = endpoint.pathname.match(/^(.*\/api\/greader\.php)(?:\/.*)?$/i)?.[1];
  if (apiPath) {
    endpoint.pathname = apiPath;
  } else {
    const basePath = endpoint.pathname.replace(/\/+$/, '');
    endpoint.pathname = /\/api$/i.test(basePath)
      ? `${basePath}/greader.php`
      : `${basePath}/api/greader.php`;
  }
  return endpoint.toString().replace(/\/$/, '');
}

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(Math.trunc(parsed), max));
}

function addQueryValues(params, name, value) {
  const values = Array.isArray(value) ? value : [value];
  for (const item of values) {
    if (item !== undefined && item !== null && String(item) !== '') params.append(name, String(item));
  }
}

function normalizedStringList(values, code = 'FRESHRSS_INPUT_INVALID') {
  const source = Array.isArray(values) ? values : [values];
  const result = [...new Set(source.map((value) => String(value || '').trim()).filter(Boolean))];
  if (!result.length) throw freshRssError(code, 'FreshRSS request requires at least one item');
  return result;
}

function normalizeFeedId(value, requireUrl = false) {
  const raw = String(value || '').trim();
  if (!raw || /[\r\n]/.test(raw)) throw freshRssError('FRESHRSS_SUBSCRIPTION_INVALID', 'FreshRSS subscription is invalid');
  const candidate = raw.startsWith('feed/') ? raw.slice(5) : raw;
  if (requireUrl || /^https?:\/\//i.test(candidate)) {
    let url;
    try { url = new URL(candidate); } catch {}
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw freshRssError('FRESHRSS_SUBSCRIPTION_INVALID', 'FreshRSS subscription URL is invalid');
    }
  }
  return `feed/${candidate}`;
}

function normalizeLabel(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^user\/[^/]+\/label\//.test(raw)) return raw;
  return `user/-/label/${raw}`;
}

function normalizeLabels(values) {
  return [...new Set((Array.isArray(values) ? values : [values]).map(normalizeLabel).filter(Boolean))];
}

function normalizeSubscriptionLabel(value, isDefaultCategory = false) {
  if (isDefaultCategory) return '';
  const raw = String(value || '').trim();
  const name = raw.replace(/^user\/[^/]+\/label\//, '').trim().toLowerCase();
  return DEFAULT_CATEGORY_LABELS.has(name) ? '' : normalizeLabel(raw);
}

function normalizedCategories(value) {
  return (Array.isArray(value) ? value : [])
    .map((category) => typeof category === 'object' ? String(category?.id || category?.label || '') : String(category || ''))
    .filter(Boolean);
}

function normalizedItem(item = {}) {
  const categories = normalizedCategories(item.categories);
  const contentHtml = String(item.content?.content || item.contentHtml || '');
  const summaryHtml = String(item.summary?.content || item.summaryHtml || item.description || '');
  return {
    remoteId: String(item.id ?? item.remoteId ?? ''),
    subscriptionId: String(item.origin?.streamId || item.subscriptionId || item.feedId || ''),
    title: String(item.title || ''),
    url: String(item.canonical?.[0]?.href || item.alternate?.find?.((link) => link?.href)?.href || item.url || ''),
    author: String(item.author || ''),
    publishedAt: item.published ?? item.publishedAt ?? item.timestampUsec ?? '',
    updatedAt: item.updated ?? item.updatedAt ?? item.published ?? '',
    contentHtml,
    summaryHtml,
    read: categories.includes(ITEM_TAGS.READ),
    starred: categories.includes(ITEM_TAGS.STARRED),
    categories,
    enclosures: (Array.isArray(item.enclosure) ? item.enclosure : (Array.isArray(item.enclosures) ? item.enclosures : []))
      .map((enclosure) => ({
        url: String(enclosure?.href || enclosure?.url || ''),
        type: String(enclosure?.type || ''),
        length: Number(enclosure?.length) || 0
      }))
      .filter((enclosure) => enclosure.url),
    origin: item.origin && typeof item.origin === 'object' ? { ...item.origin } : undefined
  };
}

function normalizedKnownItems(value) {
  const entries = value instanceof Map
    ? [...value.entries()]
    : (Array.isArray(value)
      ? value.map((item) => [item?.remoteId || item?.id, item])
      : Object.entries(value && typeof value === 'object' ? value : {}));
  const result = new Map();
  for (const [key, item] of entries) {
    const remoteId = String(item?.remoteId || item?.id || key || '').trim();
    if (!remoteId) continue;
    result.set(remoteId, {
      read: typeof item?.read === 'boolean' ? item.read : undefined,
      starred: typeof item?.starred === 'boolean' ? item.starred : undefined
    });
  }
  return result;
}

class FreshRssClient {
  constructor(endpointOrOptions, maybeOptions = {}) {
    const options = typeof endpointOrOptions === 'string'
      ? { ...maybeOptions, endpoint: endpointOrOptions }
      : { ...(endpointOrOptions || {}) };
    this.endpoint = normalizeFreshRssEndpoint(options.endpoint || options.serverUrl);
    this.username = String(options.username || '').trim();
    this.auth = '';
    this.sid = '';
    this.token = '';
    this.timeoutMs = boundedInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, 120000);
    this.importTimeoutMs = boundedInteger(options.importTimeoutMs, DEFAULT_IMPORT_TIMEOUT_MS, 1, 120000);
    this.maxResponseBytes = boundedInteger(
      options.maxResponseBytes,
      DEFAULT_MAX_RESPONSE_BYTES,
      1024,
      DEFAULT_MAX_RESPONSE_BYTES
    );
    this.clientName = String(options.clientName || 'Tidings').trim().slice(0, 128) || 'Tidings';
    this.fetchImpl = options.fetchImpl;
    this.lookup = options.lookup;
    this.systemProxyTransport = options.systemProxyTransport;
    this.fetchWithPolicy = options.fetchWithPolicy || fetchWithPolicy;
    this.credentialProvider = typeof options.credentialProvider === 'function' ? options.credentialProvider : null;
    this.onSession = typeof options.onSession === 'function' ? options.onSession : null;
    if (options.auth) this.setAuth(options.auth, this.username);
  }

  setAuth(auth, username = this.username) {
    const value = String(auth || '').trim();
    if (!value || value.length > 8192 || /[\r\n]/.test(value)) {
      throw freshRssError('FRESHRSS_AUTH_INVALID', 'FreshRSS session is invalid');
    }
    this.auth = value;
    this.username = String(username || '').trim();
    this.token = '';
    return this.sessionMetadata();
  }

  sessionMetadata() {
    return {
      endpoint: this.endpoint,
      username: this.username,
      auth: this.auth,
      sid: this.sid
    };
  }

  async login(username, password, options = {}) {
    const email = String(username || '').trim();
    const passwd = String(password || '');
    if (!email || !passwd || email.length > 320 || passwd.length > 8192) {
      throw freshRssError('FRESHRSS_CREDENTIALS_INVALID', 'FreshRSS username and API password are required');
    }
    const text = await this._request('/accounts/ClientLogin', {
      ...options,
      auth: false,
      method: 'POST',
      form: { Email: email, Passwd: passwd },
      maxBytes: SMALL_RESPONSE_BYTES,
      authFailureCode: 'FRESHRSS_AUTH_FAILED'
    });
    const fields = {};
    for (const line of text.split(/\r?\n/)) {
      const separator = line.indexOf('=');
      if (separator > 0) fields[line.slice(0, separator)] = line.slice(separator + 1).trim();
    }
    if (!fields.Auth || fields.Auth.length > 8192 || /[\r\n]/.test(fields.Auth)) {
      throw freshRssError('FRESHRSS_AUTH_RESPONSE_INVALID', 'FreshRSS login returned an invalid session');
    }
    this.username = email;
    this.auth = fields.Auth;
    this.sid = String(fields.SID || '');
    this.token = '';
    const session = this.sessionMetadata();
    await this.onSession?.(session);
    return session;
  }

  async getToken(options = {}) {
    if (this.token && !options.force) return this.token;
    const token = (await this._request('/reader/api/0/token', {
      ...options,
      maxBytes: SMALL_RESPONSE_BYTES
    })).trim();
    if (!token || token.length > 8192 || /\s/.test(token)) {
      throw freshRssError('FRESHRSS_TOKEN_INVALID', 'FreshRSS returned an invalid write token');
    }
    this.token = token;
    return token;
  }

  async listSubscriptions(options = {}) {
    const payload = await this._requestJson('/reader/api/0/subscription/list', {
      ...options,
      query: { output: 'json' }
    });
    if (!Array.isArray(payload?.subscriptions)) this._invalidResponse();
    return payload.subscriptions;
  }

  async importSubscriptions(opml, options = {}) {
    const xml = String(opml || '');
    if (!xml.trim()) {
      throw freshRssError('FRESHRSS_SUBSCRIPTION_INVALID', 'FreshRSS OPML import is empty');
    }
    return this._withSession(() => this._requestOk('/reader/api/0/subscription/import', {
      ...options,
      timeoutMs: options.timeoutMs === undefined ? this.importTimeoutMs : options.timeoutMs,
      method: 'POST',
      body: xml,
      contentType: 'application/xml;charset=UTF-8'
    }), options);
  }

  async listTags(options = {}) {
    const payload = await this._requestJson('/reader/api/0/tag/list', {
      ...options,
      query: { output: 'json' }
    });
    if (!Array.isArray(payload?.tags)) this._invalidResponse();
    return payload.tags;
  }

  async getUnreadCounts(options = {}) {
    const payload = await this._requestJson('/reader/api/0/unread-count', {
      ...options,
      query: { output: 'json' }
    });
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.unreadcounts)) this._invalidResponse();
    return payload;
  }

  async getStreamPage(streamId = STREAMS.READING_LIST, options = {}) {
    const stream = String(streamId || STREAMS.READING_LIST).trim();
    if (!stream) throw freshRssError('FRESHRSS_STREAM_INVALID', 'FreshRSS stream is invalid');
    const query = this._streamQuery(stream, options);
    const payload = await this._requestJson('/reader/api/0/stream/contents', { ...options, query });
    if (!Array.isArray(payload?.items)) this._invalidResponse();
    return { ...payload, continuation: String(payload.continuation || '') };
  }

  async listStreamContents(streamId = STREAMS.READING_LIST, options = {}) {
    const maxItems = boundedInteger(options.maxItems, 1000, 1, MAX_ITEMS);
    const maxPages = boundedInteger(options.maxPages, 10, 1, MAX_PAGES);
    const pageSize = boundedInteger(options.pageSize, Math.min(MAX_PAGE_SIZE, maxItems), 1, MAX_PAGE_SIZE);
    const items = [];
    const seenContinuations = new Set();
    let continuation = String(options.continuation || '');
    let pages = 0;

    while (items.length < maxItems && pages < maxPages) {
      const requestLimit = Math.min(pageSize, maxItems - items.length);
      const page = await this.getStreamPage(streamId, {
        ...options,
        continuation,
        limit: requestLimit
      });
      pages += 1;
      items.push(...page.items.slice(0, requestLimit));
      const next = String(page.continuation || '');
      if (!next) {
        continuation = '';
        break;
      }
      if (seenContinuations.has(next) || next === continuation) {
        throw freshRssError('FRESHRSS_CONTINUATION_INVALID', 'FreshRSS returned a repeated continuation');
      }
      seenContinuations.add(next);
      continuation = next;
    }
    return { items, continuation, pages, hasMore: Boolean(continuation) };
  }

  async getItemIds(streamId = STREAMS.READING_LIST, options = {}) {
    const stream = String(streamId || STREAMS.READING_LIST).trim();
    if (!stream) throw freshRssError('FRESHRSS_STREAM_INVALID', 'FreshRSS stream is invalid');
    const payload = await this._requestJson('/reader/api/0/stream/items/ids', {
      ...options,
      query: this._streamQuery(stream, options)
    });
    if (!Array.isArray(payload?.itemRefs)) this._invalidResponse();
    return {
      ...payload,
      itemRefs: payload.itemRefs.map((item) => ({ ...item, id: String(item?.id ?? '') })),
      continuation: String(payload.continuation || '')
    };
  }

  async listItemIds(streamId = STREAMS.READING_LIST, options = {}) {
    const maxItems = boundedInteger(options.maxItems, MAX_STATE_ITEMS, 1, MAX_STATE_ITEMS);
    const maxPages = boundedInteger(options.maxPages, MAX_STATE_PAGES, 1, MAX_STATE_PAGES);
    const pageSize = boundedInteger(options.pageSize, MAX_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    const itemRefs = [];
    const seenIds = new Set();
    const seenContinuations = new Set();
    let continuation = String(options.continuation || '');
    let pages = 0;

    while (itemRefs.length < maxItems && pages < maxPages) {
      const requestLimit = Math.min(pageSize, maxItems - itemRefs.length);
      const page = await this.getItemIds(streamId, {
        ...options,
        continuation,
        limit: requestLimit
      });
      pages += 1;
      for (const item of page.itemRefs.slice(0, requestLimit)) {
        if (!item.id || seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        itemRefs.push(item);
      }
      const next = String(page.continuation || '');
      if (!next) {
        continuation = '';
        break;
      }
      if (seenContinuations.has(next) || next === continuation) {
        throw freshRssError('FRESHRSS_CONTINUATION_INVALID', 'FreshRSS returned a repeated continuation');
      }
      seenContinuations.add(next);
      continuation = next;
    }
    return {
      itemRefs,
      ids: itemRefs.map((item) => item.id),
      continuation,
      pages,
      hasMore: Boolean(continuation)
    };
  }

  async getItemContents(ids, options = {}) {
    const itemIds = normalizedStringList(ids);
    if (itemIds.length > MAX_PAGE_SIZE) {
      throw freshRssError('FRESHRSS_INPUT_TOO_LARGE', 'FreshRSS item request is too large');
    }
    const payload = await this._requestJson('/reader/api/0/stream/items/contents', {
      ...options,
      method: 'POST',
      form: { i: itemIds }
    });
    if (!Array.isArray(payload?.items)) this._invalidResponse();
    return payload;
  }

  async editItemTags(ids, changes = {}, options = {}) {
    const itemIds = normalizedStringList(ids);
    if (itemIds.length > MAX_MUTATION_ITEMS) {
      throw freshRssError('FRESHRSS_INPUT_TOO_LARGE', 'FreshRSS item mutation is too large');
    }
    const add = (Array.isArray(changes.add) ? changes.add : [changes.add])
      .map((value) => String(value || '').trim()).filter(Boolean);
    const remove = (Array.isArray(changes.remove) ? changes.remove : [changes.remove])
      .map((value) => String(value || '').trim()).filter(Boolean);
    if (!add.length && !remove.length) {
      throw freshRssError('FRESHRSS_MUTATION_INVALID', 'FreshRSS item mutation has no changes');
    }
    const token = await this.getToken(options);
    for (let index = 0; index < itemIds.length; index += MUTATION_BATCH_SIZE) {
      await this._requestOk('/reader/api/0/edit-tag', {
        ...options,
        method: 'POST',
        form: { i: itemIds.slice(index, index + MUTATION_BATCH_SIZE), a: add, r: remove, T: token }
      });
    }
    return true;
  }

  markRead(ids, options = {}) {
    return this.editItemTags(ids, { add: ITEM_TAGS.READ }, options);
  }

  markUnread(ids, options = {}) {
    return this.editItemTags(ids, { remove: ITEM_TAGS.READ }, options);
  }

  setStarred(ids, starred, options = {}) {
    return this.editItemTags(ids, starred ? { add: ITEM_TAGS.STARRED } : { remove: ITEM_TAGS.STARRED }, options);
  }

  subscribe(url, details = {}, options = {}) {
    return this.editSubscription(normalizeFeedId(url, true), {
      action: 'subscribe',
      title: details.title,
      addLabel: details.label || details.addLabel,
      isDefaultCategory: details.isDefaultCategory === true
    }, options);
  }

  updateSubscription(feedId, changes = {}, options = {}) {
    return this.editSubscription(feedId, { ...changes, action: 'edit' }, options);
  }

  unsubscribe(feedId, options = {}) {
    return this.editSubscription(feedId, { action: 'unsubscribe' }, options);
  }

  async editSubscription(feedId, changes = {}, options = {}) {
    const action = String(changes.action || 'edit');
    if (!['subscribe', 'edit', 'unsubscribe'].includes(action)) {
      throw freshRssError('FRESHRSS_MUTATION_INVALID', 'FreshRSS subscription action is invalid');
    }
    const token = await this.getToken(options);
    const form = { s: normalizeFeedId(feedId, action === 'subscribe'), ac: action, T: token };
    if (changes.title != null && String(changes.title).trim()) form.t = String(changes.title).trim();
    const addLabel = normalizeSubscriptionLabel(
      changes.addLabel || changes.label,
      changes.isDefaultCategory === true
    );
    const removeLabels = normalizeLabels(changes.removeLabels || changes.removeLabel)
      .filter((label) => !addLabel || label !== addLabel);
    if (addLabel) form.a = addLabel;
    if (removeLabels.length) form.r = removeLabels;
    await this._requestOk('/reader/api/0/subscription/edit', { ...options, method: 'POST', form });
    return true;
  }

  async testConnection(options = {}) {
    await this._ensureAuthenticated({ ...options, forceLogin: !this.auth });
    return this._withSession(async () => {
      const [subscriptions, categories] = await Promise.all([
        this.listSubscriptions(options),
        this.listTags(options)
      ]);
      return {
        ok: true,
        endpoint: this.endpoint,
        username: this.username,
        subscriptionCount: subscriptions.length,
        categoryCount: categories.filter((tag) => String(tag?.id || '').includes('/label/')).length,
        session: this.sessionMetadata()
      };
    }, options);
  }

  async pull({
    knownItems,
    maxItems = MAX_ITEMS,
    maxStateItems = MAX_STATE_ITEMS,
    maxPages = MAX_STATE_PAGES,
    signal
  } = {}) {
    return this._withSession(async () => {
      const stateOptions = {
        signal,
        maxItems: boundedInteger(maxStateItems, MAX_STATE_ITEMS, 1, MAX_STATE_ITEMS),
        maxPages: boundedInteger(maxPages, MAX_STATE_PAGES, 1, MAX_STATE_PAGES)
      };
      const [rawSubscriptions, rawTags, allState, unreadState, starredState] = await Promise.all([
        this.listSubscriptions({ signal }),
        this.listTags({ signal }),
        this.listItemIds(STREAMS.READING_LIST, stateOptions),
        this.listItemIds(STREAMS.READING_LIST, { ...stateOptions, exclude: ITEM_TAGS.READ }),
        this.listItemIds(STREAMS.STARRED, stateOptions)
      ]);
      if (allState.hasMore || unreadState.hasMore || starredState.hasMore) {
        throw freshRssError('FRESHRSS_STATE_TOO_LARGE', 'FreshRSS state exceeds the configured safety limit');
      }
      const allIds = allState.ids;
      const allSet = new Set(allIds);
      const unreadSet = new Set(unreadState.ids);
      const starredSet = new Set(starredState.ids);
      const known = normalizedKnownItems(knownItems);
      const unknownIds = allIds.filter((id) => !known.has(id));
      const contentLimit = boundedInteger(maxItems, MAX_ITEMS, 1, MAX_ITEMS);
      const requestedIds = unknownIds.slice(0, contentLimit);
      const rawItems = [];
      for (let index = 0; index < requestedIds.length; index += MAX_PAGE_SIZE) {
        const payload = await this.getItemContents(requestedIds.slice(index, index + MAX_PAGE_SIZE), { signal });
        rawItems.push(...payload.items);
      }
      const stateChanges = [];
      for (const [remoteId, item] of known.entries()) {
        const present = allSet.has(remoteId);
        if (!present) {
          stateChanges.push({ remoteId, present: false, read: item.read, starred: item.starred });
          continue;
        }
        const read = !unreadSet.has(remoteId);
        const starred = starredSet.has(remoteId);
        if (item.read !== read || item.starred !== starred) {
          stateChanges.push({ remoteId, present: true, read, starred });
        }
      }
      const categories = rawTags
        .filter((tag) => String(tag?.id || '').includes('/label/'))
        .map((tag) => ({
          remoteId: String(tag.id || ''),
          id: String(tag.id || ''),
          name: String(tag.label || tag.sortid || String(tag.id || '').split('/').pop() || ''),
          label: String(tag.label || tag.sortid || String(tag.id || '').split('/').pop() || '')
        }));
      const subscriptions = rawSubscriptions.map((subscription) => ({
        remoteId: String(subscription?.id || ''),
        id: String(subscription?.id || ''),
        url: String(subscription?.url || (String(subscription?.id || '').startsWith('feed/')
          ? String(subscription.id).slice(5)
          : '')),
        title: String(subscription?.title || ''),
        htmlUrl: String(subscription?.htmlUrl || ''),
        iconUrl: String(subscription?.iconUrl || ''),
        categoryIds: normalizedCategories(subscription?.categories)
      }));
      return {
        subscriptions,
        categories,
        items: rawItems.map(normalizedItem),
        continuation: '',
        hasMore: unknownIds.length > requestedIds.length,
        pendingContentCount: Math.max(0, unknownIds.length - requestedIds.length),
        stateSets: {
          all: allIds,
          unread: unreadState.ids,
          starred: starredState.ids,
          complete: true
        },
        stateChanges
      };
    }, { signal });
  }

  async applyEntryStateBatch(mutations, options = {}) {
    const type = mutations?.[0]?.type;
    const field = type === 'entry.read' ? 'read' : type === 'entry.star' ? 'starred' : '';
    const value = mutations?.[0]?.payload?.[field];
    if (!Array.isArray(mutations) || !field || typeof value !== 'boolean'
      || mutations.length > MUTATION_BATCH_SIZE
      || mutations.some((item) => item?.type !== type || item.payload?.[field] !== value
        || !String(item.payload.remoteId || '').trim())) {
      throw freshRssError('FRESHRSS_MUTATION_INVALID', 'FreshRSS entry state batch is invalid');
    }
    const ids = mutations.map((item) => item.payload.remoteId);
    return this._withSession(() => {
      if (field === 'starred') return this.setStarred(ids, value, options);
      return value ? this.markRead(ids, options) : this.markUnread(ids, options);
    }, options);
  }

  async applyMutation(mutation = {}, options = {}) {
    return this._withSession(async () => {
      const type = String(mutation.type || '');
      const needsIndex = type === 'subscription.add' || type === 'subscription.remove';
      const subscriptionIndex = needsIndex
        ? this._createSubscriptionIndex(await this.listSubscriptions(options))
        : null;
      return this._applyMutationWithIndex(mutation, subscriptionIndex, options);
    }, options);
  }

  async applyMutations(mutations, options = {}) {
    if (!Array.isArray(mutations) || !mutations.length) {
      throw freshRssError('FRESHRSS_MUTATION_INVALID', 'FreshRSS mutation batch is empty');
    }
    if (mutations.length > MAX_MUTATION_ITEMS) {
      throw freshRssError('FRESHRSS_INPUT_TOO_LARGE', 'FreshRSS mutation batch is too large');
    }
    const continueOnError = options.continueOnError !== false;
    const batchSize = boundedInteger(options.batchSize, MUTATION_BATCH_SIZE, 1, MUTATION_BATCH_SIZE);
    return this._withSession(async () => {
      const needsIndex = mutations.some((mutation) => (
        mutation?.type === 'subscription.add' || mutation?.type === 'subscription.remove'
      ));
      const subscriptionIndex = needsIndex
        ? this._createSubscriptionIndex(await this.listSubscriptions(options))
        : null;
      const results = [];
      for (let index = 0; index < mutations.length; index += batchSize) {
        const batch = mutations.slice(index, index + batchSize);
        for (let offset = 0; offset < batch.length; offset += 1) {
          const mutation = batch[offset];
          try {
            results.push(await this._applyMutationWithIndex(mutation, subscriptionIndex, options));
          } catch (error) {
            if (error?.code === 'FRESHRSS_UNAUTHORIZED') throw error;
            const failure = {
              ok: false,
              index: index + offset,
              idempotencyKey: String(mutation?.idempotencyKey || ''),
              code: String(error?.code || 'FRESHRSS_MUTATION_FAILED')
            };
            results.push(failure);
            if (!continueOnError) {
              throw freshRssError('FRESHRSS_MUTATION_BATCH_FAILED', 'FreshRSS mutation batch failed', {
                failure,
                results
              });
            }
          }
        }
      }
      return {
        ok: results.every((result) => result.ok),
        succeeded: results.filter((result) => result.ok).length,
        failed: results.filter((result) => !result.ok).length,
        results
      };
    }, options);
  }

  _createSubscriptionIndex(subscriptions) {
    const byId = new Map();
    const byUrl = new Map();
    for (const subscription of Array.isArray(subscriptions) ? subscriptions : []) {
      const id = String(subscription?.id || '').trim();
      if (id) byId.set(id, subscription);
      const url = String(subscription?.url || (id.startsWith('feed/http') ? id.slice(5) : '')).trim();
      if (url) byUrl.set(normalizeFeedId(url, true), subscription);
    }
    return { byId, byUrl };
  }

  async _applyMutationWithIndex(mutation = {}, subscriptionIndex = null, options = {}) {
    const type = String(mutation.type || '');
    const payload = mutation.payload && typeof mutation.payload === 'object' ? mutation.payload : {};
    let alreadyApplied = false;
    switch (type) {
        case 'entry.read':
          if (!String(payload.remoteId || '').trim() || typeof payload.read !== 'boolean') {
            throw freshRssError('FRESHRSS_MUTATION_INVALID', 'FreshRSS entry mutation is invalid');
          }
          await (payload.read ? this.markRead(payload.remoteId, options) : this.markUnread(payload.remoteId, options));
          break;
        case 'entry.star':
          if (!String(payload.remoteId || '').trim() || typeof payload.starred !== 'boolean') {
            throw freshRssError('FRESHRSS_MUTATION_INVALID', 'FreshRSS entry mutation is invalid');
          }
          await this.setStarred(payload.remoteId, payload.starred, options);
          break;
        case 'subscription.add': {
          const expected = normalizeFeedId(payload.url, true);
          const index = subscriptionIndex || this._createSubscriptionIndex(await this.listSubscriptions(options));
          alreadyApplied = index.byUrl.has(expected);
          if (!alreadyApplied) {
            await this.subscribe(payload.url, {
              title: payload.title,
              label: payload.categoryId,
              isDefaultCategory: payload.isDefaultCategory === true
            }, options);
            const provisional = { id: expected, url: payload.url };
            index.byId.set(expected, provisional);
            index.byUrl.set(expected, provisional);
          }
          break;
        }
        case 'subscription.update':
          await this.updateSubscription(payload.remoteId, {
            title: payload.title,
            addLabel: payload.categoryId,
            removeLabels: payload.removeCategoryIds || payload.removeCategoryId,
            isDefaultCategory: payload.isDefaultCategory === true
          }, options);
          break;
        case 'subscription.remove': {
          const index = subscriptionIndex || this._createSubscriptionIndex(await this.listSubscriptions(options));
          const remoteId = String(payload.remoteId || '');
          const existing = index.byId.get(remoteId);
          alreadyApplied = !existing;
          if (!alreadyApplied) {
            await this.unsubscribe(payload.remoteId, options);
            index.byId.delete(remoteId);
            const existingUrl = String(existing?.url || '').trim();
            if (existingUrl) index.byUrl.delete(normalizeFeedId(existingUrl, true));
          }
          break;
        }
        default:
          throw freshRssError('FRESHRSS_MUTATION_INVALID', 'FreshRSS mutation type is invalid');
    }
    return { ok: true, idempotencyKey: String(mutation.idempotencyKey || ''), alreadyApplied };
  }

  async _ensureAuthenticated(options = {}) {
    if (this.auth && !options.forceLogin) return this.sessionMetadata();
    if (!this.credentialProvider) {
      if (this.auth) return this.sessionMetadata();
      throw freshRssError('FRESHRSS_AUTH_REQUIRED', 'FreshRSS login is required');
    }
    const credentials = await this.credentialProvider();
    if (credentials?.auth && (!options.forceLogin || !credentials?.password)) {
      return this.setAuth(credentials.auth, credentials.username || this.username);
    }
    return this.login(credentials?.username || this.username, credentials?.password, options);
  }

  async _withSession(operation, options = {}) {
    await this._ensureAuthenticated(options);
    try {
      return await operation();
    } catch (error) {
      if (error?.code !== 'FRESHRSS_UNAUTHORIZED' || !this.credentialProvider) throw error;
      this.auth = '';
      this.token = '';
      await this._ensureAuthenticated({ ...options, forceLogin: true });
      return operation();
    }
  }

  _sinceSeconds(value) {
    if (!value) return undefined;
    const time = new Date(value).getTime();
    return Number.isFinite(time) && time > 0 ? Math.floor(time / 1000) : undefined;
  }

  _streamQuery(streamId, options) {
    const query = {
      output: 'json',
      s: streamId,
      n: boundedInteger(options.limit, 1000, 1, MAX_PAGE_SIZE),
      c: options.continuation,
      ot: options.olderThan,
      nt: options.newerThan,
      xt: options.exclude,
      it: options.include,
      r: ['d', 'n', 'o'].includes(options.order) ? options.order : undefined
    };
    return query;
  }

  async _requestOk(path, options) {
    const text = (await this._request(path, { ...options, maxBytes: SMALL_RESPONSE_BYTES })).trim();
    if (text !== 'OK') throw freshRssError('FRESHRSS_MUTATION_REJECTED', 'FreshRSS rejected the requested change');
    return true;
  }

  async _requestJson(path, options = {}) {
    const text = await this._request(path, options);
    try {
      const payload = JSON.parse(text);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) this._invalidResponse();
      return payload;
    } catch (error) {
      if (error?.code === 'FRESHRSS_RESPONSE_INVALID') throw error;
      this._invalidResponse();
    }
  }

  _invalidResponse() {
    throw freshRssError('FRESHRSS_RESPONSE_INVALID', 'FreshRSS returned an invalid response');
  }

  async _request(path, options = {}) {
    if (options.auth !== false && !this.auth) {
      throw freshRssError('FRESHRSS_AUTH_REQUIRED', 'FreshRSS login is required');
    }
    const target = new URL(`${this.endpoint}${path}`);
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(options.query || {})) addQueryValues(query, name, value);
    if (![...query.keys()].includes('client')) query.set('client', this.clientName);
    target.search = query.toString();

    const method = String(options.method || 'GET').toUpperCase();
    if (options.body !== undefined && options.form !== undefined) {
      throw freshRssError('FRESHRSS_INPUT_INVALID', 'FreshRSS request body is invalid');
    }
    const form = new URLSearchParams();
    for (const [name, value] of Object.entries(options.form || {})) addQueryValues(form, name, value);
    const hasRawBody = options.body !== undefined;
    if (method === 'POST' && !hasRawBody && !form.has('client')) form.set('client', this.clientName);
    const body = method === 'POST'
      ? (hasRawBody ? String(options.body) : form.toString())
      : undefined;
    if (body && Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
      throw freshRssError('FRESHRSS_INPUT_TOO_LARGE', 'FreshRSS request is too large');
    }
    const headers = {
      accept: 'application/json, text/plain;q=0.9',
      'user-agent': 'Tidings FreshRSS Sync',
      ...(method === 'POST' ? {
        'content-type': hasRawBody
          ? String(options.contentType || 'application/octet-stream')
          : 'application/x-www-form-urlencoded;charset=UTF-8'
      } : {})
    };
    if (options.auth !== false) headers.authorization = `GoogleLogin auth=${this.auth}`;

    const timeoutMs = boundedInteger(options.timeoutMs, this.timeoutMs, 1, 120000);
    const controller = new AbortController();
    const externalSignal = options.signal;
    let timedOut = false;
    const abortFromExternal = () => controller.abort();
    if (externalSignal?.aborted) controller.abort();
    else externalSignal?.addEventListener?.('abort', abortFromExternal, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await this.fetchWithPolicy(target.toString(), {
        method,
        body,
        headers,
        signal: controller.signal,
        policy: explicitFeedRootPolicy(this.endpoint),
        allowCrossOriginRedirects: false,
        fetchImpl: this.fetchImpl,
        lookup: this.lookup,
        systemProxyTransport: this.systemProxyTransport
      });
      if (!response.ok) {
        const status = Number(response.status) || 0;
        const retryAfter = String(response.headers?.get?.('retry-after') || '').trim();
        discardResponseBody(response);
        if ([401, 403].includes(status)) {
          this.token = '';
          throw freshRssError(options.authFailureCode || 'FRESHRSS_UNAUTHORIZED', 'FreshRSS authentication failed', { status });
        }
        if (status === 429) {
          const retryAt = Date.parse(retryAfter);
          const retryAfterMs = /^\d+(?:\.\d+)?$/.test(retryAfter)
            ? Math.max(0, Number(retryAfter) * 1000)
            : (Number.isFinite(retryAt) ? Math.max(0, retryAt - Date.now()) : undefined);
          throw freshRssError('FRESHRSS_RATE_LIMITED', 'FreshRSS rate limit exceeded', { status, retryAfterMs });
        }
        if (status >= 500) throw freshRssError('FRESHRSS_SERVER_ERROR', 'FreshRSS server request failed', { status });
        throw freshRssError('FRESHRSS_HTTP_ERROR', 'FreshRSS request failed', { status });
      }
      return await readTextBounded(response, options.maxBytes || this.maxResponseBytes);
    } catch (error) {
      if (error?.code?.startsWith?.('FRESHRSS_')) throw error;
      if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        throw freshRssError(timedOut ? 'FRESHRSS_TIMEOUT' : 'FRESHRSS_ABORTED', timedOut
          ? 'FreshRSS request timed out'
          : 'FreshRSS request was cancelled');
      }
      if (error?.code === 'NETWORK_RESPONSE_TOO_LARGE') {
        throw freshRssError('FRESHRSS_RESPONSE_TOO_LARGE', 'FreshRSS response is too large');
      }
      throw freshRssError('FRESHRSS_NETWORK_ERROR', 'FreshRSS network request failed', { causeCode: error?.code });
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener?.('abort', abortFromExternal);
    }
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_IMPORT_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_PAGE_SIZE,
  MAX_PAGES,
  MAX_ITEMS,
  STREAMS,
  ITEM_TAGS,
  FreshRssClient,
  FreshRSSClient: FreshRssClient,
  normalizeFreshRssEndpoint
};
