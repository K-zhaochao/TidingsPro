const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { responseStreamTracker } = require('../../src/main/response-stream-guard');
const {
  MAX_ACTIVE_MEDIA_STREAMS,
  MAX_ACTIVE_IMAGE_STREAMS,
  MAX_ACTIVE_ARTICLE_IMAGE_STREAMS,
  MAX_ACTIVE_SCOPE_IMAGE_STREAMS,
  MAX_ACTIVE_BACKGROUND_IMAGE_STREAMS,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_HEADER_BYTES,
  MAX_IMAGE_PIXELS,
  MAX_GIF_DECODED_PIXELS,
  MAX_GIF_FRAMES,
  MAX_QUEUED_IMAGE_REQUESTS,
  MAX_IMAGE_BYTES,
  entryImageSources,
  imageDimensionGuard,
  imageRequestTarget,
  imageResponseHeaders,
  mediaRequestTarget,
  registerMediaProtocol
} = require('../../src/main/media-protocol');

const service = {
  data: {
    feeds: [{ id: 'feed-1', xmlUrl: 'https://feeds.example.com/video.xml' }],
    entries: [{
      id: 'entry-1',
      feedId: 'feed-1',
      link: 'https://video.example.com/watch/1',
      videoUrl: 'https://cdn.example.com/movie.mp4?token=public',
      contentHtml: '<p>Server body</p><img src="https://cdn.example.com/server-image.png">'
    }]
  }
};

function proxyUrl(entryId, source) {
  return `tidings-media://stream/${encodeURIComponent(entryId)}?url=${encodeURIComponent(source)}`;
}

function imageProxyUrl(entryId, source) {
  return `tidings-media://image/${encodeURIComponent(entryId)}?url=${encodeURIComponent(source)}`;
}

function imageProxyUrlWithGeneration(entryId, source, generation = '', lane = '') {
  const suffix = generation ? `&g=${encodeURIComponent(generation)}` : '';
  const priority = lane ? `&p=${encodeURIComponent(lane)}` : '';
  return `${imageProxyUrl(entryId, source)}${suffix}${priority}`;
}

function makeImageService(count) {
  const data = {
    feeds: [{ id: 'feed-1', xmlUrl: 'https://feeds.example.com/video.xml' }],
    entries: []
  };
  for (let index = 0; index < count; index += 1) {
    data.entries.push({
      id: `entry-${index + 1}`,
      feedId: 'feed-1',
      link: `https://video.example.com/watch/${index + 1}`,
      contentHtml: `<p>Server body</p><img src="https://cdn.example.com/server-image-${index + 1}.png">`
    });
  }
  return { data };
}

function makeSharedImageService(count, source = 'https://cdn.example.com/shared-image.png') {
  const imageService = makeImageService(count);
  for (const entry of imageService.data.entries) {
    entry.contentHtml = `<img src="${source}">`;
  }
  return imageService;
}

function makeMediaService(count) {
  const data = {
    feeds: [{ id: 'feed-1', xmlUrl: 'https://feeds.example.com/video.xml' }],
    entries: []
  };
  for (let index = 0; index < count; index += 1) {
    data.entries.push({
      id: `entry-${index + 1}`,
      feedId: 'feed-1',
      link: `https://video.example.com/watch/${index + 1}`,
      videoUrl: `https://cdn.example.com/movie-${index + 1}.mp4`
    });
  }
  return { data };
}

function createHangingImageResponse() {
  return new Response(new ReadableStream({
    cancel() {}
  }), {
    status: 200,
    headers: {
      'content-type': 'image/png',
      'cache-control': 'no-store'
    }
  });
}

function pngFixture({ width = 1, height = 1 } = {}) {
  const data = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64'
  );
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}

function jpegFixture({ width = 1, height = 1 } = {}) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    0xff, 0xd9
  ]);
}

function webpFixture({ width = 1, height = 1 } = {}) {
  const chunk = Buffer.alloc(30);
  chunk.write('RIFF', 0, 4, 'ascii');
  chunk.writeUInt32LE(22, 4);
  chunk.write('WEBP', 8, 4, 'ascii');
  chunk.write('VP8X', 12, 4, 'ascii');
  chunk.writeUInt32LE(10, 16);
  chunk.writeUInt8(0, 20);
  chunk.writeUInt8(0, 21);
  chunk.writeUInt8(0, 22);
  chunk.writeUInt8((width - 1) & 0xff, 24);
  chunk.writeUInt8(((width - 1) >> 8) & 0xff, 25);
  chunk.writeUInt8(((width - 1) >> 16) & 0xff, 26);
  chunk.writeUInt8((height - 1) & 0xff, 27);
  chunk.writeUInt8(((height - 1) >> 8) & 0xff, 28);
  chunk.writeUInt8(((height - 1) >> 16) & 0xff, 29);
  return chunk;
}

function gifFixture({ width = 1, height = 1, frames = 1, frameWidth = width, frameHeight = height } = {}) {
  const header = Buffer.from('R0lGODlhAQABAIAAAAAAAP///w==', 'base64');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  const frame = Buffer.from([
    0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0,
    0x02, 0x01, 0x4c, 0x00
  ]);
  frame.writeUInt16LE(frameWidth, 5);
  frame.writeUInt16LE(frameHeight, 7);
  return Buffer.concat([header, ...Array.from({ length: frames }, () => Buffer.from(frame)), Buffer.from([0x3b])]);
}

function gifWithCommentBeforeFirstFrame(commentBytes) {
  const base = gifFixture();
  const payload = Buffer.alloc(commentBytes, 0x41);
  const blocks = [];
  for (let offset = 0; offset < payload.length; offset += 255) {
    const block = payload.subarray(offset, offset + 255);
    blocks.push(Buffer.from([block.length]), block);
  }
  return Buffer.concat([
    base.subarray(0, 19),
    Buffer.from([0x21, 0xfe]),
    ...blocks,
    Buffer.from([0]),
    base.subarray(19)
  ]);
}

function avifFixture({ width = 2, height = 3, brand = 'avif', truncate = 0 } = {}) {
  const data = Buffer.from(
    'AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANRtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+AABAAAAAAAAACgAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVGlwcnAAAAA2aXBjbwAAAAxhdjFDgUBsAAAAABRpc3BlAAAAAAAAAAIAAAADAAAADnBpeGkAAAAAAQwAAAAWaXBtYQAAAAAAAAABAAEDgQIDAAAAMG1kYXQSAAoIWABzWgIaDcIyGhlHh4YhiaaaZoAAAJA/mwxhSytNj1FFTqQg',
    'base64'
  );
  data.write(brand, 8, 4, 'ascii');
  data.write(brand, 20, 4, 'ascii');
  data.writeUInt32BE(width, 196);
  data.writeUInt32BE(height, 200);
  return truncate ? data.subarray(0, data.length - truncate) : data;
}

function avifWithExtraIspe({ width = 4, height = 5 } = {}) {
  const source = avifFixture();
  const metaStart = source.indexOf(Buffer.from('meta')) - 4;
  const iprpStart = source.indexOf(Buffer.from('iprp')) - 4;
  const ipcoStart = source.indexOf(Buffer.from('ipco')) - 4;
  const ipmaStart = source.indexOf(Buffer.from('ipma')) - 4;
  const ispe = Buffer.alloc(20);
  ispe.writeUInt32BE(ispe.length, 0);
  ispe.write('ispe', 4, 4, 'ascii');
  ispe.writeUInt32BE(width, 12);
  ispe.writeUInt32BE(height, 16);
  const data = Buffer.concat([source.subarray(0, ipmaStart), ispe, source.subarray(ipmaStart)]);
  for (const start of [metaStart, iprpStart, ipcoStart]) {
    data.writeUInt32BE(source.readUInt32BE(start) + ispe.length, start);
  }
  const ilocType = data.indexOf(Buffer.from('iloc'));
  data.writeUInt32BE(data.readUInt32BE(ilocType + 16) + ispe.length, ilocType + 16);
  return data;
}

function avifWithoutPrimaryIspe() {
  const data = avifFixture();
  const ipmaType = data.indexOf(Buffer.from('ipma'));
  data[ipmaType + 16] = 3;
  return data;
}

function inspectImageFixture(mime, fixture, options = {}, chunkSize = 7) {
  const guard = imageDimensionGuard(mime, options);
  for (let offset = 0; offset < fixture.length; offset += chunkSize) {
    guard(fixture.subarray(offset, offset + chunkSize));
  }
  guard.finish?.();
}

test('authorizes only the exact stored entry video URL', () => {
  const source = service.data.entries[0].videoUrl;
  const target = mediaRequestTarget(proxyUrl('entry-1', source), service);
  assert.equal(target.entry.id, 'entry-1');
  assert.equal(target.feed.id, 'feed-1');
  assert.equal(target.source, source);

  assert.throws(
    () => mediaRequestTarget(proxyUrl('entry-1', 'http://127.0.0.1/admin.mp4'), service),
    /not bound/
  );
  assert.throws(
    () => mediaRequestTarget(proxyUrl('missing-entry', source), service),
    /not bound/
  );
  assert.throws(
    () => mediaRequestTarget(`tidings-media://forged/entry-1?url=${encodeURIComponent(source)}`, service),
    /Invalid media request/
  );
});

