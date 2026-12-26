const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { deserialize } = require('node:v8');
const { EventEmitter } = require('node:events');
const { EntryPersistenceAdapter } = require('../../src/main/entry-persistence-adapter');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
const { JsonStore } = require('../../src/main/store');

test('captures write payloads at enqueue time and batches commands atomically', async () => {
  const batches = [];
  const worker = {
    async applyEntryCommands(commands) { batches.push(commands); },
    async flush() {}
  };
  const adapter = new EntryPersistenceAdapter(worker);
  const entry = { id: 'entry-a', title: 'Before' };

  adapter.withBatchSync(() => {
    adapter.upsertEntries([entry]);
    adapter.removeEntries(['old']);
  });
  entry.title = 'After';
  await adapter.flush();

  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [
    { method: 'upsertEntries', args: [[{ id: 'entry-a', title: 'Before' }]] },
    { method: 'removeEntries', args: [['old']] }
  ]);
});

test('prepared entry batches keep an immutable enqueue-time snapshot without cloning the object graph', async () => {
  const batches = [];
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { batches.push(commands); },
    async flush() {}
  });
  const entry = { id: 'prepared-entry', title: 'At enqueue', read: true, body: [{ t: 'p', zh: 'Original' }] };
  const entries = [entry];

  adapter.withBatchSync(() => adapter.upsertPreparedEntries(entries));
  assert.equal(batches.length, 0);
  entry.title = 'Mutated';
  entry.body[0].zh = 'Mutated';
  entries.push({ id: 'late-entry' });
  const flushing = adapter.flush();
  assert.equal(batches.length, 0);
  await flushing;

  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [{
    method: 'upsertEntries',
    args: [[{ id: 'prepared-entry', title: 'At enqueue', read: true, body: [{ t: 'p', zh: 'Original' }] }]]
  }]);
});

test('keeps the prepared snapshot stable while an earlier deferred write delays dispatch', async () => {
  const batches = [];
  let releaseFirst;
  const adapter = new EntryPersistenceAdapter({
    applyEntryCommands(commands) {
      batches.push(commands);
      if (batches.length === 1) return new Promise((resolve) => { releaseFirst = resolve; });
      return Promise.resolve();
    },
    async flush() {}
  });
  const first = { id: 'first', title: 'First' };
  const second = { id: 'second', title: 'At enqueue', nested: { value: 'At enqueue' } };

  adapter.upsertPreparedEntries([first]);
  await new Promise((resolve) => setImmediate(resolve));
  adapter.upsertPreparedEntries([second]);
  second.title = 'Mutated';
  second.nested.value = 'Mutated';
  releaseFirst();
  await adapter.flush();

  assert.deepEqual(batches[1], [{
    method: 'upsertEntries',
    args: [[{ id: 'second', title: 'At enqueue', nested: { value: 'At enqueue' } }]]
  }]);
});

test('marks the production worker call as an already captured enqueue snapshot', async () => {
  const batches = [];
  const worker = {
    async applyEntryCommands(commands, options) { batches.push({ commands, options }); },
    async flush() {}
  };
  const adapter = new EntryPersistenceAdapter(worker);
  const entry = { id: 'prepared-direct', title: 'At enqueue', nested: { value: 'At enqueue' } };

  adapter.upsertPreparedEntries([entry]);
  entry.title = 'Mutated';
  entry.nested.value = 'Mutated';
  await adapter.flush();

  assert.deepEqual(batches, [{
    commands: [{
      method: 'upsertEntries',
      args: [[{ id: 'prepared-direct', title: 'At enqueue', nested: { value: 'At enqueue' } }]]
    }],
    options: { preparedSnapshot: true }
  }]);
});

