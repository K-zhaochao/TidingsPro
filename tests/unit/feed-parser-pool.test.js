const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { Worker: NodeWorker } = require('node:worker_threads');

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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function messageQueue(emitter) {
  const messages = [];
  const waiters = [];
  const onMessage = (message) => {
    const resolve = waiters.shift();
    if (resolve) resolve(message);
    else messages.push(message);
  };
  emitter.on('message', onMessage);
  return {
    next() {
      if (messages.length) return Promise.resolve(messages.shift());
      return new Promise((resolve) => waiters.push(resolve));
    },
    size() {
      return messages.length;
    },
    close() {
      emitter.off('message', onMessage);
    }
  };
}

function encodeRecord(value) {
  return Buffer.from(JSON.stringify(value));
}

function objectWithEncodedByteLength(byteLength) {
  const overhead = Buffer.byteLength(JSON.stringify({ payload: '' }));
  assert.ok(byteLength >= overhead);
  return { payload: 'x'.repeat(byteLength - overhead) };
}

function chunkBody(bytes, start = 0, end = bytes.byteLength) {
  return Uint8Array.from(bytes.subarray(start, end)).buffer;
}

async function emitRecord(worker, id, kind, index, value) {
  const bytes = encodeRecord(value);
  const chunkCount = Math.ceil(bytes.byteLength / (64 * 1024));
  worker.emit('message', {
    id, type: 'record-start', kind, index, byteLength: bytes.byteLength, chunkCount
  });
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const start = chunkIndex * 64 * 1024;
    const end = Math.min(bytes.byteLength, start + 64 * 1024);
    worker.emit('message', {
      id, type: 'record-chunk', kind, index, chunkIndex, body: chunkBody(bytes, start, end)
    });
    await nextTurn();
    assert.deepEqual(worker.messages.at(-1), { id, type: 'ack', kind, index, chunkIndex });
  }
  worker.emit('message', {
    id, type: 'record-end', kind, index, byteLength: bytes.byteLength, chunkCount
  });
  return bytes;
}

async function completeBoundedResult(worker, id, result) {
  const entries = Array.isArray(result?.entries) ? result.entries : [];
  const metadata = result && typeof result === 'object' && !Array.isArray(result)
    ? Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'entries'))
    : { value: result };
  worker.emit('message', { id, type: 'start', entryCount: entries.length });
  await emitRecord(worker, id, 'metadata', 0, metadata);
  for (let index = 0; index < entries.length; index += 1) {
    await emitRecord(worker, id, 'entry', index, entries[index]);
  }
  worker.emit('message', { id, type: 'done', entryCount: entries.length });
}

function dispatchedMessages(worker) {
  return worker.messages.filter((message) => !message.type);
}

function isAbortError(error) {
  return error?.name === 'AbortError' && error?.message === 'Feed request aborted';
}

function isClosedError(error) {
  return error?.code === 'FEED_PARSER_POOL_CLOSED' && error?.message === 'Feed parser pool is closed';
}

function isQueueFullError(error) {
  return error?.code === 'FEED_PARSER_QUEUE_FULL' && error?.message === 'Feed parser queue is full';
}

function isAdmissionFullError(error) {
  return error?.code === 'FEED_PARSER_ADMISSION_FULL' && error?.message === 'Feed parser admission queue is full';
}

function isTimeoutError(error) {
  return error?.name === 'AbortError' && error?.code === 'FEED_PARSER_TIMEOUT';
}

function isProtocolError(error) {
  return error?.code === 'FEED_PARSER_PROTOCOL_ERROR';
}

function createTrackedSignal() {
  const listeners = new Set();
  return {
    aborted: false,
    addCalls: 0,
    removeCalls: 0,
    addEventListener(type, listener) {
      if (type !== 'abort') return;
      this.addCalls += 1;
      listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type !== 'abort') return;
      this.removeCalls += 1;
      listeners.delete(listener);
    },
    abort() {
      if (this.aborted) return;
      this.aborted = true;
      for (const listener of [...listeners]) listener();
    },
    listenerCount() {
      return listeners.size;
    }
  };
}

class FakeWorker extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.messages = [];
    this.transferLists = [];
    this.refCalls = 0;
    this.unrefCalls = 0;
    this.terminateCalls = 0;
    this.terminated = false;
    this.workerPath = options.workerPath;
  }

  postMessage(message, transferList) {
    if (this.options.postError) throw this.options.postError;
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
    this.terminated = true;
    return this.options.terminatePromise || Promise.resolve(0);
  }
}

function loadFeedParserPool({ workerConstructor } = {}) {
  const modulePath = require.resolve('../../src/main/feed-parser-pool');
  delete require.cache[modulePath];
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'node:worker_threads') return { Worker: workerConstructor };
    return originalLoad.apply(this, arguments);
  };
  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function createPoolHarness({
  size = 1,
  maxQueue = 32,
  maxWaiters,
  maxPendingBytes,
  maxPendingBytesPerWorker,
  createWorker
} = {}) {
  const workers = [];
  function WorkerConstructor(workerPath, workerOptions) {
    const worker = createWorker
      ? createWorker({ workerPath, workerOptions, index: workers.length })
      : new FakeWorker({ workerPath, workerOptions });
    workers.push(worker);
    return worker;
  }
  const { FeedParserPool } = loadFeedParserPool({
    workerConstructor: WorkerConstructor
  });
  const pool = new FeedParserPool(size, {
    maxQueue,
    maxWaiters,
    maxPendingBytes,
    maxPendingBytesPerWorker
  });
  return { pool, workers, FeedParserPool };
}

async function closeQuietly(pool) {
  try {
    await pool?.close();
  } catch {}
}

