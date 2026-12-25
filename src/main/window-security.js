const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const {
  isPotentiallyPrivateHostname,
  inspectTarget,
  derivedPublicPolicy
} = require('./network-policy');

const REQUEST_GUARD_TTL_MS = 15000;
const REQUEST_GUARD_MAX_HOSTS = 128;
const WEBVIEW_VALIDATION_TIMEOUT_MS = 2500;
const RETRYABLE_WEBVIEW_LOOKUP_ERRORS = new Set([
  'NETWORK_SYSTEM_PROXY_REQUIRED',
  'NETWORK_DNS_EMPTY',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'EAI_NODATA',
  'EHOSTUNREACH',
  'ENETUNREACH'
]);

function parsedUrl(value = '') {
  try {
    return new URL(String(value));
  } catch {
    return null;
  }
}

function isExternalHttpUrl(value = '') {
  const url = parsedUrl(value);
  return !!url && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
}

function isAllowedWebviewUrl(value = '', options = {}) {
  const url = parsedUrl(value);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return false;
  return options.allowPrivate === true || !isPotentiallyPrivateHostname(url.hostname);
}

function canonicalWebviewUrl(value = '') {
  const url = parsedUrl(value);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return '';
  if (isPotentiallyPrivateHostname(url.hostname)) return '';
  url.hash = '';
  return url.toString();
}

function comparableWebviewUrl(value = '') {
  const url = parsedUrl(value);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return '';
  url.hash = '';
  return url.toString();
}

function isSafeEmbedUrl(url) {
  if (!url || url.protocol !== 'https:') return false;
  const hostname = url.hostname.toLowerCase();
  if (hostname === 'www.youtube-nocookie.com') {
    return /^\/embed\/[A-Za-z0-9_-]{6,64}\/?$/.test(url.pathname);
  }
  if (hostname === 'player.bilibili.com' && url.pathname === '/player.html') {
    const bvid = url.searchParams.get('bvid') || '';
    const aid = url.searchParams.get('aid') || '';
    return /^(?:BV)[A-Za-z0-9]{8,20}$/.test(bvid) || /^\d{1,20}$/.test(aid);
  }
  return false;
}

function matchesStoredWebviewUrl(value = '', entries = []) {
  const requested = comparableWebviewUrl(value);
  if (!requested) return null;
  for (const entry of entries || []) {
    const original = comparableWebviewUrl(entry?.link || '');
    if (original && requested === original) return { entryId: entry.id, kind: 'original', url: original };

    const embed = canonicalWebviewUrl(entry?.embedUrl || '');
    if (!embed) continue;
    const canonicalRequested = canonicalWebviewUrl(requested);
    if (!canonicalRequested) continue;
    const requestedUrl = new URL(canonicalRequested);
    const embedUrl = new URL(embed);
    if (!isSafeEmbedUrl(embedUrl)) continue;
    if (requestedUrl.origin !== embedUrl.origin || requestedUrl.pathname !== embedUrl.pathname) continue;
    const requestedParams = new URLSearchParams(requestedUrl.search);
    const storedParams = new URLSearchParams(embedUrl.search);
    const autoplayValues = requestedParams.getAll('autoplay');
    const autoplay = autoplayValues[0] || null;
    if (autoplayValues.length > 1) continue;
    requestedParams.delete('autoplay');
    storedParams.delete('autoplay');
    if (autoplay !== null && !['0', '1'].includes(autoplay)) continue;
    if (requestedParams.toString() !== storedParams.toString()) continue;
    return { entryId: entry.id, kind: 'embed', url: requested };
  }
  return null;
}

function matchesStoredWebviewTarget(entryId = '', kind = '', value = '', entries = []) {
  if (!entryId || !['original', 'embed'].includes(kind)) return null;
  const entry = (entries || []).find((item) => item?.id === entryId);
  const requested = comparableWebviewUrl(value);
  if (!entry || !requested) return null;
  if (kind === 'original') {
    const original = comparableWebviewUrl(entry.link || '');
    return original && requested === original ? { entryId, kind, url: original } : null;
  }

  const embed = comparableWebviewUrl(entry.embedUrl || '');
  if (!embed) return null;
  const requestedUrl = new URL(requested);
  const embedUrl = new URL(embed);
  if (!isSafeEmbedUrl(embedUrl)) return null;
  if (requestedUrl.origin !== embedUrl.origin || requestedUrl.pathname !== embedUrl.pathname) return null;
  const requestedParams = new URLSearchParams(requestedUrl.search);
  const storedParams = new URLSearchParams(embedUrl.search);
  const autoplayValues = requestedParams.getAll('autoplay');
  const autoplay = autoplayValues[0] || null;
  if (autoplayValues.length > 1) return null;
  requestedParams.delete('autoplay');
  storedParams.delete('autoplay');
  if (autoplay !== null && !['0', '1'].includes(autoplay)) return null;
  if (requestedParams.toString() !== storedParams.toString()) return null;
  return { entryId, kind, url: requested };
}

