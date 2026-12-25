const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const http2 = require('node:http2');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');
const { TidingsService } = require('../../src/main/app-service');
const { fetchText, fetchImageDataUrl, normalizeAssetUrl } = require('../../src/main/feed-service');
const {
  isRestrictedAddress,
  explicitFeedRootPolicy,
  derivedPublicPolicy,
  privateFeedChildPolicy,
  inspectTarget,
  fetchWithPolicy,
  readBufferBounded,
  readTextBounded,
  childPolicyForRoot,
  nativeRequestWithHttp2Fallback
} = require('../../src/main/network-policy');

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);

test('classifies local, private, link-local, mapped and public addresses', () => {
  for (const value of [
    '127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1',
    '::', '::1', '0:0:0:0:0:0:0:0', '0:0:0:0:0:0:0:1', '::2',
    'fc00::1', 'fe80::1', 'fe80::1%en0', '::ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1'
  ]) {
    assert.equal(isRestrictedAddress(value), true, value);
  }
  for (const value of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) {
    assert.equal(isRestrictedAddress(value), false, value);
  }
});

test('retries an HTTPS 403 over pinned HTTP/2 without broadening the approved addresses', async () => {
  const calls = [];
  let discarded = false;
  const target = new URL('https://feeds.example/top.rss');
  const addresses = [{ address: '93.184.216.34', family: 4 }];
  const result = await nativeRequestWithHttp2Fallback(target, { accept: 'application/rss+xml' }, null, addresses, {
    http1: async (_target, _headers, _signal, approved) => {
      calls.push({ protocol: 'http1', approved });
      return { status: 403, body: { destroy: () => { discarded = true; } } };
    },
    http2: async (_target, _headers, _signal, approved) => {
      calls.push({ protocol: 'http2', approved });
      return { ok: true, status: 200 };
    }
  });
  assert.equal(result.status, 200);
  assert.equal(discarded, true);
  assert.deepEqual(calls, [
    { protocol: 'http1', approved: addresses },
    { protocol: 'http2', approved: addresses }
  ]);
  await nativeRequestWithHttp2Fallback(target, {}, null, addresses, {
    http1: async () => assert.fail('a confirmed HTTP/2 origin must not repeat the rejected HTTP/1.1 request'),
    http2: async () => ({ ok: true, status: 200 })
  });
});

test('does not retry non-403, non-HTTPS or aborted native requests over HTTP/2', async () => {
  let retries = 0;
  const transports = {
    http1: async (target) => ({ status: target.protocol === 'https:' ? 404 : 403 }),
    http2: async () => { retries += 1; }
  };
  assert.equal((await nativeRequestWithHttp2Fallback(new URL('https://nonretry.example/missing'), {}, null, [], transports)).status, 404);
  assert.equal((await nativeRequestWithHttp2Fallback(new URL('http://nonretry.example/forbidden'), {}, null, [], transports)).status, 403);
  assert.equal(retries, 0);

  await assert.rejects(
    nativeRequestWithHttp2Fallback(new URL('https://aborted.example/forbidden'), {}, null, [], {
      http1: async () => ({ status: 403, body: { destroy() {} } }),
      http2: async () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }
    }),
    (error) => error.name === 'AbortError'
  );
});

test('keeps AbortSignal attached after HTTP/2 headers so a stalled body is destroyed', async (t) => {
  const server = http2.createServer();
  let serverStreamClosed = null;
  const streamClosed = new Promise((resolve) => { serverStreamClosed = resolve; });
  server.on('stream', (stream) => {
    stream.once('close', serverStreamClosed);
    stream.respond({ ':status': 200, 'content-type': 'application/xml' });
    stream.write('<opml>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  t.mock.method(tls, 'connect', () => net.connect({ host: '127.0.0.1', port }));
  const controller = new AbortController();
  const response = await nativeRequestWithHttp2Fallback(
    new URL('https://http2-body-stall.example/import'),
    {},
    controller.signal,
    [{ address: '93.184.216.34', family: 4 }],
    { http1: async () => ({ status: 403, body: { destroy() {} } }) }
  );
  const bodyRead = readTextBounded(response, 1024);

  controller.abort();

  await assert.rejects(
    Promise.race([
      bodyRead,
      new Promise((_, reject) => setTimeout(() => reject(new Error('HTTP/2 body remained stalled after abort')), 500))
    ]),
    (error) => error.name === 'AbortError' && error.code === 'ABORT_ERR'
  );
  await Promise.race([
    streamClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('server stream was not closed after abort')), 500))
  ]);
});

