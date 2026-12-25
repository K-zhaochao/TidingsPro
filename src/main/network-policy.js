const dns = require('node:dns');
const http = require('node:http');
const http2 = require('node:http2');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { Transform } = require('node:stream');
const zlib = require('node:zlib');
const { cancelWebReaderSafely, cancelWebStreamSafely } = require('./response-stream-guard');

const POLICY_MODES = Object.freeze({
  EXPLICIT_FEED_ROOT: 'explicit-feed-root',
  DERIVED_PUBLIC: 'derived-public',
  PRIVATE_FEED_CHILD: 'private-feed-child'
});
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;
const ORIGINAL_GLOBAL_FETCH = global.fetch;
let defaultSystemProxyTransport = null;
const responseStreamErrors = new WeakMap();
const http2PreferredOrigins = new Set();

function normalizeHostname(value = '') {
  return String(value).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function addressKey(address = '') {
  if (/^[46]:/.test(String(address))) return String(address);
  const mapped = mappedIpv4(address);
  if (mapped) return `4:${mapped}`;
  const family = net.isIP(String(address).split('%')[0]);
  if (family === 4) return `4:${address}`;
  if (family === 6) {
    const parts = ipv6Hextets(address);
    return parts ? `6:${parts.map((part) => part.toString(16)).join(':')}` : '';
  }
  return '';
}

function policyError(message, code = 'NETWORK_POLICY_DENIED') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function parseIpv4(address) {
  const parts = String(address).split('.').map(Number);
  if (parts.length !== 4 || parts.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return null;
  return parts;
}

function isBenchmarkIpv4(address) {
  const parts = parseIpv4(address);
  return !!parts && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

function mappedIpv4(address) {
  const value = String(address).toLowerCase().split('%')[0];
  const dotted = value.match(/(?:^|:)ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (dotted) return dotted;
  const hex = value.match(/(?:^|:)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return '';
  const high = Number.parseInt(hex[1], 16);
  const low = Number.parseInt(hex[2], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

function ipv6Hextets(address) {
  let value = String(address).toLowerCase().split('%')[0];
  const dotted = value.match(/(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (dotted) {
    const parts = parseIpv4(dotted);
    if (!parts) return null;
    value = `${value.slice(0, -dotted.length)}${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (left.concat(right).some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  return left.concat(Array(Math.max(0, missing)).fill('0'), right).map((part) => Number.parseInt(part, 16));
}

function isRestrictedIpv4(address) {
  const parts = parseIpv4(address);
  if (!parts) return true;
  const [a, b] = parts;
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || isBenchmarkIpv4(address)
    || a >= 224;
}

function isBenchmarkAddress(address) {
  const family = net.isIP(String(address));
  if (family === 4) return isBenchmarkIpv4(address);
  if (family === 6) {
    const mapped = mappedIpv4(address);
    return !!mapped && isBenchmarkIpv4(mapped);
  }
  return false;
}

function isRestrictedIpv6(address) {
  const value = String(address).toLowerCase().split('%')[0];
  const parts = ipv6Hextets(value);
  if (!parts) return true;
  if (parts.slice(0, 6).every((part) => part === 0)) return true;
  if (parts.slice(0, 5).every((part) => part === 0) && parts[5] === 0xffff) {
    return isRestrictedIpv4(`${parts[6] >> 8}.${parts[6] & 255}.${parts[7] >> 8}.${parts[7] & 255}`);
  }
  const first = parts[0];
  return (first & 0xfe00) === 0xfc00
    || (first & 0xffc0) === 0xfe80
    || (first & 0xffc0) === 0xfec0
    || (first & 0xff00) === 0xff00;
}

function isRestrictedAddress(address) {
  const family = net.isIP(String(address));
  if (family === 4) return isRestrictedIpv4(address);
  if (family === 6) return isRestrictedIpv6(address);
  return true;
}

function isPotentiallyPrivateHostname(hostname = '') {
  const value = normalizeHostname(hostname);
  if (!value) return true;
  if (value === 'localhost' || value.endsWith('.localhost')) return true;
  if (value.endsWith('.local') || value.endsWith('.lan') || value.endsWith('.internal') || value.endsWith('.home.arpa')) return true;
  return net.isIP(value) ? isRestrictedAddress(value) : false;
}

function normalizePolicy(policy = {}) {
  const mode = Object.values(POLICY_MODES).includes(policy.mode) ? policy.mode : POLICY_MODES.DERIVED_PUBLIC;
  return {
    mode,
    rootHostname: normalizeHostname(policy.rootHostname),
    rootOrigin: String(policy.rootOrigin || ''),
    rootAddresses: [...new Set((Array.isArray(policy.rootAddresses) ? policy.rootAddresses : [])
      .map((record) => addressKey(record?.address || record))
      .filter(Boolean))]
  };
}

function explicitFeedRootPolicy(url = '') {
  let rootHostname = '';
  try { rootHostname = new URL(url).hostname; } catch {}
  return normalizePolicy({ mode: POLICY_MODES.EXPLICIT_FEED_ROOT, rootHostname });
}

function derivedPublicPolicy() {
  return normalizePolicy({ mode: POLICY_MODES.DERIVED_PUBLIC });
}

function privateFeedChildPolicy(rootUrlOrHostname = '', rootAddresses = []) {
  let rootHostname = String(rootUrlOrHostname || '');
  let rootOrigin = '';
  try {
    const root = new URL(rootHostname);
    rootHostname = root.hostname;
    rootOrigin = root.origin;
  } catch {}
  const literal = net.isIP(normalizeHostname(rootHostname));
  return normalizePolicy({
    mode: POLICY_MODES.PRIVATE_FEED_CHILD,
    rootHostname,
    rootOrigin,
    rootAddresses: rootAddresses.length ? rootAddresses : (literal ? [rootHostname] : [])
  });
}

function validateUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw policyError('URL 无效', 'NETWORK_URL_INVALID'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw policyError('URL 缺少 http(s)://', 'NETWORK_URL_INVALID');
  if (url.username || url.password) throw policyError('URL 不允许包含用户名或密码');
  return url;
}

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function raceWithSignal(value, signal) {
  if (!signal) return Promise.resolve(value);
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(value).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function resolveAddresses(hostname, lookup = dns.promises.lookup, signal = null) {
  const normalizedHostname = normalizeHostname(hostname);
  const literal = net.isIP(normalizedHostname);
  if (literal) return [{ address: normalizedHostname, family: literal }];
  const records = await raceWithSignal(lookup(normalizedHostname, { all: true, verbatim: true }), signal);
  const values = Array.isArray(records) ? records : [records];
  const addresses = values
    .map((record) => (typeof record === 'string' ? { address: record, family: net.isIP(record) } : record))
    .filter((record) => record?.address && net.isIP(record.address));
  if (!addresses.length) throw policyError('域名没有可用的 IP 地址', 'NETWORK_DNS_EMPTY');
  return addresses;
}

async function inspectTarget(value, policy, options = {}) {
  const url = validateUrl(value);
  const normalized = normalizePolicy(policy);
  let addresses;
  let dnsError = null;
  try {
    addresses = await resolveAddresses(url.hostname, options.lookup, options.signal);
  } catch (error) {
    const proxyMayResolve = options.allowSystemProxy === true
      && !isPotentiallyPrivateHostname(url.hostname)
      && !(normalized.mode === POLICY_MODES.PRIVATE_FEED_CHILD
        && normalizeHostname(url.hostname) === normalized.rootHostname);
    if (!proxyMayResolve || error?.name === 'AbortError') throw error;
    addresses = [];
    dnsError = error;
  }
  const restrictedAddresses = addresses.filter((record) => isRestrictedAddress(record.address));
  const hasRestrictedAddress = restrictedAddresses.length > 0;
  const hasBenchmarkAddress = restrictedAddresses.some((record) => isBenchmarkAddress(record.address));
  const hasPrivateAddress = restrictedAddresses.some((record) => !isBenchmarkAddress(record.address));
  if (hasPrivateAddress && normalized.mode === POLICY_MODES.DERIVED_PUBLIC) {
    throw policyError('公网订阅派生的地址不允许访问本机或私有网络');
  }
  if (hasBenchmarkAddress && normalized.mode === POLICY_MODES.DERIVED_PUBLIC && options.allowSystemProxy !== true) {
    throw policyError('该域名需要通过已配置的系统代理访问', 'NETWORK_SYSTEM_PROXY_REQUIRED');
  }
  // A private RSS/RSSHub root may legitimately point entries at public sites.
  // Benchmark addresses are proxy Fake-IP placeholders, not proof that the
  // destination is private; fetchOne still verifies the system proxy rule before
  // keeping the request in Chromium's isolated Session for proxy/TUN routing.
  if (hasPrivateAddress && normalized.mode === POLICY_MODES.PRIVATE_FEED_CHILD
      && normalizeHostname(url.hostname) !== normalized.rootHostname) {
    throw policyError('私有订阅的派生地址不允许访问其他私有网络主机');
  }
  if (hasPrivateAddress && normalized.mode === POLICY_MODES.PRIVATE_FEED_CHILD
      && normalizeHostname(url.hostname) === normalized.rootHostname) {
    if (normalized.rootOrigin && url.origin !== normalized.rootOrigin) {
      throw policyError('私有订阅的派生地址不允许访问同主机的其他端口');
    }
    const approved = new Set(normalized.rootAddresses);
    const rebound = restrictedAddresses
      .filter((record) => !isBenchmarkAddress(record.address))
      .some((record) => !approved.has(addressKey(record.address)));
    if (!approved.size || rebound) {
      throw policyError('私有订阅主机的网络地址已发生变化，请刷新订阅后重试');
    }
  }
  return {
    url,
    addresses,
    hasRestrictedAddress,
    hasBenchmarkAddress,
    hasPrivateAddress,
    proxyDnsOnly: addresses.length === 0,
    dnsError,
    policy: normalized
  };
}

function configureSystemProxyTransport(transport = null) {
  defaultSystemProxyTransport = transport
    && typeof transport.resolveProxy === 'function'
    && typeof transport.fetch === 'function'
    ? transport
    : null;
}

function responseHeaders(headers = {}) {
  const normalized = new Map();
  for (const [key, value] of Object.entries(headers)) {
    normalized.set(String(key).toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value ?? ''));
  }
  return { get: (name) => normalized.get(String(name).toLowerCase()) || '' };
}

function uniqueAddresses(addresses = []) {
  const seen = new Set();
  return addresses.filter((record) => {
    const key = `${record?.family}:${record?.address}`;
    if (!record?.address || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function guardResponseBody(body) {
  if (!body || typeof body.on !== 'function' || responseStreamErrors.has(body)) return body;
  responseStreamErrors.set(body, null);
  const remember = (error) => {
    if (responseStreamErrors.get(body)) return;
    const failure = error instanceof Error ? error : policyError('网络响应流意外终止', 'NETWORK_RESPONSE_ABORTED');
    if (!failure.code) failure.code = 'NETWORK_RESPONSE_ABORTED';
    responseStreamErrors.set(body, failure);
  };
  body.on('error', remember);
  body.on('aborted', () => remember(policyError('网络响应流意外终止', 'NETWORK_RESPONSE_ABORTED')));
  return body;
}

function responseStreamError(body) {
  return body && responseStreamErrors.get(body);
}

function discardResponseBody(response) {
  const body = response?.body;
  if (!body) return;
  guardResponseBody(body);
  if (typeof body.destroy === 'function') {
    body.destroy();
    return;
  }
  if (typeof body.cancel === 'function') void cancelWebStreamSafely(body);
}

function responseWithNetwork(response, fallbackUrl, network) {
  guardResponseBody(response?.body);
  return {
    ok: response?.ok === true,
    status: Number(response?.status) || 0,
    url: response?.url || fallbackUrl,
    headers: response?.headers,
    body: response?.body,
    arrayBuffer: typeof response?.arrayBuffer === 'function' ? response.arrayBuffer.bind(response) : undefined,
    text: typeof response?.text === 'function' ? response.text.bind(response) : undefined,
    network
  };
}

function nativeRequest(target, headers, signal, addresses, requestOptions = {}) {
  return new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http;
    const candidates = uniqueAddresses(addresses).slice(0, 8);
    if (!candidates.length) {
      reject(policyError('域名没有可用的 IP 地址', 'NETWORK_DNS_EMPTY'));
      return;
    }
    const request = transport.request(target, {
      method: requestOptions.method || 'GET',
      headers,
      agent: false,
      signal,
      autoSelectFamily: candidates.length > 1,
      autoSelectFamilyAttemptTimeout: 250,
      lookup: (_hostname, options, callback) => {
        process.nextTick(() => {
          if (options?.all) callback(null, candidates);
          else callback(null, candidates[0].address, candidates[0].family);
        });
      }
    }, (body) => {
      guardResponseBody(body);
      resolve({
        ok: body.statusCode >= 200 && body.statusCode < 300,
        status: body.statusCode || 0,
        url: target.toString(),
        headers: responseHeaders(body.headers),
        body,
        transport: 'node-http'
      });
    });
    request.on('error', reject);
    request.end(requestOptions.body);
  });
}

function nativeHttp2Request(target, headers, signal, addresses, requestOptions = {}) {
  return new Promise((resolve, reject) => {
    const candidates = uniqueAddresses(addresses).slice(0, 8);
    if (!candidates.length) {
      reject(policyError('域名没有可用的 IP 地址', 'NETWORK_DNS_EMPTY'));
      return;
    }
    let settled = false;
    let stream = null;
    const abortError = () => {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      error.code = 'ABORT_ERR';
      return error;
    };
    const session = http2.connect(target.origin, {
      createConnection: () => tls.connect({
        host: target.hostname,
        port: Number(target.port) || 443,
        servername: target.hostname,
        ALPNProtocols: ['h2'],
        autoSelectFamily: candidates.length > 1,
        autoSelectFamilyAttemptTimeout: 250,
        lookup: (_hostname, options, callback) => {
          process.nextTick(() => {
            if (options?.all) callback(null, candidates);
            else callback(null, candidates[0].address, candidates[0].family);
          });
        }
      })
    });
    const cleanup = () => signal?.removeEventListener?.('abort', abort);
    const closeSession = () => {
      if (!session.closed && !session.destroyed) session.close();
    };
    const fail = (error) => {
      if (settled) {
        cleanup();
        if (stream && !stream.destroyed) stream.destroy(error);
        if (!session.destroyed) session.destroy();
        return;
      }
      settled = true;
      cleanup();
      session.destroy();
      reject(error);
    };
    const abort = () => {
      const error = abortError();
      if (!settled) {
        fail(error);
        return;
      }
      cleanup();
      if (stream && !stream.destroyed) stream.destroy(error);
      if (!session.destroyed) session.destroy();
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener?.('abort', abort, { once: true });
    session.once('error', fail);
    session.once('connect', () => {
      stream = session.request({
        ':method': requestOptions.method || 'GET',
        ':path': `${target.pathname}${target.search}`,
        ...headers
      });
      stream.once('error', fail);
      stream.once('response', (http2Headers) => {
        if (settled) return;
        settled = true;
        const status = Number(http2Headers[':status']) || 0;
        const normalizedHeaders = { ...http2Headers };
        delete normalizedHeaders[':status'];
        guardResponseBody(stream);
        stream.once('end', () => {
          cleanup();
          closeSession();
        });
        stream.once('close', () => {
          cleanup();
          closeSession();
        });
        resolve({
          ok: status >= 200 && status < 300,
          status,
          url: target.toString(),
          headers: responseHeaders(normalizedHeaders),
          body: stream,
          transport: 'node-http2'
        });
      });
      stream.end(requestOptions.body);
    });
  });
}

async function nativeRequestWithHttp2Fallback(target, headers, signal, addresses, transports = {}, requestOptions = {}) {
  const requestHttp1 = transports.http1 || nativeRequest;
  const requestHttp2 = transports.http2 || nativeHttp2Request;
  if (target.protocol === 'https:' && http2PreferredOrigins.has(target.origin)) {
    try {
      return await requestHttp2(target, headers, signal, addresses, requestOptions);
    } catch (error) {
      if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
      http2PreferredOrigins.delete(target.origin);
    }
  }
  const response = await requestHttp1(target, headers, signal, addresses, requestOptions);
  if (target.protocol !== 'https:' || response.status !== 403) return response;
  discardResponseBody(response);
  try {
    const http2Response = await requestHttp2(target, headers, signal, addresses, requestOptions);
    http2PreferredOrigins.add(target.origin);
    if (http2PreferredOrigins.size > 128) http2PreferredOrigins.delete(http2PreferredOrigins.values().next().value);
    return http2Response;
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
    return response;
  }
}

function proxyRulesUseConfiguredProxy(value = '') {
  return String(value).split(';').some((rule) => {
    const normalized = rule.trim().toUpperCase();
    return normalized && normalized !== 'DIRECT';
  });
}

async function resolveSystemProxy(target, signal, transport) {
  if (!transport) return 'DIRECT';
  let rules = '';
  try {
    rules = await raceWithSignal(transport.resolveProxy(target.toString()), signal);
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw policyError('系统代理解析失败', 'NETWORK_PROXY_RESOLUTION_FAILED');
  }
  return String(rules || 'DIRECT');
}

async function systemProxyRequest(target, headers, signal, transport, requestOptions = {}) {
  if (!transport) throw policyError('系统代理不可用', 'NETWORK_SYSTEM_PROXY_REQUIRED');
  try {
    return await transport.fetch(target.toString(), {
      method: requestOptions.method || 'GET',
      headers,
      body: requestOptions.body,
      redirect: 'manual',
      signal,
      credentials: 'omit',
      cache: 'no-store'
    });
  } catch (error) {
    // Chromium reports an HSTS/HTTPS-First internal upgrade as a cancelled
    // manual redirect. Retry only the exact same URL over HTTPS so the normal
    // per-hop DNS/private-network checks still run before any request.
    if (target.protocol === 'http:' && /redirect (?:was )?cancelled/i.test(String(error?.message || error))) {
      const upgrade = new URL(target);
      upgrade.protocol = 'https:';
      const failure = policyError('地址需要升级到 HTTPS', 'NETWORK_HTTPS_UPGRADE_REQUIRED');
      failure.location = upgrade.toString();
      throw failure;
    }
    throw error;
  }
}

async function fetchOne(target, requestOptions, inspected) {
  if (requestOptions.fetchImpl) {
    inspected.transport = 'injected';
    return requestOptions.fetchImpl(target.toString(), {
      method: requestOptions.method,
      headers: requestOptions.headers,
      body: requestOptions.body,
      redirect: 'manual',
      signal: requestOptions.signal
    });
  }
  const systemProxyTransport = requestOptions.systemProxyTransport || defaultSystemProxyTransport;
  if (systemProxyTransport) {
    const rules = await resolveSystemProxy(target, requestOptions.signal, systemProxyTransport);
    if (proxyRulesUseConfiguredProxy(rules)) {
      inspected.transport = 'electron-proxy';
      return systemProxyRequest(target, requestOptions.headers, requestOptions.signal, systemProxyTransport, requestOptions);
    }
    // A validated Fake-IP is a TUN routing token rather than the origin's real
    // address. Keep that request in Chromium's isolated Session so application
    // rules can attribute it to Tidings even when macOS system proxy is off.
    // Real public addresses remain pinned in nativeRequest; a DNS failure has no
    // validated address and must still fail closed.
    if (inspected.hasBenchmarkAddress) {
      inspected.transport = 'electron-fakeip';
      return systemProxyRequest(target, requestOptions.headers, requestOptions.signal, systemProxyTransport, requestOptions);
    }
    if (inspected.proxyDnsOnly) {
      throw policyError('系统代理未配置', 'NETWORK_SYSTEM_PROXY_REQUIRED');
    }
  }
  // Existing unit fixtures replace global.fetch after this module is loaded. Production uses
  // the pinned native transport so DNS validation and the socket destination cannot diverge.
  if (!defaultSystemProxyTransport && global.fetch && global.fetch !== ORIGINAL_GLOBAL_FETCH) {
    inspected.transport = 'global-fetch';
    return global.fetch(target.toString(), {
      method: requestOptions.method,
      headers: requestOptions.headers,
      body: requestOptions.body,
      redirect: 'manual',
      signal: requestOptions.signal
    });
  }
  const response = await nativeRequestWithHttp2Fallback(
    target,
    requestOptions.headers,
    requestOptions.signal,
    inspected.addresses,
    {},
    requestOptions
  );
  inspected.transport = response?.transport || 'node-http';
  return response;
}

function stripCrossOriginHeaders(headers = {}) {
  const stripped = { ...headers };
  for (const name of Object.keys(stripped)) {
    if (/^(authorization|cookie|proxy-authorization|referer|if-none-match|if-modified-since)$/i.test(name)) {
      delete stripped[name];
    }
  }
  return stripped;
}

function stripResourceValidators(headers = {}) {
  const stripped = { ...headers };
  for (const name of Object.keys(stripped)) {
    if (/^(if-none-match|if-modified-since)$/i.test(name)) delete stripped[name];
  }
  return stripped;
}

async function fetchWithPolicy(value, options = {}) {
  let policy = normalizePolicy(options.policy);
  const maxRedirects = options.maxRedirects === 0
    ? 0
    : Math.max(0, Math.min(Number(options.maxRedirects) || DEFAULT_MAX_REDIRECTS, DEFAULT_MAX_REDIRECTS));
  const signal = options.signal;
  const method = String(options.method || 'GET').toUpperCase();
  if (!['GET', 'POST'].includes(method)) {
    throw policyError('网络请求方法不受支持', 'NETWORK_METHOD_NOT_ALLOWED');
  }
  if (method === 'GET' && options.body != null) {
    throw policyError('GET 请求不允许携带请求体', 'NETWORK_REQUEST_BODY_INVALID');
  }
  const body = options.body == null ? undefined : options.body;
  let current = validateUrl(value);
  let headers = { ...(options.headers || {}) };
  const usesInjectedFetch = !!options.fetchImpl
    || (!defaultSystemProxyTransport && global.fetch && global.fetch !== ORIGINAL_GLOBAL_FETCH);
  const systemProxyTransport = options.systemProxyTransport || defaultSystemProxyTransport;
  const inspectOptions = usesInjectedFetch && !options.lookup
    ? { ...options, lookup: async () => [{ address: '93.184.216.34', family: 4 }] }
    : { ...options, allowSystemProxy: !!systemProxyTransport };
  for (let redirects = 0; ; redirects += 1) {
    const inspected = await inspectTarget(current, policy, inspectOptions);
    let response;
    try {
      response = await fetchOne(current, { ...options, method, body, headers, signal, systemProxyTransport }, inspected);
    } catch (error) {
      if (error?.code !== 'NETWORK_HTTPS_UPGRADE_REQUIRED' || !error.location || redirects >= maxRedirects) throw error;
      const next = validateUrl(error.location);
      if (method === 'POST' && next.origin !== current.origin) {
        throw policyError('POST 请求不允许跟随该重定向', 'NETWORK_POST_REDIRECT_DENIED');
      }
      if (options.allowCrossOriginRedirects === false && next.origin !== current.origin) {
        throw policyError('网络请求不允许跟随跨 Origin 重定向', 'NETWORK_CROSS_ORIGIN_REDIRECT_DENIED');
      }
      headers = next.origin !== current.origin
        ? stripCrossOriginHeaders(headers)
        : stripResourceValidators(headers);
      current = next;
      continue;
    }
    if (redirects === 0 && policy.mode === POLICY_MODES.EXPLICIT_FEED_ROOT) {
      // Explicit consent applies to the entered host, not to arbitrary private
      // hosts hidden behind a public redirect.
      policy = inspected.hasRestrictedAddress
        ? privateFeedChildPolicy(inspected.url.toString(), inspected.addresses)
        : derivedPublicPolicy();
    }
    const location = response.headers?.get?.('location') || '';
    if (!REDIRECT_STATUSES.has(response.status) || !location) {
      return responseWithNetwork(response, current.toString(), inspected);
    }
    discardResponseBody(response);
    if (redirects >= maxRedirects) throw policyError('网络重定向次数超过上限', 'NETWORK_TOO_MANY_REDIRECTS');
    const next = validateUrl(new URL(location, current).toString());
    if (method === 'POST' && (![307, 308].includes(response.status) || next.origin !== current.origin)) {
      throw policyError('POST 请求不允许跟随该重定向', 'NETWORK_POST_REDIRECT_DENIED');
    }
    if (options.allowCrossOriginRedirects === false && next.origin !== current.origin) {
      throw policyError('网络请求不允许跟随跨 Origin 重定向', 'NETWORK_CROSS_ORIGIN_REDIRECT_DENIED');
    }
    headers = next.origin !== current.origin
      ? stripCrossOriginHeaders(headers)
      : stripResourceValidators(headers);
    current = next;
  }
}

function decodedBody(response) {
  const encoding = String(response.headers?.get?.('content-encoding') || '').toLowerCase();
  if (!response.body?.pipe) return response.body;
  let decoder = null;
  if (encoding === 'gzip' || encoding === 'x-gzip') decoder = zlib.createGunzip();
  if (encoding === 'deflate') decoder = zlib.createInflate();
  if (encoding === 'br') decoder = zlib.createBrotliDecompress();
  if (decoder) {
    guardResponseBody(decoder);
    response.body.on('error', (error) => decoder.destroy(error));
    return response.body.pipe(decoder);
  }
  return response.body;
}

async function readBufferBounded(response, maxBytes, options = {}) {
  const limit = Math.max(1, Number(maxBytes) || 1);
  const encodedLimit = Math.max(1, Number(options.maxEncodedBytes) || limit);
  const contentEncoding = String(response.headers?.get?.('content-encoding') || '').toLowerCase();
  const isCompressed = /^(?:gzip|x-gzip|deflate|br)$/.test(contentEncoding);
  const declared = Number(response.headers?.get?.('content-length') || 0);
  if (declared > (isCompressed ? encodedLimit : limit)) {
    discardResponseBody(response);
    throw policyError(
      isCompressed ? '响应压缩内容超过大小限制' : '响应内容超过大小限制',
      isCompressed ? 'NETWORK_RESPONSE_ENCODED_TOO_LARGE' : 'NETWORK_RESPONSE_TOO_LARGE'
    );
  }
  if (!response.body?.[Symbol.asyncIterator]) {
    const buffer = typeof response.arrayBuffer === 'function'
      ? Buffer.from(await response.arrayBuffer())
      : Buffer.from(await response.text());
    if (buffer.length > limit) throw policyError('响应内容超过大小限制', 'NETWORK_RESPONSE_TOO_LARGE');
    return buffer;
  }
  const chunks = [];
  let size = 0;
  let encodedSize = 0;
  guardResponseBody(response.body);
  const earlyError = responseStreamError(response.body);
  if (earlyError) throw earlyError;
  const encodedGuard = isCompressed && typeof response.body.pipe === 'function'
    ? new Transform({
      transform(chunk, _encoding, callback) {
        encodedSize += chunk.length;
        if (encodedSize > encodedLimit) {
          callback(policyError('响应压缩内容超过大小限制', 'NETWORK_RESPONSE_ENCODED_TOO_LARGE'));
          return;
        }
        callback(null, chunk);
      }
    })
    : null;
  if (encodedGuard) {
    guardResponseBody(encodedGuard);
    response.body.on('error', (error) => encodedGuard.destroy(error));
  }
  const guardedResponse = encodedGuard ? { ...response, body: response.body.pipe(encodedGuard) } : response;
  const body = decodedBody(guardedResponse);
  let webReader = null;
  try {
    if (typeof body?.getReader === 'function') {
      webReader = body.getReader();
      while (true) {
        const { value: chunk, done } = await webReader.read();
        if (done) break;
        const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += piece.length;
        if (size > limit) throw policyError('响应内容超过大小限制', 'NETWORK_RESPONSE_TOO_LARGE');
        chunks.push(piece);
      }
    } else {
      for await (const chunk of body) {
        const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += piece.length;
        if (size > limit) throw policyError('响应内容超过大小限制', 'NETWORK_RESPONSE_TOO_LARGE');
        chunks.push(piece);
      }
    }
    const streamError = responseStreamError(response.body) || responseStreamError(body);
    if (streamError) throw streamError;
  } catch (error) {
    if (webReader) await cancelWebReaderSafely(webReader, error?.message || 'Read aborted', body);
    else body.destroy?.();
    encodedGuard?.destroy?.();
    if (!webReader) response.body?.destroy?.();
    throw error;
  }
  return Buffer.concat(chunks, size);
}

async function readTextBounded(response, maxBytes) {
  return (await readBufferBounded(response, maxBytes)).toString('utf8');
}

function childPolicyFromFetch(fetched, fallbackUrl = '') {
  const rootUrl = fetched?.network?.url?.toString?.() || fetched?.url || fallbackUrl;
  return fetched?.network?.hasPrivateAddress
    ? privateFeedChildPolicy(rootUrl, fetched?.network?.addresses || [])
    : derivedPublicPolicy();
}

async function childPolicyForRoot(rootUrl, options = {}) {
  const timeoutMs = Math.max(10, Math.min(Number(options.timeoutMs) || 5000, 30000));
  const controller = new AbortController();
  const externalSignal = options.signal;
  const abortFromExternal = () => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener?.('abort', abortFromExternal, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const inspected = await inspectTarget(rootUrl, explicitFeedRootPolicy(rootUrl), {
      ...options,
      signal: controller.signal
    });
    return inspected.hasPrivateAddress
      ? privateFeedChildPolicy(inspected.url.toString(), inspected.addresses)
      : derivedPublicPolicy();
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
    return derivedPublicPolicy();
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener?.('abort', abortFromExternal);
  }
}

module.exports = {
  POLICY_MODES,
  DEFAULT_MAX_REDIRECTS,
  isRestrictedAddress,
  isBenchmarkAddress,
  isPotentiallyPrivateHostname,
  explicitFeedRootPolicy,
  derivedPublicPolicy,
  privateFeedChildPolicy,
  inspectTarget,
  fetchWithPolicy,
  readBufferBounded,
  readTextBounded,
  childPolicyFromFetch,
  childPolicyForRoot,
  configureSystemProxyTransport,
  discardResponseBody,
  nativeRequestWithHttp2Fallback
};
