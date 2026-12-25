'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { TidingsService } = require('../../src/main/app-service');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
const { JsonStore } = require('../../src/main/store');

const CACHE_MODE = process.env.TIDINGS_STARTUP_PERF_CACHE_MODE === '1';
const COUNT = Number(process.env.TIDINGS_STARTUP_PERF_ENTRIES || 50_326);
const CONTENT_BYTES = Number(process.env.TIDINGS_STARTUP_PERF_CONTENT_BYTES || (CACHE_MODE ? 1_024 : 8_192));
const BATCH_SIZE = 128;
const CACHE_LIMIT_BYTES = 800 * 1024 * 1024;
const CACHE_HTML = 'h'.repeat(17_408);
const MAX_RSS_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_PEAK_RSS_BYTES = Math.floor(1.2 * 1024 * 1024 * 1024);
const MAX_PEAK_MAIN_HEAP_BYTES = 256 * 1024 * 1024;

function validateOptions() {
  if (!Number.isInteger(COUNT) || COUNT < 1 || COUNT > 100_000) {
    throw new Error('TIDINGS_STARTUP_PERF_ENTRIES must be an integer from 1 to 100000');
  }
  if (!Number.isInteger(CONTENT_BYTES) || CONTENT_BYTES < 1_024 || CONTENT_BYTES > 32_768) {
    throw new Error('TIDINGS_STARTUP_PERF_CONTENT_BYTES must be an integer from 1024 to 32768');
  }
}

function createEntry(index, content, feedId) {
  const entry = {
    id: `startup-perf-${String(index).padStart(6, '0')}`,
    feedId,
    type: 'articles',
    title: `Startup article ${index}`,
    link: `https://example.com/startup/${index}`,
    publishedAt: new Date(Date.UTC(2026, 8, 24) - index * 60_000).toISOString(),
    text: content,
    body: [{ t: 'p', zh: content }],
    read: index % 3 === 0,
    starred: index % 97 === 0
  };
  if (CACHE_MODE) {
    entry.contentHtml = CACHE_HTML;
    entry.fullTextStatus = 'full';
    entry.aiSummary = 'a'.repeat(256);
    entry.translations = { en: 't'.repeat(128) };
  }
  return entry;
}

function memoryMonitor() {
  const baseline = process.memoryUsage();
  let peakRss = baseline.rss;
  let peakHeap = baseline.heapUsed;
  const snapshot = () => {
    const sample = process.memoryUsage();
    peakRss = Math.max(peakRss, sample.rss);
    peakHeap = Math.max(peakHeap, sample.heapUsed);
    if (sample.rss > MAX_RSS_BYTES) {
      process.stderr.write(`Startup benchmark exceeded the 4 GiB RSS safety limit: ${sample.rss}\n`);
      process.exit(86);
    }
    return sample;
  };
  const timer = setInterval(snapshot, 5);
  return {
    baseline,
    snapshot,
    peaks() {
      snapshot();
      return { rssBytes: peakRss, heapBytes: peakHeap };
    },
    stop() {
      const final = snapshot();
      clearInterval(timer);
      return {
        baselineRssBytes: baseline.rss,
        peakRssBytes: peakRss,
        finalRssBytes: final.rss,
        baselineHeapBytes: baseline.heapUsed,
        peakHeapBytes: peakHeap
      };
    }
  };
}