test('keeps explicit private feed roots while denying public-derived private targets', async () => {
  await inspectTarget('http://127.0.0.1:8080/rss.xml', explicitFeedRootPolicy('http://127.0.0.1:8080/rss.xml'));
  await assert.rejects(
    inspectTarget('http://127.0.0.1/admin', derivedPublicPolicy()),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
  await assert.rejects(
    inspectTarget('http://[::1]/admin', derivedPublicPolicy()),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
});

test('allows a private feed root host and public children while blocking other private hosts', async () => {
  const lookup = async (hostname) => [{
    address: hostname === 'public.example' ? '93.184.216.34' : '192.168.10.8',
    family: 4
  }];
  const policy = privateFeedChildPolicy('rss.lan', ['192.168.10.8']);
  await inspectTarget('http://rss.lan:8081/image.png', policy, { lookup });
  await inspectTarget('https://public.example/article', policy, { lookup });
  await assert.rejects(
    inspectTarget('http://admin.lan/image.png', policy, { lookup }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
});

test('pins URL-based private child policies to the configured exact origin', async () => {
  const policy = privateFeedChildPolicy('http://127.0.0.1:58452/api/greader.php', ['127.0.0.1']);
  await inspectTarget('http://127.0.0.1:58452/image-cache/article.png', policy);
  await assert.rejects(
    inspectTarget('http://127.0.0.1:58453/admin.png', policy),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
  await assert.rejects(
    inspectTarget('http://localhost:58452/admin.png', policy, {
      lookup: async () => [{ address: '127.0.0.1', family: 4 }]
    }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
});

test('rejects redirects from an approved private origin to another local port', async () => {
  const requested = [];
  const policy = privateFeedChildPolicy('http://127.0.0.1:58452/api/greader.php', ['127.0.0.1']);
  await assert.rejects(
    fetchWithPolicy('http://127.0.0.1:58452/image-cache/start.png', {
      policy,
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      fetchImpl: async (url) => {
        requested.push(url);
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:58453/private.png' }
        });
      }
    }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
  assert.deepEqual(requested, ['http://127.0.0.1:58452/image-cache/start.png']);
});

test('keeps the exact private origin when an explicit feed root becomes a child policy', async () => {
  const requested = [];
  await assert.rejects(
    fetchWithPolicy('http://127.0.0.1:58452/feed.xml', {
      policy: explicitFeedRootPolicy('http://127.0.0.1:58452/feed.xml'),
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      fetchImpl: async (url) => {
        requested.push(url);
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:58453/private.xml' }
        });
      }
    }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
  assert.deepEqual(requested, ['http://127.0.0.1:58452/feed.xml']);
});

test('pins a private feed child policy to the private addresses approved for that operation', async () => {
  const policy = privateFeedChildPolicy('rss.lan', ['192.168.10.8']);
  await inspectTarget('http://rss.lan/article', policy, {
    lookup: async () => [{ address: '192.168.10.8', family: 4 }]
  });
  await assert.rejects(
    inspectTarget('http://rss.lan/metadata', policy, {
      lookup: async () => [{ address: '127.0.0.1', family: 4 }]
    }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
});

test('fails closed when public DNS contains any restricted address', async () => {
  const lookup = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '10.0.0.8', family: 4 }
  ];
  await assert.rejects(
    inspectTarget('https://mixed.example/image.png', derivedPublicPolicy(), { lookup }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
});

test('uses an explicit system proxy transport for benchmark-range fake IP DNS without weakening private-address blocking', async () => {
  const requested = [];
  const systemProxyTransport = {
    resolveProxy: async () => 'PROXY 127.0.0.1:7890',
    fetch: async (url, options) => {
      requested.push({ url, options });
      return new Response('proxy-ok', {
        status: 200,
        headers: { 'content-type': 'text/plain' }
      });
    }
  };
  const result = await fetchText('https://fake-ip.example/feed', {
    networkPolicy: derivedPublicPolicy(),
    lookup: async () => [{ address: '198.18.0.42', family: 4 }],
    systemProxyTransport
  });
  assert.equal(result.text, 'proxy-ok');
  assert.equal(requested.length, 1);
  assert.equal(requested[0].options.redirect, 'manual');

  await assert.rejects(
    fetchText('https://private.example/feed', {
      networkPolicy: derivedPublicPolicy(),
      lookup: async () => [{ address: '192.168.1.20', family: 4 }],
      systemProxyTransport
    }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
});

test('lets a private feed fetch public cross-host content through a configured fake-IP proxy', async () => {
  const requested = [];
  const result = await fetchText('https://www.v2ex.com/t/123', {
    networkPolicy: privateFeedChildPolicy('rss.lan', ['192.168.10.8']),
    lookup: async () => [{ address: '198.18.0.88', family: 4 }],
    systemProxyTransport: {
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      fetch: async (url) => {
        requested.push(url);
        return new Response('public thread content', {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' }
        });
      }
    }
  });
  assert.equal(result.text, 'public thread content');
  assert.deepEqual(requested, ['https://www.v2ex.com/t/123']);
});

test('uses a configured system proxy for public DNS addresses instead of bypassing PAC rules', async () => {
  const requested = [];
  const result = await fetchText('https://public-proxy.example/feed', {
    networkPolicy: derivedPublicPolicy(),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    systemProxyTransport: {
      resolveProxy: async () => 'HTTPS 127.0.0.1:7890; DIRECT',
      fetch: async (url, options) => {
        requested.push({ url, options });
        return new Response('proxied-public', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
    }
  });
  assert.equal(result.text, 'proxied-public');
  assert.equal(requested.length, 1);
});

test('lets a configured proxy resolve public hostnames when local DNS is unavailable', async () => {
  const dnsFailure = Object.assign(new Error('getaddrinfo ENOTFOUND overseas.example'), { code: 'ENOTFOUND' });
  const requested = [];
  const transport = {
    resolveProxy: async () => 'SOCKS5 127.0.0.1:7891',
    fetch: async (url) => {
      requested.push(url);
      return new Response('resolved by proxy', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' }
      });
    }
  };
  const result = await fetchText('https://overseas.example/feed', {
    networkPolicy: derivedPublicPolicy(),
    lookup: async () => { throw dnsFailure; },
    systemProxyTransport: transport
  });
  assert.equal(result.text, 'resolved by proxy');
  assert.deepEqual(requested, ['https://overseas.example/feed']);

  await assert.rejects(
    fetchText('https://direct-dns-failure.example/feed', {
      networkPolicy: derivedPublicPolicy(),
      lookup: async () => { throw dnsFailure; },
      systemProxyTransport: {
        resolveProxy: async () => 'DIRECT',
        fetch: async () => assert.fail('DIRECT must not bypass failed DNS validation')
      }
    }),
    (error) => error.code === 'NETWORK_SYSTEM_PROXY_REQUIRED'
  );
  await assert.rejects(
    fetchText('http://rss.lan/private', {
      networkPolicy: privateFeedChildPolicy('rss.lan', ['192.168.10.8']),
      lookup: async () => { throw dnsFailure; },
      systemProxyTransport: transport
    }),
    (error) => error.code === 'ENOTFOUND'
  );
});

test('revalidates a Chromium HSTS upgrade instead of surfacing Redirect was cancelled', async () => {
  const requested = [];
  const result = await fetchText('http://forum.example/thread', {
    networkPolicy: privateFeedChildPolicy('rss.lan'),
    headers: {
      Authorization: 'Bearer private',
      Referer: 'http://forum.example/source',
      'If-None-Match': '"revision-7"',
      'If-Modified-Since': 'Sun, 23 Aug 2026 08:00:00 GMT'
    },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    systemProxyTransport: {
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      fetch: async (url, options) => {
        requested.push({ url, headers: { ...options.headers } });
        if (url.startsWith('http:')) throw new Error('Redirect was cancelled');
        return new Response('secure forum thread', {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' }
        });
      }
    }
  });
  assert.equal(result.text, 'secure forum thread');
  assert.deepEqual(requested.map((item) => item.url), [
    'http://forum.example/thread',
    'https://forum.example/thread'
  ]);
  assert.equal(requested[1].headers.Authorization, undefined);
  assert.equal(requested[1].headers.Referer, undefined);
  assert.equal(requested[1].headers['If-None-Match'], undefined);
  assert.equal(requested[1].headers['If-Modified-Since'], undefined);
});

test('does not forward a POST body through a Chromium HTTP-to-HTTPS upgrade', async () => {
  const requested = [];
  await assert.rejects(
    fetchWithPolicy('http://login.example/session', {
      method: 'POST',
      body: 'Passwd=top-secret',
      policy: explicitFeedRootPolicy('http://login.example/session'),
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      systemProxyTransport: {
        resolveProxy: async () => 'PROXY 127.0.0.1:7890',
        fetch: async (url, options) => {
          requested.push({ url, body: options.body });
          throw new Error('Redirect was cancelled');
        }
      }
    }),
    (error) => error.code === 'NETWORK_POST_REDIRECT_DENIED'
  );
  assert.deepEqual(requested, [{ url: 'http://login.example/session', body: 'Passwd=top-secret' }]);
});

test('aborts when DNS or PAC resolution exceeds the request deadline', async () => {
  const dnsController = new AbortController();
  const dnsRequest = fetchWithPolicy('https://dns-stall.example/feed', {
    policy: derivedPublicPolicy(),
    lookup: () => new Promise(() => {}),
    signal: dnsController.signal
  });
  dnsController.abort();
  await assert.rejects(dnsRequest, (error) => error.name === 'AbortError');

  const proxyController = new AbortController();
  const proxyRequest = fetchWithPolicy('https://pac-stall.example/feed', {
    policy: derivedPublicPolicy(),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    signal: proxyController.signal,
    systemProxyTransport: {
      resolveProxy: () => new Promise(() => {}),
      fetch: async () => assert.fail('fetch must not start before PAC resolves')
    }
  });
  proxyController.abort();
  await assert.rejects(proxyRequest, (error) => error.name === 'AbortError');
});

test('bounds private-root DNS preflight even before the actual request starts', async () => {
  const startedAt = Date.now();
  await assert.rejects(
    childPolicyForRoot('http://dns-preflight-stall.example/rss.xml', {
      lookup: () => new Promise(() => {}),
      timeoutMs: 25
    }),
    (error) => error.name === 'AbortError' && error.code === 'ABORT_ERR'
  );
  assert.ok(Date.now() - startedAt < 1000);
});

test('keeps benchmark-range Fake-IP DIRECT requests in the Electron transport for TUN application rules', async (t) => {
  const nativeRequest = t.mock.method(https, 'request', () => assert.fail('Fake-IP DIRECT must stay in the Electron transport'));
  const transportCalls = [];

  const result = await fetchText('https://fake-ip-direct.example/feed', {
    networkPolicy: derivedPublicPolicy(),
    lookup: async () => [{ address: '198.19.0.8', family: 4 }],
    systemProxyTransport: {
      resolveProxy: async () => 'DIRECT',
      fetch: async (url, options) => {
        transportCalls.push({ url, options });
        return new Response('tun-direct-ok', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
    }
  });

  assert.equal(result.text, 'tun-direct-ok');
  assert.equal(nativeRequest.mock.callCount(), 0);
  assert.equal(transportCalls.length, 1);
  assert.equal(transportCalls[0].url, 'https://fake-ip-direct.example/feed');
  assert.equal(transportCalls[0].options.redirect, 'manual');
});

test('keeps real private addresses blocked when the system proxy resolves DIRECT', async (t) => {
  const nativeRequest = t.mock.method(http, 'request', () => assert.fail('private addresses must be rejected before requesting'));
  await assert.rejects(
    fetchText('http://private-direct.example/feed', {
      networkPolicy: derivedPublicPolicy(),
      lookup: async () => [{ address: '192.168.1.20', family: 4 }],
      systemProxyTransport: {
        resolveProxy: async () => 'DIRECT',
        fetch: async () => assert.fail('private addresses must not use the proxy transport')
      }
    }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
  assert.equal(nativeRequest.mock.callCount(), 0);
});

test('checks every manual redirect and rejects a public-to-private hop', async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    return {
      status: 302,
      ok: false,
      url,
      headers: { get: (name) => name === 'location' ? 'http://127.0.0.1/metadata' : '' },
      body: { destroy() {} }
    };
  };
  await assert.rejects(
    fetchWithPolicy('https://public.example/feed', {
      policy: derivedPublicPolicy(),
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl
    }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
  assert.deepEqual(requested, ['https://public.example/feed']);

  requested.length = 0;
  await assert.rejects(
    fetchWithPolicy('https://public.example/feed', {
      policy: explicitFeedRootPolicy('https://public.example/feed'),
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl
    }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
  assert.deepEqual(requested, ['https://public.example/feed']);
});

test('honors maxRedirects zero without following the first redirect', async () => {
  const requested = [];
  await assert.rejects(
    fetchWithPolicy('https://public.example/feed', {
      policy: derivedPublicPolicy(),
      maxRedirects: 0,
      fetchImpl: async (url) => {
        requested.push(url);
        return {
          status: 302,
          ok: false,
          url,
          headers: { get: (name) => name === 'location' ? '/next' : '' },
          body: { destroy() {} }
        };
      }
    }),
    (error) => error.code === 'NETWORK_TOO_MANY_REDIRECTS'
  );
  assert.deepEqual(requested, ['https://public.example/feed']);
});

test('strips resource-bound validators whenever a redirect changes URL', async () => {
  const requestHeaders = {
    Accept: 'application/rss+xml',
    Authorization: 'Bearer secret',
    Cookie: 'session=secret',
    Referer: 'https://feeds.example/source',
    'If-None-Match': '"revision-7"',
    'If-Modified-Since': 'Sun, 23 Aug 2026 08:00:00 GMT'
  };
  const run = async (location) => {
    const calls = [];
    await fetchWithPolicy('https://feeds.example/start.xml', {
      policy: derivedPublicPolicy(),
      headers: requestHeaders,
      fetchImpl: async (url, options) => {
        calls.push({ url, headers: { ...options.headers } });
        if (calls.length === 1) {
          return {
            ok: false,
            status: 302,
            url,
            headers: { get: (name) => String(name).toLowerCase() === 'location' ? location : '' },
            body: { destroy() {} }
          };
        }
        return { ok: true, status: 200, url, headers: { get: () => '' }, body: null };
      }
    });
    return calls;
  };

  const crossOrigin = await run('https://cdn.example/feed.xml');
  assert.equal(crossOrigin[1].headers.Accept, 'application/rss+xml');
  for (const name of ['Authorization', 'Cookie', 'Referer', 'If-None-Match', 'If-Modified-Since']) {
    assert.equal(crossOrigin[1].headers[name], undefined, name);
  }

  const sameOrigin = await run('/canonical.xml');
  assert.equal(sameOrigin[1].headers.Accept, 'application/rss+xml');
  assert.equal(sameOrigin[1].headers.Authorization, 'Bearer secret');
  assert.equal(sameOrigin[1].headers.Cookie, 'session=secret');
  assert.equal(sameOrigin[1].headers.Referer, 'https://feeds.example/source');
  assert.equal(sameOrigin[1].headers['If-None-Match'], undefined);
  assert.equal(sameOrigin[1].headers['If-Modified-Since'], undefined);
});

test('sends POST bodies through the pinned native transport and preserves them on same-origin 307 redirects', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url === '/login') {
        res.writeHead(307, { location: '/session' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('OK');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/login`;
  try {
    const response = await fetchWithPolicy(url, {
      method: 'POST',
      body: 'Email=alice&Passwd=secret',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      policy: explicitFeedRootPolicy(url)
    });
    assert.equal(await readTextBounded(response, 16), 'OK');
    assert.deepEqual(requests, [
      { method: 'POST', url: '/login', body: 'Email=alice&Passwd=secret' },
      { method: 'POST', url: '/session', body: 'Email=alice&Passwd=secret' }
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('fails closed for unsafe POST redirects without forwarding credentials or bodies', async () => {
  for (const fixture of [
    { status: 302, location: '/other' },
    { status: 307, location: 'https://other.example/session' }
  ]) {
    const requested = [];
    await assert.rejects(
      fetchWithPolicy('https://public.example/login', {
        method: 'POST',
        body: 'Passwd=top-secret',
        headers: { authorization: 'GoogleLogin auth=secret' },
        policy: derivedPublicPolicy(),
        fetchImpl: async (url, options) => {
          requested.push({ url, options });
          return {
            status: fixture.status,
            ok: false,
            url,
            headers: { get: (name) => name === 'location' ? fixture.location : '' },
            body: { destroy() {} }
          };
        }
      }),
      (error) => error.code === 'NETWORK_POST_REDIRECT_DENIED'
    );
    assert.equal(requested.length, 1);
    assert.equal(requested[0].options.body, 'Passwd=top-secret');
  }
});

test('aborts bounded reads before retaining an oversized streamed response', async () => {
  const body = Readable.from([Buffer.alloc(4), Buffer.alloc(4)]);
  const response = { headers: { get: () => '' }, body };
  await assert.rejects(readBufferBounded(response, 6), (error) => error.code === 'NETWORK_RESPONSE_TOO_LARGE');
  assert.equal(body.destroyed, true);
});

test('reads exact bytes from chunked Buffer and Uint8Array views at the size limit', async () => {
  const fixtures = [
    {
      name: 'Buffer',
      chunks: [
        Buffer.from([99, 0, 255, 65, 98]).subarray(1, 4),
        Buffer.from([97, 66, 128, 100]).subarray(1, 3)
      ],
      expected: Buffer.from([0, 255, 65, 66, 128])
    },
    {
      name: 'Uint8Array',
      chunks: [
        new Uint8Array([99, 1, 2, 255, 98]).subarray(1, 4),
        new Uint8Array([97, 3, 4, 100]).subarray(1, 3)
      ],
      expected: Buffer.from([1, 2, 255, 3, 4])
    }
  ];

  for (const { name, chunks, expected } of fixtures) {
    const result = await readBufferBounded(
      { headers: { get: () => '' }, body: Readable.from(chunks) },
      expected.length
    );
    assert.deepEqual(result, expected, name);
  }
});

test('enforces the streamed size limit for chunked Buffer and Uint8Array views', async () => {
  const chunkSets = [
    [Buffer.from([99, 1, 2]).subarray(1), Buffer.from([3, 4])],
    [new Uint8Array([99, 1, 2]).subarray(1), new Uint8Array([3, 4])]
  ];

  for (const chunks of chunkSets) {
    const body = Readable.from(chunks);
    await assert.rejects(
      readBufferBounded({ headers: { get: () => '' }, body }, 3),
      (error) => error.code === 'NETWORK_RESPONSE_TOO_LARGE'
    );
    assert.equal(body.destroyed, true);
  }
});

test('enforces independent encoded and decoded budgets for compressed streams', async () => {
  const decodedBomb = zlib.gzipSync(Buffer.alloc(8192, 97));
  const decodedUpstream = Readable.from([decodedBomb]);
  const decodedResponse = {
    headers: { get: (name) => String(name).toLowerCase() === 'content-encoding' ? 'gzip' : '' },
    body: decodedUpstream
  };
  await assert.rejects(
    readBufferBounded(decodedResponse, 1024, { maxEncodedBytes: decodedBomb.length + 1 }),
    (error) => error.code === 'NETWORK_RESPONSE_TOO_LARGE'
  );
  assert.equal(decodedUpstream.destroyed, true);

  const encodedUpstream = Readable.from(Array.from({ length: 32 }, () => zlib.gzipSync(Buffer.alloc(0))));
  const encodedResponse = {
    headers: { get: (name) => String(name).toLowerCase() === 'content-encoding' ? 'gzip' : '' },
    body: encodedUpstream
  };
  await assert.rejects(
    readBufferBounded(encodedResponse, 1024, { maxEncodedBytes: 64 }),
    (error) => error.code === 'NETWORK_RESPONSE_ENCODED_TOO_LARGE'
  );
  assert.equal(encodedUpstream.destroyed, true);

  const decodedWebBody = new Response(Buffer.from('safe')).body;
  const decodedWebResponse = await readBufferBounded({
    headers: { get: (name) => String(name).toLowerCase() === 'content-encoding' ? 'gzip' : '' },
    body: decodedWebBody
  }, 1024, { maxEncodedBytes: 1 });
  assert.equal(decodedWebResponse.toString('utf8'), 'safe');
});

test('captures a response stream error before the bounded reader attaches', async () => {
  const body = new Readable({ read() {} });
  const response = await fetchWithPolicy('https://stream-error.example/feed', {
    policy: derivedPublicPolicy(),
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      url,
      headers: { get: () => '' },
      body
    })
  });
  assert.ok(body.listenerCount('error') > 0, 'response must be guarded before it is returned');
  const failure = new Error('socket reset after headers');
  failure.code = 'ECONNRESET';
  body.emit('error', failure);
  await assert.rejects(readBufferBounded(response, 1024), (error) => error.code === 'ECONNRESET');
});

test('closes a non-ending HTTP error response instead of leaking its socket', async () => {
  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.write('not found');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/never-ends`;
  try {
    await assert.rejects(
      fetchText(url, { timeoutMs: 2000, networkPolicy: explicitFeedRootPolicy(url) }),
      /HTTP 404/
    );
    const deadline = Date.now() + 1000;
    while (sockets.size && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(sockets.size, 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('falls back across every validated DNS address when the first address is unreachable', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('fallback-ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://fallback.invalid:${server.address().port}/feed`;
  try {
    const result = await fetchText(url, {
      timeoutMs: 3000,
      networkPolicy: explicitFeedRootPolicy(url),
      lookup: async () => [
        { address: '127.0.0.2', family: 4 },
        { address: '127.0.0.1', family: 4 }
      ]
    });
    assert.equal(result.text, 'fallback-ok');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('falls back from an unreachable IPv6 candidate without leaking an uncaught request error', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('dual-stack-ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://dual-stack.invalid:${server.address().port}/feed`;
  try {
    const result = await fetchText(url, {
      timeoutMs: 3000,
      networkPolicy: explicitFeedRootPolicy(url),
      lookup: async () => [
        { address: '2001:db8::1', family: 6 },
        { address: '127.0.0.1', family: 4 }
      ]
    });
    assert.equal(result.text, 'dual-stack-ok');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('closes a non-image response before rejecting image proxy validation', async () => {
  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.write('<html>not an image');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/not-image`;
  try {
    await assert.rejects(
      fetchImageDataUrl(url, { timeoutMs: 2000, networkPolicy: explicitFeedRootPolicy(url) }),
      /响应不是图片/
    );
    const deadline = Date.now() + 1000;
    while (sockets.size && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(sockets.size, 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('accepts valid image bytes when Content-Type is empty or generic', async () => {
  for (const contentType of ['', 'application/octet-stream']) {
    const result = await fetchImageDataUrl('https://cdn.example/asset', {
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        url,
        headers: { get: (name) => name === 'content-type' ? contentType : '' },
        arrayBuffer: async () => ONE_PIXEL_PNG
      })
    });
    assert.equal(result.mime, 'image/png');
  }
});

test('uses the active browser user agent for generic image fallback requests', async () => {
  let requestedHeaders = null;
  const userAgent = 'Mozilla/5.0 Tidings/1.1.16 Chrome/150.0.0.0 Electron/43.1.0';
  const result = await fetchImageDataUrl('https://images.example/cover.png', {
    userAgent,
    fetchImpl: async (_url, options) => {
      requestedHeaders = options.headers;
      return {
        ok: true,
        status: 200,
        url: _url,
        headers: { get: (name) => name === 'content-type' ? 'image/png' : '' },
        arrayBuffer: async () => ONE_PIXEL_PNG
      };
    }
  });

  assert.equal(result.mime, 'image/png');
  assert.equal(requestedHeaders['user-agent'], userAgent);
});

test('loads validated Fake-IP images through the Electron transport when the proxy rule is DIRECT', async () => {
  const requested = [];
  const result = await fetchImageDataUrl('https://images.example/cover.png', {
    networkPolicy: derivedPublicPolicy(),
    lookup: async () => [{ address: '198.18.0.91', family: 4 }],
    systemProxyTransport: {
      resolveProxy: async () => 'DIRECT',
      fetch: async (url, options) => {
        requested.push({ url, options });
        return new Response(ONE_PIXEL_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      }
    }
  });
  assert.equal(result.mime, 'image/png');
  assert.equal(requested.length, 1);
  assert.equal(requested[0].url, 'https://images.example/cover.png');
  assert.equal(requested[0].options.redirect, 'manual');
});

test('limits image proxy referrers to strict-origin-when-cross-origin semantics', async () => {
  const requestedHeaders = [];
  const fetchImpl = async (_url, options) => {
    requestedHeaders.push(options.headers);
    return {
      ok: true,
      status: 200,
      url: _url,
      headers: { get: (name) => name === 'content-type' ? 'image/png' : '' },
      arrayBuffer: async () => ONE_PIXEL_PNG
    };
  };
  const request = (url, referrer) => fetchImageDataUrl(url, { referrer, fetchImpl });

  await request('https://cdn.example/image.png', 'https://reader.example/private/story?token=secret#comments');
  assert.equal(requestedHeaders.at(-1).referer, 'https://reader.example/');

  await request('https://reader.example/image.png', 'https://user:password@reader.example/private/story?token=secret#comments');
  assert.equal(requestedHeaders.at(-1).referer, 'https://reader.example/private/story?token=secret');

  await request('http://cdn.example/image.png', 'https://reader.example/private/story?token=secret');
  assert.equal(requestedHeaders.at(-1).referer, undefined);

  await request('https://cdn.example/image.png', 'not a URL');
  assert.equal(requestedHeaders.at(-1).referer, undefined);
});

test('authorizes image proxy requests from the stored entry and rejects forged URLs', async () => {
  const requestCounts = new Map();
  const server = http.createServer((req, res) => {
    requestCounts.set(req.url, (requestCounts.get(req.url) || 0) + 1);
    res.setHeader('content-type', 'image/png');
    if (req.url === '/slow.png') {
      res.write(ONE_PIXEL_PNG.subarray(0, 8));
      const timer = setInterval(() => res.write(Buffer.alloc(32)), 20);
      res.on('close', () => clearInterval(timer));
      return;
    }
    res.end(ONE_PIXEL_PNG);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const repairedImageUrl = `${root}/repaired.png`;
  const persistedImageUrl = `${root}/p/fl_progressive:steep/${encodeURIComponent(repairedImageUrl)}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-image-policy-'));
  try {
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({ title: 'Private feed', xmlUrl: `${root}/feed.xml` });
    service.store.upsertEntries(feed.id, [{
      id: 'private-image-entry',
      title: 'Private image',
      link: `${root}/article`,
      imageUrl: `${root}/image.png`,
      body: [
        { t: 'img', src: `${root}/image.png` },
        { t: 'img', src: persistedImageUrl },
        { t: 'img', src: `${root}/slow.png` },
        ...Array.from({ length: 25 }, (_, index) => ({ t: 'img', src: `${root}/cache-${index}.png` }))
      ],
      attachments: {
        forumComments: {
          status: 'ok',
          comments: [{
            body: [
              { t: 'p', src: `${root}/ignored-text-block.png`, zh: 'not an image block' },
              { t: 'img', src: `${root}/comment.png` }
            ]
          }]
        },
        untrusted: { body: [{ t: 'img', src: `${root}/untrusted-attachment.png` }] }
      }
    }]);
    const result = await service.fetchImageDataUrl(`${root}/image.png`, { entryId: 'private-image-entry' });
    assert.match(result.dataUrl, /^data:image\/png;base64,/);
    assert.equal(normalizeAssetUrl(persistedImageUrl), repairedImageUrl);
    assert.equal(service.getEntryDetail('private-image-entry').body[1].src, repairedImageUrl);
    const repaired = await service.fetchImageDataUrl(repairedImageUrl, { entryId: 'private-image-entry' });
    assert.match(repaired.dataUrl, /^data:image\/png;base64,/);
    const [firstComment, secondComment] = await Promise.all([
      service.fetchImageDataUrl(`${root}/comment.png`, { entryId: 'private-image-entry' }),
      service.fetchImageDataUrl(`${root}/comment.png`, { entryId: 'private-image-entry' })
    ]);
    assert.match(firstComment.dataUrl, /^data:image\/png;base64,/);
    assert.equal(secondComment.dataUrl, firstComment.dataUrl);
    assert.equal(requestCounts.get('/comment.png'), 1);
    await service.fetchImageDataUrl(`${root}/comment.png`, { entryId: 'private-image-entry' });
    assert.equal(requestCounts.get('/comment.png'), 1);
    await assert.rejects(
      service.fetchImageDataUrl(`${root}/admin.png`, { entryId: 'private-image-entry' }),
      (error) => error.code === 'IMAGE_URL_NOT_IN_ENTRY'
    );
    await assert.rejects(
      service.fetchImageDataUrl(`${root}/ignored-text-block.png`, { entryId: 'private-image-entry' }),
      (error) => error.code === 'IMAGE_URL_NOT_IN_ENTRY'
    );
    await assert.rejects(
      service.fetchImageDataUrl(`${root}/untrusted-attachment.png`, { entryId: 'private-image-entry' }),
      (error) => error.code === 'IMAGE_URL_NOT_IN_ENTRY'
    );

    const slowRequest = service.fetchImageDataUrl(`${root}/slow.png`, {
      entryId: 'private-image-entry',
      requestId: 'old-generation:1',
      timeoutMs: 5000
    });
    while (!requestCounts.get('/slow.png')) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(service.cancelImageRequests('new-generation'), { canceled: 1 });
    await assert.rejects(slowRequest, (error) => ['ABORT_ERR', 'IMAGE_TIMEOUT'].includes(error.code) || error.name === 'AbortError');
    assert.equal(service.imageRequestControllers.size, 0);
    assert.equal(service.imageResultTasks.size, 0);
    assert.equal([...service.imageResultCache.keys()].some((key) => key.includes('/slow.png')), false);

    const timeoutStartedAt = Date.now();
    await assert.rejects(
      service.fetchImageDataUrl(`${root}/slow.png`, {
        entryId: 'private-image-entry',
        timeoutMs: 80
      }),
      (error) => error.code === 'IMAGE_TIMEOUT'
    );
    assert.ok(Date.now() - timeoutStartedAt < 1000);
    assert.equal(service.imageResultTasks.size, 0);
    assert.equal([...service.imageResultCache.keys()].some((key) => key.includes('/slow.png')), false);

    for (let index = 0; index < 25; index += 1) {
      await service.fetchImageDataUrl(`${root}/cache-${index}.png`, { entryId: 'private-image-entry' });
    }
    assert.equal(service.imageResultCache.size, 24);
    assert.ok(service.imageResultCacheBytes <= 32 * 1024 * 1024);
    assert.equal(service.imageResultTasks.size, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readBufferBounded safely cancels buffered Readable.toWeb streams without uncaught errors and tags transport', async () => {
  const { Readable } = require('node:stream');
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  try {
    const response = await fetchWithPolicy('https://proxy.example/large.xml', {
      policy: derivedPublicPolicy(),
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      systemProxyTransport: {
        resolveProxy: async () => 'PROXY 127.0.0.1:7890',
        fetch: async () => {
          const readable = new Readable({ read() {} });
          const body = Readable.toWeb(readable);
          readable.push(Buffer.alloc(32768, 0x41));
          readable.push(Buffer.alloc(32768, 0x42));
          readable.push(Buffer.alloc(32768, 0x43));
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/xml' }),
            body
          };
        }
      }
    });
    assert.equal(response.network.transport, 'electron-proxy');
    await assert.rejects(
      readBufferBounded(response, 16384),
      (error) => error.code === 'NETWORK_RESPONSE_TOO_LARGE'
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(uncaught, []);
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }
});