test('prepares a large immutable snapshot across event-loop turns before enqueue', async () => {
  const batches = [];
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { batches.push(commands); },
    async flush() {}
  });
  const entries = Array.from({ length: 96 }, (_, index) => ({
    id: `chunked-${index}`,
    title: `Before ${index}`,
    body: [{ t: 'p', zh: `Body ${index}` }]
  }));
  let turns = 0;
  let monitorActive = true;
  const monitor = new Promise((resolve) => {
    const tick = () => {
      turns += 1;
      if (monitorActive) setImmediate(tick);
      else resolve();
    };
    setImmediate(tick);
  });

  await adapter.upsertPreparedEntriesAsync(entries, { chunkSize: 8 });
  entries[0].title = 'After';
  entries[0].body[0].zh = 'After';
  await adapter.flush();
  monitorActive = false;
  await monitor;

  assert.ok(turns >= 8, `expected chunked snapshot to yield repeatedly, observed ${turns} turns`);
  assert.equal(batches.length, 1);
  assert.equal(batches[0][0].args[0][0].title, 'Before 0');
  assert.equal(batches[0][0].args[0][0].body[0].zh, 'Body 0');
});

test('drops an async prepared snapshot when its source revision becomes stale', async () => {
  const batches = [];
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { batches.push(commands); },
    async flush() {}
  });
  const entries = Array.from({ length: 32 }, (_, index) => ({ id: `stale-${index}`, title: `Entry ${index}` }));
  let current = true;
  setImmediate(() => { current = false; });

  const enqueued = await adapter.upsertPreparedEntriesAsync(entries, {
    chunkSize: 1,
    isCurrent: () => current
  });
  await adapter.flush();

  assert.equal(enqueued, false);
  assert.deepEqual(batches, []);
});

