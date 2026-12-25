const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { Readable } = require('node:stream');
const { threadId } = require('node:worker_threads');
const zlib = require('node:zlib');
const { FeedNetworkClient } = require('../../src/main/feed-network-client');
const { explicitFeedRootPolicy } = require('../../src/main/network-policy');

const serial = { concurrency: false };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate, message = 'condition was not reached', timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function closeServer(server) {
  server.closeAllConnections?.();
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

class FakeWorker extends EventEmitter {
  constructor() {
    super();
    this.messages = [];
    this.transferLists = [];
    this.refCalls = 0;
    this.unrefCalls = 0;
    this.terminateCalls = 0;
  }

  postMessage(message, transferList) {
    this.messages.push(message);
    this.transferLists.push(transferList);
  }

  ref() {
    this.refCalls += 1;
  }

  unref() {
    this.unrefCalls += 1;
  }

  terminate() {
    this.terminateCalls += 1;
    return Promise.resolve(0);
  }
}

function messagesOf(worker, type) {
  return worker.messages.filter((message) => message.type === type);
}

test('runs DIRECT requests in one persistent worker and transfers exact response bytes', serial, async (t) => {
  const payload = Buffer.from([0, 1, 2, 127, 128, 255]);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/rss+xml; charset=utf-8',
      etag: '"worker-revision"'
    });
    res.end(payload);
  });
  const baseUrl = await listen(server);
  const client = new FeedNetworkClient();
  t.after(async () => {
    await client.close();
    await closeServer(server);
  });

  let releases = 0;
  const admission = { release: () => { releases += 1; } };
  const first = await client.fetchBounded({
    url: `${baseUrl}/feed.xml`,
    policy: explicitFeedRootPolicy(`${baseUrl}/feed.xml`),
    maxDecodedBytes: payload.length,
    acquireBodyAdmission: async ({ byteSize }) => {
      assert.equal(byteSize, payload.length);
      return admission;
    }
  });
  const second = await client.fetchBounded({
    url: `${baseUrl}/again.xml`,
    policy: explicitFeedRootPolicy(`${baseUrl}/again.xml`),
    maxDecodedBytes: payload.length
  });

  assert.ok(first.body instanceof ArrayBuffer);
  assert.deepEqual(Buffer.from(first.body), payload);
  assert.equal(first.headers['content-type'], 'application/rss+xml; charset=utf-8');
  assert.equal(first.headers.etag, '"worker-revision"');
  assert.equal(first.parserAdmission, admission);
  assert.equal(releases, 0);
  assert.notEqual(first.workerThreadId, threadId);
  assert.ok(first.workerThreadId > 0);
  assert.equal(second.workerThreadId, first.workerThreadId);
});

test('returns 304 header metadata without reading or admitting a body', serial, async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(304, {
      etag: '"not-modified"',
      'last-modified': 'Wed, 26 Aug 2026 10:00:00 GMT',
      'x-ignored-private-header': 'not-forwarded'
    });
    res.end();
  });
  const baseUrl = await listen(server);
  const client = new FeedNetworkClient();
  t.after(async () => {
    await client.close();
    await closeServer(server);
  });
  let admissionCalls = 0;

  const result = await client.fetchBounded({
    url: `${baseUrl}/feed.xml`,
    policy: explicitFeedRootPolicy(`${baseUrl}/feed.xml`),
    acquireBodyAdmission: async () => {
      admissionCalls += 1;
      return { release() {} };
    }
  });

  assert.equal(result.status, 304);
  assert.equal(result.ok, false);
  assert.equal(result.body.byteLength, 0);
  assert.equal(result.headers.etag, '"not-modified"');
  assert.equal(result.headers['last-modified'], 'Wed, 26 Aug 2026 10:00:00 GMT');
  assert.equal(result.headers['x-ignored-private-header'], undefined);
  assert.equal(result.parserAdmission, null);
  assert.equal(admissionCalls, 0);
});

