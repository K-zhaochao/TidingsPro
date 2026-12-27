const crypto = require('crypto');

const CONFIG_PACKAGE_SCHEMA = 'info.tidings.config';
const CONFIG_PACKAGE_VERSION = 1;

const SECRET_KEY_PATTERN = /(^|[-_.])(?:api[-_]?key|key|authorization|auth|auth[-_]?token|access[-_]?token|refresh[-_]?token|token|client[-_]?secret|secret|password|bearer|cookie|session|jwt|credentials?|private[-_]?key|access[-_]?key|signature)([-_.]|$)/i;
const NON_SECRET_KEY_PATTERN = /^(?:max[-_]?tokens?|token[-_]?(?:limit|count|used|budget)|top[-_]?p|reasoning)$/i;
const URL_SECRET_KEY_PATTERN = /^(?:key|code|sig|api[-_]?key|access[-_]?token|refresh[-_]?token|auth(?:entication)?|auth[-_]?key|password|passwd|secret|session|credential|signature)$/i;
const MASKED_SECRET_PATTERN = /^[^*•]{0,8}[*•]{2,}[^*•]{0,8}$/;

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function nowIso() {
  return new Date().toISOString();
}

function stableId(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 16);
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, override) {
  if (!isPlainObject(override)) return cloneJson(base || {});
  const out = isPlainObject(base) ? cloneJson(base) : {};
  for (const [key, value] of Object.entries(override)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value);
    else out[key] = cloneJson(value);
  }
  return out;
}

function isSecretKey(key = '') {
  const source = String(key).trim();
  const normalized = source
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  if (NON_SECRET_KEY_PATTERN.test(source) || NON_SECRET_KEY_PATTERN.test(normalized)) return false;
  return SECRET_KEY_PATTERN.test(source) || SECRET_KEY_PATTERN.test(normalized);
}

function isMaskedSecret(value = '') {
  return typeof value === 'string' && MASKED_SECRET_PATTERN.test(value);
}

function isUrlSecretKey(key = '') {
  return isSecretKey(key) || URL_SECRET_KEY_PATTERN.test(String(key));
}

function hasUrlSecretParameters(value = '') {
  try {
    const parsed = new URL(String(value || '').trim());
    return [...parsed.searchParams.keys()].some((key) => isUrlSecretKey(key));
  } catch {
    return false;
  }
}

function assertAiEndpointParametersSafe(ai = {}) {
  const endpoints = [];
  if (String(ai.endpoint || '').trim()) endpoints.push(ai.endpoint);
  for (const provider of Array.isArray(ai.providers) ? ai.providers : []) {
    if (String(provider?.endpoint || '').trim()) endpoints.push(provider.endpoint);
  }
  const hasCredentials = endpoints.some((endpoint) => {
    try {
      const parsed = new URL(String(endpoint || '').trim());
      return !!parsed.username || !!parsed.password || hasUrlSecretParameters(parsed.href);
    } catch {
      return false;
    }
  });
  if (!hasCredentials) return;
  const error = new Error('AI_ENDPOINT_CREDENTIALS_FORBIDDEN');
  error.code = 'AI_ENDPOINT_CREDENTIALS_FORBIDDEN';
  throw error;
}

function sanitizeUrl(value = '', options = {}) {
  const source = String(value || '').trim();
  if (!source || options.includeSecrets) return source;
  try {
    const parsed = new URL(source);
    parsed.username = '';
    parsed.password = '';
    [...parsed.searchParams.keys()].forEach((key) => {
      if (isUrlSecretKey(key)) parsed.searchParams.delete(key);
    });
    return parsed.toString();
  } catch {
    return '';
  }
}

function preserveLocalCredentialUrl(incoming = '', current = '') {
  const next = String(incoming || '');
  const local = String(current || '');
  if (!local || sanitizeUrl(local) !== next) return next;
  return local;
}

function sanitizeSecretObject(value, options = {}) {
  if (Array.isArray(value)) return value.map((item) => sanitizeSecretObject(item, options));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSecretKey(key)) {
      if (options.includeSecrets && item && !isMaskedSecret(item)) out[key] = item;
      continue;
    }
    out[key] = sanitizeSecretObject(item, options);
  }
  return out;
}