test('keeps a real worker write below the 50ms main-loop gate at the 160MiB aggregate sync boundary', { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-entry-persistence-event-loop-'));
  const worker = new EntryQueryWorker(dir);
  const adapter = new EntryPersistenceAdapter(worker);
  let sourceBytes = Buffer.byteLength('{"items":[]}');
  const entries = Array.from({ length: 10_000 }, (_, index) => {
    const body = `${String(index).padStart(5, '0')}:${'x'.repeat(15_500)}`;
    const item = {
      id: `remote-${index}`,
      subscriptionId: `feed-${index}`,
      title: `Remote item ${index}`,
      url: `https://example.com/${index}`,
      content: { content: `<p>${body}</p>` },
      read: false,
      starred: false
    };
    sourceBytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    return {
    id: item.id,
    feedId: item.subscriptionId,
    accountId: 'sync:account',
    remoteId: item.id,
    type: 'articles',
    title: item.title,
    link: item.url,
    publishedAt: new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString(),
    contentHtml: item.content.content,
    text: body,
    summary: '',
    body: [],
    attachments: {},
    media: [],
    read: item.read,
    starred: item.starred
    };
  });

  try {
    assert.ok(sourceBytes > 145 * 1024 * 1024 && sourceBytes <= 160 * 1024 * 1024, sourceBytes);
    await worker.loadEntries([]);
    const originalApply = worker.applyEntryCommands.bind(worker);
    let maxChunkBytes = 0;
    let chunkCount = 0;
    let maxSerializeMs = 0;
    let maxPostMessageMs = 0;
    let maxChunkWorkMs = 0;
    worker.applyEntryCommands = (commands, options = {}) => originalApply(commands, {
      ...options,
      testChunkObserver(chunk) {
        chunkCount += 1;
        maxChunkBytes = Math.max(maxChunkBytes, chunk.byteLength);
        maxSerializeMs = Math.max(maxSerializeMs, chunk.serializeMs);
        maxPostMessageMs = Math.max(maxPostMessageMs, chunk.postMessageMs);
        maxChunkWorkMs = Math.max(maxChunkWorkMs, chunk.totalMs);
      }
    });
    let monitorActive = true;
    let previousTurn = performance.now();
    let maxTurnDelayMs = 0;
    const monitor = new Promise((resolve) => {
      const tick = () => {
        const now = performance.now();
        maxTurnDelayMs = Math.max(maxTurnDelayMs, now - previousTurn);
        previousTurn = now;
        if (monitorActive) setImmediate(tick);
        else resolve();
      };
      setImmediate(tick);
    });
    const enqueueStarted = performance.now();
    adapter.upsertPreparedEntries(entries);
    const enqueueMs = performance.now() - enqueueStarted;
    entries[0].title = 'Mutated after enqueue';
    entries.at(-1).title = 'Mutated after enqueue';

    await adapter.flush();
    monitorActive = false;
    await monitor;
    const first = await worker.queryEntries({ view: 'all', feedIds: ['feed-0'], limit: 1 });
    const last = await worker.queryEntries({ view: 'all', feedIds: ['feed-9999'], limit: 1 });
    assert.equal(first.items[0].title, 'Remote item 0');
    assert.equal(last.items[0].title, 'Remote item 9999');
    const metrics = {
      enqueueMs, maxSerializeMs, maxPostMessageMs, maxChunkWorkMs, maxTurnDelayMs,
      maxChunkBytes, chunkCount, sourceBytes
    };
    assert.ok(chunkCount > 100, JSON.stringify(metrics));
    assert.ok(maxChunkBytes <= 512 * 1024, JSON.stringify(metrics));
    assert.ok(enqueueMs < 50, JSON.stringify(metrics));
    assert.ok(maxSerializeMs < 50, JSON.stringify(metrics));
    assert.ok(maxPostMessageMs < 50, JSON.stringify(metrics));
    assert.ok(maxChunkWorkMs < 50, JSON.stringify(metrics));
    assert.ok(maxTurnDelayMs < 50, JSON.stringify(metrics));
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sends one bounded serialized frame at a time and waits for each worker acknowledgement', async () => {
  const worker = new EventEmitter();
  worker.threadId = 1;
  worker.terminate = async () => 0;
  const messages = [];
  let chunksInFlight = 0;
  let maxChunksInFlight = 0;
  worker.postMessage = (message) => {
    messages.push(message);
    if (message.type === 'applyEntryCommandsBegin') {
      setImmediate(() => worker.emit('message', { id: message.id, checkpoint: 'entry-command-begin' }));
      return;
    }
    if (message.type === 'applyEntryCommandsChunk') {
      chunksInFlight += 1;
      maxChunksInFlight = Math.max(maxChunksInFlight, chunksInFlight);
      setImmediate(() => {
        chunksInFlight -= 1;
        worker.emit('message', { id: message.id, checkpoint: 'entry-command-chunk' });
      });
      return;
    }
    if (message.type === 'applyEntryCommandsCommit') {
      setImmediate(() => worker.emit('message', { id: message.id, ok: true, result: null }));
      return;
    }
    if (message.type === 'close') setImmediate(() => worker.emit('message', { id: message.id, ok: true, result: null }));
  };
  const EntryWorker = require('../../src/main/entry-query-worker').EntryQueryWorker;
  const queryWorker = new EntryWorker('/tmp', { workerFactory: () => worker, writeChunkItems: 4, writeChunkBytes: 2048 });
  const entries = Array.from({ length: 10 }, (_, index) => ({
    id: `chunk-${index}`, body: 'x'.repeat(index === 5 ? 5000 : 300)
  }));

  await queryWorker.applyEntryCommands([{ method: 'upsertEntries', args: [entries] }]);

  const frames = messages.filter((message) => message.type === 'applyEntryCommandsChunk');
  assert.ok(frames.length > 3);
  assert.equal(maxChunksInFlight, 1);
  assert.deepEqual(frames.map((message) => message.payload.sequence), frames.map((_message, index) => index));
  assert.equal(frames.every((message) => message.payload.frame.byteLength <= 2048), true);
  const completed = [];
  let current = [];
  for (const message of frames) {
    current.push(Buffer.from(message.payload.frame));
    if (message.payload.commandComplete) {
      completed.push(deserialize(Buffer.concat(current)));
      current = [];
    }
  }
  assert.equal(current.length, 0);
  assert.deepEqual(completed.flatMap((item) => item.command.args[0]), entries);
  await queryWorker.close();
});

test('bounds serialization for a skewed batch with near-16MiB entries', { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-entry-persistence-skewed-'));
  const worker = new EntryQueryWorker(dir);
  const adapter = new EntryPersistenceAdapter(worker);
  const entries = Array.from({ length: 10 }, (_, index) => ({
    id: `skewed-${index}`,
    feedId: `skewed-feed-${index}`,
    title: `Skewed ${index}`,
    link: `https://example.com/skewed/${index}`,
    publishedAt: new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString(),
    contentHtml: `<p>${String(index).padStart(4, '0')}:${'x'.repeat(15 * 1024 * 1024)}</p>`,
    text: '',
    body: [],
    read: false,
    starred: false
  }));
  const originalApply = worker.applyEntryCommands.bind(worker);
  const samples = [];
  worker.applyEntryCommands = (commands, options = {}) => originalApply(commands, {
    ...options,
    testChunkObserver: (chunk) => samples.push(chunk)
  });

  try {
    adapter.upsertPreparedEntries(entries);
    await adapter.flush();
    const metrics = {
      maxSerializeMs: Math.max(...samples.map((item) => item.serializeMs)),
      maxPostMessageMs: Math.max(...samples.map((item) => item.postMessageMs)),
      maxChunkBytes: Math.max(...samples.map((item) => item.byteLength)),
      chunkCount: samples.length
    };
    assert.ok(samples.length > 10, JSON.stringify(metrics));
    assert.ok(metrics.maxChunkBytes <= 512 * 1024, JSON.stringify(metrics));
    assert.ok(metrics.maxSerializeMs < 50, JSON.stringify(metrics));
    assert.ok(metrics.maxPostMessageMs < 50, JSON.stringify(metrics));
    assert.equal((await worker.queryEntries({ view: 'all', limit: 1 })).total, entries.length);
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('elides empty flush barriers and coalesces repeated flushes by write generation', async () => {
  const batches = [];
  let flushCalls = 0;
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { batches.push(commands); },
    async flush() { flushCalls += 1; }
  });

  await adapter.flush();
  await adapter.flush();
  assert.equal(flushCalls, 0);

  adapter.upsertEntries([{ id: 'entry-a' }]);
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.all([adapter.flush(), adapter.flush(), adapter.flush()]);
  assert.equal(flushCalls, 1);

  await adapter.flush();
  assert.equal(flushCalls, 1);

  adapter.removeEntries(['entry-a']);
  await adapter.flush();
  assert.equal(flushCalls, 2);
  assert.equal(batches.length, 2);
});

test('includes commands enqueued while flush is waiting for active writes', async () => {
  const releases = [];
  let flushCalls = 0;
  const adapter = new EntryPersistenceAdapter({
    applyEntryCommands() {
      return new Promise((resolve) => releases.push(resolve));
    },
    async flush() { flushCalls += 1; }
  });

  adapter.upsertEntries([{ id: 'entry-a' }]);
  const flushing = adapter.flush();
  adapter.upsertEntries([{ id: 'entry-b' }]);
  assert.equal(releases.length, 2);

  releases[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(flushCalls, 0);

  releases[1]();
  await flushing;
  assert.equal(flushCalls, 1);
  await adapter.flush();
  assert.equal(flushCalls, 1);
});

test('requires a later barrier for writes enqueued behind an active barrier', async () => {
  const flushReleases = [];
  let flushCalls = 0;
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands() {},
    flush() {
      flushCalls += 1;
      return new Promise((resolve) => flushReleases.push(resolve));
    }
  });

  adapter.upsertEntries([{ id: 'entry-a' }]);
  const firstFlush = adapter.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(flushCalls, 1);

  adapter.upsertEntries([{ id: 'entry-b' }]);
  const laterFlushes = [adapter.flush(), adapter.flush()];
  flushReleases[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(flushCalls, 2);

  flushReleases[1]();
  await Promise.all([firstFlush, ...laterFlushes]);
  await adapter.flush();
  assert.equal(flushCalls, 2);
});

test('propagates asynchronous durable write failures through flush', async () => {
  const failure = Object.assign(new Error('disk failed'), { code: 'SQLITE_IOERR' });
  const batches = [];
  let failNext = true;
  let flushCalls = 0;
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) {
      batches.push(commands);
      if (failNext) {
        failNext = false;
        throw failure;
      }
    },
    async flush() { flushCalls += 1; }
  });

  adapter.replaceEntries([{ id: 'entry-a' }]);
  await assert.rejects(adapter.flush(), (error) => error === failure);
  await assert.rejects(adapter.flush(), (error) => error === failure);
  assert.equal(flushCalls, 0);

  adapter.clearFailure();
  adapter.replaceEntries([{ id: 'entry-repaired' }]);
  await Promise.all([adapter.flush(), adapter.flush()]);
  assert.equal(batches.length, 2);
  assert.equal(batches[1][0].method, 'replaceEntries');
  assert.deepEqual(batches[1][0].args, [[{ id: 'entry-repaired' }]]);
  assert.equal(flushCalls, 1);
  await adapter.flush();
  assert.equal(flushCalls, 1);
});

