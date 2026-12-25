const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const {
  ResponseStreamTracker,
  installReadableToWebGuard,
  safeReadableToWeb,
  isGuardedWebStream,
  markDeferredCancelWebStream,
  observeElectronFetchResponse,
  cancelWebReaderSafely,
  cancelWebStreamSafely
} = require('../../src/main/response-stream-guard');

async function captureUncaught(run) {
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 40));
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }
  return uncaught;
}

test('guarded Readable.toWeb prevents ERR_INVALID_STATE on immediate cancel, for-await abort, error emit, and fromWeb destroy', async () => {
  assert.equal(installReadableToWebGuard(Readable), true);

  const uncaught = await captureUncaught(async () => {
    // 1. Immediate reader.cancel after reading one chunk while buffered chunks and resume_ remain queued
    const r1 = new Readable({ read() {} });
    const w1 = Readable.toWeb(r1);
    assert.equal(isGuardedWebStream(w1), true);
    r1.push(Buffer.alloc(32768, 1));
    r1.push(Buffer.alloc(32768, 2));
    r1.push(Buffer.alloc(32768, 3));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reader1 = w1.getReader();
    const first1 = await reader1.read();
    assert.equal(first1.value.byteLength, 32768);
    await reader1.cancel('size-limit');

    // 2. Throwing out of for-await loop
    const r2 = new Readable({ read() {} });
    const w2 = safeReadableToWeb(r2);
    r2.push(Buffer.alloc(32768, 4));
    r2.push(Buffer.alloc(32768, 5));
    r2.push(Buffer.alloc(32768, 6));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await assert.rejects(async () => {
      for await (const _chunk of w2) {
        throw new Error('bounded limit exceeded');
      }
    }, /bounded limit exceeded/);

    // 3. Upstream stream emits error synchronously while resume_ is queued
    const r3 = new Readable({ read() {} });
    const w3 = Readable.toWeb(r3);
    r3.push(Buffer.alloc(32768, 7));
    r3.push(Buffer.alloc(32768, 8));
    r3.push(Buffer.alloc(32768, 9));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reader3 = w3.getReader();
    await reader3.read();
    r3.emit('error', new Error('upstream reset'));

    // 4. Readable.fromWeb destroyed right after first chunk
    const r4 = new Readable({ read() {} });
    const w4 = Readable.toWeb(r4);
    r4.push(Buffer.alloc(32768, 10));
    r4.push(Buffer.alloc(32768, 11));
    r4.push(Buffer.alloc(32768, 12));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const nodeAgain = Readable.fromWeb(w4);
    nodeAgain.on('error', () => {});
    await new Promise((resolve) => {
      nodeAgain.once('data', () => {
        nodeAgain.destroy(new Error('download canceled'));
        resolve();
      });
    });
  });

  assert.deepEqual(uncaught, []);
});

test('guarded Readable.toWeb preserves exact bytes for complete multi-chunk reads', async () => {
  const chunks = [
    Buffer.alloc(64 * 1024, 0x11),
    Buffer.alloc(128 * 1024, 0x22),
    Buffer.alloc(48 * 1024, 0x33)
  ];
  const r = new Readable({ read() {} });
  const w = Readable.toWeb(r);
  for (const chunk of chunks) r.push(chunk);
  r.push(null);

  const received = [];
  for await (const chunk of w) received.push(Buffer.from(chunk));
  assert.equal(Buffer.concat(received).equals(Buffer.concat(chunks)), true);
});

test('deferred cancellation fallback protects an unguarded Readable.toWeb stream and preserves rejection when requested', async () => {
  const rawToWeb = Readable.toWeb.originalToWeb;
  assert.equal(typeof rawToWeb, 'function');

  const uncaught = await captureUncaught(async () => {
    const r = new Readable({ read() {} });
    const unguarded = rawToWeb.call(Readable, r);
    assert.equal(isGuardedWebStream(unguarded), false);
    observeElectronFetchResponse({ body: unguarded });
    r.push(Buffer.alloc(32768, 1));
    r.push(Buffer.alloc(32768, 2));
    r.push(Buffer.alloc(32768, 3));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reader = unguarded.getReader();
    await reader.read();
    await cancelWebReaderSafely(reader, 'fallback-cancel', unguarded);
  });
  assert.deepEqual(uncaught, []);

  const failingStream = markDeferredCancelWebStream({
    cancel: () => Promise.reject(new Error('cleanup failed'))
  });
  await assert.rejects(
    cancelWebStreamSafely(failingStream, 'retry', { swallowErrors: false }),
    /cleanup failed/
  );
  await assert.doesNotReject(() => cancelWebStreamSafely(failingStream, 'discard'));
});

test('ResponseStreamTracker records bounded sanitized stream events without leaking URLs or secrets', () => {
  let clock = 1000;
  const tracker = new ResponseStreamTracker({ maxEntries: 4, now: () => clock });
  for (let index = 0; index < 6; index += 1) {
    clock += 10;
    const handle = tracker.begin({
      kind: index % 2 === 0 ? 'image:scope' : 'feed:proxy',
      transport: 'electron-proxy'
    });
    clock += 5;
    handle.recordChunk(index === 5 ? 787127 : 1024);
    handle.recordChunk(2048);
    clock += 7;
    handle.finish({
      state: index === 5 ? 'errored' : 'completed',
      reason: index === 5
        ? 'Failed https://user:pass@secret.example/img.png?token=abc Cookie: sid=xyz Authorization: Bearer tok123'
        : ''
    });
  }

  clock += 3;
  const lines = tracker.formatRecent({ limit: 4 });
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^#3 kind=image:scope transport=electron-proxy state=completed bytes=3072 first=1024 dur=12ms ago=\d+ms$/);
  const latest = lines[3];
  assert.match(latest, /^#6 kind=feed:proxy transport=electron-proxy state=errored bytes=789175 first=787127 dur=12ms ago=3ms reason=/);
  assert.doesNotMatch(latest, /secret\.example|user:pass|token=abc|sid=xyz|tok123/);
});