function sanitizeProvider(provider = {}, options = {}) {
  const out = {
    id: provider.id || '',
    name: provider.name || '',
    provider: provider.provider || 'openai-compatible',
    enabled: provider.enabled !== false,
    endpoint: sanitizeUrl(provider.endpoint || '', { includeSecrets: false }),
    model: provider.model || '',
    temperature: provider.temperature,
    providerOptions: isPlainObject(provider.providerOptions)
      ? sanitizeSecretObject(provider.providerOptions, options)
      : {}
  };
  if (options.includeSecrets && provider.apiKey && !isMaskedSecret(provider.apiKey)) out.apiKey = provider.apiKey;
  if (options.includeSecrets && isPlainObject(provider.headers)) {
    const headers = sanitizeSecretObject(provider.headers, options);
    if (Object.keys(headers).length) out.headers = headers;
  }
  return out;
}

function sanitizeAiSettings(ai = {}, options = {}) {
  const providers = Array.isArray(ai.providers) ? ai.providers.map((provider) => sanitizeProvider(provider, options)) : [];
  const activeProviderId = providers.some((provider) => provider.id === ai.activeProviderId)
    ? ai.activeProviderId
    : (providers[0]?.id || '');
  const activeProvider = providers.find((provider) => provider.id === activeProviderId);
  const sceneProviders = isPlainObject(ai.sceneProviders) ? cloneJson(ai.sceneProviders) : {};
  for (const scene of ['summary', 'translate', 'chat', 'brief']) {
    if (!providers.some((provider) => provider.id === sceneProviders[scene])) sceneProviders[scene] = activeProviderId;
  }
  const out = {
    provider: activeProvider?.provider || ai.provider || 'openai-compatible',
    endpoint: activeProvider?.endpoint || sanitizeUrl(ai.endpoint || '', { includeSecrets: false }),
    model: activeProvider?.model || ai.model || '',
    activeProviderId,
    providers,
    sceneProviders,
    summaryEnabled: ai.summaryEnabled !== false,
    translateEnabled: ai.translateEnabled !== false,
    briefEnabled: ai.briefEnabled !== false,
    translatePreference: ai.translatePreference || 'bilingual',
    outputLanguage: ai.outputLanguage || '简体中文',
    chatEnabled: ai.chatEnabled !== false,
    tokenLimit: Number(ai.tokenLimit) || 0,
    tokenUsed: Number(ai.tokenUsed) || 0
  };
  const activeApiKey = activeProvider?.apiKey || ai.apiKey;
  if (options.includeSecrets && activeApiKey && !isMaskedSecret(activeApiKey)) out.apiKey = activeApiKey;
  return out;
}

function sanitizeSyncSettings(sync = {}, options = {}) {
  return {
    accounts: (Array.isArray(sync.accounts) ? sync.accounts : []).map((account) => {
      const metadata = {
        id: account.id || '',
        provider: account.provider || '',
        displayName: account.displayName || '',
        serverUrl: sanitizeUrl(account.serverUrl || '', { includeSecrets: false }),
        username: account.username || '',
        enabled: account.enabled !== false
      };
      if (options.includeRuntimeState !== false) {
        metadata.status = account.status || 'idle';
        metadata.lastSyncAt = account.lastSyncAt || account.lastSyncedAt || '';
        metadata.lastErrorCode = account.lastErrorCode || '';
      }
      return metadata;
    })
  };
}

function sanitizeSettings(settings = {}, options = {}) {
  const out = {};
  for (const key of ['general', 'appearance', 'brief', 'data', 'toolbar', 'shortcuts']) {
    if (settings[key] !== undefined) out[key] = cloneJson(settings[key]);
  }
  if (settings.integrations) {
    out.integrations = cloneJson(settings.integrations);
    if (options.includeLocalPaths === false && out.integrations.obsidian) out.integrations.obsidian.path = '';
  }
  if (settings.ai) out.ai = sanitizeAiSettings(settings.ai, options);
  return out;
}

function feedCategoryName(data = {}, feed = {}) {
  return (data.categories || []).find((category) => category.id === feed.categoryId)?.name || '';
}