async function runChild(dir) {
  const worker = new EntryQueryWorker(dir);
  const monitor = memoryMonitor();
  const started = performance.now();
  try {
    const loaded = await worker.loadEntries([], { lightweight: true });
    const durationMs = performance.now() - started;
    assert.equal(loaded.entries.length, COUNT);
    assert.equal(loaded.entries.every((entry) => entry.__tidingsDeferredPayload === true), true);
    assert.equal(loaded.entries.some((entry) => entry.text || entry.body?.length), false);
    for (const index of [0, Math.floor(COUNT / 2), COUNT - 1]) {
      const id = `startup-perf-${String(index).padStart(6, '0')}`;
      const detail = await worker.queryEntryPayload(id);
      const summary = loaded.entries[index];
      assert.equal(detail.id, id);
      assert.equal(detail.text.length, CONTENT_BYTES);
      assert.equal(detail.body[0].zh, detail.text);
      assert.equal(detail.read, summary.read);
      assert.equal(detail.starred, summary.starred);
    }
    const markedIndex = Math.floor(COUNT / 2);
    const beforeMark = loaded.entries[markedIndex];
    const marked = {
      ...beforeMark,
      read: !beforeMark.read,
      starred: !beforeMark.starred
    };
    await worker.applyEntryCommands([{ method: 'upsertEntries', args: [[marked]] }]);
    await worker.flush();
    const afterMark = await worker.queryEntryPayload(marked.id);
    assert.equal(afterMark.read, marked.read);
    assert.equal(afterMark.starred, marked.starred);
    assert.equal(afterMark.text.length, CONTENT_BYTES);
    assert.equal(afterMark.body[0].zh, afterMark.text);
    process.stdout.write(JSON.stringify({
      count: loaded.entries.length,
      durationMs: Math.round(durationMs),
      ...monitor.stop(),
      markBefore: { read: beforeMark.read, starred: beforeMark.starred },
      markAfter: { read: afterMark.read, starred: afterMark.starred }
    }));
  } finally {
    monitor.stop();
    await worker.close();
  }
}

async function runServiceChild(dir) {
  const monitor = memoryMonitor();
  const started = performance.now();
  const phases = [];
  const worker = new EntryQueryWorker(dir);
  const service = new TidingsService(dir, {
    entryQueryWorker: worker,
    useEntryStorageWorker: true,
    syncAccountService: {
      recoverIncompleteMigrations: () => ({ recovered: 0 }),
      setNetworkEnabled() {},
      resumePendingMutations() {},
      enqueueBatch() {},
      dispose() {},
      syncPromises: new Map(),
      flushPromises: new Map()
    },
    onStartupPhase: (phase) => {
      const memory = monitor.snapshot();
      phases.push({ phase, atMs: Math.round(performance.now() - started), rssBytes: memory.rss });
    }
  });
  const constructedMs = performance.now() - started;
  try {
    const initStarted = performance.now();
    await service.init();
    const initMs = performance.now() - initStarted;
    const startupPeak = monitor.peaks();
    const summaries = service.data.entries;
    assert.equal(service.store.entryStateDb, null);
    assert.equal(summaries.length, COUNT);
    assert.equal(summaries.every((entry) => entry.__tidingsDeferredPayload === true), true);
    assert.equal(summaries.some((entry) => entry.text || entry.body?.length), false);

    for (const index of [0, Math.floor(COUNT / 2), COUNT - 1]) {
      const id = `startup-perf-${String(index).padStart(6, '0')}`;
      const detail = await service.getEntryDetail(id);
      assert.equal(detail.id, id);
      assert.equal(detail.body[0].zh.length, CONTENT_BYTES);
      assert.equal(detail.read, summaries[index].read);
      assert.equal(detail.starred, summaries[index].starred);
    }
    const afterDetailPeak = monitor.peaks();
    const beforeMark = summaries[Math.floor(COUNT / 2)];
    const beforeState = { read: beforeMark.read, starred: beforeMark.starred };
    service.markRead(beforeMark.id, !beforeMark.read);
    const afterReadPeak = monitor.peaks();
    service.toggleStar(beforeMark.id);
    const afterStarPeak = monitor.peaks();
    await service.store.flushEntryPersistence();
    const afterFlushPeak = monitor.peaks();
    const afterMark = await worker.queryEntryPayload(beforeMark.id);
    assert.equal(afterMark.read, !beforeState.read);
    assert.equal(afterMark.starred, !beforeState.starred);
    assert.equal(afterMark.text.length, CONTENT_BYTES);
    assert.equal(afterMark.body[0].zh, afterMark.text);
    assert.equal(service.data.entries.some((entry) => entry.text || entry.body?.length), false);

    process.stdout.write(JSON.stringify({
      count: summaries.length,
      constructMs: Math.round(constructedMs),
      initMs: Math.round(initMs),
      startupPeakRssBytes: startupPeak.rssBytes,
      startupPeakMainHeapBytes: startupPeak.heapBytes,
      memoryStages: {
        afterDetail: afterDetailPeak,
        afterRead: afterReadPeak,
        afterStar: afterStarPeak,
        afterFlush: afterFlushPeak
      },
      ...monitor.stop(),
      phases,
      markBefore: beforeState,
      markAfter: { read: afterMark.read, starred: afterMark.starred }
    }));
  } finally {
    service.beginShutdown();
    clearTimeout(service.store.cacheEnforcementTimer);
    monitor.stop();
    await worker.close();
  }
}

