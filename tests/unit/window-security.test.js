const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  isExternalHttpUrl,
  isAllowedWebviewUrl,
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
  denySessionPermissions,
  createRendererRequestGuard,
  installRendererRequestGuard
} = require('../../src/main/window-security');

test('allows only http and https URLs for external navigation and webviews', () => {
  for (const url of ['https://example.com/article', 'http://example.com/feed']) {
    assert.equal(isExternalHttpUrl(url), true);
    assert.equal(isAllowedWebviewUrl(url), true);
  }
  for (const url of ['javascript:alert(1)', 'file:///tmp/secret', 'data:text/html,test', 'tidings://open', 'not a url', 'https://user:pass@example.com/private']) {
    assert.equal(isExternalHttpUrl(url), false);
    assert.equal(isAllowedWebviewUrl(url), false);
  }
  for (const url of ['http://127.0.0.1/admin', 'http://[::1]/', 'http://localhost/private']) {
    assert.equal(isExternalHttpUrl(url), true);
    assert.equal(isAllowedWebviewUrl(url), false);
    assert.equal(isAllowedWebviewUrl(url, { allowPrivate: true }), true);
  }
});

test('trusts IPC only from the top frame of the exact local renderer window', () => {
  const baseDir = path.resolve('/tmp/tidings-app');
  const sender = { isDestroyed: () => false };
  const frame = { url: trustedRendererUrl(baseDir) };
  sender.mainFrame = frame;
  const browserWindowApi = { fromWebContents: (value) => value === sender ? { isDestroyed: () => false } : null };
  assert.equal(isTrustedIpcSender({ sender, senderFrame: frame }, baseDir, browserWindowApi), true);
  assert.equal(isTrustedIpcSender({ sender, senderFrame: { url: frame.url } }, baseDir, browserWindowApi), false);
  assert.equal(isTrustedIpcSender({ sender, senderFrame: { url: 'https://example.com/' } }, baseDir, browserWindowApi), false);
  assert.equal(isTrustedIpcSender({ sender: { ...sender, isDestroyed: () => true }, senderFrame: frame }, baseDir, browserWindowApi), false);
});

test('installs deny-by-default Chromium permission handlers', () => {
  let checkHandler;
  let requestHandler;
  denySessionPermissions({
    setPermissionCheckHandler: (handler) => { checkHandler = handler; },
    setPermissionRequestHandler: (handler) => { requestHandler = handler; }
  });
  assert.equal(checkHandler({}, 'camera', 'https://example.com'), false);
  let allowed = true;
  requestHandler({}, 'notifications', (value) => { allowed = value; });
  assert.equal(allowed, false);
});