function isLocalCategory(category = {}) {
  return !String(category.accountId || '').trim()
    && !String(category.provider || '').trim()
    && !String(category.remoteId || '').trim();
}

function isLocalFeed(feed = {}) {
  return !String(feed.accountId || '').trim()
    && !String(feed.provider || '').trim()
    && !String(feed.remoteId || '').trim()
    && !(Array.isArray(feed.remoteCategoryIds) && feed.remoteCategoryIds.some((item) => String(item || '').trim()));
}

function localConfigData(data = {}) {
  const feeds = (Array.isArray(data.feeds) ? data.feeds : []).filter(feed => isLocalFeed(feed) && !feed.access);
  const localCategoryIds = new Set(feeds.map((feed) => String(feed.categoryId || '')).filter(Boolean));
  const remoteCategoryIds = new Set(
    (Array.isArray(data.feeds) ? data.feeds : [])
      .filter((feed) => !isLocalFeed(feed))
      .map((feed) => String(feed.categoryId || ''))
      .filter(Boolean)
  );
  const categories = (Array.isArray(data.categories) ? data.categories : []).filter((category) => {
    if (!isLocalCategory(category)) return false;
    const id = String(category.id || '');
    return !remoteCategoryIds.has(id) || localCategoryIds.has(id);
  });
  return { categories, feeds };
}

function sanitizeFeed(data = {}, feed = {}, options = {}) {
  return {
    id: feed.id || '',
    categoryId: feed.categoryId || '',
    categoryName: feed.categoryName || feedCategoryName(data, feed),
    title: feed.title || '',
    text: feed.text || '',
    xmlUrl: sanitizeUrl(feed.xmlUrl || '', options),
    htmlUrl: sanitizeUrl(feed.htmlUrl || '', options),
    type: feed.type || 'articles',
    manualType: !!feed.manualType,
    tags: Array.isArray(feed.tags) ? feed.tags.filter(Boolean) : []
  };
}

function buildConfigPackage(data = {}, options = {}) {
  const includeSecrets = !!options.includeSecrets;
  const local = localConfigData(data);
  return {
    schema: CONFIG_PACKAGE_SCHEMA,
    version: CONFIG_PACKAGE_VERSION,
    revision: Math.max(0, Number(options.revision) || 0),
    exportedAt: options.exportedAt || nowIso(),
    appVersion: data.settings?.about?.version || '',
    includeSecrets,
    includesLocalPaths: options.includeLocalPaths !== false,
    categories: local.categories.map((category, index) => ({
      id: category.id || '',
      name: category.name || '',
      order: Number.isFinite(Number(category.order)) ? Number(category.order) : index
    })),
    feeds: local.feeds.map((feed) => sanitizeFeed(local, feed, { includeSecrets })),
    settings: sanitizeSettings(data.settings || {}, {
      includeSecrets,
      includeLocalPaths: options.includeLocalPaths !== false
    })
  };
}

function validateConfigPackage(input = {}) {
  if (!input || typeof input !== 'object') throw new Error('Invalid Tidings config package');
  if (input.schema !== CONFIG_PACKAGE_SCHEMA) throw new Error('Unsupported Tidings config package');
  if (Number(input.version) !== CONFIG_PACKAGE_VERSION) throw new Error('Unsupported Tidings config package version');
  return input;
}

function mergeCategories(data, categories = []) {
  let imported = 0;
  for (const item of categories) {
    const name = String(item.name || '').trim();
    if (!name) continue;
    if (!isLocalCategory(item)) continue;
    const current = (data.categories || []).find((category) => (
      isLocalCategory(category) && (category.id === item.id || category.name === name)
    ));
    if (current) {
      current.name = name;
      if (item.order !== undefined) current.order = Number(item.order) || current.order || 0;
    } else {
      const requestedId = String(item.id || '');
      const id = requestedId && !(data.categories || []).some((category) => category.id === requestedId)
        ? requestedId
        : stableId(`cat:${name}`);
      data.categories.push({ id, name, order: Number(item.order) || data.categories.length });
      imported += 1;
    }
  }
  return imported;
}