async function verifyCacheSurvivors(worker, markedIndex = -1) {
  for (const index of [0, Math.floor(COUNT / 2), COUNT - 1]) {
    const id = `startup-perf-${String(index).padStart(6, '0')}`;
    const entry = await worker.queryEntryPayload(id);
    assert.equal(entry.id, id);
    assert.equal(entry.text.length, CONTENT_BYTES);
    assert.equal(entry.body[0].zh, entry.text);
    assert.equal(entry.read, (index % 3 === 0) !== (index === markedIndex));
    assert.equal(entry.starred, (index % 97 === 0) !== (index === markedIndex));
    if (index === COUNT - 1) {
      assert.equal(entry.contentHtml, '');
      assert.equal(entry.aiSummary, '');
      assert.deepEqual(entry.translations, {});
    }
  }
}

async function runCacheWorkerChild(dir) {
  const monitor = memoryMonitor();
  const worker = new EntryQueryWorker(dir);
  try {
    const cleanupStarted = performance.now();
    const cleanup = await worker.enforceCacheLimit(CACHE_LIMIT_BYTES);
    const cleanupMs = Math.round(performance.now() - cleanupStarted);
    assert.ok(cleanup.bytesBefore > CACHE_LIMIT_BYTES);
    assert.ok(cleanup.bytesAfter <= CACHE_LIMIT_BYTES);
    assert.ok(cleanup.entries > 0);
    const loadStarted = performance.now();
    const loaded = await worker.loadEntries([], { lightweight: true });
    const loadMs = Math.round(performance.now() - loadStarted);
    assert.equal(loaded.entries.length, COUNT);
    assert.equal(loaded.entries.every((entry) => entry.__tidingsDeferredPayload === true), true);
    assert.equal(loaded.entries.some((entry) => entry.text || entry.body?.length), false);
    await verifyCacheSurvivors(worker);
    const repeat = await worker.enforceCacheLimit(CACHE_LIMIT_BYTES);
    assert.equal(repeat.entries, 0);
    assert.equal(repeat.bytesBefore, cleanup.bytesAfter);
    assert.equal(repeat.bytesAfter, cleanup.bytesAfter);
    process.stdout.write(JSON.stringify({
      count: loaded.entries.length, cleanupMs, loadMs,
      cleanup, repeat, ...monitor.stop()
    }));
  } finally {
    monitor.stop();
    await worker.close();
  }
}