function matchesAllowedWebviewNavigation(value = '', allowedTarget = null) {
  const normalize = allowedTarget?.kind === 'original' ? comparableWebviewUrl : canonicalWebviewUrl;
  const requested = normalize(value);
  const stored = normalize(allowedTarget?.url || '');
  if (!requested || !stored || !allowedTarget) return null;
  if (requested === stored) return { ...allowedTarget, url: requested };
  if (allowedTarget.kind !== 'original') return null;

  const requestedUrl = new URL(requested);
  const storedUrl = new URL(stored);
  if (requestedUrl.origin !== storedUrl.origin) return null;
  return { ...allowedTarget, url: requested };
}

function isWechatVerificationNavigation(value = '', allowedTarget = null) {
  if (allowedTarget?.kind !== 'original') return false;
  const requested = parsedUrl(value);
  const stored = parsedUrl(allowedTarget.url);
  return !!requested && !!stored
    && requested.protocol === 'https:'
    && requested.hostname === 'mp.weixin.qq.com'
    && requested.pathname === '/mp/wappoc_appmsgcaptcha'
    && stored.protocol === 'https:'
    && stored.hostname === 'mp.weixin.qq.com'
    && (stored.pathname === '/s' || stored.pathname.startsWith('/s/'));
}

async function validateStoredWebviewUrl(value = '', entries = [], options = {}) {
  const target = matchesStoredWebviewUrl(value, entries);
  if (!target) return null;
  try {
    await inspectTarget(target.url, derivedPublicPolicy(), { lookup: options.lookup });
    return target;
  } catch {
    return null;
  }
}

async function validateStoredWebviewTarget(entryId = '', kind = '', value = '', entries = [], options = {}) {
  const target = matchesStoredWebviewTarget(entryId, kind, value, entries);
  if (!target) return { allowed: false, code: 'WEBVIEW_TARGET_MISMATCH', target: null };
  if (target.kind === 'original') return { allowed: true, code: '', target };
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || WEBVIEW_VALIDATION_TIMEOUT_MS);
  let timeout;
  try {
    await Promise.race([
      inspectTarget(target.url, derivedPublicPolicy(), { lookup: options.lookup }),
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          const error = new Error('WEBVIEW_VALIDATION_TIMEOUT');
          error.code = 'WEBVIEW_VALIDATION_TIMEOUT';
          reject(error);
        }, timeoutMs);
      })
    ]);
    return { allowed: true, code: '', target };
  } catch (error) {
    return {
      allowed: false,
      code: error?.code === 'NETWORK_POLICY_DENIED'
        ? 'WEBVIEW_TARGET_BLOCKED'
        : 'WEBVIEW_VALIDATION_UNAVAILABLE',
      target: null
    };
  } finally {
    clearTimeout(timeout);
  }
}

function trustedRendererUrl(baseDir) {
  return pathToFileURL(path.join(baseDir, 'renderer', 'index.html')).toString();
}

function isTrustedRendererNavigation(value, baseDir) {
  const url = parsedUrl(value);
  if (!url || url.protocol !== 'file:') return false;
  try {
    return path.resolve(fileURLToPath(url)) === path.resolve(baseDir, 'renderer', 'index.html');
  } catch {
    return false;
  }
}

function hardenWebviewPreferences(webPreferences = {}, params = {}) {
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.contextIsolation = true;
  webPreferences.sandbox = true;
  webPreferences.webSecurity = true;
  webPreferences.allowRunningInsecureContent = false;
  delete webPreferences.preload;
  delete webPreferences.preloadURL;
  params.allowpopups = false;
  return { webPreferences, params };
}