test('enforces decoded, encoded and declared response limits in the worker', serial, async (t) => {
  const decodedBomb = zlib.gzipSync(Buffer.alloc(4096, 97));
  const encodedBody = zlib.gzipSync(Buffer.from('encoded-budget'));
  const server = http.createServer((req, res) => {
    if (req.url === '/decoded') {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(decodedBomb);
      return;
    }
    if (req.url === '/encoded') {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.write(encodedBody.subarray(0, 8));
      res.end(encodedBody.subarray(8));
      return;
    }
    res.writeHead(200, { 'content-length': '4096' });
    res.end('not-read');
  });
  const baseUrl = await listen(server);
  const client = new FeedNetworkClient();
  t.after(async () => {
    await client.close();
    await closeServer(server);
  });
  const request = (path, options) => client.fetchBounded({
    url: `${baseUrl}${path}`,
    policy: explicitFeedRootPolicy(`${baseUrl}${path}`),
    ...options
  });

  await assert.rejects(
    request('/decoded', { maxDecodedBytes: 128, maxEncodedBytes: decodedBomb.length + 1 }),
    (error) => error.code === 'NETWORK_RESPONSE_TOO_LARGE'
  );
  await assert.rejects(
    request('/encoded', { maxDecodedBytes: 4096, maxEncodedBytes: 8 }),
    (error) => error.code === 'NETWORK_RESPONSE_ENCODED_TOO_LARGE'
  );
  await assert.rejects(
    request('/declared', { maxDecodedBytes: 128 }),
    (error) => error.code === 'NETWORK_RESPONSE_TOO_LARGE'
  );
});

test('brokers every proxy redirect hop and preserves network-policy header stripping', serial, async (t) => {
  const calls = [];
  const resolves = [];
  const client = new FeedNetworkClient({
    systemProxyTransport: {
      resolveProxy: async (url) => {
        resolves.push(url);
        return 'PROXY 127.0.0.1:7890';
      },
      fetch: async (url, options) => {
        calls.push({ url, options });
        if (calls.length === 1) {
          return {
            ok: false,
            status: 302,
            url,
            headers: new Headers({ location: '/canonical.xml' }),
            body: Readable.from([Buffer.from('discarded redirect')])
          };
        }
        return {
          ok: true,
          status: 200,
          url,
          headers: new Headers({ 'content-type': 'application/rss+xml', etag: '"next"' }),
          body: Readable.from([Buffer.from('<rss/>')]),
          arrayBuffer: async () => assert.fail('proxy responses must be streamed')
        };
      }
    },
    proxyChunkBytes: 3
  });
  t.after(() => client.close());
  const url = 'http://127.0.0.1:58452/start.xml';

  const result = await client.fetchBounded({
    url,
    policy: explicitFeedRootPolicy(url),
    headers: {
      Authorization: 'Bearer retained-on-same-origin',
      'If-None-Match': '"stale"',
      'If-Modified-Since': 'Tue, 25 Aug 2026 10:00:00 GMT'
    },
    maxDecodedBytes: 1024
  });

  assert.deepEqual(resolves, [url, 'http://127.0.0.1:58452/canonical.xml']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.redirect, 'manual');
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal(calls[0].options.cache, 'no-store');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer retained-on-same-origin');
  assert.equal(calls[1].options.headers['If-None-Match'], undefined);
  assert.equal(calls[1].options.headers['If-Modified-Since'], undefined);
  assert.equal(result.url, 'http://127.0.0.1:58452/canonical.xml');
  assert.equal(result.headers.etag, '"next"');
  assert.equal(Buffer.from(result.body).toString(), '<rss/>');
});

test('treats proxy Fetch bodies as decoded and removes stale encoding metadata', serial, async (t) => {
  const decoded = Buffer.from(`<rss>${'decoded-body'.repeat(256)}</rss>`);
  const encoded = zlib.gzipSync(decoded);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, {
      'content-encoding': 'gzip',
      'content-length': String(encoded.length),
      'content-type': 'application/rss+xml; charset=utf-8'
    });
    res.end(encoded);
  });
  const baseUrl = await listen(server);
  const client = new FeedNetworkClient({
    systemProxyTransport: {
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      fetch: (url, options) => fetch(url, options)
    }
  });
  t.after(async () => {
    await client.close();
    await closeServer(server);
  });
  const url = `${baseUrl}/compressed.xml`;

  const result = await client.fetchBounded({
    url,
    policy: explicitFeedRootPolicy(url),
    maxDecodedBytes: decoded.length,
    maxEncodedBytes: encoded.length
  });

  assert.deepEqual(Buffer.from(result.body), decoded);
  assert.equal(result.headers['content-encoding'], undefined);
  assert.equal(result.headers['content-length'], undefined);
  assert.equal(result.headers['content-type'], 'application/rss+xml; charset=utf-8');
});