function categoryIdFor(data, feed = {}) {
  if (feed.categoryId && (data.categories || []).some((category) => category.id === feed.categoryId && isLocalCategory(category))) {
    return feed.categoryId;
  }
  const categoryName = String(feed.categoryName || '').trim();
  if (!categoryName) return data.categories.find(isLocalCategory)?.id || '';
  let category = data.categories.find((item) => isLocalCategory(item) && item.name === categoryName);
  if (!category) {
    category = { id: feed.categoryId || stableId(`cat:${categoryName}`), name: categoryName, order: data.categories.length };
    data.categories.push(category);
  }
  return category.id;
}

function mergeFeeds(data, feeds = []) {
  let imported = 0;
  let updated = 0;
  for (const item of feeds) {
    if (!isLocalFeed(item)) continue;
    const xmlUrl = String(item.xmlUrl || '').trim();
    if (!xmlUrl) continue;
    const current = (data.feeds || []).find((feed) => (
      isLocalFeed(feed) && (feed.id === item.id || feed.xmlUrl === xmlUrl)
    ));
    if (current?.access) continue;
    const requestedId = String(item.id || '');
    const requestedIdBelongsToRemote = requestedId && (data.feeds || []).some((feed) => (
      feed.id === requestedId && !isLocalFeed(feed)
    ));
    const next = {
      id: current?.id || (!requestedIdBelongsToRemote && requestedId) || stableId(`feed:${xmlUrl}`),
      categoryId: categoryIdFor(data, item),
      title: item.title || item.text || xmlUrl,
      text: item.text || item.title || xmlUrl,
      xmlUrl: preserveLocalCredentialUrl(xmlUrl, current?.xmlUrl),
      htmlUrl: preserveLocalCredentialUrl(item.htmlUrl || '', current?.htmlUrl),
      type: item.type || current?.type || 'articles',
      manualType: item.manualType ?? current?.manualType ?? false,
      tags: Array.isArray(item.tags) ? item.tags.map((tag) => String(tag).trim()).filter(Boolean) : []
    };
    if (current) {
      Object.assign(current, next);
      updated += 1;
    } else {
      data.feeds.push({
        ...next,
        status: 'idle',
        error: '',
        unreadCount: 0,
        itemCount: 0,
        lastFetchedAt: ''
      });
      imported += 1;
    }
  }
  return { imported, updated };
}

function stripIncomingSecrets(settings = {}) {
  return sanitizeSettings(settings, { includeSecrets: false, includeLocalPaths: true });
}

function preserveLocalSecretObject(next, current) {
  if (!isPlainObject(next) || !isPlainObject(current)) return next;
  for (const [key, currentValue] of Object.entries(current)) {
    if (isSecretKey(key)) {
      if (next[key] === undefined || next[key] === '' || isMaskedSecret(next[key])) next[key] = currentValue;
    } else if (isPlainObject(next[key]) && isPlainObject(currentValue)) {
      preserveLocalSecretObject(next[key], currentValue);
    }
  }
  return next;
}

function preserveLocalAiSecrets(nextSettings = {}, currentSettings = {}) {
  const nextAi = nextSettings.ai;
  const currentAi = currentSettings.ai;
  if (!isPlainObject(nextAi) || !isPlainObject(currentAi)) return nextSettings;
  if ((nextAi.apiKey === undefined || nextAi.apiKey === '' || isMaskedSecret(nextAi.apiKey)) && currentAi.apiKey) {
    nextAi.apiKey = currentAi.apiKey;
  }
  if (Array.isArray(nextAi.providers) && Array.isArray(currentAi.providers)) {
    nextAi.providers = nextAi.providers.map((provider) => {
      const current = currentAi.providers.find((item) => item.id === provider.id);
      if (!current) return provider;
      const next = { ...provider };
      if ((next.apiKey === undefined || next.apiKey === '' || isMaskedSecret(next.apiKey)) && current.apiKey) {
        next.apiKey = current.apiKey;
      }
      if (isPlainObject(next.headers) && isPlainObject(current.headers)) {
        next.headers = preserveLocalSecretObject({ ...next.headers }, current.headers);
      } else if (!next.headers && current.headers) {
        next.headers = sanitizeSecretObject(current.headers, { includeSecrets: true });
      }
      if (isPlainObject(next.providerOptions) && isPlainObject(current.providerOptions)) {
        next.providerOptions = preserveLocalSecretObject({ ...next.providerOptions }, current.providerOptions);
      }
      return next;
    });
  }
  return nextSettings;
}