test('rejects private literal and DNS-resolved requests from renderer and webview sessions', async () => {
  let handler;
  let filter;
  installRendererRequestGuard({
    webRequest: {
      onBeforeRequest: (value, callback) => {
        filter = value;
        handler = callback;
      }
    }
  }, {
    lookup: async (hostname) => {
      if (hostname === 'rebind.example') return [{ address: '127.0.0.1', family: 4 }];
      if (hostname === 'mapped.example') return [{ address: '::ffff:127.0.0.1', family: 6 }];
      return [{ address: '93.184.216.34', family: 4 }];
    }
  });
  assert.deepEqual(filter.urls, ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*']);
  const check = (url) => new Promise((resolve) => handler({ url }, resolve));
  for (const url of [
    'http://127.0.0.1/admin',
    'http://localhost:8080/',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/secret',
    'http://192.168.1.2/camera',
    'ws://127.0.0.1:9090/socket',
    'wss://rebind.example/socket',
    'https://rebind.example/admin',
    'https://mapped.example/admin'
  ]) {
    const result = await check(url);
    assert.deepEqual(result, { cancel: true }, url);
  }
  const publicResult = await check('https://cdn.example.com/image.png');
  assert.deepEqual(publicResult, { cancel: false });
  assert.deepEqual(await check('https://93.184.216.34/image.png'), { cancel: false });
});

test('bounds DNS guard cache and revalidates hosts after TTL expiry', async () => {
  let lookups = 0;
  let rebound = false;
  const guard = createRendererRequestGuard({
    ttlMs: 20,
    maxHosts: 2,
    lookup: async () => {
      lookups += 1;
      return [{ address: rebound ? '127.0.0.1' : '93.184.216.34', family: 4 }];
    }
  });
  assert.equal(await guard.allowed('https://a.example/one'), true);
  assert.equal(await guard.allowed('https://b.example/two'), true);
  assert.equal(await guard.allowed('https://c.example/three'), true);
  assert.equal(guard.cacheSize(), 2);
  const beforeCached = lookups;
  assert.equal(await guard.allowed('https://c.example/four'), true);
  assert.equal(lookups, beforeCached);
  await new Promise((resolve) => setTimeout(resolve, 30));
  rebound = true;
  assert.equal(await guard.allowed('https://c.example/five'), false);
});

test('lets an isolated original webview retry transient DNS and explicitly allowed same-origin private requests', async () => {
  const lookup = async (hostname) => {
    if (hostname === 'dns-failure.example') {
      throw Object.assign(new Error('temporary DNS failure'), { code: 'EAI_AGAIN' });
    }
    if (hostname === 'fake-ip.example') return [{ address: '198.18.0.9', family: 4 }];
    if (hostname === 'rebind.example') return [{ address: '192.168.1.8', family: 4 }];
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const strictGuard = createRendererRequestGuard({ lookup });
  const originalViewGuard = createRendererRequestGuard({
    lookup,
    allowValidationUnavailable: true,
    allowedOrigins: ['http://127.0.0.1:8080/article']
  });

  assert.equal(await strictGuard.allowed('https://dns-failure.example/article'), false);
  assert.equal(await strictGuard.allowed('https://fake-ip.example/article'), false);
  assert.equal(await originalViewGuard.allowed('https://dns-failure.example/article'), true);
  assert.equal(await originalViewGuard.allowed('https://fake-ip.example/article'), true);
  assert.equal(await originalViewGuard.allowed('https://rebind.example/admin'), false);
  assert.equal(await originalViewGuard.allowed('http://127.0.0.1:8080/admin'), true);
  assert.equal(await originalViewGuard.allowed('http://127.0.0.1:8081/admin'), false);
  assert.equal(await originalViewGuard.allowed('https://user:pass@public.example/private'), false);
  originalViewGuard.releaseOrigins(['http://127.0.0.1:8080/other']);
  assert.equal(await originalViewGuard.allowed('http://127.0.0.1:8080/admin'), false);
});

test('binds webviews to exact stored original or embed URLs with autoplay as the only mutable parameter', () => {
  const entries = [{
    id: 'entry-1',
    link: 'https://news.example.com/article?id=42',
    embedUrl: 'https://www.youtube-nocookie.com/embed/abc123?rel=0&playsinline=1&autoplay=0'
  }, {
    id: 'private-entry',
    link: 'http://127.0.0.1/admin'
  }];

  assert.deepEqual(matchesStoredWebviewUrl(entries[0].link, entries), {
    entryId: 'entry-1',
    kind: 'original',
    url: entries[0].link
  });
  assert.equal(matchesStoredWebviewUrl('https://news.example.com/article?id=43', entries), null);
  assert.equal(matchesStoredWebviewUrl('https://news.example.com/other?id=42', entries), null);
  assert.deepEqual(matchesStoredWebviewUrl('http://127.0.0.1/admin', entries), {
    entryId: 'private-entry',
    kind: 'original',
    url: 'http://127.0.0.1/admin'
  });

  const allowedEmbed = matchesStoredWebviewUrl(
    'https://www.youtube-nocookie.com/embed/abc123?rel=0&playsinline=1&autoplay=1',
    entries
  );
  assert.equal(allowedEmbed?.entryId, 'entry-1');
  assert.equal(allowedEmbed?.kind, 'embed');
  assert.equal(matchesStoredWebviewUrl(
    'https://www.youtube-nocookie.com/embed/abc123?rel=0&playsinline=1&autoplay=1&evil=1',
    entries
  ), null);
  assert.equal(matchesStoredWebviewUrl(
    'https://www.youtube-nocookie.com/embed/abc123?rel=0&playsinline=1&autoplay=1&autoplay=evil',
    entries
  ), null);
  assert.equal(matchesStoredWebviewUrl(
    'https://www.youtube-nocookie.com/embed/forged?rel=0&playsinline=1&autoplay=1',
    entries
  ), null);
  assert.equal(matchesStoredWebviewUrl(
    'http://www.youtube-nocookie.com/embed/abc123?rel=0&playsinline=1',
    [{ id: 'http-embed', embedUrl: 'http://www.youtube-nocookie.com/embed/abc123?rel=0&playsinline=1' }]
  ), null);
  assert.equal(matchesStoredWebviewUrl(
    'https://player.example.com/embed/abc123',
    [{ id: 'unknown-provider', embedUrl: 'https://player.example.com/embed/abc123' }]
  ), null);
});

test('binds validation to the requested entry before matching duplicate stored URLs', () => {
  const entries = [{
    id: 'newer-duplicate',
    link: 'https://news.example.com/article?id=42'
  }, {
    id: 'requested-entry',
    link: 'https://news.example.com/article?id=42',
    embedUrl: 'https://www.youtube-nocookie.com/embed/abc123?rel=0&autoplay=0'
  }];

  assert.deepEqual(matchesStoredWebviewTarget(
    'requested-entry',
    'original',
    entries[1].link,
    entries
  ), {
    entryId: 'requested-entry',
    kind: 'original',
    url: entries[1].link
  });
  assert.equal(matchesStoredWebviewTarget('missing-entry', 'original', entries[1].link, entries), null);
  assert.equal(matchesStoredWebviewTarget('requested-entry', 'embed', entries[1].link, entries), null);
  assert.equal(matchesStoredWebviewTarget('requested-entry', 'original', 'https://news.example.com/forged', entries), null);
});

test('allows same-origin navigation for stored originals while keeping embeds and cross-origin targets exact', () => {
  const target = {
    entryId: 'wechat-entry',
    kind: 'original',
    url: 'https://mp.weixin.qq.com/s?__biz=test&mid=42'
  };

  assert.equal(matchesAllowedWebviewNavigation(target.url, target)?.entryId, 'wechat-entry');
  assert.equal(matchesAllowedWebviewNavigation(
    'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?target_url=article',
    target
  )?.kind, 'original');
  assert.equal(isWechatVerificationNavigation(
    'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?target_url=article',
    target
  ), true);
  assert.equal(isWechatVerificationNavigation('https://mp.weixin.qq.com/other', target), false);
  assert.equal(matchesAllowedWebviewNavigation('https://example.com/collect', target), null);
  assert.equal(matchesAllowedWebviewNavigation('http://mp.weixin.qq.com/unsafe', target), null);
  assert.equal(matchesAllowedWebviewNavigation('https://sub.mp.weixin.qq.com/unsafe', target), null);

  const ordinary = { entryId: 'ordinary-entry', kind: 'original', url: 'https://news.example/article' };
  assert.equal(isWechatVerificationNavigation(
    'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?target_url=article',
    ordinary
  ), false);
  assert.equal(matchesAllowedWebviewNavigation('https://news.example/other', ordinary)?.entryId, 'ordinary-entry');
  assert.equal(matchesAllowedWebviewNavigation('https://other.example/article', ordinary), null);
  assert.equal(matchesAllowedWebviewNavigation(ordinary.url, ordinary)?.entryId, 'ordinary-entry');

  const privateOriginal = { entryId: 'private-entry', kind: 'original', url: 'http://127.0.0.1:8080/article' };
  assert.equal(matchesAllowedWebviewNavigation('http://127.0.0.1:8080/article/', privateOriginal)?.entryId, 'private-entry');
  assert.equal(matchesAllowedWebviewNavigation('http://127.0.0.1:8081/article', privateOriginal), null);
});

test('validates stored webview targets against current DNS before allowing them', async () => {
  const entries = [{ id: 'entry-1', link: 'https://news.example/article' }];
  assert.equal(await validateStoredWebviewUrl(entries[0].link, entries, {
    lookup: async () => [{ address: '127.0.0.1', family: 4 }]
  }), null);
  assert.equal((await validateStoredWebviewUrl(entries[0].link, entries, {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }]
  }))?.entryId, 'entry-1');
});