test('authorizes exact stored audio sources without trusting arbitrary entry links', () => {
  const source = 'https://cdn.example.com/episode.m4a?token=public';
  const audioService = {
    data: {
      feeds: [{ id: 'audio-feed', xmlUrl: 'https://feeds.example.com/audio.xml' }],
      entries: [{
        id: 'audio-entry',
        feedId: 'audio-feed',
        type: 'audio',
        link: 'https://example.com/episode',
        audioUrl: source,
        media: [{ role: 'audio', type: 'audio/mp4', url: source }]
      }]
    }
  };

  assert.equal(mediaRequestTarget(proxyUrl('audio-entry', source), audioService).source, source);
  assert.throws(
    () => mediaRequestTarget(proxyUrl('audio-entry', 'https://cdn.example.com/forged.m4a'), audioService),
    /not bound/
  );
  assert.throws(
    () => mediaRequestTarget(proxyUrl('audio-entry', 'https://example.com/episode'), audioService),
    /not bound/
  );
});

test('authorizes only exact image URLs projected in the stored server content', () => {
  const source = 'https://cdn.example.com/server-image.png';
  const target = imageRequestTarget(imageProxyUrl('entry-1', source), service);
  assert.equal(target.entry.id, 'entry-1');
  assert.equal(target.feed.id, 'feed-1');
  assert.equal(target.source, source);
  assert.equal(target.lane, 'legacy');
  assert.equal(imageRequestTarget(
    imageProxyUrlWithGeneration('entry-1', source, 'scope:3', 'scope'),
    service
  ).lane, 'scope');

  assert.throws(
    () => imageRequestTarget(imageProxyUrl('entry-1', 'https://cdn.example.com/forged.png'), service),
    /not bound/
  );
  assert.throws(
    () => imageRequestTarget(`tidings-media://stream/entry-1?url=${encodeURIComponent(source)}`, service),
    /Invalid image request/
  );
});

test('loads deferred article image sources for authorization without allowing unrelated URLs', async () => {
  const thumbnail = 'https://cdn.example.com/thumbnail.png';
  const bodyImage = 'https://cdn.example.com/body.png';
  const htmlImage = 'https://cdn.example.com/html.png';
  const commentImage = 'https://cdn.example.com/comment.png';
  const projected = {
    id: 'deferred-entry', feedId: 'feed-1', link: 'https://example.com/article',
    imageUrl: thumbnail, __tidingsDeferredPayload: true
  };
  const entry = {
    ...projected,
    contentHtml: `<p><img src="${htmlImage}"></p>`,
    body: [{ t: 'img', src: bodyImage }],
    attachments: { forumComments: { comments: [{ body: [{ t: 'img', src: commentImage }] }] } }
  };
  const payloadCalls = [];
  const fetchedUrls = [];
  const deferredService = {
    data: { feeds: [{ id: 'feed-1', xmlUrl: 'https://example.com/feed.xml' }], entries: [projected] },
    async entryPayload(id) {
      payloadCalls.push(id);
      return entry;
    }
  };
  let handler;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, deferredService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (url) => {
      fetchedUrls.push(url);
      return new Response(pngFixture(), { headers: { 'content-type': 'image/png' } });
    }
  });

  const thumbResponse = await handler(new Request(imageProxyUrl(projected.id, thumbnail)));
  assert.equal(thumbResponse.status, 200);
  await thumbResponse.arrayBuffer();
  assert.deepEqual(payloadCalls, [], 'a projected thumbnail does not need payload hydration');

  for (const source of [bodyImage, htmlImage, commentImage]) {
    const response = await handler(new Request(imageProxyUrl(projected.id, source)));
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  assert.deepEqual(payloadCalls, [projected.id, projected.id, projected.id]);
  assert.equal((await handler(new Request(imageProxyUrl(projected.id, 'https://cdn.example.com/forged.png')))).status, 403);
  assert.equal((await handler(new Request(imageProxyUrl('another-entry', bodyImage)))).status, 403);
  assert.deepEqual(fetchedUrls, [thumbnail, bodyImage, htmlImage, commentImage]);
});

test('bounds deferred image authorization by the existing protocol image slots', async () => {
  const sources = Array.from({ length: MAX_ACTIVE_IMAGE_STREAMS + 5 }, (_, index) =>
    `https://cdn.example.com/deferred-${index}.png`);
  const projected = { id: 'deferred-entry', feedId: 'feed-1', __tidingsDeferredPayload: true };
  let releasePayload;
  const payloadReady = new Promise((resolve) => { releasePayload = resolve; });
  let payloadCalls = 0;
  const deferredService = {
    data: { feeds: [{ id: 'feed-1', xmlUrl: 'https://example.com/feed.xml' }], entries: [projected] },
    async entryPayload() {
      payloadCalls += 1;
      await payloadReady;
      return { ...projected, images: sources };
    }
  };
  let handler;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, deferredService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => new Response(pngFixture(), { headers: { 'content-type': 'image/png' } })
  });

  const requests = sources.map((source) => handler(new Request(imageProxyUrl(projected.id, source)))
    .then(async (response) => { await response.arrayBuffer(); return response.status; }));
  for (let attempt = 0; attempt < 20 && payloadCalls < MAX_ACTIVE_IMAGE_STREAMS; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const callsBeforeRelease = payloadCalls;
  releasePayload();
  assert.equal(callsBeforeRelease, MAX_ACTIVE_IMAGE_STREAMS);
  assert.deepEqual(await Promise.all(requests), sources.map(() => 200));
});

test('authorizes decoded query parameters from FreshRSS server HTML', () => {
  const entityService = structuredClone(service);
  const source = 'https://proxy.example/image?k=body&u=https%3A%2F%2Fimg.example%2Fbody.jpg';
  entityService.data.entries[0].contentHtml = '<img src="https://proxy.example/image?k=body&amp;u=https%3A%2F%2Fimg.example%2Fbody.jpg">';

  assert.equal(imageRequestTarget(imageProxyUrl('entry-1', source), entityService).source, source);
  assert.throws(
    () => imageRequestTarget(imageProxyUrl('entry-1', `${source}&forged=1`), entityService),
    /not bound/
  );
});

test('authorizes exact stored forum comment block and inline images', () => {
  const commentService = structuredClone(service);
  commentService.data.entries[0].attachments = {
    forumComments: {
      comments: [{
        body: [
          { t: 'img', src: 'https://cdn.example.com/comment-block.png' },
          { t: 'p', html: 'Reply <img class="emoji" src="https://cdn.example.com/comment-emoji.png">' }
        ]
      }]
    }
  };

  for (const source of [
    'https://cdn.example.com/comment-block.png',
    'https://cdn.example.com/comment-emoji.png'
  ]) {
    assert.equal(imageRequestTarget(imageProxyUrl('entry-1', source), commentService).source, source);
  }
  assert.throws(
    () => imageRequestTarget(imageProxyUrl('entry-1', 'https://cdn.example.com/comment-forged.png'), commentService),
    /not bound/
  );
});

test('reuses allowed image source normalization per entry object and invalidates on replacement objects', () => {
  const entry = {
    contentHtml: '<img src="https://cdn.example.com/original.png">'
  };
  const cached = entryImageSources(entry);
  assert.equal(entryImageSources(entry), cached);
  assert.equal(cached.has('https://cdn.example.com/original.png'), true);

  const replacement = {
    ...entry,
    contentHtml: '<img src="https://cdn.example.com/replacement.png">'
  };
  const replacementSources = entryImageSources(replacement);
  assert.equal(replacementSources.has('https://cdn.example.com/replacement.png'), true);
  assert.equal(replacementSources.has('https://cdn.example.com/original.png'), false);
});

test('invalidates allowed image sources when the store mutates an entry object in place', () => {
  const entry = {
    imageUrl: 'https://cdn.example.com/original.png',
    contentHtml: '<img src="https://cdn.example.com/original.png">',
    body: [{ t: 'img', src: 'https://cdn.example.com/original.png' }]
  };
  assert.equal(entryImageSources(entry).has('https://cdn.example.com/original.png'), true);

  entry.imageUrl = 'https://cdn.example.com/replacement.png';
  entry.contentHtml = '<img src="https://cdn.example.com/replacement.png">';
  entry.body = [{ t: 'img', src: 'https://cdn.example.com/replacement.png' }];
  const updated = entryImageSources(entry);

  assert.equal(updated.has('https://cdn.example.com/replacement.png'), true);
  assert.equal(updated.has('https://cdn.example.com/original.png'), false);
});

test('image authorization uses the service entry index and cheap explicit sources before html parsing', () => {
  const indexedService = makeImageService(200);
  indexedService.data.entries = indexedService.data.entries.map((entry, index) => ({
    ...entry,
    imageUrl: `https://cdn.example.com/cover-${index + 1}.png`,
    contentHtml: '<img src="https://cdn.example.com/slow-html-only.png">'
  }));
  let ensureCalls = 0;
  indexedService.ensureEntryIndex = () => {
    ensureCalls += 1;
    indexedService.entryById = new Map(indexedService.data.entries.map((entry) => [entry.id, entry]));
  };
  indexedService.data.entries.find = () => {
    throw new Error('entries.find should not be used for image authorization');
  };
  const normalizedEntry = indexedService.data.entries[149];
  const source = normalizedEntry.imageUrl;

  const originalMatch = String.prototype.match;
  let htmlMatchCalls = 0;
  String.prototype.match = function patchedMatch(pattern) {
    if (pattern && String(pattern) === '/<img\\b[^>]*>/gi' && String(this).includes('slow-html-only')) {
      htmlMatchCalls += 1;
    }
    return originalMatch.call(this, pattern);
  };
  try {
    const result = imageRequestTarget(imageProxyUrl(normalizedEntry.id, source), indexedService);
    assert.equal(result.entry.id, normalizedEntry.id);
    assert.equal(result.source, source);
    assert.equal(ensureCalls, 1);
    assert.equal(htmlMatchCalls, 0, 'cheap explicit imageUrl match should avoid html parsing');
    assert.throws(
      () => imageRequestTarget(imageProxyUrl(normalizedEntry.id, 'https://cdn.example.com/forged.png'), indexedService),
      /not bound/
    );
  } finally {
    String.prototype.match = originalMatch;
  }
});