function syncSnapshot(input = {}) {
  const pkg = validateConfigPackage(input);
  assertAiEndpointParametersSafe(pkg.settings?.ai || {});
  const local = localConfigData(pkg);
  const categories = local.categories.map((category, index) => ({
    id: category.id || '',
    name: category.name || '',
    order: Number.isFinite(Number(category.order)) ? Number(category.order) : index
  }));
  const categoryData = { categories };
  return {
    schema: CONFIG_PACKAGE_SCHEMA,
    version: CONFIG_PACKAGE_VERSION,
    categories,
    feeds: local.feeds.map((feed) => sanitizeFeed(categoryData, feed, { includeSecrets: false })),
    settings: sanitizeSettings(pkg.settings || {}, { includeSecrets: false, includeLocalPaths: false })
  };
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isPlainObject(value)) return value;
  return Object.keys(value).sort().reduce((out, key) => {
    out[key] = canonicalize(value[key]);
    return out;
  }, {});
}

function configPackageDigest(input = {}) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(syncSnapshot(input)))).digest('hex');
}

function replaceConfigPackage(data = {}, input = {}, options = {}) {
  const pkg = syncSnapshot(input);
  const previousFeeds = Array.isArray(data.feeds) ? data.feeds : [];
  // Authorization is local to this reader. A sync snapshot omits these feeds
  // and cannot remove them, change their origin or discard their articles.
  const protectedFeeds = previousFeeds.filter(feed => isLocalFeed(feed) && feed.access);
  const protectedIds = new Set(protectedFeeds.map(feed => feed.id));
  const protectedUrls = new Set(protectedFeeds.map(feed => feed.xmlUrl));
  const previousLocalFeeds = previousFeeds.filter(feed => isLocalFeed(feed) && !feed.access);
  const previousRemoteFeeds = previousFeeds.filter((feed) => !isLocalFeed(feed));
  const previousRemoteCategoryIds = new Set(previousRemoteFeeds.map((feed) => String(feed.categoryId || '')).filter(Boolean));
  const previousRemoteCategories = (Array.isArray(data.categories) ? data.categories : []).filter((category) => (
    !isLocalCategory(category) || previousRemoteCategoryIds.has(String(category.id || ''))
  ));
  const staging = { categories: cloneJson(pkg.categories), feeds: [] };
  mergeFeeds(staging, pkg.feeds.filter(feed => !protectedIds.has(feed.id) && !protectedUrls.has(feed.xmlUrl)));
  const uniqueId = (kind, seed, reserved) => {
    let counter = 0;
    let id = '';
    do {
      id = crypto.createHash('sha1').update(`${kind}:${seed}:${counter}`).digest('hex').slice(0, 16);
      counter += 1;
    } while (reserved.has(id));
    return id;
  };
  const reservedCategoryIds = new Set(previousRemoteCategories.map((category) => String(category.id || '')).filter(Boolean));
  const categoryIdRemap = new Map();
  staging.categories = staging.categories.map((category) => {
    const originalId = String(category.id || '');
    const id = !originalId || reservedCategoryIds.has(originalId)
      ? uniqueId('config-category', `${originalId}:${category.name || ''}`, reservedCategoryIds)
      : originalId;
    reservedCategoryIds.add(id);
    if (originalId && id !== originalId) categoryIdRemap.set(originalId, id);
    return { ...category, id };
  });
  staging.feeds = staging.feeds.map((feed) => ({
    ...feed,
    categoryId: categoryIdRemap.get(String(feed.categoryId || '')) || feed.categoryId
  }));
  const nextFeedIds = new Set([...protectedIds, ...previousRemoteFeeds.map(feed => feed.id)]);
  const feedIdRemap = new Map();
  const protectedCategories = new Set(protectedFeeds.map(feed => feed.categoryId));
  const retained = (data.categories || []).filter(category => protectedCategories.has(category.id)
    && !reservedCategoryIds.has(category.id));
  data.categories = [...previousRemoteCategories, ...staging.categories, ...retained];
  const nextLocalFeeds = staging.feeds.map((feed) => {
    const current = previousLocalFeeds.find((item) => item.id === feed.id || item.xmlUrl === feed.xmlUrl);
    const next = current ? { ...current, ...feed } : feed;
    if (current) {
      next.xmlUrl = preserveLocalCredentialUrl(feed.xmlUrl, current.xmlUrl);
      next.htmlUrl = preserveLocalCredentialUrl(feed.htmlUrl, current.htmlUrl);
      for (const key of ['iconUrl', 'iconSourceUrl', 'iconFetchedAt', 'status', 'error', 'unreadCount', 'itemCount', 'createdAt', 'lastFetchedAt']) {
        if (current[key] !== undefined) next[key] = current[key];
      }
    }
    if (!next.id || nextFeedIds.has(next.id)) {
      const previousId = next.id;
      next.id = uniqueId('config-feed', `${feed.xmlUrl || ''}:${previousId || ''}`, nextFeedIds);
      if (current?.id && current.id !== next.id) feedIdRemap.set(current.id, next.id);
    }
    nextFeedIds.add(next.id);
    return next;
  });
  data.feeds = [...previousRemoteFeeds, ...protectedFeeds, ...nextLocalFeeds];
  if (Array.isArray(data.entries)) {
    data.entries = data.entries
      .map((entry) => feedIdRemap.has(entry.feedId) ? { ...entry, feedId: feedIdRemap.get(entry.feedId) } : entry)
      .filter((entry) => nextFeedIds.has(entry.feedId));
  }

  const currentSettings = cloneJson(data.settings || {});
  const nextSettings = cloneJson(data.settings || {});
  for (const [key, value] of Object.entries(pkg.settings || {})) nextSettings[key] = cloneJson(value);
  data.settings = preserveLocalAiSecrets(nextSettings, currentSettings);
  return {
    categories: staging.categories.length,
    feeds: nextLocalFeeds.length,
    feedsRemoved: Math.max(0, previousLocalFeeds.length - nextLocalFeeds.length),
    importedSecrets: false
  };
}