test('isolates overlapping async batches instead of absorbing unrelated writes', async () => {
  const batches = [];
  const worker = { async applyEntryCommands(commands) { batches.push(commands); }, async flush() {} };
  const adapter = new EntryPersistenceAdapter(worker);
  let release;
  const paused = new Promise((resolve) => { release = resolve; });
  const first = adapter.withBatch(async () => {
    adapter.upsertEntries([{ id: 'batch-a' }]);
    await paused;
    adapter.upsertEntries([{ id: 'batch-b' }]);
  });
  adapter.upsertEntries([{ id: 'outside' }]);
  release();
  await first;
  await adapter.flush();

  assert.deepEqual(batches, [
    [{ method: 'upsertEntries', args: [[{ id: 'outside' }]] }],
    [
      { method: 'upsertEntries', args: [[{ id: 'batch-a' }]] },
      { method: 'upsertEntries', args: [[{ id: 'batch-b' }]] }
    ]
  ]);
});

test('persists mirrored feed and read-star writes before a following worker query', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-entry-persistence-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ category: 'Test', title: 'Feed', xmlUrl: 'https://example.com/feed.xml' });
  const worker = new EntryQueryWorker(dir);
  store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  try {
    assert.equal(store.entryStateDb, null);
    store.upsertEntries(feed.id, [{
      id: 'persisted-entry',
      title: 'Persisted entry',
      link: 'https://example.com/persisted',
      publishedAt: '2026-08-24T10:00:00.000Z',
      type: 'articles',
      body: []
    }]);
    store.updateEntry('persisted-entry', { read: true, starred: true });
    await store.flushEntryPersistence();

    const result = await worker.queryEntries({ view: 'all', read: true, starred: true, limit: 10 });
    assert.deepEqual(result.items.map((item) => item.id), ['persisted-entry']);
    assert.equal(result.items[0].read, true);
    assert.equal(result.items[0].starred, true);
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repairs a failed durable delete from the current mirror before returning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-entry-delete-repair-'));
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ category: 'Test', title: 'Feed', xmlUrl: 'https://example.com/feed.xml' });
  store.upsertEntries(feed.id, [{ id: 'to-remove', title: 'Remove me', body: [] }]);
  const calls = [];
  let failed = false;
  store.attachEntryPersistence(new EntryPersistenceAdapter({
    async applyEntryCommands(commands) {
      calls.push(commands);
      if (!failed) {
        failed = true;
        throw Object.assign(new Error('commit failed'), { code: 'SQLITE_IOERR' });
      }
    },
    async flush() {}
  }));

  store.withSaveBatchSync(() => store.removeFeed(feed.id), { persistJsonBeforeEntryCommit: true });
  await assert.rejects(store.flushEntryPersistence(), (error) => error.code === 'SQLITE_IOERR');

  assert.equal(store.pendingEntryPersistenceRepair, false);
  assert.equal(store.getData().entries.length, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0].method, 'replaceEntries');
  assert.deepEqual(calls[1][0].args, [[]]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('full-reconciles the current mirror after an ordinary adapter write failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-entry-write-repair-'));
  const store = new JsonStore(dir, { cacheEnforcementDelayMs: 60_000 });
  store.load();
  const firstFeed = store.upsertFeed({ title: 'First', xmlUrl: 'https://example.com/first.xml' });
  const secondFeed = store.upsertFeed({ title: 'Second', xmlUrl: 'https://example.com/second.xml' });
  store.upsertEntries(firstFeed.id, [{ id: 'first-entry', title: 'Before', body: [] }]);
  store.upsertEntries(secondFeed.id, [{ id: 'second-entry', title: 'Keep', body: [] }]);
  const failure = Object.assign(new Error('ordinary write failed'), { code: 'SQLITE_IOERR' });
  const calls = [];
  let failNext = true;
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) {
      calls.push(commands);
      if (failNext) {
        failNext = false;
        throw failure;
      }
    },
    async flush() {}
  });
  store.attachEntryPersistence(adapter);
  try {
    store.updateEntry('first-entry', { title: 'After' });
    await assert.rejects(store.flushEntryPersistence(), (error) => error === failure);

    assert.equal(calls.length, 2);
    assert.equal(calls[1][0].method, 'replaceEntries');
    assert.deepEqual(
      calls[1][0].args[0].map((entry) => [entry.id, entry.title]).sort(),
      [['first-entry', 'After'], ['second-entry', 'Keep']]
    );
    assert.equal(adapter.failure, null);
    await store.flushEntryPersistence();
  } finally {
    clearTimeout(store.cacheEnforcementTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('removes SQLite entries whose feeds disappeared from JSON metadata before serving the UI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-entry-orphan-repair-'));
  const seedStore = new JsonStore(dir);
  seedStore.load();
  const liveFeed = seedStore.upsertFeed({ title: 'Live', xmlUrl: 'https://example.com/live.xml' });
  const removedFeed = seedStore.upsertFeed({ title: 'Removed', xmlUrl: 'https://example.com/removed.xml' });
  seedStore.upsertEntries(liveFeed.id, [{ id: 'live-entry', title: 'Live', body: [] }]);
  seedStore.upsertEntries(removedFeed.id, [{ id: 'orphan-entry', title: 'Orphan', body: [] }]);
  seedStore.data.feeds = seedStore.data.feeds.filter((feed) => feed.id !== removedFeed.id);
  seedStore.writeNow();
  seedStore.entryStateDb.close();

  const openProductionStore = async () => {
    const store = new JsonStore(dir, { deferEntryStateDb: true });
    store.loadMetadata();
    const worker = new EntryQueryWorker(dir);
    const loaded = await worker.loadEntries(store.pendingLegacyEntries);
    store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
    await store.installLoadedEntries(loaded.entries, loaded);
    return { store, worker };
  };

  try {
    const first = await openProductionStore();
    assert.deepEqual(first.store.getData().entries.map((entry) => entry.id), ['live-entry']);
    assert.deepEqual(
      (await first.worker.queryEntries({ view: 'all', limit: 10 })).items.map((entry) => entry.id),
      ['live-entry']
    );
    await first.worker.close();

    const restarted = await openProductionStore();
    try {
      assert.deepEqual(restarted.store.getData().entries.map((entry) => entry.id), ['live-entry']);
      assert.deepEqual(
        (await restarted.worker.queryEntries({ view: 'all', limit: 10 })).items.map((entry) => entry.id),
        ['live-entry']
      );
    } finally {
      await restarted.worker.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ordinary upserts enter the worker queue immediately and isolate mutable nested fields', async () => {
  const submitted = [];
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { submitted.push(...commands); },
    async flush() {}
  });
  const entry = { id: 'a', body: [{ t: 'p', zh: 'first' }], translations: { en: ['first'] } };
  const before = structuredClone(entry);
  adapter.upsertEntries([entry]);
  assert.equal(submitted.length, 1);
  entry.body[0].zh = 'second';
  entry.translations.en[0] = 'second';
  await adapter.flush();
  assert.deepEqual(submitted[0].args, [[before]]);
});