test('streams validated images and forwards only safe cache metadata', async () => {
  let handler = null;
  let requested = '';
  let requestedHeaders = {};
  let fetchCalls = 0;
  const protocolApi = { handle: (_scheme, callback) => { handler = callback; } };
  registerMediaProtocol(protocolApi, service, {
    userAgent: 'Mozilla/5.0 Tidings/1.1.15 Electron/43.1.0',
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (url, options) => {
      fetchCalls += 1;
      requested = url;
      requestedHeaders = options.headers;
      return new Response(pngFixture(), {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'content-length': String(pngFixture().length),
          'cache-control': 'public, max-age=31536000, immutable',
          etag: 'fixture-etag',
          'set-cookie': 'secret=never-forward'
        }
      });
    }
  });

  const source = 'https://cdn.example.com/server-image.png';
  const response = await handler(new Request(imageProxyUrl('entry-1', source)));

  assert.equal(requested, source);
  assert.equal(requestedHeaders['User-Agent'], 'Mozilla/5.0 Tidings/1.1.15 Electron/43.1.0');
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), pngFixture());
  assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(response.headers.get('etag'), 'fixture-etag');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');

  const cached = await handler(new Request(imageProxyUrl('entry-1', source)));
  assert.deepEqual(Buffer.from(await cached.arrayBuffer()), pngFixture());
  assert.equal(fetchCalls, 1);
});

test('delivers large validated images in bounded chunks', async () => {
  let handler = null;
  const fixture = Buffer.concat([pngFixture(), Buffer.alloc(200 * 1024)]);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => new Response(fixture, {
      headers: { 'content-type': 'image/png', 'content-length': String(fixture.length) }
    })
  });

  const source = 'https://cdn.example.com/server-image.png';
  const response = await handler(new Request(imageProxyUrl('entry-1', source)));
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value.byteLength);
    totalBytes += value.byteLength;
  }

  assert.equal(response.status, 200);
  assert.equal(totalBytes, fixture.length);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((byteLength) => byteLength <= 32 * 1024), chunks.join(','));
});

test('does not reuse request-sensitive image responses from the in-memory cache', async () => {
  for (const vary of ['User-Agent', 'Referer', '*']) {
    let handler = null;
    let fetchCalls = 0;
    registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, { data: structuredClone(service.data) }, {
      userAgent: 'Mozilla/5.0 Tidings Electron/43.1.0',
      childPolicyForRoot: async () => ({ mode: 'derived-public' }),
      fetchWithPolicy: async () => {
        fetchCalls += 1;
        return new Response(pngFixture({ width: fetchCalls, height: 1 }), {
          headers: {
            'content-type': 'image/png',
            'cache-control': 'public, max-age=3600',
            vary
          }
        });
      }
    });
    const source = 'https://cdn.example.com/server-image.png';
    const first = await handler(new Request(imageProxyUrl('entry-1', source)));
    assert.equal(first.headers.get('cache-control'), 'no-store', vary);
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), pngFixture({ width: 1, height: 1 }), vary);
    const second = await handler(new Request(imageProxyUrl('entry-1', source)));
    assert.deepEqual(Buffer.from(await second.arrayBuffer()), pngFixture({ width: 2, height: 1 }), vary);
    assert.equal(fetchCalls, 2, vary);
  }
});

test('does not reuse no-cache image responses from the in-memory cache', async () => {
  let handler = null;
  let fetchCalls = 0;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, { data: structuredClone(service.data) }, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      fetchCalls += 1;
      return new Response(pngFixture({ width: fetchCalls, height: 1 }), {
        headers: {
          'content-type': 'image/png',
          'cache-control': 'public, no-cache, max-age=3600'
        }
      });
    }
  });

  const source = 'https://cdn.example.com/server-image.png';
  const first = await handler(new Request(imageProxyUrl('entry-1', source)));
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), pngFixture({ width: 1, height: 1 }));
  const second = await handler(new Request(imageProxyUrl('entry-1', source)));
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), pngFixture({ width: 2, height: 1 }));
  assert.equal(fetchCalls, 2);
});

test('uses the configured FreshRSS origin and browser headers for remote media', async () => {
  let handler = null;
  let policyRoot = '';
  let requestedHeaders = null;
  const remoteService = { data: structuredClone(service.data) };
  remoteService.data.settings = {
    sync: {
      accounts: [{
        id: 'sync:freshrss:local',
        serverUrl: 'http://127.0.0.1:58452/'
      }]
    }
  };
  remoteService.data.entries[0].accountId = 'sync:freshrss:local';
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, remoteService, {
    userAgent: 'Mozilla/5.0 Tidings/1.1.16 Electron/43.1.0',
    childPolicyForRoot: async (root) => {
      policyRoot = root;
      return { mode: 'private-feed-child' };
    },
    fetchWithPolicy: async (_url, options) => {
      requestedHeaders = options.headers;
      return new Response(new Uint8Array([1, 2]), {
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-1/2' }
      });
    }
  });

  const response = await handler(new Request(proxyUrl('entry-1', remoteService.data.entries[0].videoUrl), {
    headers: { Range: 'bytes=0-1' }
  }));
  assert.equal(response.status, 206);
  assert.equal(policyRoot, 'http://127.0.0.1:58452/');
  assert.equal(requestedHeaders['User-Agent'], 'Mozilla/5.0 Tidings/1.1.16 Electron/43.1.0');
  assert.equal(requestedHeaders.Referer, 'https://video.example.com/');
  assert.equal(requestedHeaders.Range, 'bytes=0-1');
});

test('Web media streams release their slot and cancel upstream on every terminal path', async (t) => {
  for (const terminal of ['complete', 'failure', 'cancel']) {
    await t.test(terminal, async () => {
      let handler = null;
      let upstreamAborts = 0;
      let upstreamCancels = 0;
      let firstController = null;
      const mediaService = makeMediaService(MAX_ACTIVE_MEDIA_STREAMS + 2);
      registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, mediaService, {
        childPolicyForRoot: async () => ({ mode: 'derived-public' }),
        fetchWithPolicy: async (url, options) => {
          const isFirst = url.endsWith('movie-1.mp4');
          if (isFirst) {
            options.signal?.addEventListener?.('abort', () => {
              upstreamAborts += 1;
            }, { once: true });
          }
          const body = new ReadableStream({
            start(controller) {
              if (isFirst) firstController = controller;
            },
            cancel() {
              if (isFirst) upstreamCancels += 1;
            }
          });
          return new Response(body, { headers: { 'content-type': 'video/mp4' } });
        }
      });

      const activeResponses = [];
      for (let index = 0; index < MAX_ACTIVE_MEDIA_STREAMS; index += 1) {
        const entry = mediaService.data.entries[index];
        activeResponses.push(await handler(new Request(proxyUrl(entry.id, entry.videoUrl))));
      }
      const seventhEntry = mediaService.data.entries[MAX_ACTIVE_MEDIA_STREAMS];
      assert.equal(
        (await handler(new Request(proxyUrl(seventhEntry.id, seventhEntry.videoUrl)))).status,
        503
      );

      if (terminal === 'complete') {
        firstController.enqueue(new Uint8Array([1, 2, 3]));
        firstController.close();
        assert.deepEqual([...new Uint8Array(await activeResponses[0].arrayBuffer())], [1, 2, 3]);
      } else if (terminal === 'failure') {
        firstController.error(new Error('media stream failed'));
        await assert.rejects(activeResponses[0].arrayBuffer(), /media stream failed/);
      } else {
        await activeResponses[0].body.cancel();
        await activeResponses[0].body.cancel();
        assert.equal(upstreamCancels, 1);
      }

      assert.equal(upstreamAborts, 1);
      const recovered = await handler(new Request(proxyUrl(seventhEntry.id, seventhEntry.videoUrl)));
      assert.equal(recovered.status, 200);
      const eighthEntry = mediaService.data.entries[MAX_ACTIVE_MEDIA_STREAMS + 1];
      assert.equal(
        (await handler(new Request(proxyUrl(eighthEntry.id, eighthEntry.videoUrl)))).status,
        503
      );
      await recovered.body.cancel();
      await Promise.all(activeResponses.slice(1).map((response) => response.body.cancel()));
    });
  }
});