test('exposes only allowed proxy response headers', serial, async (t) => {
  const client = new FeedNetworkClient({
    systemProxyTransport: {
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      fetch: async (url) => new Response('<rss/>', {
        status: 200,
        headers: {
          'content-type': 'application/rss+xml',
          etag: '"allowed"',
          'set-cookie': 'session=secret',
          'x-internal-debug': 'private'
        }
      })
    }
  });
  t.after(() => client.close());

  const result = await client.fetchBounded({
    url: 'https://proxy.example/feed.xml',
    maxDecodedBytes: 1024
  });

  assert.equal(result.headers['content-type'], 'application/rss+xml');
  assert.equal(result.headers.etag, '"allowed"');
  assert.equal(result.headers['set-cookie'], undefined);
  assert.equal(result.headers['x-internal-debug'], undefined);
});

test('proxy broker sends one transferable chunk at a time and waits for ACK', serial, async (t) => {
  const worker = new FakeWorker();
  let nextCalls = 0;
  let cancelCalls = 0;
  const source = {
    [Symbol.asyncIterator]() {
      let sent = false;
      return {
        next: async () => {
          nextCalls += 1;
          if (sent) return { done: true };
          sent = true;
          return { done: false, value: Buffer.from('abcdefghij') };
        },
        return: async () => {
          cancelCalls += 1;
          return { done: true };
        }
      };
    }
  };
  const client = new FeedNetworkClient({
    workerFactory: () => worker,
    proxyChunkBytes: 4,
    systemProxyTransport: {
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      fetch: async () => ({
        ok: true,
        status: 200,
        url: 'https://proxy.example/feed',
        headers: new Headers({ 'content-type': 'application/xml' }),
        body: source,
        arrayBuffer: async () => assert.fail('proxy responses must not be buffered with arrayBuffer()')
      })
    }
  });
  t.after(() => client.close());
  const pending = client.fetchBounded({ url: 'https://proxy.example/feed' });
  const request = messagesOf(worker, 'request')[0];

  worker.emit('message', {
    type: 'proxy-fetch',
    id: request.id,
    operationId: 7,
    url: request.url,
    options: { method: 'GET', headers: {}, redirect: 'manual' },
    maxDecodedBytes: 64,
    maxEncodedBytes: 64
  });
  await waitFor(() => messagesOf(worker, 'proxy-headers').length === 1, 'proxy headers were not sent');
  assert.equal(nextCalls, 0);
  worker.emit('message', { type: 'proxy-pull', id: request.id, operationId: 7 });
  await waitFor(() => messagesOf(worker, 'proxy-chunk').length === 1, 'first proxy chunk was not sent');
  let chunks = messagesOf(worker, 'proxy-chunk');
  assert.equal(nextCalls, 1);
  assert.equal(chunks[0].seq, 0);
  assert.equal(Buffer.from(chunks[0].body).toString(), 'abcd');
  const firstChunkIndex = worker.messages.indexOf(chunks[0]);
  assert.deepEqual(worker.transferLists[firstChunkIndex], [chunks[0].body]);

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(messagesOf(worker, 'proxy-chunk').length, 1);
  assert.equal(nextCalls, 1);

  worker.emit('message', { type: 'proxy-ack', id: request.id, operationId: 7, seq: 0 });
  await waitFor(() => messagesOf(worker, 'proxy-chunk').length === 2, 'second proxy chunk was not sent');
  chunks = messagesOf(worker, 'proxy-chunk');
  assert.equal(Buffer.from(chunks[1].body).toString(), 'efgh');
  assert.equal(nextCalls, 1);

  worker.emit('message', { type: 'proxy-ack', id: request.id, operationId: 7, seq: 1 });
  await waitFor(() => messagesOf(worker, 'proxy-chunk').length === 3, 'third proxy chunk was not sent');
  chunks = messagesOf(worker, 'proxy-chunk');
  assert.equal(Buffer.from(chunks[2].body).toString(), 'ij');
  assert.equal(nextCalls, 1);

  worker.emit('message', { type: 'proxy-ack', id: request.id, operationId: 7, seq: 2 });
  await waitFor(() => messagesOf(worker, 'proxy-end').length === 1, 'proxy end was not sent');
  assert.equal(nextCalls, 2);
  assert.equal(cancelCalls, 0);

  worker.emit('message', { type: 'response-headers', id: request.id, metadata: { status: 200 } });
  worker.emit('message', {
    type: 'result',
    id: request.id,
    result: { ok: true, status: 200, url: request.url, headers: {}, body: new ArrayBuffer(0) }
  });
  assert.equal((await pending).status, 200);
  assert.equal(client.proxyOperations.size, 0);
});