test('ordinary replacements isolate entry containers and structured values', async () => {
  const submitted = [];
  const adapter = new EntryPersistenceAdapter({
    async applyEntryCommands(commands) { submitted.push(...commands); },
    async flush() {}
  });
  const item = { id: 'item', body: [{ zh: 'initial' }], data: new Uint8Array([42]), date: new Date(0) };
  const expected = structuredClone(item);
  adapter.replaceEntries([item]);
  item.body[0].zh = 'updated';
  item.data[0] = 0;
  item.date.setTime(10);
  await adapter.flush();
  assert.deepEqual(submitted, [{ method: 'replaceEntries', args: [[expected]] }]);
});

test('new compact records and mixed refreshes keep full payloads and previously applied reading state', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-compact-payload-'));
  const store = new JsonStore(dir, { deferEntryStateDb: true });
  const worker = new EntryQueryWorker(dir);
  t.after(async () => {
    clearTimeout(store.cacheEnforcementTimer);
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.loadMetadata();
  const loaded = await worker.loadEntries([], { lightweight: true });
  store.attachEntryPersistence(new EntryPersistenceAdapter(worker));
  await store.installLoadedEntries(loaded.entries, loaded);
  const feed = store.upsertFeed({ title: 'Reading', xmlUrl: 'https://example.org/feed' });
  const article = (id, text) => ({
    id, title: id, type: 'articles', text, body: [{ t: 'p', zh: text }], link: 'https://example.org/' + id
  });
  const first = article('a', '第一次抓取');
  store.upsertEntries(feed.id, [first, article('b', '第二篇')]);
  assert.equal(store.data.entries[0].body, undefined);
  assert.equal(store.data.entries[0].listExcerpt, first.text);
  assert.equal(first.body[0].zh, first.text);
  first.body[0].zh = 'Changed after queueing';
  await store.flushEntryPersistence();
  assert.equal((await worker.queryEntryPayload('a')).body[0].zh, '第一次抓取');

  store.updateEntry('a', { read: true, starred: true });
  const [a, b] = store.data.entries;
  store.upsertEntries(feed.id, [article('c', '新增文章')]);
  store.upsertEntries(feed.id, [article('a', '更新后的内容'), article('d', '又一篇')]);
  await store.flushEntryPersistence();
  assert.equal(store.data.entries[0], a);
  assert.equal(store.data.entries[1], b);
  assert.deepEqual(store.data.entries.map((entry) => entry.id), ['a', 'b', 'c', 'd']);
  assert.ok(store.data.entries.every((entry) => entry.__tidingsDeferredPayload && !entry.body && !entry.text));
  assert.equal(a.listExcerpt, '更新后的内容');
  const updated = await worker.queryEntryPayload('a');
  assert.equal(updated.read, true);
  assert.equal(updated.starred, true);
  assert.equal(updated.body[0].zh, '更新后的内容');
  assert.equal((await worker.queryEntryPayload('d')).text, '又一篇');
});