test('media idle timeout aborts and cancels six stalled streams before admitting the seventh', async () => {
  let handler = null;
  let fetchCalls = 0;
  const events = [];
  const finishCancel = [];
  const mediaService = makeMediaService(MAX_ACTIVE_MEDIA_STREAMS + 1);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, mediaService, {
    mediaBodyIdleTimeoutMs: 25,
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (_url, options) => {
      const index = fetchCalls;
      fetchCalls += 1;
      options.signal.addEventListener('abort', () => events.push(`abort:${index}`), { once: true });
      return new Response(new ReadableStream({
        start(controller) {
          if (index === MAX_ACTIVE_MEDIA_STREAMS) {
            controller.enqueue(new Uint8Array([7]));
            controller.close();
          }
        },
        cancel() {
          events.push(`cancel:${index}`);
          if (index < MAX_ACTIVE_MEDIA_STREAMS) {
            return new Promise((resolve) => finishCancel.push(resolve));
          }
        }
      }), { headers: { 'content-type': 'video/mp4' } });
    }
  });

  const responses = [];
  for (let index = 0; index < MAX_ACTIVE_MEDIA_STREAMS; index += 1) {
    const entry = mediaService.data.entries[index];
    responses.push(await handler(new Request(proxyUrl(entry.id, entry.videoUrl))));
  }
  const seventh = mediaService.data.entries[MAX_ACTIVE_MEDIA_STREAMS];
  assert.equal((await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)))).status, 503);

  const stalled = await Promise.allSettled(responses.map((response) => response.arrayBuffer()));
  assert.equal(stalled.every((result) => result.status === 'rejected'
    && /media stream idle timeout/.test(result.reason?.message)), true);
  assert.equal(finishCancel.length, MAX_ACTIVE_MEDIA_STREAMS);
  for (let index = 0; index < MAX_ACTIVE_MEDIA_STREAMS; index += 1) {
    assert(events.indexOf(`abort:${index}`) !== -1);
    assert(events.indexOf(`cancel:${index}`) > events.indexOf(`abort:${index}`));
  }
  assert.equal((await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)))).status, 503);

  finishCancel.forEach((resolve) => resolve());
  await new Promise((resolve) => setImmediate(resolve));
  const recovered = await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)));
  assert.equal(recovered.status, 200);
  assert.deepEqual([...new Uint8Array(await recovered.arrayBuffer())], [7]);
});

test('client cancel keeps its media slot until upstream cancellation settles', async () => {
  let handler = null;
  let fetchCalls = 0;
  let finishCancel = null;
  const events = [];
  const mediaService = makeMediaService(MAX_ACTIVE_MEDIA_STREAMS + 1);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, mediaService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (_url, options) => {
      const index = fetchCalls;
      fetchCalls += 1;
      options.signal.addEventListener('abort', () => events.push(`abort:${index}`), { once: true });
      return new Response(new ReadableStream({
        start(controller) {
          if (index === MAX_ACTIVE_MEDIA_STREAMS) {
            controller.enqueue(new Uint8Array([7]));
            controller.close();
          }
        },
        cancel() {
          events.push(`cancel:${index}`);
          if (index === 0) return new Promise((resolve) => { finishCancel = resolve; });
        }
      }), { headers: { 'content-type': 'video/mp4' } });
    }
  });

  const active = [];
  for (let index = 0; index < MAX_ACTIVE_MEDIA_STREAMS; index += 1) {
    const entry = mediaService.data.entries[index];
    active.push(await handler(new Request(proxyUrl(entry.id, entry.videoUrl))));
  }
  const seventh = mediaService.data.entries[MAX_ACTIVE_MEDIA_STREAMS];
  const canceling = active[0].body.cancel();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.slice(0, 2), ['abort:0', 'cancel:0']);
  assert.equal(typeof finishCancel, 'function');
  assert.equal((await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)))).status, 503);

  finishCancel();
  await canceling;
  const recovered = await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)));
  assert.equal(recovered.status, 200);
  assert.deepEqual([...new Uint8Array(await recovered.arrayBuffer())], [7]);
  await Promise.all(active.slice(1).map((response) => response.body.cancel().catch(() => {})));
});

test('client cancel releases its media slot after the cleanup deadline when upstream never settles', async () => {
  let handler = null;
  let fetchCalls = 0;
  const mediaService = makeMediaService(MAX_ACTIVE_MEDIA_STREAMS + 1);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, mediaService, {
    responseBodyCleanupTimeoutMs: 25,
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      const index = fetchCalls;
      fetchCalls += 1;
      return new Response(new ReadableStream({
        start(controller) {
          if (index === MAX_ACTIVE_MEDIA_STREAMS) {
            controller.enqueue(new Uint8Array([7]));
            controller.close();
          }
        },
        cancel() {
          if (index === 0) return new Promise(() => {});
        }
      }), { headers: { 'content-type': 'video/mp4' } });
    }
  });

  const active = [];
  for (let index = 0; index < MAX_ACTIVE_MEDIA_STREAMS; index += 1) {
    const entry = mediaService.data.entries[index];
    active.push(await handler(new Request(proxyUrl(entry.id, entry.videoUrl))));
  }
  const seventh = mediaService.data.entries[MAX_ACTIVE_MEDIA_STREAMS];
  const canceling = active[0].body.cancel();
  assert.equal((await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)))).status, 503);
  await canceling;
  const recovered = await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)));
  assert.equal(recovered.status, 200);
  await recovered.arrayBuffer();
  await Promise.all(active.slice(1).map((response) => response.body.cancel()));
});

test('media idle timeout releases its slot after the cleanup deadline when upstream never settles', async () => {
  let handler = null;
  let fetchCalls = 0;
  const mediaService = makeMediaService(MAX_ACTIVE_MEDIA_STREAMS + 1);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, mediaService, {
    mediaBodyIdleTimeoutMs: 20,
    responseBodyCleanupTimeoutMs: 25,
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      const index = fetchCalls;
      fetchCalls += 1;
      return new Response(new ReadableStream({
        start(controller) {
          if (index === MAX_ACTIVE_MEDIA_STREAMS) {
            controller.enqueue(new Uint8Array([7]));
            controller.close();
          }
        },
        cancel() {
          return new Promise(() => {});
        }
      }), { headers: { 'content-type': 'video/mp4' } });
    }
  });

  const active = [];
  for (let index = 0; index < MAX_ACTIVE_MEDIA_STREAMS; index += 1) {
    const entry = mediaService.data.entries[index];
    active.push(await handler(new Request(proxyUrl(entry.id, entry.videoUrl))));
  }
  const seventh = mediaService.data.entries[MAX_ACTIVE_MEDIA_STREAMS];
  const stalled = active[0].arrayBuffer();
  await assert.rejects(stalled, /media stream idle timeout/);
  assert.equal((await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)))).status, 503);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const recovered = await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)));
  assert.equal(recovered.status, 200);
  await recovered.arrayBuffer();
  await Promise.all(active.slice(1).map((response) => response.body.cancel().catch(() => {})));
});

test('media idle timeout resets on progress and does not impose a total playback lifetime', async () => {
  let handler = null;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, makeMediaService(1), {
    mediaBodyIdleTimeoutMs: 30,
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      let chunks = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (chunks === 3) {
            controller.close();
            return;
          }
          chunks += 1;
          controller.enqueue(new Uint8Array([chunks]));
        }
      }), { headers: { 'content-type': 'audio/mpeg' } });
    }
  });
  const entry = makeMediaService(1).data.entries[0];
  const startedAt = Date.now();
  const response = await handler(new Request(proxyUrl(entry.id, entry.videoUrl)));
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
  assert.equal(Date.now() - startedAt >= 60, true);
});

test('media header failure keeps its slot until response body cancellation settles', async () => {
  let handler = null;
  let fetchCalls = 0;
  let finishCancel = null;
  const mediaService = makeMediaService(MAX_ACTIVE_MEDIA_STREAMS + 1);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, mediaService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (url) => {
      fetchCalls += 1;
      if (url.endsWith(`movie-${MAX_ACTIVE_MEDIA_STREAMS}.mp4`)) {
        return new Response(new ReadableStream({
          cancel() {
            return new Promise((resolve) => { finishCancel = resolve; });
          }
        }), { headers: { 'content-type': 'text/html' } });
      }
      if (url.endsWith(`movie-${MAX_ACTIVE_MEDIA_STREAMS + 1}.mp4`)) {
        return new Response(new Uint8Array([7]), { headers: { 'content-type': 'video/mp4' } });
      }
      return new Response(new ReadableStream({ cancel() {} }), { headers: { 'content-type': 'video/mp4' } });
    }
  });

  const active = [];
  for (let index = 0; index < MAX_ACTIVE_MEDIA_STREAMS - 1; index += 1) {
    const entry = mediaService.data.entries[index];
    active.push(await handler(new Request(proxyUrl(entry.id, entry.videoUrl))));
  }
  const failingEntry = mediaService.data.entries[MAX_ACTIVE_MEDIA_STREAMS - 1];
  let failureResolved = false;
  const failing = handler(new Request(proxyUrl(failingEntry.id, failingEntry.videoUrl)))
    .then((response) => {
      failureResolved = true;
      return response;
    });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishCancel, 'function');
  const seventh = mediaService.data.entries[MAX_ACTIVE_MEDIA_STREAMS];
  assert.equal((await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)))).status, 503);
  assert.equal(failureResolved, false);
  assert.equal(fetchCalls, MAX_ACTIVE_MEDIA_STREAMS);

  finishCancel();
  assert.equal((await failing).status, 415);
  const recovered = await handler(new Request(proxyUrl(seventh.id, seventh.videoUrl)));
  assert.equal(recovered.status, 200);
  assert.deepEqual([...new Uint8Array(await recovered.arrayBuffer())], [7]);
  await Promise.all(active.map((response) => response.body.cancel()));
});

