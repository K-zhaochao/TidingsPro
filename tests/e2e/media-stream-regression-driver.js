const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { app, session } = require('electron');
const {
  installReadableToWebGuard,
  observeElectronFetchResponse,
  responseStreamTracker
} = require('../../src/main/response-stream-guard');
const {
  MAX_ACTIVE_IMAGE_STREAMS,
  registerMediaProtocol
} = require('../../src/main/media-protocol');
const {
  configureSystemProxyTransport,
  explicitFeedRootPolicy
} = require('../../src/main/network-policy');
const { FeedNetworkClient } = require('../../src/main/feed-network-client');

installReadableToWebGuard();

const uncaughtErrors = [];
process.on('uncaughtException', (error) => {
  uncaughtErrors.push({ phase: 'uncaughtException', name: error?.name, code: error?.code, message: error?.message, stack: error?.stack });
});
process.on('unhandledRejection', (error) => {
  uncaughtErrors.push({ phase: 'unhandledRejection', name: error?.name, code: error?.code, message: error?.message || String(error), stack: error?.stack });
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function makeValidPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowBytes = width * 3 + 1;
  const raw = Buffer.alloc(rowBytes * height, 0x40);
  for (let y = 0; y < height; y += 1) raw[y * rowBytes] = 0;
  const compressed = zlib.deflateSync(raw, { level: 0 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

async function run() {
  const smallPng = makeValidPng(64, 64);
  const mediumPng = makeValidPng(512, 512);
  const hugePng = makeValidPng(2048, 2048);
  assert.ok(mediumPng.length > 256 * 1024, '512x512 PNG must exceed 256 KiB header budget');
  assert.ok(hugePng.length > 8 * 1024 * 1024, '2048x2048 PNG must exceed 8 MiB limit');

  const server = http.createServer((req, res) => {
    if (req.url === '/small.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(smallPng);
      return;
    }
    if (req.url === '/medium-chunked.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.write(mediumPng.subarray(0, 64000));
      setTimeout(() => {
        if (!res.destroyed) res.end(mediumPng.subarray(64000));
      }, 10);
      return;
    }
    if (req.url === '/medium-oneshot.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(mediumPng);
      return;
    }
    if (req.url === '/huge-chunked.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      let offset = 0;
      const chunkSize = 512 * 1024;
      const writeNext = () => {
        if (res.destroyed) return;
        if (offset >= hugePng.length) {
          res.end();
          return;
        }
        const nextEnd = Math.min(hugePng.length, offset + chunkSize);
        const slice = hugePng.subarray(offset, nextEnd);
        offset = nextEnd;
        res.write(slice);
        setTimeout(writeNext, 2);
      };
      writeNext();
      return;
    }
    if (req.url === '/stalled.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.write(smallPng.subarray(0, 64));
      return;
    }
    if (req.url === '/slow-stream.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.write(mediumPng.subarray(0, 300 * 1024));
      const timer = setInterval(() => {
        if (res.destroyed) { clearInterval(timer); return; }
        res.write(Buffer.alloc(64 * 1024, 0x33));
      }, 15);
      res.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url === '/audio.mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' });
      res.write(Buffer.alloc(512 * 1024, 0xaa));
      const timer = setInterval(() => {
        if (res.destroyed) { clearInterval(timer); return; }
        res.write(Buffer.alloc(256 * 1024, 0xbb));
      }, 10);
      res.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url === '/feed-ok.xml') {
      res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
      res.end('<rss version="2.0"><channel><title>OK</title></channel></rss>');
      return;
    }
    if (req.url === '/feed-oversized.xml') {
      res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
      for (let i = 0; i < 8; i += 1) res.write(Buffer.alloc(256 * 1024, 0x41));
      setTimeout(() => { if (!res.destroyed) res.end(); }, 50);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const proxySession = session.fromPartition('tidings-regression-proxy');
  const rawFetch = (url, options = {}) => proxySession.fetch(url, {
    ...options,
    credentials: 'omit',
    cache: 'no-store'
  }).then(observeElectronFetchResponse);

  const backlogFetch = async (url, options = {}) => {
    const response = await rawFetch(url, options);
    if (url.includes('/medium-oneshot.png')) {
      // Match the diagnostic report: wait 100ms before returning the response so buffered data accumulates.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return response;
  };

  const systemProxyTransport = {
    resolveProxy: async () => 'PROXY 127.0.0.1:7890',
    fetch: backlogFetch
  };
  configureSystemProxyTransport(systemProxyTransport);

  const service = {
    data: {
      feeds: [{ id: 'feed-1', xmlUrl: `${baseUrl}/feed-ok.xml` }],
      entries: [
        {
          id: 'entry-1',
          feedId: 'feed-1',
          link: `${baseUrl}/post/1`,
          audioUrl: `${baseUrl}/audio.mp3`,
          images: [
            `${baseUrl}/small.png`,
            `${baseUrl}/medium-chunked.png`,
            `${baseUrl}/medium-oneshot.png`,
            `${baseUrl}/huge-chunked.png`,
            `${baseUrl}/stalled.png`,
            `${baseUrl}/slow-stream.png`
          ]
        }
      ]
    }
  };

  let protocolHandler = null;
  registerMediaProtocol(
    { handle: (_scheme, cb) => { protocolHandler = cb; } },
    service,
    {
      imageBodyIdleTimeoutMs: 120,
      imageBodyTimeoutMs: 5000,
      mediaBodyIdleTimeoutMs: 500
    }
  );

  const imageUrl = (pathname, lane = 'scope', generation = 'g1') => (
    `tidings-media://image/entry-1?url=${encodeURIComponent(`${baseUrl}${pathname}`)}&p=${lane}&g=${generation}`
  );

  responseStreamTracker.clear();

  // 1. Small 64x64 PNG
  {
    const res = await protocolHandler(new Request(imageUrl('/small.png', 'scope', 'small')));
    assert.equal(res.status, 200);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.equals(smallPng), true, '64x64 PNG mismatch');
  }

  // 2. 512x512 chunked PNG
  {
    const res = await protocolHandler(new Request(imageUrl('/medium-chunked.png', 'article', 'chunked')));
    assert.equal(res.status, 200);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.equals(mediumPng), true, '512x512 chunked PNG mismatch');
  }

  // 3. 512x512 one-shot PNG with 100ms backlog delay (Bug #1 repro, x5)
  for (let i = 0; i < 5; i += 1) {
    const res = await protocolHandler(new Request(imageUrl('/medium-oneshot.png', 'scope', `oneshot-${i}`)));
    assert.equal(res.status, 200);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.equals(mediumPng), true, `512x512 oneshot PNG mismatch on iter ${i}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(uncaughtErrors, [], 'Uncaught error after 512x512 oneshot backlog tests');

  // 4. 2048x2048 >8 MiB chunked PNG without Content-Length (Bug #2 repro, x5) + verify slot recovery
  for (let i = 0; i < 5; i += 1) {
    const res = await protocolHandler(new Request(imageUrl('/huge-chunked.png', 'article', `huge-${i}`)));
    assert.equal(res.status, 200);
    await assert.rejects(res.arrayBuffer(), /size limit/);
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(uncaughtErrors, [], 'Uncaught error after 2048x2048 oversized chunked tests');

  // 5. Active cancellation (rapid article/thumbnail generation switch) across concurrent streams
  {
    const active = [];
    for (let i = 0; i < Math.min(4, MAX_ACTIVE_IMAGE_STREAMS); i += 1) {
      active.push(await protocolHandler(new Request(imageUrl('/slow-stream.png', 'scope', 'stale-gen'))));
    }
    const reads = active.map((res) => res.arrayBuffer().catch((err) => err));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const canceled = service.cancelProtocolImageRequests({ lane: 'scope', activeGeneration: 'fresh-gen' });
    assert.ok(canceled >= 1, 'Expected active scope streams to be canceled');
    await Promise.all(reads);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Verify slot is free for subsequent image request
    const followUp = await protocolHandler(new Request(imageUrl('/small.png', 'scope', 'fresh-gen')));
    assert.equal(followUp.status, 200);
    assert.equal(Buffer.from(await followUp.arrayBuffer()).equals(smallPng), true);
  }

  // 6. Idle timeout
  {
    const stalled = await protocolHandler(new Request(imageUrl('/stalled.png', 'article', 'stall')));
    assert.equal(stalled.status, 200);
    await assert.rejects(stalled.arrayBuffer(), /idle timeout/);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }

  // 7. Audio/video stream cancellation mid-stream
  {
    const mediaRes = await protocolHandler(new Request(
      `tidings-media://stream/entry-1?url=${encodeURIComponent(`${baseUrl}/audio.mp3`)}`
    ));
    assert.equal(mediaRes.status, 200);
    const reader = mediaRes.body.getReader();
    const first = await reader.read();
    assert.ok(first.value?.byteLength > 0);
    await reader.cancel('user-seek');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // 8. Concurrent FeedNetworkClient system-proxy refresh + oversized feed rejection
  const feedClient = new FeedNetworkClient({ systemProxyTransport });
  try {
    const [ok1, ok2, oversizedResult] = await Promise.all([
      feedClient.fetchBounded({
        url: `${baseUrl}/feed-ok.xml`,
        policy: explicitFeedRootPolicy(`${baseUrl}/feed-ok.xml`),
        maxDecodedBytes: 1024 * 1024
      }),
      feedClient.fetchBounded({
        url: `${baseUrl}/feed-ok.xml`,
        policy: explicitFeedRootPolicy(`${baseUrl}/feed-ok.xml`),
        maxDecodedBytes: 1024 * 1024
      }),
      feedClient.fetchBounded({
        url: `${baseUrl}/feed-oversized.xml`,
        policy: explicitFeedRootPolicy(`${baseUrl}/feed-oversized.xml`),
        maxDecodedBytes: 128 * 1024
      }).then(() => null, (err) => err)
    ]);
    assert.equal(ok1.status, 200);
    assert.equal(ok2.status, 200);
    assert.equal(oversizedResult?.code, 'NETWORK_RESPONSE_TOO_LARGE');
    await new Promise((resolve) => setTimeout(resolve, 150));
  } finally {
    await feedClient.close();
  }

  // 9. Verify recent stream traceability covers all kinds without leaking URLs
  const recent = responseStreamTracker.formatRecent({ limit: 24 });
  assert.ok(recent.some((line) => /kind=image:scope transport=electron-proxy/.test(line)), `Missing image:scope trace: ${recent.join('\n')}`);
  assert.ok(recent.some((line) => /kind=image:article transport=electron-proxy/.test(line)), `Missing image:article trace: ${recent.join('\n')}`);
  assert.ok(recent.some((line) => /kind=media:stream transport=electron-proxy/.test(line)), `Missing media:stream trace: ${recent.join('\n')}`);
  assert.ok(recent.some((line) => /kind=feed:proxy transport=electron-proxy/.test(line)), `Missing feed:proxy trace: ${recent.join('\n')}`);
  assert.equal(recent.some((line) => line.includes('127.0.0.1') || line.includes('http://')), false, 'Trace leaked URL');

  assert.deepEqual(uncaughtErrors, [], `Unexpected uncaught errors: ${JSON.stringify(uncaughtErrors)}`);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  console.log('ELECTRON_MEDIA_STREAM_REGRESSION_OK');
}

app.whenReady().then(async () => {
  try {
    await run();
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});