test('runs up to the pool size concurrently and dispatches queued work after a slot frees', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 2, maxQueue: 3 });
  try {
    const first = pool.run({ url: 'https://example.com/1' });
    const second = pool.run({ url: 'https://example.com/2' });
    const third = pool.run({ url: 'https://example.com/3' });

    assert.equal(workers.length, 2);
    assert.equal(workers[0].messages.length, 1);
    assert.equal(workers[1].messages.length, 1);
    assert.equal(workers[0].messages[0].payload.url, 'https://example.com/1');
    assert.equal(workers[1].messages[0].payload.url, 'https://example.com/2');

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { url: 'https://example.com/1' });
    await nextTurn();
    assert.equal(dispatchedMessages(workers[0]).length, 2);
    assert.equal(dispatchedMessages(workers[0])[1].payload.url, 'https://example.com/3');

    await completeBoundedResult(workers[1], workers[1].messages[0].id, { url: 'https://example.com/2' });
    await completeBoundedResult(workers[0], dispatchedMessages(workers[0])[1].id, { url: 'https://example.com/3' });

    assert.deepEqual(await first, { url: 'https://example.com/1', entries: [] });
    assert.deepEqual(await second, { url: 'https://example.com/2', entries: [] });
    assert.deepEqual(await third, { url: 'https://example.com/3', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('starts parser workers with bounded heaps', serial, async () => {
  const { pool, workers } = createPoolHarness();
  try {
    const task = pool.run({ url: 'https://example.com/feed' });
    assert.deepEqual(workers[0].options.workerOptions.resourceLimits, {
      maxOldGenerationSizeMb: 512,
      maxYoungGenerationSizeMb: 128,
      stackSizeMb: 4
    });
    await completeBoundedResult(workers[0], workers[0].messages[0].id, { ok: true });
    await task;
  } finally {
    await closeQuietly(pool);
  }
});

test('recovers after a parser worker exceeds its memory limit', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  try {
    const oversized = pool.run({ url: 'https://example.com/oversized' });
    const next = pool.run({ url: 'https://example.com/next' });
    const memoryError = Object.assign(new Error('Worker terminated due to reaching memory limit'), {
      code: 'ERR_WORKER_OUT_OF_MEMORY'
    });
    workers[0].emit('error', memoryError);
    await assert.rejects(oversized, (error) => error.code === 'ERR_WORKER_OUT_OF_MEMORY');
    await nextTurn();
    assert.equal(workers.length, 2);
    await completeBoundedResult(workers[1], workers[1].messages[0].id, { ok: true });
    assert.deepEqual(await next, { ok: true, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('a real parser worker rejects expansive output and remains usable', serial, async () => {
  const { FeedParserPool } = loadFeedParserPool({ workerConstructor: NodeWorker });
  const pool = new FeedParserPool(1);
  const huge = 'x'.repeat(9 * 1024 * 1024);
  const oversizedXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title><item><title>Huge</title><guid>huge</guid><description><![CDATA[${huge}]]></description></item></channel></rss>`;
  const validXml = '<?xml version="1.0"?><rss version="2.0"><channel><title>Recovered</title></channel></rss>';
  try {
    await assert.rejects(pool.run({
      fetched: { url: 'https://example.com/oversized.xml', contentType: 'application/rss+xml', text: oversizedXml },
      options: {}
    }), (error) => error.code === 'FEED_PARSER_ENTRY_TOO_LARGE');

    const recovered = await pool.run({
      fetched: { url: 'https://example.com/valid.xml', contentType: 'application/rss+xml', text: validXml },
      options: {}
    });
    assert.equal(recovered.title, 'Recovered');
  } finally {
    await closeQuietly(pool);
  }
});

test('a real parser worker accepts RSS items with empty attributed guids', serial, async () => {
  const { FeedParserPool } = loadFeedParserPool({ workerConstructor: NodeWorker });
  const pool = new FeedParserPool(1);
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Microsoft</title>
    <item><title>Shared title</title><link>https://example.com/articles/one</link><guid isPermaLink="false"></guid></item>
    <item><title>Shared title</title><link>https://example.com/articles/two</link><guid isPermaLink="false" /></item>
  </channel></rss>`;
  try {
    const parsed = await pool.run({
      fetched: {
        url: 'https://example.com/microsoft.xml',
        contentType: 'application/rss+xml',
        text: xml
      },
      options: {}
    });

    assert.equal(parsed.entries.length, 2);
    assert.notEqual(parsed.entries[0].id, parsed.entries[1].id);
  } finally {
    await closeQuietly(pool);
  }
});

test('reassembles bounded result records in order and ACKs each chunk after yielding a turn', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  try {
    const first = pool.run({ url: 'https://example.com/streamed' });
    const second = pool.run({ url: 'https://example.com/queued' });
    let settled = false;
    first.then(() => { settled = true; });
    const id = workers[0].messages[0].id;
    const metadata = {
      title: 'Streamed',
      feedUrl: 'https://example.com/feed.xml',
      captionTargets: [{ entryIndex: 1, videoId: 'video-2' }]
    };
    const entries = [{ id: 'entry-1', text: 'first' }, { id: 'entry-2', text: 'second' }];

    workers[0].emit('message', { id, type: 'start', entryCount: entries.length, workerSentAt: 10 });

    assert.equal(settled, false);
    assert.equal(pool.slots[0].task?.id, id);
    assert.equal(workers[0].messages.length, 1);
    await emitRecord(workers[0], id, 'metadata', 0, metadata);
    await emitRecord(workers[0], id, 'entry', 0, entries[0]);
    await emitRecord(workers[0], id, 'entry', 1, entries[1]);
    workers[0].emit('message', { id, type: 'done', entryCount: entries.length, workerSentAt: 13 });

    assert.deepEqual(await first, { ...metadata, entries });
    assert.equal(workers[0].messages.length, 5);
    assert.equal(workers[0].messages[4].payload.url, 'https://example.com/queued');
    await completeBoundedResult(workers[0], workers[0].messages[4].id, { queued: true });
    assert.deepEqual(await second, { queued: true, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('rejects legacy result frames, terminates the worker and continues on a replacement', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  try {
    const legacy = pool.run({ url: 'https://example.com/legacy' });
    const queued = pool.run({ url: 'https://example.com/queued' });
    const firstWorker = workers[0];
    firstWorker.emit('message', {
      id: firstWorker.messages[0].id,
      result: { legacy: true }
    });

    await assert.rejects(legacy, isProtocolError);
    await nextTurn();
    assert.equal(firstWorker.terminateCalls, 1);
    assert.equal(workers.length, 2);
    await completeBoundedResult(workers[1], workers[1].messages[0].id, { recovered: true });
    assert.deepEqual(await queued, { recovered: true, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('reports raw decode and JSON.parse timing for every completed result record', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 1 });
  const records = [];
  try {
    const parsed = pool.run({ url: 'https://example.com/timing' }, {
      onResultRecordDecoded: (record) => records.push(record)
    });
    const id = workers[0].messages[0].id;
    await completeBoundedResult(workers[0], id, {
      title: 'Timing',
      entries: [{ id: 'entry-1', text: 'body' }]
    });

    assert.deepEqual(await parsed, {
      title: 'Timing',
      entries: [{ id: 'entry-1', text: 'body' }]
    });
    assert.deepEqual(records.map(({ kind, index }) => ({ kind, index })), [
      { kind: 'metadata', index: 0 },
      { kind: 'entry', index: 0 }
    ]);
    for (const record of records) {
      assert.ok(Number.isInteger(record.byteLength) && record.byteLength > 0);
      assert.ok(Number.isFinite(record.decodeMs) && record.decodeMs >= 0);
      assert.ok(Number.isFinite(record.parseMs) && record.parseMs >= 0);
      assert.ok(Number.isFinite(record.totalMs) && record.totalMs >= 0);
      assert.ok(record.totalMs + Number.EPSILON >= record.decodeMs + record.parseMs);
    }
  } finally {
    await closeQuietly(pool);
  }
});

test('waits for the result-chunk foreground gate before ACKing and preserves chunk order', serial, async () => {
  const gates = [deferred(), deferred()];
  const calls = [];
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const parsed = pool.run({ url: 'https://example.com/gated' }, {
      beforeResultChunk: (details) => {
        calls.push(details);
        return gates[calls.length - 1].promise;
      }
    });
    const worker = workers[0];
    const id = worker.messages[0].id;
    const metadataBytes = encodeRecord({ title: 'Gated' });
    worker.emit('message', { id, type: 'start', entryCount: 1 });
    worker.emit('message', {
      id, type: 'record-start', kind: 'metadata', index: 0,
      byteLength: metadataBytes.byteLength, chunkCount: 1
    });
    worker.emit('message', {
      id, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0,
      body: chunkBody(metadataBytes), workerSentAt: Date.now()
    });
    await nextTurn();
    assert.equal(calls.length, 1);
    assert.equal(worker.messages.length, 1);

    gates[0].resolve();
    await nextTurn();
    assert.deepEqual(worker.messages[1], { id, type: 'ack', kind: 'metadata', index: 0, chunkIndex: 0 });
    worker.emit('message', {
      id, type: 'record-end', kind: 'metadata', index: 0,
      byteLength: metadataBytes.byteLength, chunkCount: 1
    });

    const entryBytes = encodeRecord({ id: 'entry-1', text: 'body' });
    worker.emit('message', {
      id, type: 'record-start', kind: 'entry', index: 0,
      byteLength: entryBytes.byteLength, chunkCount: 1
    });
    worker.emit('message', {
      id, type: 'record-chunk', kind: 'entry', index: 0, chunkIndex: 0,
      body: chunkBody(entryBytes), workerSentAt: Date.now()
    });
    await nextTurn();
    assert.equal(calls.length, 2);
    assert.equal(worker.messages.length, 2);

    gates[1].resolve();
    await nextTurn();
    assert.deepEqual(worker.messages[2], { id, type: 'ack', kind: 'entry', index: 0, chunkIndex: 0 });
    worker.emit('message', {
      id, type: 'record-end', kind: 'entry', index: 0,
      byteLength: entryBytes.byteLength, chunkCount: 1
    });
    worker.emit('message', { id, type: 'done', entryCount: 1 });
    assert.deepEqual(await parsed, { title: 'Gated', entries: [{ id: 'entry-1', text: 'body' }] });
  } finally {
    for (const gate of gates) gate.resolve();
    await closeQuietly(pool);
  }
});

test('fails closed when the result-chunk foreground gate rejects', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  try {
    const failed = pool.run({ url: 'https://example.com/gate-failure' }, {
      beforeResultChunk: async () => { throw new Error('foreground gate failed'); }
    });
    const queued = pool.run({ url: 'https://example.com/queued' });
    const worker = workers[0];
    const id = worker.messages[0].id;
    const bytes = encodeRecord({ title: 'Partial' });
    worker.emit('message', { id, type: 'start', entryCount: 0 });
    worker.emit('message', {
      id, type: 'record-start', kind: 'metadata', index: 0,
      byteLength: bytes.byteLength, chunkCount: 1
    });
    worker.emit('message', {
      id, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0,
      body: chunkBody(bytes)
    });
    await assert.rejects(failed, /foreground gate failed/);
    await nextTurn();
    assert.equal(worker.messages.length, 1);
    assert.equal(worker.terminateCalls, 1);
    assert.equal(workers.length, 2);
    await completeBoundedResult(workers[1], workers[1].messages[0].id, { recovered: true });
    assert.deepEqual(await queued, { recovered: true, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('rejects malformed bounded result records without retaining partial payloads', serial, async () => {
  const corruptions = [
    ['oversized chunk', (worker, id) => {
      worker.emit('message', { id, type: 'start', entryCount: 0 });
      worker.emit('message', { id, type: 'record-start', kind: 'metadata', index: 0, byteLength: 65_537, chunkCount: 2 });
      worker.emit('message', { id, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0, body: new ArrayBuffer(65_537) });
    }],
    ['short non-final chunk', (worker, id) => {
      worker.emit('message', { id, type: 'start', entryCount: 0 });
      worker.emit('message', { id, type: 'record-start', kind: 'metadata', index: 0, byteLength: 65_537, chunkCount: 2 });
      worker.emit('message', { id, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0, body: new ArrayBuffer(1) });
    }],
    ['typed-array wrapper', (worker, id) => {
      worker.emit('message', { id, type: 'start', entryCount: 0 });
      worker.emit('message', { id, type: 'record-start', kind: 'metadata', index: 0, byteLength: 2, chunkCount: 1 });
      worker.emit('message', { id, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0, body: new Uint8Array(2) });
    }],
    ['invalid JSON', (worker, id) => {
      worker.emit('message', { id, type: 'start', entryCount: 0 });
      worker.emit('message', { id, type: 'record-start', kind: 'metadata', index: 0, byteLength: 1, chunkCount: 1 });
      worker.emit('message', { id, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0, body: chunkBody(Buffer.from('{')) });
    }]
  ];
  for (const [name, corrupt] of corruptions) {
    const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 1 });
    try {
      const task = pool.run({ url: 'https://example.com/' + name });
      corrupt(workers[0], workers[0].messages[0].id);
      await assert.rejects(task, isProtocolError, name);
      assert.equal(workers[0].terminateCalls, 1, name);
    } finally {
      await closeQuietly(pool);
    }
  }
});

test('accepts a 8 MiB record and caps the complete feed payload at 64 MiB', serial, async () => {
  const maxRecordBytes = 8 * 1024 * 1024;
  const boundaryEntry = objectWithEncodedByteLength(maxRecordBytes);
  const acceptedHarness = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const parsed = acceptedHarness.pool.run({ url: 'https://example.com/record-boundary' });
    const worker = acceptedHarness.workers[0];
    const id = worker.messages[0].id;
    worker.emit('message', { id, type: 'start', entryCount: 1 });
    await emitRecord(worker, id, 'metadata', 0, { title: 'Boundary' });
    await emitRecord(worker, id, 'entry', 0, boundaryEntry);
    worker.emit('message', { id, type: 'done', entryCount: 1 });
    const result = await parsed;
    assert.equal(encodeRecord(result.entries[0]).byteLength, maxRecordBytes);
  } finally {
    await closeQuietly(acceptedHarness.pool);
  }

  const recordLimitHarness = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const rejected = recordLimitHarness.pool.run({ url: 'https://example.com/record-too-large' });
    const worker = recordLimitHarness.workers[0];
    const id = worker.messages[0].id;
    worker.emit('message', { id, type: 'start', entryCount: 0 });
    worker.emit('message', {
      id,
      type: 'record-start',
      kind: 'metadata',
      index: 0,
      byteLength: maxRecordBytes + 1,
      chunkCount: Math.ceil((maxRecordBytes + 1) / (64 * 1024))
    });
    await assert.rejects(rejected, isProtocolError);
  } finally {
    await closeQuietly(recordLimitHarness.pool);
  }

  const totalLimitHarness = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const rejected = totalLimitHarness.pool.run({ url: 'https://example.com/feed-too-large' });
    const rejection = assert.rejects(rejected, isProtocolError);
    const worker = totalLimitHarness.workers[0];
    const id = worker.messages[0].id;
    worker.emit('message', { id, type: 'start', entryCount: 8 });
    await emitRecord(worker, id, 'metadata', 0, boundaryEntry);
    for (let index = 0; index < 7; index += 1) {
      await emitRecord(worker, id, 'entry', index, boundaryEntry);
    }
    const excess = encodeRecord({});
    worker.emit('message', {
      id, type: 'record-start', kind: 'entry', index: 7,
      byteLength: excess.byteLength, chunkCount: 1
    });
    worker.emit('message', {
      id, type: 'record-chunk', kind: 'entry', index: 7, chunkIndex: 0, body: chunkBody(excess)
    });
    await nextTurn();
    worker.emit('message', {
      id, type: 'record-end', kind: 'entry', index: 7,
      byteLength: excess.byteLength, chunkCount: 1
    });
    worker.emit('message', { id, type: 'done', entryCount: 8 });
    await rejection;
  } finally {
    await closeQuietly(totalLimitHarness.pool);
  }
});

test('completes an empty bounded result after ACKing only its metadata record', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const parsed = pool.run({ url: 'https://example.com/empty' });
    const id = workers[0].messages[0].id;
    const metadata = { title: 'Empty', captionTargets: [] };
    workers[0].emit('message', { id, type: 'start', entryCount: 0 });
    await emitRecord(workers[0], id, 'metadata', 0, metadata);
    workers[0].emit('message', { id, type: 'done', entryCount: 0 });

    assert.deepEqual(await parsed, { ...metadata, entries: [] });
    assert.equal(workers[0].messages.length, 2);
  } finally {
    await closeQuietly(pool);
  }
});

test('rejects out-of-order streaming frames and discards the partial result', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  try {
    const streamed = pool.run({ url: 'https://example.com/streamed' });
    const next = pool.run({ url: 'https://example.com/next' });
    const id = workers[0].messages[0].id;

    workers[0].emit('message', { id, type: 'start', entryCount: 2 });
    workers[0].emit('message', {
      id, type: 'record-start', kind: 'entry', index: 1, byteLength: 2, chunkCount: 1
    });

    await assert.rejects(streamed, isProtocolError);
    await nextTurn();
    assert.equal(workers[0].terminateCalls, 1);
    assert.equal(workers.length, 2);
    await completeBoundedResult(workers[1], workers[1].messages[0].id, { ok: true });
    assert.deepEqual(await next, { ok: true, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('does not ACK or resolve a partial stream after abort', serial, async () => {
  const controller = new AbortController();
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const streamed = pool.run(
      { url: 'https://example.com/streamed' },
      { signal: controller.signal }
    );
    const worker = workers[0];
    const id = worker.messages[0].id;
    worker.emit('message', { id, type: 'start', entryCount: 1 });
    worker.emit('message', {
      id, type: 'record-start', kind: 'metadata', index: 0, byteLength: 2, chunkCount: 1
    });
    worker.emit('message', {
      id, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0,
      body: chunkBody(Buffer.from('{}'))
    });

    controller.abort();
    await assert.rejects(streamed, isAbortError);
    await nextTurn();
    assert.equal(worker.messages.length, 1);
    assert.equal(worker.terminateCalls, 1);
    worker.emit('message', { id, type: 'done', entryCount: 1 });
    assert.equal(pool.slots[0].task, null);
  } finally {
    await closeQuietly(pool);
  }
});

test('rejects a streamed worker error without resolving its partial result', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const streamed = pool.run({ url: 'https://example.com/streamed' });
    const id = workers[0].messages[0].id;
    workers[0].emit('message', { id, type: 'start', entryCount: 1 });
    workers[0].emit('message', {
      id,
      error: { name: 'Error', message: 'stream failed', code: 'FEED_STREAM_FAILED' }
    });

    await assert.rejects(streamed, (error) => error.code === 'FEED_STREAM_FAILED' && error.message === 'stream failed');
    assert.equal(pool.slots[0].task, null);
  } finally {
    await closeQuietly(pool);
  }
});

test('discards a partial stream on worker crash and continues queued work', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  try {
    const streamed = pool.run({ url: 'https://example.com/streamed' });
    const next = pool.run({ url: 'https://example.com/next' });
    const firstWorker = workers[0];
    const id = firstWorker.messages[0].id;
    firstWorker.emit('message', { id, type: 'start', entryCount: 2 });
    firstWorker.emit('message', {
      id, type: 'record-start', kind: 'metadata', index: 0, byteLength: 2, chunkCount: 1
    });
    firstWorker.emit('message', {
      id, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0,
      body: chunkBody(Buffer.from('{}'))
    });
    firstWorker.emit('error', new Error('worker crashed mid-stream'));

    await assert.rejects(streamed, /worker crashed mid-stream/);
    await nextTurn();
    assert.equal(firstWorker.messages.length, 1);
    assert.equal(firstWorker.terminateCalls, 1);
    assert.equal(workers.length, 2);
    await completeBoundedResult(workers[1], workers[1].messages[0].id, { recovered: true });
    assert.deepEqual(await next, { recovered: true, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('rejects a partial stream on timeout and suppresses pending ACKs on close', serial, async () => {
  const timeoutHarness = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const timedOut = timeoutHarness.pool.run(
      { url: 'https://example.com/timeout' },
      { timeoutMs: 10 }
    );
    const timeoutWorker = timeoutHarness.workers[0];
    const timeoutId = timeoutWorker.messages[0].id;
    timeoutWorker.emit('message', { id: timeoutId, type: 'start', entryCount: 1 });
    timeoutWorker.emit('message', {
      id: timeoutId, type: 'record-start', kind: 'metadata', index: 0, byteLength: 2, chunkCount: 1
    });
    timeoutWorker.emit('message', {
      id: timeoutId, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0,
      body: chunkBody(Buffer.from('{}'))
    });
    await assert.rejects(timedOut, isTimeoutError);
    await nextTurn();
    assert.equal(timeoutWorker.terminateCalls, 1);
  } finally {
    await closeQuietly(timeoutHarness.pool);
  }

  const closeHarness = createPoolHarness({ size: 1, maxQueue: 1 });
  const closing = closeHarness.pool.run({ url: 'https://example.com/close' });
  const closeWorker = closeHarness.workers[0];
  const closeId = closeWorker.messages[0].id;
  closeWorker.emit('message', { id: closeId, type: 'start', entryCount: 1 });
  closeWorker.emit('message', {
    id: closeId, type: 'record-start', kind: 'metadata', index: 0, byteLength: 2, chunkCount: 1
  });
  closeWorker.emit('message', {
    id: closeId, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0,
    body: chunkBody(Buffer.from('{}'))
  });
  const closePromise = closeHarness.pool.close();
  await assert.rejects(closing, isClosedError);
  await closePromise;
  await nextTurn();
  assert.equal(closeWorker.messages.length, 1);
});

test('the real parser worker streams only bounded transferable records behind ACKs', serial, async () => {
  const worker = new NodeWorker(require.resolve('../../src/main/feed-parser-worker'));
  const messages = messageQueue(worker);
  const id = 41;
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Streamed</title>
    <item><title>First</title><guid>first</guid><description>one</description></item>
    <item><title>Second</title><guid>second</guid><description>two</description></item>
  </channel></rss>`;
  try {
    worker.postMessage({
      id,
      payload: {
        fetched: { url: 'https://example.com/feed.xml', contentType: 'application/rss+xml', text: xml },
        options: {}
      }
    });

    const start = await messages.next();
    assert.deepEqual({ type: start.type, entryCount: start.entryCount }, { type: 'start', entryCount: 2 });
    assert.equal(Number.isFinite(start.workerSentAt), true);
    const records = [];
    for (;;) {
      const frame = await messages.next();
      if (frame.type === 'done') break;
      assert.equal(frame.type, 'record-start');
      const chunks = [];
      for (let chunkIndex = 0; chunkIndex < frame.chunkCount; chunkIndex += 1) {
        const chunk = await messages.next();
        assert.equal(chunk.type, 'record-chunk');
        assert.equal(chunk.kind, frame.kind);
        assert.equal(chunk.index, frame.index);
        assert.equal(chunk.chunkIndex, chunkIndex);
        assert.equal(chunk.body instanceof ArrayBuffer, true);
        assert.ok(chunk.body.byteLength > 0 && chunk.body.byteLength <= 64 * 1024);
        chunks.push(Buffer.from(chunk.body));
        await delay(15);
        assert.equal(messages.size(), 0);
        worker.postMessage({ id, type: 'ack', kind: chunk.kind, index: chunk.index, chunkIndex });
      }
      const end = await messages.next();
      assert.equal(end.type, 'record-end');
      assert.equal(end.byteLength, frame.byteLength);
      records.push({ kind: frame.kind, index: frame.index, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    }
    assert.equal(records[0].kind, 'metadata');
    assert.equal(Object.hasOwn(records[0].value, 'entries'), false);
    assert.deepEqual(records.slice(1).map((record) => record.value.title), ['First', 'Second']);
  } finally {
    messages.close();
    await worker.terminate();
  }
});

test('the real parser worker rejects a second parse while the active result awaits an ACK', serial, async () => {
  const worker = new NodeWorker(require.resolve('../../src/main/feed-parser-worker'));
  const messages = messageQueue(worker);
  const firstId = 51;
  const secondId = 52;
  const payload = {
    fetched: {
      url: 'https://example.com/feed.xml',
      contentType: 'application/rss+xml',
      text: '<?xml version="1.0"?><rss version="2.0"><channel><title>Busy</title></channel></rss>'
    },
    options: {}
  };
  try {
    worker.postMessage({ id: firstId, payload });
    const start = await messages.next();
    const recordStart = await messages.next();
    const chunk = await messages.next();
    assert.deepEqual({ id: start.id, type: start.type, entryCount: start.entryCount }, {
      id: firstId, type: 'start', entryCount: 0
    });
    assert.deepEqual({ id: recordStart.id, type: recordStart.type, kind: recordStart.kind }, {
      id: firstId, type: 'record-start', kind: 'metadata'
    });
    assert.deepEqual({ id: chunk.id, type: chunk.type, chunkIndex: chunk.chunkIndex }, {
      id: firstId, type: 'record-chunk', chunkIndex: 0
    });

    worker.postMessage({ id: secondId, payload });
    const busy = await messages.next();
    assert.equal(busy.id, secondId);
    assert.equal(busy.type, undefined);
    assert.equal(busy.error?.code, 'FEED_PARSER_PROTOCOL_ERROR');
    assert.equal(busy.error?.message, 'Feed parser worker is busy');

    worker.postMessage({
      id: firstId,
      type: 'ack',
      kind: chunk.kind,
      index: chunk.index,
      chunkIndex: chunk.chunkIndex
    });
    const recordEnd = await messages.next();
    const done = await messages.next();
    assert.deepEqual({ id: recordEnd.id, type: recordEnd.type }, { id: firstId, type: 'record-end' });
    assert.deepEqual({ id: done.id, type: done.type, entryCount: done.entryCount }, {
      id: firstId, type: 'done', entryCount: 0
    });
    await delay(15);
    assert.equal(messages.size(), 0);
  } finally {
    messages.close();
    await worker.terminate();
  }
});

test('caps the physical pool at two workers and honors per-task parser concurrency', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 20, maxQueue: 4 });
  try {
    assert.equal(pool.slots.length, 2);

    const low = pool.run({ url: 'https://example.com/low' }, { maxConcurrency: 1 });
    const balanced = pool.run({ url: 'https://example.com/balanced' }, { maxConcurrency: 2 });
    const performance = pool.run({ url: 'https://example.com/performance' }, { maxConcurrency: 2 });

    assert.equal(workers.length, 1);
    assert.equal(workers[0].messages.length, 1);
    assert.equal(workers[0].messages[0].payload.url, 'https://example.com/low');

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { mode: 'low' });
    await nextTurn();

    assert.equal(workers.length, 2);
    assert.equal(dispatchedMessages(workers[0])[1].payload.url, 'https://example.com/balanced');
    assert.equal(workers[1].messages[0].payload.url, 'https://example.com/performance');

    await completeBoundedResult(workers[0], dispatchedMessages(workers[0])[1].id, { mode: 'balanced' });
    await completeBoundedResult(workers[1], workers[1].messages[0].id, { mode: 'performance' });
    assert.deepEqual(await low, { mode: 'low', entries: [] });
    assert.deepEqual(await balanced, { mode: 'balanced', entries: [] });
    assert.deepEqual(await performance, { mode: 'performance', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('waits for active higher-concurrency work to drain before starting a low-concurrency task', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 2, maxQueue: 3 });
  try {
    const balanced = pool.run({ url: 'https://example.com/balanced' }, { maxConcurrency: 2 });
    const low = pool.run({ url: 'https://example.com/low' }, { maxConcurrency: 1 });
    const performance = pool.run({ url: 'https://example.com/performance' }, { maxConcurrency: 2 });

    assert.equal(workers.length, 1);
    assert.equal(workers[0].messages.length, 1);
    assert.equal(workers[0].messages[0].payload.url, 'https://example.com/balanced');

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { mode: 'balanced' });
    await nextTurn();
    assert.equal(workers.length, 1);
    assert.equal(dispatchedMessages(workers[0])[1].payload.url, 'https://example.com/low');

    await completeBoundedResult(workers[0], dispatchedMessages(workers[0])[1].id, { mode: 'low' });
    await nextTurn();
    assert.equal(dispatchedMessages(workers[0])[2].payload.url, 'https://example.com/performance');

    await completeBoundedResult(workers[0], dispatchedMessages(workers[0])[2].id, { mode: 'performance' });
    assert.deepEqual(await balanced, { mode: 'balanced', entries: [] });
    assert.deepEqual(await low, { mode: 'low', entries: [] });
    assert.deepEqual(await performance, { mode: 'performance', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('passes transfer lists through while applying per-task concurrency', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 2, maxQueue: 2 });
  const body = new ArrayBuffer(8);
  try {
    const task = pool.run({ body }, { maxConcurrency: 1, transferList: [body] });

    assert.equal(workers.length, 1);
    assert.strictEqual(workers[0].messages[0].payload.body, body);
    assert.deepEqual(workers[0].transferLists[0], [body]);

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { ok: true });
    assert.deepEqual(await task, { ok: true, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('bounds untransferred parser bodies by bytes and keeps low-concurrency admission tighter', serial, async () => {
  const { pool, workers } = createPoolHarness({
    size: 2,
    maxQueue: 8,
    maxPendingBytesPerWorker: 8
  });
  const controller = new AbortController();
  try {
    const runningBody = new ArrayBuffer(1);
    const running = pool.run(
      { body: runningBody, url: 'https://example.com/running' },
      { transferList: [], maxConcurrency: 1 }
    );
    const queuedBody = new ArrayBuffer(6);
    const queued = pool.run(
      { body: queuedBody, url: 'https://example.com/queued' },
      { signal: controller.signal, transferList: [queuedBody], maxConcurrency: 1 }
    );

    const overBudgetBody = new ArrayBuffer(3);
    await assert.rejects(
      pool.run(
        { body: overBudgetBody, url: 'https://example.com/over-budget' },
        { transferList: [overBudgetBody], maxConcurrency: 1, waitForCapacity: true }
      ),
      isAdmissionFullError
    );
    assert.equal(pool.pendingBytes, 7);

    const balancedBody = new ArrayBuffer(1);
    const balanced = pool.run(
      { body: balancedBody, url: 'https://example.com/balanced' },
      { signal: controller.signal, transferList: [balancedBody], maxConcurrency: 2, waitForCapacity: true }
    );
    assert.equal(pool.pendingBytes, 8);

    controller.abort();
    await assert.rejects(queued, isAbortError);
    await assert.rejects(balanced, isAbortError);
    assert.equal(pool.pendingBytes, 1);

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { ok: true });
    assert.deepEqual(await running, { ok: true, entries: [] });
    assert.equal(pool.pendingBytes, 0);

    const firstBalancedBody = new ArrayBuffer(8);
    const firstBalanced = pool.run(
      { body: firstBalancedBody, url: 'https://example.com/balanced-1' },
      { maxConcurrency: 2 }
    );
    const secondBalancedBody = new ArrayBuffer(8);
    const secondBalanced = pool.run(
      { body: secondBalancedBody, url: 'https://example.com/balanced-2' },
      { maxConcurrency: 2 }
    );
    assert.equal(pool.pendingBytes, 16);
    await completeBoundedResult(workers[0], dispatchedMessages(workers[0])[1].id, { ok: 1 });
    await completeBoundedResult(workers[1], workers[1].messages[0].id, { ok: 2 });
    assert.deepEqual(await firstBalanced, { ok: 1, entries: [] });
    assert.deepEqual(await secondBalanced, { ok: 2, entries: [] });
    assert.equal(pool.pendingBytes, 0);
  } finally {
    await closeQuietly(pool);
  }
});

test('waits for parser capacity without retaining a response body before admission', serial, async () => {
  const { pool } = createPoolHarness({
    size: 1,
    maxQueue: 1,
    maxPendingBytesPerWorker: 8
  });
  try {
    const first = await pool.acquire({ byteSize: 8, maxConcurrency: 1 });
    const waiting = pool.acquire({ byteSize: 8, maxConcurrency: 1 });

    assert.equal(pool.pendingBytes, 8);
    assert.equal(pool.byteAdmissionWaiters.length, 1);
    assert.equal('payload' in pool.byteAdmissionWaiters[0], false);

    first.release();
    const second = await waiting;
    assert.equal(pool.pendingBytes, 8);
    second.release();
    assert.equal(pool.pendingBytes, 0);
  } finally {
    await closeQuietly(pool);
  }
});

test('removes an aborted byte-admission waiter and admits the next request', serial, async () => {
  const { pool } = createPoolHarness({ size: 1, maxPendingBytesPerWorker: 8 });
  const controller = new AbortController();
  try {
    const first = await pool.acquire({ byteSize: 8 });
    const aborted = pool.acquire({ byteSize: 8, signal: controller.signal });
    const next = pool.acquire({ byteSize: 4 });

    controller.abort();
    await assert.rejects(aborted, isAbortError);
    assert.equal(pool.byteAdmissionWaiters.length, 1);

    first.release();
    const admitted = await next;
    assert.equal(pool.pendingBytes, 4);
    admitted.release();
  } finally {
    await closeQuietly(pool);
  }
});

test('releases a pre-fetch byte reservation as soon as its body is transferred', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxPendingBytesPerWorker: 8 });
  try {
    const admission = await pool.acquire({ byteSize: 8 });
    const body = new ArrayBuffer(4);
    const running = pool.run(
      { body },
      { admission, transferList: [body] }
    );

    assert.equal(pool.pendingBytes, 0);
    await completeBoundedResult(workers[0], workers[0].messages[0].id, { ok: true });
    assert.deepEqual(await running, { ok: true, entries: [] });
    assert.equal(pool.pendingBytes, 0);
  } finally {
    await closeQuietly(pool);
  }
});

test('releases a supplied byte reservation when task admission is rejected', serial, async () => {
  const { pool, workers } = createPoolHarness({
    size: 1,
    maxQueue: 1,
    maxPendingBytesPerWorker: 8
  });
  try {
    const running = pool.run({ url: 'https://example.com/running' });
    const admission = await pool.acquire({ byteSize: 8 });
    const body = new ArrayBuffer(4);

    await assert.rejects(
      pool.run({ body }, { admission, transferList: [body] }),
      isQueueFullError
    );
    assert.equal(pool.pendingBytes, 0);

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { ok: true });
    assert.deepEqual(await running, { ok: true, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('detaches transferred buffers with a real worker', serial, async () => {
  const { FeedParserPool } = loadFeedParserPool({ workerConstructor: NodeWorker });
  const pool = new FeedParserPool(1, {
    workerFactory: () => new NodeWorker(
      `const { parentPort } = require('node:worker_threads');
       const pending = new Map();
       parentPort.on('message', ({ id, type, payload }) => {
         if (type === 'ack') {
           const record = pending.get(id);
           if (!record) return;
           pending.delete(id);
           parentPort.postMessage({ id, type: 'record-end', kind: 'metadata', index: 0, byteLength: record.byteLength, chunkCount: 1 });
           parentPort.postMessage({ id, type: 'done', entryCount: 0 });
           return;
         }
         const encoded = Buffer.from(JSON.stringify({ byteLength: payload.body.byteLength }));
         const body = Uint8Array.from(encoded).buffer;
         pending.set(id, { byteLength: encoded.byteLength });
         parentPort.postMessage({ id, type: 'start', entryCount: 0 });
         parentPort.postMessage({ id, type: 'record-start', kind: 'metadata', index: 0, byteLength: encoded.byteLength, chunkCount: 1 });
         parentPort.postMessage({ id, type: 'record-chunk', kind: 'metadata', index: 0, chunkIndex: 0, body }, [body]);
       });`,
      { eval: true }
    )
  });
  const body = new ArrayBuffer(8);
  try {
    const result = pool.run({ body }, { transferList: [body] });
    assert.equal(body.byteLength, 0);
    assert.deepEqual(await result, { byteLength: 8, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('counts running and queued tasks together when enforcing maxQueue capacity', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  try {
    const first = pool.run({ url: 'https://example.com/1' });
    const second = pool.run({ url: 'https://example.com/2' });

    await assert.rejects(pool.run({ url: 'https://example.com/3' }), isQueueFullError);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].messages.length, 1);
    assert.equal(workers[0].messages[0].payload.url, 'https://example.com/1');

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { url: 'https://example.com/1' });
    await nextTurn();
    assert.equal(dispatchedMessages(workers[0]).length, 2);
    assert.equal(dispatchedMessages(workers[0])[1].payload.url, 'https://example.com/2');

    await completeBoundedResult(workers[0], dispatchedMessages(workers[0])[1].id, { url: 'https://example.com/2' });
    assert.deepEqual(await first, { url: 'https://example.com/1', entries: [] });
    assert.deepEqual(await second, { url: 'https://example.com/2', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('waits for bounded admission when capacity is full and dispatches in FIFO order', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const first = pool.run({ url: 'https://example.com/first' });
    const waiting = pool.run(
      { url: 'https://example.com/waiting' },
      { waitForCapacity: true }
    );

    assert.equal(pool.queue.length, 0);
    assert.equal(pool.admissionWaiters.length, 1);
    assert.equal(workers[0].messages.length, 1);

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { url: 'https://example.com/first' });
    await nextTurn();

    assert.equal(pool.admissionWaiters.length, 0);
    assert.equal(dispatchedMessages(workers[0]).length, 2);
    assert.equal(dispatchedMessages(workers[0])[1].payload.url, 'https://example.com/waiting');

    await completeBoundedResult(workers[0], dispatchedMessages(workers[0])[1].id, { url: 'https://example.com/waiting' });
    assert.deepEqual(await first, { url: 'https://example.com/first', entries: [] });
    assert.deepEqual(await waiting, { url: 'https://example.com/waiting', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('bounds the admission wait queue independently from admitted work', serial, async () => {
  const { pool } = createPoolHarness({ size: 1, maxQueue: 1, maxWaiters: 2 });
  const running = pool.run({ url: 'https://example.com/running' });
  const firstWaiter = pool.run({ url: 'https://example.com/waiting-1' }, { waitForCapacity: true });
  const secondWaiter = pool.run({ url: 'https://example.com/waiting-2' }, { waitForCapacity: true });
  try {
    assert.equal(pool.queue.length + pool.activeTasks().length, 1);
    assert.equal(pool.admissionWaiters.length, 2);
    await assert.rejects(
      pool.run({ url: 'https://example.com/waiting-3' }, { waitForCapacity: true }),
      isAdmissionFullError
    );
  } finally {
    const closePromise = pool.close();
    await Promise.all([
      assert.rejects(running, isClosedError),
      assert.rejects(firstWaiter, isClosedError),
      assert.rejects(secondWaiter, isClosedError)
    ]);
    await closePromise;
  }
});

test('aborts a task waiting for capacity without disturbing admitted work', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 1 });
  const controller = new AbortController();
  try {
    const running = pool.run({ url: 'https://example.com/running' });
    const waiting = pool.run(
      { url: 'https://example.com/waiting' },
      { signal: controller.signal, waitForCapacity: true }
    );

    controller.abort();
    await assert.rejects(waiting, isAbortError);
    assert.equal(pool.admissionWaiters.length, 0);
    assert.equal(workers[0].terminateCalls, 0);

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { url: 'https://example.com/running' });
    assert.deepEqual(await running, { url: 'https://example.com/running', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('times out a task waiting for capacity without terminating admitted work', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const running = pool.run({ url: 'https://example.com/running' });
    const waiting = pool.run(
      { url: 'https://example.com/waiting' },
      { timeoutMs: 5, waitForCapacity: true }
    );

    await assert.rejects(waiting, isTimeoutError);
    assert.equal(pool.admissionWaiters.length, 0);
    assert.equal(workers[0].terminateCalls, 0);

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { url: 'https://example.com/running' });
    assert.deepEqual(await running, { url: 'https://example.com/running', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('times out queued and running tasks without blocking later work', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 3 });
  try {
    const running = pool.run({ url: 'https://example.com/running' }, { timeoutMs: 20 });
    const queued = pool.run({ url: 'https://example.com/queued' }, { timeoutMs: 5 });

    await assert.rejects(queued, isTimeoutError);
    assert.equal(workers[0].terminateCalls, 0);
    await assert.rejects(running, isTimeoutError);
    await nextTurn();
    assert.equal(workers[0].terminateCalls, 1);

    const recovered = pool.run({ url: 'https://example.com/recovered' });
    assert.equal(workers.length, 2);
    await completeBoundedResult(workers[1], workers[1].messages[0].id, { ok: true });
    assert.deepEqual(await recovered, { ok: true, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('close rejects tasks waiting for capacity as well as admitted tasks', serial, async () => {
  const { pool } = createPoolHarness({ size: 1, maxQueue: 1 });
  const running = pool.run({ url: 'https://example.com/running' });
  const waiting = pool.run(
    { url: 'https://example.com/waiting' },
    { waitForCapacity: true }
  );

  await pool.close();
  await assert.rejects(running, isClosedError);
  await assert.rejects(waiting, isClosedError);
});

test('rejects a queued task on abort without disturbing the running worker', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  const controller = new AbortController();
  try {
    const first = pool.run({ url: 'https://example.com/running' });
    const queued = pool.run({ url: 'https://example.com/queued' }, { signal: controller.signal });

    controller.abort();
    await assert.rejects(queued, isAbortError);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminateCalls, 0);
    assert.equal(dispatchedMessages(workers[0]).length, 1);

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { url: 'https://example.com/running' });
    await nextTurn();
    assert.equal(dispatchedMessages(workers[0]).length, 1);
    assert.deepEqual(await first, { url: 'https://example.com/running', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('releases maxQueue capacity immediately after a queued abort so a replacement task can be admitted', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  const controller = new AbortController();
  try {
    const running = pool.run({ url: 'https://example.com/running' });
    running.catch(() => {});
    const queued = pool.run({ url: 'https://example.com/queued' }, { signal: controller.signal });

    controller.abort();
    await assert.rejects(queued, isAbortError);

    let replacementError = null;
    const replacement = pool.run({ url: 'https://example.com/replacement' }).catch((error) => {
      replacementError = error;
      return null;
    });
    await nextTurn();

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { url: 'https://example.com/running' });
    await nextTurn();
    assert.deepEqual(await running, { url: 'https://example.com/running', entries: [] });
    if (!replacementError) {
      assert.equal(dispatchedMessages(workers[0]).length, 2);
      assert.equal(dispatchedMessages(workers[0])[1].payload.url, 'https://example.com/replacement');
      await completeBoundedResult(workers[0], dispatchedMessages(workers[0])[1].id, { url: 'https://example.com/replacement' });
    }
    await replacement;
    assert.equal(replacementError, null);
  } finally {
    await closeQuietly(pool);
  }
});

test('aborting a running task rejects it, replaces the worker and dispatches the next queued task', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  const controller = new AbortController();
  try {
    const running = pool.run({ url: 'https://example.com/running' }, { signal: controller.signal });
    const queued = pool.run({ url: 'https://example.com/queued' });

    controller.abort();
    await assert.rejects(running, isAbortError);
    await nextTurn();

    assert.equal(workers.length, 2);
    assert.equal(workers[0].terminateCalls, 1);
    assert.equal(workers[1].messages.length, 1);
    assert.equal(workers[1].messages[0].payload.url, 'https://example.com/queued');

    await completeBoundedResult(workers[1], workers[1].messages[0].id, { url: 'https://example.com/queued' });
    assert.deepEqual(await queued, { url: 'https://example.com/queued', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('rejects the active task on worker error, replaces the worker and continues the next queued task', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  try {
    const first = pool.run({ url: 'https://example.com/first' });
    const second = pool.run({ url: 'https://example.com/second' });

    workers[0].emit('error', new Error('worker crashed'));
    await assert.rejects(first, /worker crashed/);
    await nextTurn();

    assert.equal(workers.length, 2);
    assert.equal(workers[0].terminateCalls, 1);
    assert.equal(workers[1].messages.length, 1);
    assert.equal(workers[1].messages[0].payload.url, 'https://example.com/second');

    await completeBoundedResult(workers[1], workers[1].messages[0].id, { url: 'https://example.com/second' });
    assert.deepEqual(await second, { url: 'https://example.com/second', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('rejects the active task on worker exit, replaces the worker and continues the next queued task', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 2 });
  try {
    const first = pool.run({ url: 'https://example.com/first' });
    const second = pool.run({ url: 'https://example.com/second' });

    workers[0].emit('exit', 9);
    await assert.rejects(first, /Feed parser worker exited with code 9/);
    await nextTurn();

    assert.equal(workers.length, 2);
    assert.equal(workers[0].terminateCalls, 1);
    assert.equal(workers[1].messages.length, 1);
    assert.equal(workers[1].messages[0].payload.url, 'https://example.com/second');

    await completeBoundedResult(workers[1], workers[1].messages[0].id, { url: 'https://example.com/second' });
    assert.deepEqual(await second, { url: 'https://example.com/second', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('recovers from message deserialization and postMessage failures', serial, async () => {
  const postError = new Error('post failed');
  const { pool, workers } = createPoolHarness({
    size: 1,
    maxQueue: 2,
    createWorker: ({ workerPath, index }) => new FakeWorker({
      workerPath,
      ...(index === 1 ? { postError } : {})
    })
  });
  try {
    const messageErrorTask = pool.run({ url: 'https://example.com/message-error' });
    const postErrorTask = pool.run({ url: 'https://example.com/post-error' });

    workers[0].emit('messageerror', new Error('message deserialization failed'));
    await assert.rejects(messageErrorTask, /message deserialization failed/);
    await assert.rejects(postErrorTask, /post failed/);
    await nextTurn();

    const recovered = pool.run({ url: 'https://example.com/recovered' });
    assert.equal(workers.length, 3);
    assert.equal(workers[2].messages[0].payload.url, 'https://example.com/recovered');
    await completeBoundedResult(workers[2], workers[2].messages[0].id, { ok: true });
    assert.deepEqual(await recovered, { ok: true, entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('rejects spawn failures, clears listener and capacity state, and allows a later task to proceed after workerPath recovery', serial, async () => {
  const workers = [];
  function WorkerConstructor(workerPath) {
    if (workerPath.includes('missing-feed-parser-worker-fixture.js')) {
      throw new Error(`Cannot find module '${workerPath}'`);
    }
    const worker = new FakeWorker({ workerPath });
    workers.push(worker);
    return worker;
  }
  const { FeedParserPool } = loadFeedParserPool({
    workerConstructor: WorkerConstructor
  });
  const pool = new FeedParserPool(1, { maxQueue: 1 });
  const signal = createTrackedSignal();
  try {
    pool.workerPath = '/tmp/missing-feed-parser-worker-fixture.js';
    await assert.rejects(
      pool.run({ url: 'https://example.com/missing-worker' }, { signal }),
      /missing-feed-parser-worker-fixture\.js/
    );
    assert.equal(signal.addCalls, 1);
    assert.equal(signal.removeCalls, 1);
    assert.equal(signal.listenerCount(), 0);
    assert.equal(pool.queue.length, 0);
    assert.equal(pool.slots[0].task, null);
    assert.equal(pool.slots[0].worker, null);

    pool.workerPath = '/tmp/recovered-feed-parser-worker.js';
    const recovered = pool.run({ url: 'https://example.com/recovered' });
    assert.equal(workers.length, 1);
    assert.equal(workers[0].messages.length, 1);
    assert.equal(workers[0].messages[0].payload.url, 'https://example.com/recovered');

    await completeBoundedResult(workers[0], workers[0].messages[0].id, { url: 'https://example.com/recovered' });
    assert.deepEqual(await recovered, { url: 'https://example.com/recovered', entries: [] });
  } finally {
    await closeQuietly(pool);
  }
});

test('close settles queued and running tasks and waits for worker termination', serial, async () => {
  const terminateGate = deferred();
  const { pool, workers } = createPoolHarness({
    size: 1,
    maxQueue: 2,
    createWorker: ({ workerPath }) => new FakeWorker({ workerPath, terminatePromise: terminateGate.promise })
  });
  try {
    const running = pool.run({ url: 'https://example.com/running' });
    const queued = pool.run({ url: 'https://example.com/queued' });
    const closePromise = pool.close();

    await assert.rejects(running, isClosedError);
    await assert.rejects(queued, isClosedError);

    let closed = false;
    closePromise.then(() => {
      closed = true;
    });
    await nextTurn();
    assert.equal(closed, false);
    assert.equal(workers[0].terminateCalls, 1);

    terminateGate.resolve(0);
    await closePromise;
    assert.equal(closed, true);
  } finally {
    terminateGate.resolve(0);
    await closeQuietly(pool);
  }
});

test('close is idempotent and does not terminate the same worker twice', serial, async () => {
  const { pool, workers } = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    const running = pool.run({ url: 'https://example.com/running' });
    await pool.close();
    await assert.rejects(running, isClosedError);
    assert.equal(workers[0].terminateCalls, 1);

    await pool.close();
    assert.equal(workers[0].terminateCalls, 1);
  } finally {
    await closeQuietly(pool);
  }
});

test('rejects new tasks after the pool has been closed', serial, async () => {
  const { pool } = createPoolHarness({ size: 1, maxQueue: 1 });
  try {
    await pool.close();
    await assert.rejects(pool.run({ url: 'https://example.com/after-close' }), isClosedError);
  } finally {
    await closeQuietly(pool);
  }
});

test('module pool stays closed until it is explicitly re-enabled', serial, async () => {
  const workers = [];
  function WorkerConstructor(workerPath) {
    const worker = new FakeWorker({ workerPath });
    workers.push(worker);
    return worker;
  }
  const {
    parseFeedInWorker,
    acquireFeedParserAdmission,
    closeFeedParserPool,
    enableFeedParserPool
  } = loadFeedParserPool({ workerConstructor: WorkerConstructor });

  const first = parseFeedInWorker({ url: 'https://example.com/first' });
  await completeBoundedResult(workers[0], workers[0].messages[0].id, { ok: true });
  assert.deepEqual(await first, { ok: true, entries: [] });

  await closeFeedParserPool();
  const afterClose = parseFeedInWorker({ url: 'https://example.com/after-close' });
  if (workers.length > 1) {
    await completeBoundedResult(workers[1], workers[1].messages[0].id, { revived: true });
  }
  await assert.rejects(afterClose, isClosedError);
  await assert.rejects(acquireFeedParserAdmission({ byteSize: 1 }), isClosedError);
  assert.equal(workers.length, 1);

  await enableFeedParserPool();
  const restarted = parseFeedInWorker({ url: 'https://example.com/restarted' });
  assert.equal(workers.length, 2);
  await completeBoundedResult(workers[1], workers[1].messages[0].id, { ok: true });
  assert.deepEqual(await restarted, { ok: true, entries: [] });
  await closeFeedParserPool();
});

test('module pool serializes concurrent close and explicit re-enable', serial, async () => {
  const terminateGate = deferred();
  const workers = [];
  function WorkerConstructor(workerPath) {
    const worker = new FakeWorker({ workerPath, terminatePromise: terminateGate.promise });
    workers.push(worker);
    return worker;
  }
  const {
    parseFeedInWorker,
    closeFeedParserPool,
    enableFeedParserPool
  } = loadFeedParserPool({ workerConstructor: WorkerConstructor });
  const running = parseFeedInWorker({ url: 'https://example.com/running' });
  const firstClose = closeFeedParserPool();
  const secondClose = closeFeedParserPool();
  const enable = Promise.resolve(enableFeedParserPool());
  let secondCloseSettled = false;
  secondClose.then(() => { secondCloseSettled = true; });
  const duringClose = assert.rejects(
    parseFeedInWorker({ url: 'https://example.com/during-close' }),
    isClosedError
  );
  if (workers.length > 1) {
    await completeBoundedResult(workers[1], workers[1].messages[0].id, { revived: true });
  }

  try {
    await assert.rejects(running, isClosedError);
    await nextTurn();
    assert.equal(secondCloseSettled, false);
    await duringClose;
  } finally {
    terminateGate.resolve(0);
  }
  await Promise.all([firstClose, secondClose, enable]);

  const restarted = parseFeedInWorker({ url: 'https://example.com/restarted-after-close' });
  assert.equal(workers.length, 2);
  await completeBoundedResult(workers[1], workers[1].messages[0].id, { ok: true });
  assert.deepEqual(await restarted, { ok: true, entries: [] });
  await closeFeedParserPool();
});