test('contains malformed proxy response metadata to its request', serial, async (t) => {
  const worker = new FakeWorker();
  const client = new FeedNetworkClient({
    workerFactory: () => worker,
    systemProxyTransport: {
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      fetch: async () => ({
        ok: true,
        status: 200,
        get headers() { throw new Error('malformed remote headers'); }
      })
    }
  });
  t.after(() => client.close());
  const pending = client.fetchBounded({ url: 'https://proxy.example/feed' });
  const request = messagesOf(worker, 'request')[0];
  worker.emit('message', {
    type: 'proxy-fetch', id: request.id, operationId: 31, url: request.url,
    options: { method: 'GET', headers: {} }
  });
  await waitFor(() => messagesOf(worker, 'proxy-error').length === 1);
  assert.equal(messagesOf(worker, 'proxy-error')[0].error.message, 'malformed remote headers');
  assert.equal(client.proxyOperations.size, 0);
  worker.emit('message', {
    type: 'result', id: request.id,
    result: { ok: true, status: 200, url: request.url, headers: {}, body: new ArrayBuffer(0) }
  });
  assert.equal((await pending).status, 200);
});

test('aborts proxy streams and releases acquired admission on cancellation', serial, async (t) => {
  const worker = new FakeWorker();
  const canceled = deferred();
  let releases = 0;
  const client = new FeedNetworkClient({
    workerFactory: () => worker,
    systemProxyTransport: {
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      fetch: async (_url, options) => ({
        ok: true,
        status: 200,
        url: 'https://proxy.example/feed',
        headers: new Headers(),
        body: {
          [Symbol.asyncIterator]() {
            return {
              next: async () => ({ done: false, value: Buffer.from('chunk') }),
              return: async () => {
                assert.equal(options.signal.aborted, true);
                canceled.resolve();
                return { done: true };
              }
            };
          }
        }
      })
    }
  });
  t.after(() => client.close());
  const controller = new AbortController();
  const pending = client.fetchBounded({
    url: 'https://proxy.example/feed',
    signal: controller.signal,
    acquireBodyAdmission: async () => ({ release: () => { releases += 1; } })
  });
  const request = messagesOf(worker, 'request')[0];
  worker.emit('message', {
    type: 'proxy-fetch',
    id: request.id,
    operationId: 11,
    url: request.url,
    options: { method: 'GET', headers: {} },
    maxDecodedBytes: 64,
    maxEncodedBytes: 64
  });
  await waitFor(() => messagesOf(worker, 'proxy-headers').length === 1);
  worker.emit('message', { type: 'proxy-pull', id: request.id, operationId: 11 });
  await waitFor(() => messagesOf(worker, 'proxy-chunk').length === 1);
  worker.emit('message', { type: 'body-admission', id: request.id, metadata: { byteSize: 64 } });
  await waitFor(() => messagesOf(worker, 'body-admission-granted').length === 1);

  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError' && error.code === 'ABORT_ERR');
  await canceled.promise;
  assert.equal(releases, 1);
  assert.equal(client.pending.size, 0);
  assert.equal(client.proxyOperations.size, 0);
  assert.equal(messagesOf(worker, 'cancel').length, 1);
});