test('allows exact stored originals without DNS blocking while keeping embeds bound and publicly validated', async () => {
  const entries = [{
    id: 'entry-1',
    link: 'https://news.example/article',
    embedUrl: 'https://www.youtube-nocookie.com/embed/abc123?rel=0'
  }];
  assert.deepEqual(await validateStoredWebviewTarget('entry-1', 'original', entries[0].link, entries, {
    lookup: async () => [{ address: '192.168.1.8', family: 4 }]
  }), { allowed: true, code: '', target: { entryId: 'entry-1', kind: 'original', url: entries[0].link } });
  assert.deepEqual(await validateStoredWebviewTarget('entry-1', 'original', entries[0].link, entries, {
    lookup: async () => [{ address: '198.18.0.9', family: 4 }]
  }), { allowed: true, code: '', target: { entryId: 'entry-1', kind: 'original', url: entries[0].link } });
  assert.deepEqual(await validateStoredWebviewTarget('entry-1', 'original', entries[0].link, entries, {
    lookup: async () => { throw Object.assign(new Error('temporary DNS failure'), { code: 'EAI_AGAIN' }); }
  }), { allowed: true, code: '', target: { entryId: 'entry-1', kind: 'original', url: entries[0].link } });
  assert.deepEqual(await validateStoredWebviewTarget('entry-1', 'original', entries[0].link, entries, {
    lookup: async () => new Promise(() => {}),
    timeoutMs: 5
  }), { allowed: true, code: '', target: { entryId: 'entry-1', kind: 'original', url: entries[0].link } });
  assert.deepEqual(await validateStoredWebviewTarget('entry-1', 'original', 'https://news.example/forged', entries, {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }]
  }), { allowed: false, code: 'WEBVIEW_TARGET_MISMATCH', target: null });
  assert.deepEqual(await validateStoredWebviewTarget('entry-1', 'embed', entries[0].link, entries, {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }]
  }), { allowed: false, code: 'WEBVIEW_TARGET_MISMATCH', target: null });
  assert.deepEqual(await validateStoredWebviewTarget('entry-1', 'embed', entries[0].embedUrl, entries, {
    lookup: async () => [{ address: '192.168.1.8', family: 4 }]
  }), { allowed: false, code: 'WEBVIEW_TARGET_BLOCKED', target: null });

  const privateEntries = [{ id: 'private-entry', link: 'http://127.0.0.1/admin' }];
  assert.deepEqual(await validateStoredWebviewTarget(
    'private-entry',
    'original',
    privateEntries[0].link,
    privateEntries
  ), { allowed: true, code: '', target: { entryId: 'private-entry', kind: 'original', url: privateEntries[0].link } });
});

test('allows the exact packaged renderer file and rejects other file navigation', () => {
  const baseDir = path.resolve('/tmp/tidings-app');
  const trusted = trustedRendererUrl(baseDir);
  assert.equal(isTrustedRendererNavigation(trusted, baseDir), true);
  assert.equal(isTrustedRendererNavigation(`${trusted}#article-1`, baseDir), true);
  assert.equal(isTrustedRendererNavigation('file:///tmp/secret.html', baseDir), false);
  assert.equal(isTrustedRendererNavigation('https://example.com/', baseDir), false);
});

test('removes preload and enforces isolated sandboxed webview preferences', () => {
  const webPreferences = {
    nodeIntegration: true,
    nodeIntegrationInSubFrames: true,
    contextIsolation: false,
    sandbox: false,
    webSecurity: false,
    allowRunningInsecureContent: true,
    preload: '/tmp/evil.js',
    preloadURL: 'file:///tmp/evil.js'
  };
  const params = { allowpopups: true };

  hardenWebviewPreferences(webPreferences, params);

  assert.deepEqual(webPreferences, {
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false
  });
  assert.equal(params.allowpopups, false);
});