test('retries one transient upstream image failure but does not retry a permanent response', async () => {
  let handler = null;
  let transientCalls = 0;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      transientCalls += 1;
      if (transientCalls === 1) return new Response('retry', { status: 503 });
      return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } });
    }
  });
  const source = 'https://cdn.example.com/server-image.png';
  assert.equal((await handler(new Request(imageProxyUrl('entry-1', source)))).status, 200);
  assert.equal(transientCalls, 2);

  let permanentCalls = 0;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      permanentCalls += 1;
      return new Response('missing', { status: 404 });
    }
  });
  assert.equal((await handler(new Request(imageProxyUrl('entry-1', source)))).status, 404);
  assert.equal(permanentCalls, 1);
});

test('waits for a transient image response body to cancel before retrying', async () => {
  let handler = null;
  let fetchCalls = 0;
  let cancelCalls = 0;
  let finishCancel = null;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      fetchCalls += 1;
      if (fetchCalls > 1) {
        return new Response(pngFixture(), { headers: { 'content-type': 'image/png' } });
      }
      return new Response(new ReadableStream({
        cancel() {
          cancelCalls += 1;
          return new Promise((resolve) => { finishCancel = resolve; });
        }
      }), { status: 503 });
    }
  });

  const pending = handler(new Request(imageProxyUrl('entry-1', 'https://cdn.example.com/server-image.png')));
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(cancelCalls, 1);
  assert.equal(fetchCalls, 1);

  finishCancel();
  const response = await pending;
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.equal(fetchCalls, 2);
});

test('reserves protocol image capacity for the current scope and selected article', async () => {
  let handler = null;
  const started = [];
  const imageService = makeImageService(12);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (url) => {
      started.push(url);
      return createHangingImageResponse();
    }
  });
  const request = (index, lane) => handler(new Request(imageProxyUrlWithGeneration(
    imageService.data.entries[index].id,
    `https://cdn.example.com/server-image-${index + 1}.png`,
    `${lane}:1`,
    lane
  )));

  const background = [];
  for (let index = 0; index < MAX_ACTIVE_BACKGROUND_IMAGE_STREAMS; index += 1) {
    background.push(await request(index, 'background'));
  }
  const queuedBackground = request(MAX_ACTIVE_BACKGROUND_IMAGE_STREAMS, 'background');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started.length, MAX_ACTIVE_BACKGROUND_IMAGE_STREAMS);

  const scope = [];
  for (let index = 0; index < MAX_ACTIVE_SCOPE_IMAGE_STREAMS; index += 1) {
    scope.push(await request(3 + index, 'scope'));
  }
  assert.equal(started.length, MAX_ACTIVE_BACKGROUND_IMAGE_STREAMS + MAX_ACTIVE_SCOPE_IMAGE_STREAMS);

  const article = [];
  for (let index = 0; index < MAX_ACTIVE_ARTICLE_IMAGE_STREAMS; index += 1) {
    article.push(await request(7 + index, 'article'));
  }
  assert.equal(started.length, MAX_ACTIVE_IMAGE_STREAMS);

  const canceled = imageService.cancelProtocolImageRequests({
    lane: 'article',
    activeGeneration: 'article:2'
  });
  assert.equal(canceled, MAX_ACTIVE_ARTICLE_IMAGE_STREAMS);
  imageService.cancelProtocolImageRequests();
  const queuedResponse = await queuedBackground;
  assert.equal(queuedResponse.status, 499);
  await Promise.all([...background, ...scope, ...article].map((response) => response.body.cancel().catch(() => {})));
});

test('image header failure keeps its slot until response body cancellation settles', async () => {
  let handler = null;
  let fetchCalls = 0;
  let finishCancel = null;
  const imageService = makeImageService(MAX_ACTIVE_IMAGE_STREAMS + 1);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (url) => {
      fetchCalls += 1;
      if (url.endsWith(`server-image-${MAX_ACTIVE_IMAGE_STREAMS}.png`)) {
        return new Response(new ReadableStream({
          cancel() {
            return new Promise((resolve) => { finishCancel = resolve; });
          }
        }), { headers: { 'content-type': 'text/html' } });
      }
      if (url.endsWith(`server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`)) {
        return new Response(pngFixture(), { headers: { 'content-type': 'image/png' } });
      }
      return createHangingImageResponse();
    }
  });

  const active = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS - 1; index += 1) {
    active.push(await handler(new Request(imageProxyUrl(
      imageService.data.entries[index].id,
      `https://cdn.example.com/server-image-${index + 1}.png`
    ))));
  }
  let failureResolved = false;
  const failing = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS - 1].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS}.png`
  ))).then((response) => {
    failureResolved = true;
    return response;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishCancel, 'function');

  let queuedResolved = false;
  const queued = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`
  ))).then((response) => {
    queuedResolved = true;
    return response;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(failureResolved, false);
  assert.equal(queuedResolved, false);
  assert.equal(fetchCalls, MAX_ACTIVE_IMAGE_STREAMS);

  finishCancel();
  assert.equal((await failing).status, 415);
  const recovered = await queued;
  assert.equal(recovered.status, 200);
  await recovered.arrayBuffer();
  await Promise.all(active.map((response) => response.body.cancel()));
});

test('bounded response cleanup releases an image slot when upstream cancel never settles', async () => {
  let handler = null;
  let fetchCalls = 0;
  const imageService = makeImageService(MAX_ACTIVE_IMAGE_STREAMS + 1);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    responseBodyCleanupTimeoutMs: 25,
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (url) => {
      fetchCalls += 1;
      if (url.endsWith(`server-image-${MAX_ACTIVE_IMAGE_STREAMS}.png`)) {
        return new Response(new ReadableStream({
          cancel() {
            return new Promise(() => {});
          }
        }), { headers: { 'content-type': 'text/html' } });
      }
      if (url.endsWith(`server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`)) {
        return new Response(pngFixture(), { headers: { 'content-type': 'image/png' } });
      }
      return createHangingImageResponse();
    }
  });

  const active = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS - 1; index += 1) {
    active.push(await handler(new Request(imageProxyUrl(
      imageService.data.entries[index].id,
      `https://cdn.example.com/server-image-${index + 1}.png`
    ))));
  }
  const failing = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS - 1].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS}.png`
  )));
  const queued = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`
  )));

  assert.equal((await failing).status, 415);
  const recovered = await queued;
  assert.equal(recovered.status, 200);
  assert.equal(fetchCalls, MAX_ACTIVE_IMAGE_STREAMS + 1);
  await recovered.arrayBuffer();
  await Promise.all(active.map((response) => response.body.cancel()));
});

test('does not retry a transient image response whose body cleanup misses the deadline', async () => {
  let handler = null;
  let fetchCalls = 0;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    responseBodyCleanupTimeoutMs: 25,
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      fetchCalls += 1;
      return new Response(new ReadableStream({
        cancel() {
          return new Promise(() => {});
        }
      }), { status: 503 });
    }
  });

  const response = await handler(new Request(imageProxyUrl(
    'entry-1',
    'https://cdn.example.com/server-image.png'
  )));
  assert.equal(response.status, 504);
  assert.equal(fetchCalls, 1);
});

test('does not retry a transient image response when body cancellation rejects', async () => {
  let handler = null;
  let fetchCalls = 0;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      fetchCalls += 1;
      return new Response(new ReadableStream({
        cancel() {
          return Promise.reject(new Error('cleanup failed'));
        }
      }), { status: 503 });
    }
  });

  const response = await handler(new Request(imageProxyUrl(
    'entry-1',
    'https://cdn.example.com/server-image.png'
  )));
  assert.equal(response.status, 504);
  assert.equal(fetchCalls, 1);
});

test('does not start a retry after the image request is canceled during backoff', async () => {
  let handler = null;
  let fetchCalls = 0;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      fetchCalls += 1;
      return new Response('retry', { status: 503 });
    }
  });
  const source = 'https://cdn.example.com/server-image.png';
  const pending = handler(new Request(imageProxyUrl('entry-1', source)));
  setTimeout(() => service.cancelProtocolImageRequests(), 50);
  assert.equal((await pending).status, 499);
  assert.equal(fetchCalls, 1);
});