test('cancels an unread Node proxy stream without emitting an error event', serial, async (t) => {
  const worker = new FakeWorker();
  const body = Readable.from([Buffer.from('not-consumed')]);
  const bodyErrors = [];
  body.on('error', (error) => bodyErrors.push(error));
  const client = new FeedNetworkClient({
    workerFactory: () => worker,
    systemProxyTransport: {
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      fetch: async () => ({
        ok: true,
        status: 200,
        url: 'https://proxy.example/feed',
        headers: new Headers(),
        body
      })
    }
  });
  t.after(() => client.close());
  const controller = new AbortController();
  const pending = client.fetchBounded({ url: 'https://proxy.example/feed', signal: controller.signal });
  const request = messagesOf(worker, 'request')[0];
  worker.emit('message', {
    type: 'proxy-fetch',
    id: request.id,
    operationId: 13,
    url: request.url,
    options: { method: 'GET', headers: {} },
    maxDecodedBytes: 64,
    maxEncodedBytes: 64
  });
  await waitFor(() => messagesOf(worker, 'proxy-headers').length === 1);

  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  await nextTurn();
  assert.equal(body.destroyed, true);
  assert.deepEqual(bodyErrors, []);
});

test('retries a safe GET once only before headers and never retries POST or post-header crashes', serial, async (t) => {
  const workers = [];
  const client = new FeedNetworkClient({
    workerFactory: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }
  });
  t.after(() => client.close());

  const retried = client.fetchBounded({ url: 'https://example.com/retry', method: 'GET' });
  const firstRequest = messagesOf(workers[0], 'request')[0];
  workers[0].emit('error', new Error('first worker crashed'));
  await waitFor(() => workers.length === 2 && messagesOf(workers[1], 'request').length === 1);
  const retryRequest = messagesOf(workers[1], 'request')[0];
  assert.equal(retryRequest.id, firstRequest.id);
  workers[1].emit('message', { type: 'response-headers', id: retryRequest.id, metadata: { status: 200 } });
  workers[1].emit('message', {
    type: 'result',
    id: retryRequest.id,
    result: { ok: true, status: 200, url: retryRequest.url, headers: {}, body: new ArrayBuffer(0) }
  });
  assert.equal((await retried).status, 200);

  const afterHeaders = client.fetchBounded({ url: 'https://example.com/no-retry-after-headers' });
  const afterHeadersRequest = messagesOf(workers[1], 'request').at(-1);
  workers[1].emit('message', { type: 'response-headers', id: afterHeadersRequest.id, metadata: { status: 200 } });
  workers[1].emit('error', new Error('post-header crash'));
  await assert.rejects(afterHeaders, (error) => error.code === 'FEED_NETWORK_WORKER_FAILED');
  assert.equal(workers.length, 2);

  const post = client.fetchBounded({ url: 'https://example.com/post', method: 'POST' });
  await waitFor(() => workers.length === 3 && messagesOf(workers[2], 'request').length === 1);
  workers[2].emit('exit', 1);
  await assert.rejects(post, (error) => error.code === 'FEED_NETWORK_WORKER_EXIT');
  assert.equal(workers.length, 3);
});

test('timeout and close reject requests, clear state and bound worker termination', serial, async () => {
  const timeoutWorker = new FakeWorker();
  const timeoutClient = new FeedNetworkClient({ workerFactory: () => timeoutWorker });
  const timedOut = timeoutClient.fetchBounded({ url: 'https://example.com/stall', timeoutMs: 20 });
  await assert.rejects(
    timedOut,
    (error) => error.name === 'AbortError' && error.code === 'FEED_NETWORK_TIMEOUT'
  );
  assert.equal(timeoutClient.pending.size, 0);
  assert.equal(messagesOf(timeoutWorker, 'cancel').length, 1);
  await timeoutClient.close();

  const closeWorker = new FakeWorker();
  const closeClient = new FeedNetworkClient({ workerFactory: () => closeWorker, closeTimeoutMs: 20 });
  const pending = closeClient.fetchBounded({ url: 'https://example.com/close' });
  await nextTurn();
  await closeClient.close();
  await assert.rejects(pending, (error) => error.code === 'FEED_NETWORK_CLIENT_CLOSED');
  assert.equal(closeClient.pending.size, 0);
  assert.equal(closeClient.proxyOperations.size, 0);
  assert.equal(closeWorker.terminateCalls, 1);
  await assert.rejects(
    closeClient.fetchBounded({ url: 'https://example.com/after-close' }),
    (error) => error.code === 'FEED_NETWORK_CLIENT_CLOSED'
  );
});