async function runCacheServiceChild(dir, restart = false) {
  const monitor = memoryMonitor();
  const worker = new EntryQueryWorker(dir);
  const calls = [];
  const phases = [];
  let startupCleanup;
  const enforceCacheLimit = worker.enforceCacheLimit.bind(worker);
  const loadEntries = worker.loadEntries.bind(worker);
  worker.enforceCacheLimit = async (...args) => {
    calls.push('cleanup-start');
    const started = performance.now();
    const result = await enforceCacheLimit(...args);
    startupCleanup = { ...result, durationMs: Math.round(performance.now() - started) };
    calls.push('cleanup-done');
    return result;
  };
  worker.loadEntries = async (...args) => {
    calls.push('load-start');
    const result = await loadEntries(...args);
    calls.push('load-done');
    return result;
  };
  const service = new TidingsService(dir, {
    entryQueryWorker: worker,
    useEntryStorageWorker: true,
    syncAccountService: {
      recoverIncompleteMigrations: () => ({ recovered: 0 }),
      setNetworkEnabled() {}, resumePendingMutations() {}, enqueueBatch() {}, dispose() {},
      syncPromises: new Map(), flushPromises: new Map()
    },
    onStartupPhase: (phase) => phases.push(phase)
  });
  try {
    const started = performance.now();
    await service.init();
    const initMs = Math.round(performance.now() - started);
    clearTimeout(service.store.cacheEnforcementTimer);
    assert.deepEqual(calls.slice(0, 4), [
      'cleanup-start', 'cleanup-done', 'load-start', 'load-done'
    ]);
    assert.ok(phases.indexOf('cache-cleanup') >= 0);
    assert.ok(phases.indexOf('cache-cleanup') < phases.indexOf('entry-load'));
    assert.equal(startupCleanup.bytesBefore > CACHE_LIMIT_BYTES, !restart);
    assert.ok(startupCleanup.bytesAfter <= CACHE_LIMIT_BYTES);
    assert.equal(startupCleanup.entries > 0, !restart);
    assert.equal(service.data.entries.length, COUNT);
    assert.equal(service.data.entries.every((entry) => entry.__tidingsDeferredPayload === true), true);
    assert.equal(service.data.entries.some((entry) => entry.text || entry.body?.length), false);
    await verifyCacheSurvivors(worker, restart ? COUNT - 1 : -1);
    const repeat = await enforceCacheLimit(CACHE_LIMIT_BYTES);
    assert.equal(repeat.entries, 0);
    assert.equal(repeat.bytesBefore, startupCleanup.bytesAfter);
    assert.equal(repeat.bytesAfter, startupCleanup.bytesAfter);
    if (!restart) {
      const index = COUNT - 1;
      const id = `startup-perf-${String(index).padStart(6, '0')}`;
      service.markRead(id, !(index % 3 === 0));
      service.toggleStar(id);
      await service.store.flushEntryPersistence();
      const updated = await worker.queryEntryPayload(id);
      assert.equal(updated.text.length, CONTENT_BYTES);
      assert.equal(updated.body[0].zh, updated.text);
      assert.equal(updated.read, !(index % 3 === 0));
      assert.equal(updated.starred, !(index % 97 === 0));
      assert.equal(updated.contentHtml, '');
      assert.equal(updated.aiSummary, '');
      assert.deepEqual(updated.translations, {});
    }
    assert.equal(service.data.entries.some((entry) => entry.text || entry.body?.length), false);
    process.stdout.write(JSON.stringify({
      count: service.data.entries.length, initMs, restart, calls, phases,
      startupCleanup, repeat, ...monitor.stop()
    }));
  } finally {
    service.beginShutdown();
    clearTimeout(service.store.cacheEnforcementTimer);
    monitor.stop();
    await worker.close();
  }
}