test('protocol image cancellation keeps the current generation alive while canceling older active and queued requests', async () => {
  let handler = null;
  const imageService = makeImageService(MAX_ACTIVE_IMAGE_STREAMS + 2);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => createHangingImageResponse()
  });

  const activeResponses = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS - 1; index += 1) {
    activeResponses.push(await handler(new Request(imageProxyUrlWithGeneration(
      imageService.data.entries[index].id,
      `https://cdn.example.com/server-image-${index + 1}.png`,
      'old-generation'
    ))));
  }
  const currentResponse = await handler(new Request(imageProxyUrlWithGeneration(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS - 1].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS}.png`,
    'current-generation'
  )));

  const queuedOld = handler(new Request(imageProxyUrlWithGeneration(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`,
    'old-generation'
  )));
  const queuedCurrent = handler(new Request(imageProxyUrlWithGeneration(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS + 1].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 2}.png`,
    'current-generation'
  )));
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(imageService.cancelProtocolImageRequests('current-generation'), MAX_ACTIVE_IMAGE_STREAMS);
  const oldQueuedResponse = await queuedOld;
  assert.equal(oldQueuedResponse.status, 499);

  await currentResponse.body.cancel();
  const resumedCurrent = await queuedCurrent;
  assert.equal(resumedCurrent.status, 200);
  await resumedCurrent.body.cancel();
  await Promise.all(activeResponses.map((response) => response.body.cancel().catch(() => {})));
});

test('queues image requests until an active slot is released', async () => {
  let handler = null;
  const imageService = makeImageService(MAX_ACTIVE_IMAGE_STREAMS + 1);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => createHangingImageResponse()
  });

  const activeResponses = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS; index += 1) {
    activeResponses.push(await handler(new Request(imageProxyUrl(
      imageService.data.entries[index].id,
      `https://cdn.example.com/server-image-${index + 1}.png`
    ))));
  }

  let queuedResolved = false;
  const queuedPromise = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`
  ))).then((response) => {
    queuedResolved = true;
    return response;
  });

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(queuedResolved, false);

  await activeResponses[0].body.cancel();
  const queuedResponse = await queuedPromise;
  assert.equal(queuedResponse.status, 200);
  await queuedResponse.body.cancel();
  await Promise.all(activeResponses.slice(1).map((response) => response.body.cancel()));
});

test('cache hits use bounded image delivery slots and release them after consumption', async () => {
  let handler = null;
  let fetchCalls = 0;
  let resolved = 0;
  const deliveryCount = 60;
  const source = 'https://cdn.example.com/shared-image.png';
  const imageService = makeSharedImageService(deliveryCount, source);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      fetchCalls += 1;
      return new Response(pngFixture(), {
        headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' }
      });
    }
  });

  const prime = await handler(new Request(imageProxyUrl('entry-1', source)));
  await prime.arrayBuffer();
  assert.equal(fetchCalls, 1);

  const deliveries = Array.from({ length: deliveryCount }, (_, index) => (
    handler(new Request(imageProxyUrl(`entry-${index + 1}`, source)))
    .then((response) => {
      resolved += 1;
      return response;
    })
  ));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(resolved, MAX_ACTIVE_IMAGE_STREAMS);
  assert.equal(fetchCalls, 1);

  for (const delivery of deliveries) {
    const response = await delivery;
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), pngFixture());
  }
  assert.equal(resolved, deliveryCount);
  assert.equal(fetchCalls, 1);
});

test('generation cancellation aborts active and queued cache-hit deliveries', async () => {
  let handler = null;
  let fetchCalls = 0;
  const source = 'https://cdn.example.com/shared-image.png';
  const imageService = makeSharedImageService(MAX_ACTIVE_IMAGE_STREAMS + 2, source);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      fetchCalls += 1;
      return new Response(pngFixture(), {
        headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' }
      });
    }
  });

  const prime = await handler(new Request(imageProxyUrl('entry-1', source)));
  await prime.arrayBuffer();
  const active = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS; index += 1) {
    active.push(await handler(new Request(imageProxyUrlWithGeneration(
      `entry-${index + 1}`,
      source,
      'stale-generation'
    ))));
  }
  const queued = handler(new Request(imageProxyUrlWithGeneration(
    `entry-${MAX_ACTIVE_IMAGE_STREAMS + 1}`,
    source,
    'stale-generation'
  )));
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(imageService.cancelProtocolImageRequests('current-generation'), MAX_ACTIVE_IMAGE_STREAMS + 1);
  assert.equal((await queued).status, 499);
  const settled = await Promise.allSettled(active.map((response) => response.arrayBuffer()));
  assert.equal(settled.every((result) => result.status === 'rejected'
    && /Image request aborted/.test(result.reason?.message)), true);
  assert.equal(fetchCalls, 1);

  const recovered = await handler(new Request(imageProxyUrlWithGeneration(
    `entry-${MAX_ACTIVE_IMAGE_STREAMS + 2}`,
    source,
    'current-generation'
  )));
  assert.equal(recovered.status, 200);
  await recovered.arrayBuffer();
});

test('request abort cancels active and queued cache hits without leaking delivery slots', async () => {
  let handler = null;
  let fetchCalls = 0;
  const source = 'https://cdn.example.com/shared-image.png';
  const imageService = makeSharedImageService(MAX_ACTIVE_IMAGE_STREAMS + 2, source);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      fetchCalls += 1;
      return new Response(pngFixture(), {
        headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' }
      });
    }
  });

  const prime = await handler(new Request(imageProxyUrl('entry-1', source)));
  await prime.arrayBuffer();
  const activeAbort = new AbortController();
  const active = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS; index += 1) {
    active.push(await handler(new Request(imageProxyUrl(`entry-${index + 1}`, source),
      index === 0 ? { signal: activeAbort.signal } : {})));
  }
  const queuedAbort = new AbortController();
  const abortedQueued = handler(new Request(imageProxyUrl(`entry-${MAX_ACTIVE_IMAGE_STREAMS + 1}`, source), {
    signal: queuedAbort.signal
  }));
  const next = handler(new Request(imageProxyUrl(`entry-${MAX_ACTIVE_IMAGE_STREAMS + 2}`, source)));
  await new Promise((resolve) => setTimeout(resolve, 20));
  queuedAbort.abort();
  assert.equal((await abortedQueued).status, 499);

  activeAbort.abort();
  await assert.rejects(active[0].arrayBuffer(), /Image request aborted/);
  const resumed = await next;
  assert.equal(resumed.status, 200);
  await resumed.arrayBuffer();
  await Promise.all(active.slice(1).map((response) => response.body.cancel()));
  assert.equal(fetchCalls, 1);
});

test('returns 499 and leaves no slot occupied when an image request is aborted while queued', async () => {
  let handler = null;
  const imageService = makeImageService(MAX_ACTIVE_IMAGE_STREAMS + 2);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => createHangingImageResponse()
  });

  const activeResponses = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS; index += 1) {
    activeResponses.push(await handler(new Request(imageProxyUrl(
      imageService.data.entries[index].id,
      `https://cdn.example.com/server-image-${index + 1}.png`
    ))));
  }

  const queuedAbort = new AbortController();
  const queuedPromise = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`
  ), {
    signal: queuedAbort.signal
  }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  queuedAbort.abort();
  assert.equal((await queuedPromise).status, 499);

  await activeResponses[0].body.cancel();
  const nextResponse = await handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS + 1].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 2}.png`
  )));
  assert.equal(nextResponse.status, 200);
  await nextResponse.body.cancel();
  await Promise.all(activeResponses.slice(1).map((response) => response.body.cancel()));
});

test('returns 503 only after the bounded image queue is full', async () => {
  let handler = null;
  const imageService = makeImageService(MAX_ACTIVE_IMAGE_STREAMS + MAX_QUEUED_IMAGE_REQUESTS + 2);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => createHangingImageResponse()
  });

  const activeResponses = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS; index += 1) {
    activeResponses.push(await handler(new Request(imageProxyUrl(
      imageService.data.entries[index].id,
      `https://cdn.example.com/server-image-${index + 1}.png`
    ))));
  }

  const queuedControllers = [];
  const queuedResponses = [];
  for (let index = 0; index < MAX_QUEUED_IMAGE_REQUESTS; index += 1) {
    const controller = new AbortController();
    queuedControllers.push(controller);
    queuedResponses.push(handler(new Request(imageProxyUrl(
      imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS + index].id,
      `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + index + 1}.png`
    ), {
      signal: controller.signal
    })));
  }
  await new Promise((resolve) => setTimeout(resolve, 30));

  const overflow = await handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS + MAX_QUEUED_IMAGE_REQUESTS].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + MAX_QUEUED_IMAGE_REQUESTS + 1}.png`
  )));
  assert.equal(overflow.status, 503);

  queuedControllers.forEach((controller) => controller.abort());
  const settledQueued = await Promise.all(queuedResponses);
  assert.equal(settledQueued.every((response) => response.status === 499), true);
  await Promise.all(activeResponses.map((response) => response.body.cancel()));
});

test('rejects non-images and declared images above the bounded size', async () => {
  const responses = [
    new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }),
    new Response(new Uint8Array([1]), {
      headers: { 'content-type': 'image/png', 'content-length': String(MAX_IMAGE_BYTES + 1) }
    })
  ];
  let handler = null;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => responses.shift()
  });
  const request = () => new Request(imageProxyUrl('entry-1', 'https://cdn.example.com/server-image.png'));

  assert.equal((await handler(request())).status, 415);
  assert.equal((await handler(request())).status, 413);
});

test('accepts bounded static SVG images with explicit dimensions or a viewBox', async () => {
  let handler = null;
  const responses = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" data-fixture="removed"><defs><linearGradient id="g"><stop stop-color="#ff5c00"/></linearGradient></defs><rect width="640" height="360" fill="url(#g)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><path d="M0 0h320v180H0z" fill="#fff"/></svg>'
  ];
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => new Response(responses.shift(), {
      headers: {
        'content-type': 'image/svg+xml',
        'cache-control': 'no-store',
        etag: 'upstream-svg-before-sanitizing'
      }
    })
  });

  for (const expectedDimension of ['width="640"', 'viewBox="0 0 320 180"']) {
    const response = await handler(new Request(imageProxyUrl('entry-1', 'https://cdn.example.com/server-image.png')));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^image\/svg\+xml/);
    const body = await response.text();
    assert.match(body, /^<svg\b/);
    assert.match(body, new RegExp(expectedDimension));
    assert.doesNotMatch(body, /data-fixture/);
    assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(body)));
    assert.equal(response.headers.get('etag'), null);
  }
});

test('keeps readable SVG content when feeds use unsupported presentation wrappers or nested SVGs', async () => {
  let handler = null;
  const responses = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="106" height="20"><defs><filter id="shadow"><feGaussianBlur stdDeviation="1"/></filter></defs><rect width="106" height="20" filter="url(#shadow)" fill="#555"/><text x="8" y="14">badge</text></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="20"><style>@import url(https://fonts.example/font.css);</style><a href="https://example.com"><rect width="120" height="20" fill="#fff"/><text x="8" y="14">status</text></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 250 53"><rect width="250" height="53"/><svg viewBox="0 0 20 20" width="12" height="10" x="50" y="11"><path d="M0 0h20v20H0z"/></svg></svg>'
  ];
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => new Response(responses.shift(), { headers: { 'content-type': 'image/svg+xml' } })
  });

  for (let index = 0; index < 3; index += 1) {
    const response = await handler(new Request(imageProxyUrl('entry-1', 'https://cdn.example.com/server-image.png')));
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /^<svg\b/);
    assert.match(body, /<(?:rect|path)\b/);
    assert.doesNotMatch(body, /https:\/\//);
  }
});

test('rejects active external malformed and oversized SVG images', async () => {
  const rejected = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><foreignObject><div>unsafe</div></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" onload="alert(1)"><rect width="10" height="10"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><use href="https://example.com/a.svg#shape"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="url(https://example.com/a.svg#paint)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${MAX_IMAGE_DIMENSION + 1}" height="1"><rect width="1" height="1"/></svg>`,
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10000 5000"><rect width="1" height="1"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="invalid"><rect width="1" height="1"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>'
  ];
  let handler = null;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => new Response(rejected.shift(), { headers: { 'content-type': 'image/svg+xml' } })
  });

  const rejectedCount = rejected.length;
  for (let index = 0; index < rejectedCount; index += 1) {
    const response = await handler(new Request(imageProxyUrl('entry-1', 'https://cdn.example.com/server-image.png')));
    assert.equal(response.status, index >= 6 && index <= 7 ? 413 : 415);
  }
});