function isTrustedIpcSender(event, baseDir, browserWindowApi) {
  const sender = event?.sender;
  const frame = event?.senderFrame;
  if (!sender || sender.isDestroyed?.() || !frame || frame !== sender.mainFrame) return false;
  const window = browserWindowApi?.fromWebContents?.(sender);
  if (!window || window.isDestroyed?.()) return false;
  return isTrustedRendererNavigation(frame.url, baseDir);
}

function assertTrustedIpcSender(event, baseDir, browserWindowApi) {
  if (isTrustedIpcSender(event, baseDir, browserWindowApi)) return;
  const error = new Error('IPC_UNTRUSTED_SENDER');
  error.code = 'IPC_UNTRUSTED_SENDER';
  throw error;
}

function denySessionPermissions(session) {
  session?.setPermissionCheckHandler?.(() => false);
  session?.setPermissionRequestHandler?.((_webContents, _permission, callback) => callback(false));
}

const guardedSessions = new WeakMap();

function normalizedHttpOrigin(value = '') {
  const url = parsedUrl(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
  return url.origin;
}

function createRendererRequestGuard(options = {}) {
  const ttlMs = Math.max(1, Number(options.ttlMs) || REQUEST_GUARD_TTL_MS);
  const maxHosts = Math.max(1, Number(options.maxHosts) || REQUEST_GUARD_MAX_HOSTS);
  const cache = new Map();
  const allowedOriginCounts = new Map();
  const allowOrigins = (values = []) => {
    for (const value of values) {
      const origin = normalizedHttpOrigin(value);
      if (!origin) continue;
      allowedOriginCounts.set(origin, (allowedOriginCounts.get(origin) || 0) + 1);
    }
  };
  const releaseOrigins = (values = []) => {
    for (const value of values) {
      const origin = normalizedHttpOrigin(value);
      const count = allowedOriginCounts.get(origin) || 0;
      if (count <= 1) allowedOriginCounts.delete(origin);
      else allowedOriginCounts.set(origin, count - 1);
    }
  };
  allowOrigins(options.allowedOrigins);
  const trim = () => {
    while (cache.size > maxHosts) cache.delete(cache.keys().next().value);
  };
  const allowed = async (value) => {
    const url = parsedUrl(value);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
    if (allowedOriginCounts.has(url.origin)) return true;
    if (isPotentiallyPrivateHostname(url.hostname)) return false;
    const key = url.hostname.toLowerCase();
    const now = Date.now();
    const cached = cache.get(key);
    if (cached?.pending) return cached.pending;
    if (cached && cached.expiresAt > now) return cached.allowed;
    const pending = inspectTarget(url, derivedPublicPolicy(), { lookup: options.lookup })
      .then(
        () => true,
        (error) => options.allowValidationUnavailable === true
          && RETRYABLE_WEBVIEW_LOOKUP_ERRORS.has(error?.code)
      )
      .then((result) => {
        cache.delete(key);
        cache.set(key, { allowed: result, expiresAt: Date.now() + ttlMs });
        trim();
        return result;
      });
    cache.delete(key);
    cache.set(key, { pending, expiresAt: now + ttlMs });
    trim();
    return pending;
  };
  return {
    allowed,
    allowOrigins,
    releaseOrigins,
    cacheSize: () => cache.size,
    allowedOriginCount: () => allowedOriginCounts.size
  };
}

function installRendererRequestGuard(session, options = {}) {
  if (!session) return null;
  const installed = guardedSessions.get(session);
  if (installed) {
    installed.allowOrigins(options.allowedOrigins);
    return installed;
  }
  const guard = createRendererRequestGuard(options);
  guardedSessions.set(session, guard);
  session.webRequest?.onBeforeRequest?.(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (details, callback) => {
      guard.allowed(details?.url || '')
        .then((allowed) => callback({ cancel: !allowed }), () => callback({ cancel: true }));
    }
  );
  return guard;
}

module.exports = {
  isExternalHttpUrl,
  isAllowedWebviewUrl,
  canonicalWebviewUrl,
  isSafeEmbedUrl,
  matchesStoredWebviewUrl,
  matchesStoredWebviewTarget,
  matchesAllowedWebviewNavigation,
  isWechatVerificationNavigation,
  validateStoredWebviewUrl,
  validateStoredWebviewTarget,
  trustedRendererUrl,
  isTrustedRendererNavigation,
  hardenWebviewPreferences,
  isTrustedIpcSender,
  assertTrustedIpcSender,
  denySessionPermissions,
  createRendererRequestGuard,
  installRendererRequestGuard
};