function runParent() {
  validateOptions();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-startup-large-library-'));
  const dir = CACHE_MODE ? path.join(rootDir, 'service') : rootDir;
  try {
    if (CACHE_MODE) fs.mkdirSync(dir);
    const seed = new JsonStore(dir);
    seed.load();
    const feed = seed.upsertFeed({ title: 'Startup performance', xmlUrl: 'https://example.com/startup.xml' });
    const db = seed.entryStateDb;
    const content = 'x'.repeat(CONTENT_BYTES);
    try {
      for (let offset = 0; offset < COUNT; offset += BATCH_SIZE) {
        const entries = [];
        for (let index = offset; index < Math.min(offset + BATCH_SIZE, COUNT); index += 1) {
          entries.push(createEntry(index, content, feed.id));
        }
        db.upsertEntries(entries);
      }
      const payloadBytes = Number(db.db.prepare(
        'SELECT COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes FROM entries'
      ).get().bytes);
      const cacheBytesBefore = Number(db.db.prepare(
        'SELECT COALESCE(SUM(cache_bytes), 0) AS bytes FROM entries'
      ).get().bytes);
      db.close();
      const dbBytes = fs.statSync(db.file).size;
      const runStartup = (mode, dataDir = dir) => {
        const child = spawnSync(process.execPath, [__filename, '--child', mode, dataDir], {
          encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: CACHE_MODE ? 180_000 : 120_000
        });
        if (child.error) throw child.error;
        if (child.status !== 0) throw new Error(child.stderr || `${mode} startup child exited with ${child.status}`);
        return JSON.parse(child.stdout);
      };
      if (CACHE_MODE) {
        assert.ok(COUNT >= 50_000, 'cache benchmark requires at least 50000 entries');
        assert.ok(cacheBytesBefore > CACHE_LIMIT_BYTES);
        const workerDir = path.join(rootDir, 'worker');
        fs.cpSync(dir, workerDir, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
        const worker = runStartup('cache-worker', workerDir);
        const service = runStartup('cache-service');
        const serviceRestart = runStartup('cache-service-restart');
        assert.equal(worker.cleanup.bytesBefore, cacheBytesBefore);
        assert.equal(service.startupCleanup.bytesBefore, cacheBytesBefore);
        assert.equal(serviceRestart.startupCleanup.bytesBefore, service.startupCleanup.bytesAfter);
        const result = { count: COUNT, databaseBytes: dbBytes, payloadBytes,
          cacheBytesBefore, cacheLimitBytes: CACHE_LIMIT_BYTES, worker, service, serviceRestart };
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        assert.ok(worker.peakRssBytes <= MAX_PEAK_RSS_BYTES
          && service.peakRssBytes <= MAX_PEAK_RSS_BYTES
          && serviceRestart.peakRssBytes <= MAX_PEAK_RSS_BYTES,
        `cache cleanup exceeded the 1.2 GiB RSS budget: ${JSON.stringify(result)}`);
        assert.ok(worker.peakHeapBytes <= MAX_PEAK_MAIN_HEAP_BYTES
          && service.peakHeapBytes <= MAX_PEAK_MAIN_HEAP_BYTES
          && serviceRestart.peakHeapBytes <= MAX_PEAK_MAIN_HEAP_BYTES,
        `cache cleanup exceeded the 256 MiB Main heap budget: ${JSON.stringify(result)}`);
        return;
      }
      const result = runStartup('worker');
      const restart = runStartup('worker');
      const service = runStartup('service');
      const serviceRestart = runStartup('service');
      result.payloadBytes = payloadBytes;
      result.databaseBytes = dbBytes;
      result.rssGrowthBytes = result.peakRssBytes - result.baselineRssBytes;
      result.restart = {
        count: restart.count,
        durationMs: restart.durationMs,
        peakRssBytes: restart.peakRssBytes,
        peakHeapBytes: restart.peakHeapBytes,
        rssGrowthBytes: restart.peakRssBytes - restart.baselineRssBytes,
        markBefore: restart.markBefore,
        markAfter: restart.markAfter
      };
      result.service = { cold: service, restart: serviceRestart };
      assert.deepEqual(restart.markBefore, result.markAfter, 'restart lost a read/star update');
      assert.deepEqual(serviceRestart.markBefore, service.markAfter, 'service restart lost a read/star update');
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      assert.ok(
        result.peakRssBytes <= MAX_PEAK_RSS_BYTES
          && restart.peakRssBytes <= MAX_PEAK_RSS_BYTES
          && service.peakRssBytes <= MAX_PEAK_RSS_BYTES
          && serviceRestart.peakRssBytes <= MAX_PEAK_RSS_BYTES,
        `startup exceeded the 1.2 GiB RSS budget: ${JSON.stringify(result)}`
      );
      assert.ok(
        result.peakHeapBytes <= MAX_PEAK_MAIN_HEAP_BYTES
          && restart.peakHeapBytes <= MAX_PEAK_MAIN_HEAP_BYTES
          && service.peakHeapBytes <= MAX_PEAK_MAIN_HEAP_BYTES
          && serviceRestart.peakHeapBytes <= MAX_PEAK_MAIN_HEAP_BYTES,
        `startup exceeded the 256 MiB Main heap budget: ${JSON.stringify(result)}`
      );
    } finally {
      if (!db.closed) db.close();
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--child') {
  const mode = process.argv[3];
  const run = mode === 'worker' ? runChild
    : mode === 'service' ? runServiceChild
      : mode === 'cache-worker' ? runCacheWorkerChild
        : mode === 'cache-service' ? runCacheServiceChild
          : mode === 'cache-service-restart' ? (dir) => runCacheServiceChild(dir, true) : null;
  Promise.resolve().then(() => {
    if (!run) throw new Error(`Unknown startup benchmark mode: ${mode}`);
    return run(process.argv[4]);
  }).catch((error) => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
  });
} else {
  runParent();
}