test('bounds SVG reads by the image byte budget without trusting Content-Length', async () => {
  let handler = null;
  const oversized = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><desc>${'x'.repeat(MAX_IMAGE_BYTES)}</desc></svg>`;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => new Response(oversized, { headers: { 'content-type': 'image/svg+xml' } })
  });

  const response = await handler(new Request(imageProxyUrl('entry-1', 'https://cdn.example.com/server-image.png')));
  assert.equal(response.status, 413);
});

test('an unsupported image releases its active slot for the next queued request', async () => {
  let handler = null;
  let unsupportedCanceled = false;
  const imageService = makeImageService(MAX_ACTIVE_IMAGE_STREAMS + 2);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (url) => {
      if (url.endsWith(`server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`)) {
        return new Response(new ReadableStream({
          cancel() {
            unsupportedCanceled = true;
          }
        }), { headers: { 'content-type': 'image/bmp' } });
      }
      if (url.endsWith(`server-image-${MAX_ACTIVE_IMAGE_STREAMS + 2}.png`)) {
        return new Response(pngFixture(), { headers: { 'content-type': 'image/png' } });
      }
      return createHangingImageResponse();
    }
  });

  const activeResponses = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS; index += 1) {
    activeResponses.push(await handler(new Request(imageProxyUrl(
      imageService.data.entries[index].id,
      `https://cdn.example.com/server-image-${index + 1}.png`
    ))));
  }
  const unsupported = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`
  )));
  const queued = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS + 1].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 2}.png`
  )));

  await new Promise((resolve) => setTimeout(resolve, 20));
  await activeResponses[0].body.cancel();
  assert.equal((await unsupported).status, 415);
  assert.equal(unsupportedCanceled, true);
  const recovered = await queued;
  assert.equal(recovered.status, 200);
  await recovered.arrayBuffer();
  await Promise.all(activeResponses.slice(1).map((response) => response.body.cancel()));
});

test('image response headers never invent public caching', () => {
  const headers = imageResponseHeaders(new Response(new Uint8Array([1]), {
    headers: { 'content-type': 'image/png' }
  }));
  assert.equal(headers.get('cache-control'), 'no-store');
});

test('image dimension guard rejects oversized PNG JPEG and WebP headers without full decode', () => {
  assert.throws(
    () => imageDimensionGuard('image/png')?.(pngFixture({ width: MAX_IMAGE_DIMENSION + 1, height: 1 })),
    /pixel limit/
  );
  assert.throws(
    () => imageDimensionGuard('image/jpeg')?.(jpegFixture({ width: 9000, height: 9000 })),
    /pixel limit/
  );
  assert.throws(
    () => imageDimensionGuard('image/webp')?.(webpFixture({ width: MAX_IMAGE_DIMENSION + 1, height: 1 })),
    /pixel limit/
  );
  assert.doesNotThrow(() => imageDimensionGuard('image/png')?.(pngFixture({ width: 4096, height: 4096 })));
  assert.equal(MAX_IMAGE_PIXELS > 0, true);
  assert.equal(MAX_IMAGE_HEADER_BYTES >= 64, true);
});

test('PNG JPEG and WebP guards reject EOF before dimensions are validated', () => {
  for (const [mime, fixture] of [
    ['image/png', pngFixture().subarray(0, 8)],
    ['image/jpeg', jpegFixture().subarray(0, 2)],
    ['image/webp', webpFixture().subarray(0, 12)]
  ]) {
    assert.throws(
      () => inspectImageFixture(mime, fixture, {}, 1),
      /dimensions could not be validated/,
      mime
    );
  }
});

test('GIF dimension guard accepts bounded animation and rejects dimensions frames and malformed input', () => {
  assert.doesNotThrow(() => inspectImageFixture('image/gif', gifFixture({ width: 320, height: 240, frames: 2 })));
  assert.throws(
    () => inspectImageFixture('image/gif', gifFixture({ width: MAX_IMAGE_DIMENSION + 1 })),
    /pixel limit/
  );
  assert.throws(
    () => inspectImageFixture('image/gif', gifFixture({ width: 2, height: 2, frames: 3 }), {
      maxGifFrames: 2,
      maxGifDecodedPixels: MAX_GIF_DECODED_PIXELS
    }),
    /frame limit/
  );
  assert.throws(
    () => inspectImageFixture('image/gif', gifFixture({ width: 4, height: 4, frames: 3 }), {
      maxGifFrames: MAX_GIF_FRAMES,
      maxGifDecodedPixels: 32
    }),
    /decoded pixel limit/
  );
  assert.throws(
    () => inspectImageFixture('image/gif', gifFixture().subarray(0, -1)),
    /not a valid GIF/
  );
  assert.throws(
    () => inspectImageFixture('image/gif', Buffer.from('not a gif')),
    /not a valid GIF/
  );
});

test('GIF budgets charge every frame against the logical canvas independent of chunk boundaries', () => {
  const smallFrameBomb = gifFixture({
    width: 10000,
    height: 4000,
    frames: 3,
    frameWidth: 1,
    frameHeight: 1
  });
  const options = {
    maxGifFrames: MAX_GIF_FRAMES,
    maxGifDecodedPixels: MAX_GIF_DECODED_PIXELS
  };
  for (const chunkSize of [smallFrameBomb.length, 1]) {
    assert.throws(
      () => inspectImageFixture('image/gif', smallFrameBomb, options, chunkSize),
      /decoded pixel limit/,
      `chunk size ${chunkSize}`
    );
  }

  const delayedFirstFrame = gifWithCommentBeforeFirstFrame(64);
  for (const chunkSize of [delayedFirstFrame.length, 1]) {
    assert.throws(
      () => inspectImageFixture('image/gif', delayedFirstFrame, { maxHeaderBytes: 32 }, chunkSize),
      /dimensions could not be validated/,
      `chunk size ${chunkSize}`
    );
  }
});

test('AVIF dimension guard accepts bounded ispe and rejects dimensions brands and malformed boxes', () => {
  assert.doesNotThrow(() => inspectImageFixture('image/avif', avifFixture({ width: 1920, height: 1080 })));
  assert.throws(
    () => inspectImageFixture('image/avif', avifFixture({ width: MAX_IMAGE_DIMENSION + 1 })),
    /pixel limit/
  );
  assert.throws(
    () => inspectImageFixture('image/avif', avifFixture({ brand: 'heic' })),
    /not a valid AVIF/
  );
  assert.throws(
    () => inspectImageFixture('image/avif', avifFixture({ truncate: 1 })),
    /not a valid AVIF/
  );
  const invalidBox = avifFixture();
  invalidBox.writeUInt32BE(7, 184);
  assert.throws(
    () => inspectImageFixture('image/avif', invalidBox),
    /not a valid AVIF/
  );
});

test('AVIF guard rejects sequences and binds dimensions to the primary item property', () => {
  assert.throws(
    () => inspectImageFixture('image/avif', avifFixture({ brand: 'avis' })),
    /not a valid AVIF/
  );
  assert.doesNotThrow(() => inspectImageFixture('image/avif', avifWithExtraIspe()));
  assert.throws(
    () => inspectImageFixture('image/avif', avifWithoutPrimaryIspe()),
    /not a valid AVIF/
  );
});

test('image protocol streams bounded GIF and AVIF responses', async () => {
  for (const [mime, fixture] of [
    ['image/gif', gifFixture({ width: 32, height: 24, frames: 2 })],
    ['image/avif', avifFixture({ width: 32, height: 24 })]
  ]) {
    let handler = null;
    registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
      childPolicyForRoot: async () => ({ mode: 'derived-public' }),
      fetchWithPolicy: async () => new Response(fixture, { headers: { 'content-type': mime } })
    });
    const response = await handler(new Request(imageProxyUrl(
      'entry-1',
      'https://cdn.example.com/server-image.png'
    )));
    assert.equal(response.status, 200, mime);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fixture, mime);
  }
});