function mergeConfigPackage(data = {}, input = {}, options = {}) {
  const pkg = validateConfigPackage(input);
  assertAiEndpointParametersSafe(pkg.settings?.ai || {});
  const allowSecrets = !!options.importSecrets && !!pkg.includeSecrets;
  if (!Array.isArray(data.categories)) data.categories = [];
  if (!Array.isArray(data.feeds)) data.feeds = [];
  const categoriesImported = mergeCategories(data, Array.isArray(pkg.categories) ? pkg.categories : []);
  const incomingFeeds = allowSecrets
    ? localConfigData(pkg).feeds
    : syncSnapshot(pkg).feeds;
  const feedResult = mergeFeeds(data, incomingFeeds);
  if (pkg.settings && typeof pkg.settings === 'object') {
    const currentSettings = cloneJson(data.settings || {});
    const incomingSettings = allowSecrets
      ? sanitizeSettings(pkg.settings, { includeSecrets: true, includeLocalPaths: true })
      : stripIncomingSecrets(pkg.settings);
    data.settings = preserveLocalAiSecrets(deepMerge(data.settings || {}, incomingSettings), currentSettings);
  }
  return {
    categoriesImported,
    feedsImported: feedResult.imported,
    feedsUpdated: feedResult.updated,
    importedSecrets: allowSecrets
  };
}

module.exports = {
  CONFIG_PACKAGE_SCHEMA,
  CONFIG_PACKAGE_VERSION,
  isSecretKey,
  isUrlSecretKey,
  hasUrlSecretParameters,
  assertAiEndpointParametersSafe,
  isMaskedSecret,
  sanitizeUrl,
  sanitizeSettings,
  sanitizeSyncSettings,
  buildConfigPackage,
  validateConfigPackage,
  mergeConfigPackage,
  replaceConfigPackage,
  syncSnapshot,
  configPackageDigest
};