test('releases slot and cancels upstream when inspectChunk rejects an oversized image', async () => {
  let handler = null;
  let oversizedCanceled = false;
  let oversizedAbortEvents = 0;
  const imageService = makeImageService(MAX_ACTIVE_IMAGE_STREAMS + 1);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    maxImagePixels: 16,
    fetchWithPolicy: async (url, options) => {
      options.signal?.addEventListener?.('abort', () => {
        oversizedAbortEvents += 1;
      }, { once: true });
      if (url.endsWith(`server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`)) {
        return new Response(pngFixture(), { headers: { 'content-type': 'image/png' } });
      }
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(pngFixture({ width: 10, height: 10 }));
          controller.enqueue(new Uint8Array(64 * 1024));
        },
        cancel() {
          oversizedCanceled = true;
        }
      }), {
        status: 200,
        headers: { 'content-type': 'image/png', 'cache-control': 'no-store' }
      });
    }
  });

  const oversizedResponses = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS; index += 1) {
    oversizedResponses.push(await handler(new Request(imageProxyUrl(
      imageService.data.entries[index].id,
      `https://cdn.example.com/server-image-${index + 1}.png`
    ))));
  }

  const pending = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`
  )));
  await assert.rejects(oversizedResponses[0].arrayBuffer(), /pixel limit/);
  assert.equal(oversizedCanceled, true);
  assert.equal(oversizedAbortEvents >= 1, true);
  const recovered = await pending;
  assert.equal(recovered.status, 200);
  await recovered.arrayBuffer();
  await Promise.all(oversizedResponses.slice(1).map((response) => response.body.cancel().catch(() => {})));
});

test('releases the active image slot when the response body stalls past the idle timeout', async () => {
  let handler = null;
  let stalledCanceled = false;
  const imageService = makeImageService(MAX_ACTIVE_IMAGE_STREAMS + 1);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    imageBodyIdleTimeoutMs: 30,
    imageBodyTimeoutMs: 200,
    fetchWithPolicy: async (_url) => {
      if (_url.endsWith(`server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`)) {
        return new Response(pngFixture(), { headers: { 'content-type': 'image/png' } });
      }
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(pngFixture());
        },
        cancel() {
          stalledCanceled = true;
        }
      }), {
        status: 200,
        headers: { 'content-type': 'image/png', 'cache-control': 'no-store' }
      });
    }
  });

  const stalledResponses = [];
  for (let index = 0; index < MAX_ACTIVE_IMAGE_STREAMS; index += 1) {
    stalledResponses.push(await handler(new Request(imageProxyUrl(
      imageService.data.entries[index].id,
      `https://cdn.example.com/server-image-${index + 1}.png`
    ))));
  }

  const pending = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 1}.png`
  )));
  await assert.rejects(stalledResponses[0].arrayBuffer(), /idle timeout/);
  assert.equal(stalledCanceled, true);
  const recovered = await pending;
  assert.equal(recovered.status, 200);
  await recovered.arrayBuffer();
  await Promise.all(stalledResponses.slice(1).map((response) => response.body.cancel().catch(() => {})));
});

test('clear protocol image cache evicts cached responses and cancels queued and active requests', async () => {
  let handler = null;
  let cachedFetches = 0;
  const imageService = makeImageService(MAX_ACTIVE_IMAGE_STREAMS + 2);
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, imageService, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (url) => {
      if (url.endsWith('server-image-1.png')) {
        cachedFetches += 1;
        return new Response(pngFixture({ width: cachedFetches, height: 1 }), {
          headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' }
        });
      }
      return createHangingImageResponse();
    }
  });

  const cachedSource = 'https://cdn.example.com/server-image-1.png';
  const first = await handler(new Request(imageProxyUrl('entry-1', cachedSource)));
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), pngFixture({ width: 1, height: 1 }));
  const second = await handler(new Request(imageProxyUrl('entry-1', cachedSource)));
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), pngFixture({ width: 1, height: 1 }));

  const activeResponses = [];
  for (let index = 1; index <= MAX_ACTIVE_IMAGE_STREAMS; index += 1) {
    activeResponses.push(await handler(new Request(imageProxyUrl(
      imageService.data.entries[index].id,
      `https://cdn.example.com/server-image-${index + 1}.png`
    ))));
  }
  const queued = handler(new Request(imageProxyUrl(
    imageService.data.entries[MAX_ACTIVE_IMAGE_STREAMS + 1].id,
    `https://cdn.example.com/server-image-${MAX_ACTIVE_IMAGE_STREAMS + 2}.png`
  )));
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(imageService.clearProtocolImageCache(), {
    clearedEntries: 1,
    canceled: MAX_ACTIVE_IMAGE_STREAMS + 1
  });
  assert.equal((await queued).status, 499);
  await Promise.all(activeResponses.map((response) => response.body.cancel().catch(() => {})));

  const refreshed = await handler(new Request(imageProxyUrl('entry-1', cachedSource)));
  assert.deepEqual(Buffer.from(await refreshed.arrayBuffer()), pngFixture({ width: 2, height: 1 }));
});

test('image dimension guard accepts valid PNG, JPEG and WebP when first chunk exceeds maxHeaderBytes', () => {
  const padding = Buffer.alloc(MAX_IMAGE_HEADER_BYTES + 64 * 1024, 0x55);
  const largePng = Buffer.concat([pngFixture({ width: 512, height: 512 }), padding]);
  const largeJpeg = Buffer.concat([jpegFixture({ width: 512, height: 512 }), padding]);
  const largeWebp = Buffer.concat([webpFixture({ width: 512, height: 512 }), padding]);

  for (const [mime, payload] of [
    ['image/png', largePng],
    ['image/jpeg', largeJpeg],
    ['image/webp', largeWebp]
  ]) {
    const guard = imageDimensionGuard(mime);
    assert.doesNotThrow(() => guard(payload), mime);
    assert.doesNotThrow(() => guard.finish(), mime);
  }

  const oversizedPng = Buffer.concat([pngFixture({ width: MAX_IMAGE_DIMENSION + 1, height: 1 }), padding]);
  assert.throws(
    () => imageDimensionGuard('image/png')?.(oversizedPng),
    /pixel limit/
  );

  // A JPEG whose SOF marker lies past maxHeaderBytes must still be rejected with 415.
  const exifPayload = Buffer.alloc(60, 0x00);
  const app1 = Buffer.alloc(4 + exifPayload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(exifPayload.length + 2, 2);
  exifPayload.copy(app1, 4);
  const delayedJpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, app1, jpegFixture({ width: 64, height: 64 }).subarray(2)]);
  assert.throws(
    () => imageDimensionGuard('image/jpeg', { maxHeaderBytes: 64 })?.(delayedJpeg),
    /dimensions could not be validated/
  );
  assert.throws(
    () => inspectImageFixture('image/jpeg', delayedJpeg, { maxHeaderBytes: 64 }, 16),
    /dimensions could not be validated/
  );
});

test('streams a valid >256 KiB single-chunk PNG byte-for-byte and cancels buffered Node streams without uncaught errors', async () => {
  responseStreamTracker.clear();
  const largePng = Buffer.concat([
    pngFixture({ width: 512, height: 512 }),
    Buffer.alloc(MAX_IMAGE_HEADER_BYTES + 128 * 1024, 0x2a)
  ]);
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);

  let handler = null;
  let requestIndex = 0;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async () => {
      requestIndex += 1;
      if (requestIndex === 1) {
        const readable = new Readable({ read() {} });
        readable.push(largePng);
        readable.push(null);
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'image/png', 'cache-control': 'no-store' }),
          body: readable,
          network: { transport: 'node-http' }
        };
      }
      const oversized = new Readable({ read() {} });
      oversized.push(pngFixture({ width: 2048, height: 2048 }));
      for (let i = 0; i < 6; i += 1) oversized.push(Buffer.alloc(2 * 1024 * 1024, i + 1));
      oversized.push(null);
      return {
        status: 200,
        headers: new Headers({ 'content-type': 'image/png', 'cache-control': 'no-store' }),
        body: oversized,
        network: { transport: 'node-http' }
      };
    }
  });

  try {
    const okResponse = await handler(new Request(imageProxyUrlWithGeneration(
      'entry-1',
      'https://cdn.example.com/server-image.png',
      'scope:1',
      'scope'
    )));
    assert.equal(okResponse.status, 200);
    const okBytes = Buffer.from(await okResponse.arrayBuffer());
    assert.equal(okBytes.equals(largePng), true);

    const oversizedResponse = await handler(new Request(imageProxyUrlWithGeneration(
      'entry-1',
      'https://cdn.example.com/server-image.png',
      'article:1',
      'article'
    )));
    await assert.rejects(oversizedResponse.arrayBuffer(), /size limit/);
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.deepEqual(uncaught, []);
    const recent = responseStreamTracker.formatRecent({ limit: 4 });
    assert.ok(recent.some((line) => /kind=image:scope transport=node-http state=completed/.test(line)));
    assert.ok(recent.some((line) => /kind=image:article transport=node-http state=errored/.test(line)));
    assert.equal(recent.some((line) => line.includes('cdn.example.com')), false);
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }
});
