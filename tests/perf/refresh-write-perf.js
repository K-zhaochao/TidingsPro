'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const { JsonStore } = require('../../src/main/store');
const { EntryPersistenceAdapter } = require('../../src/main/entry-persistence-adapter');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');

const FEED_COUNTS = parseFeedCounts(process.env.TIDINGS_REFRESH_WRITE_FEED_COUNTS || '100,300');
const ENTRIES_PER_FEED = integerEnv('TIDINGS_REFRESH_WRITE_ENTRIES_PER_FEED', 25, 1, 1_000);
const REPORT_PATH_INPUT = String(process.env.TIDINGS_REFRESH_WRITE_REPORT || '').trim();
const REPORT_PATH = REPORT_PATH_INPUT ? path.resolve(REPORT_PATH_INPUT) : null;
const MAX_FEED_UPSERT_MS = 50;
const MAX_EVENT_LOOP_DELAY_MS = 50;
const TIMER_INTERVAL_MS = 1;
const WARMUP_FEED_COUNT = 4;
const WARMUP_ENTRIES_PER_FEED = 25;
const SCENARIO_MODES = ['paced', 'burst'];
const BURST_BATCH_SIZE = 24;

// Optional controls: TIDINGS_REFRESH_WRITE_FEED_COUNTS,
// TIDINGS_REFRESH_WRITE_ENTRIES_PER_FEED, and TIDINGS_REFRESH_WRITE_REPORT.

function parseFeedCounts(value) {
  const counts = String(value).split(',').map((part) => Number(part.trim()));
  if (!counts.length || counts.some((count) => !Number.isInteger(count) || count <= 0 || count > 10_000)) {
    throw new Error('TIDINGS_REFRESH_WRITE_FEED_COUNTS must be a comma-separated list of integers from 1 to 10000');
  }
  return [...new Set(counts)];
}

function integerEnv(name, fallback, minimum, maximum) {
  if (process.env[name] === undefined) return fallback;
  const parsed = Number(process.env[name]);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function percentile(values, ratio) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function rounded(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : null;
}

function distribution(values, ratios) {
  const result = { samples: values.length };
  for (const ratio of ratios) result[`p${Math.round(ratio * 100)}Ms`] = rounded(percentile(values, ratio));
  result.maxMs = rounded(values.length ? Math.max(...values) : null);
  return result;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createTimerDriftMonitor(intervalMs) {
  let active = true;
  let previous = performance.now();
  let samples = [];
  let timer = null;
  const tick = () => {
    const now = performance.now();
    samples.push(Math.max(0, now - previous - intervalMs));
    previous = now;
    if (active) timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, intervalMs);
  return {
    reset() {
      samples = [];
      previous = performance.now();
    },
    stop() {
      active = false;
      clearTimeout(timer);
      return samples;
    }
  };
}

function createRichEntries(feedId, feedIndex, count) {
  const sourceTitle = `Deterministic feed ${feedIndex + 1}`;
  const baseTime = Date.UTC(2026, 7, 24, 8);
  return Array.from({ length: count }, (_, entryIndex) => {
    const sequence = feedIndex * count + entryIndex;
    const lead = `Deterministic rich-text entry ${sequence} exercises the same JSON serialization and SQLite payload path as a refresh.`;
    const detail = `Paragraph ${sequence} contains stable prose, inline emphasis, a link, and enough content to represent a parsed article without network or parser noise. `.repeat(3);
    return {
      id: `refresh-write-${feedIndex}-${entryIndex}`,
      feedId,
      title: `Refresh write article ${sequence}`,
      sourceTitle,
      link: `https://example.com/feed-${feedIndex}/article-${entryIndex}`,
      type: 'articles',
      publishedAt: new Date(baseTime - sequence * 60_000).toISOString(),
      updatedAt: new Date(baseTime - sequence * 60_000 + 5_000).toISOString(),
      summary: `${lead} ${detail}`,
      text: `${lead}\n\n${detail}\n\n${detail}`,
      contentHtml: `<article><h2>${lead}</h2><p>${detail}</p><blockquote>${lead}</blockquote><ul><li>${detail}</li><li>${lead}</li></ul></article>`,
      body: [
        { t: 'p', lead: true, zh: lead, html: `<p><strong>${lead}</strong></p>` },
        { t: 'h2', zh: `Section ${entryIndex + 1}` },
        { t: 'p', zh: detail, html: `<p>${detail}<a href=\"https://example.com/reference-${sequence}\">Reference</a></p>` },
        { t: 'quote', zh: lead, html: `<blockquote>${lead}</blockquote>` },
        { t: 'list', zh: `${lead}\n${detail}`, html: `<ul><li>${lead}</li><li>${detail}</li></ul>` }
      ],
      imageUrl: `https://example.com/assets/${sequence % 12}.jpg`,
      read: false,
      starred: false,
      fullTextStatus: 'full',
      fullTextVersion: 1,
      fullTextFetchedAt: new Date(baseTime).toISOString()
    };
  });
}

async function prepareScenario(feedCount, resources = {}) {
  resources.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-refresh-write-${feedCount}-`));
  resources.store = new JsonStore(resources.dataDir, { deferEntryStateDb: true, cacheEnforcementDelayMs: 60_000 });
  resources.store.loadMetadata();
  resources.worker = new EntryQueryWorker(resources.dataDir);
  const loaded = await resources.worker.loadEntries(resources.store.pendingLegacyEntries);
  resources.store.attachEntryPersistence(new EntryPersistenceAdapter(resources.worker));
  await resources.store.installLoadedEntries(loaded.entries, loaded);
  const feeds = [];
  resources.store.beginSaveBatch();
  try {
    for (let index = 0; index < feedCount; index += 1) {
      feeds.push(resources.store.upsertFeed({
        category: `Performance ${index % 10}`,
        title: `Deterministic feed ${index + 1}`,
        xmlUrl: `https://example.com/refresh-write-${feedCount}-${index}.xml`,
        type: 'articles'
      }));
    }
  } finally {
    resources.store.endSaveBatch();
  }
  const payloads = feeds.map((feed, feedIndex) => ({
    feedId: feed.id,
    entries: createRichEntries(feed.id, feedIndex, ENTRIES_PER_FEED),
    existingById: new Map()
  }));
  return { ...resources, payloads };
}

async function cleanupWriteResources(resources = {}) {
  const errors = [];
  for (const [phase, operation] of [
    ['cache-timer', () => clearTimeout(resources.store?.cacheEnforcementTimer)],
    ['worker', () => resources.worker?.close?.()],
    ['temp-data', () => {
      if (resources.dataDir) fs.rmSync(resources.dataDir, { recursive: true, force: true });
    }]
  ]) {
    try {
      await operation();
    } catch (error) {
      errors.push({ phase, error });
    }
  }
  return errors;
}

async function warmUpWritePath(store, worker, scenarioFeedCount) {
  const warmupFeeds = [];
  store.beginSaveBatch();
  try {
    for (let index = 0; index < WARMUP_FEED_COUNT; index += 1) {
      const feed = store.upsertFeed({
        category: 'Performance 0',
        title: `Refresh write warmup ${index + 1}`,
        xmlUrl: `https://example.com/refresh-write-warmup-${scenarioFeedCount}-${index}.xml`,
        type: 'articles'
      });
      warmupFeeds.push(feed);
      store.upsertEntries(
        feed.id,
        createRichEntries(feed.id, scenarioFeedCount + index, WARMUP_ENTRIES_PER_FEED),
        { existingById: new Map() }
      );
      await yieldToEventLoop();
    }
    for (const feed of warmupFeeds) store.removeFeed(feed.id);
  } finally {
    store.endSaveBatch();
  }
  await store.flushEntryPersistence();

  const remainingRows = await worker.queryEntries({ view: 'all', limit: 1 });
  if (remainingRows.total !== 0 || store.data.entries.length !== 0 || store.data.feeds.length !== scenarioFeedCount) {
    throw new Error(`refresh write warmup cleanup failed for ${scenarioFeedCount} feeds`);
  }
}

async function measureScenario(feedCount, mode) {
  const resources = {};
  const perFeedUpsertMs = [];
  const jsonSaveMs = [];
  const failures = [];
  const expectedEntries = feedCount * ENTRIES_PER_FEED;
  let interleavedQuery = null;
  let eventLoopHistogram = null;
  let timerDrift = null;
  let totalMs = null;
  let interleavedSubmittedEntries = 0;
  let primaryError = null;
  try {
    const { store, worker, payloads } = await prepareScenario(feedCount, resources);
    await warmUpWritePath(store, worker, feedCount);
    await worker.resetDiagnostics();
    const originalWriteNow = store.writeNow.bind(store);
    store.writeNow = (...args) => {
      const started = performance.now();
      try {
        return originalWriteNow(...args);
      } finally {
        jsonSaveMs.push(performance.now() - started);
      }
    };
    eventLoopHistogram = monitorEventLoopDelay({ resolution: TIMER_INTERVAL_MS });
    timerDrift = createTimerDriftMonitor(TIMER_INTERVAL_MS);
    eventLoopHistogram.enable();
    await delay(10);
    eventLoopHistogram.reset();
    timerDrift.reset();

    const totalStarted = performance.now();
    store.beginSaveBatch();
    try {
      for (let offset = 0; offset < payloads.length; offset += mode === 'paced' ? 1 : BURST_BATCH_SIZE) {
        const burst = payloads.slice(offset, offset + (mode === 'paced' ? 1 : BURST_BATCH_SIZE));
        for (const payload of burst) {
          const started = performance.now();
          store.upsertEntries(payload.feedId, payload.entries, { existingById: payload.existingById });
          perFeedUpsertMs.push(performance.now() - started);
        }
        if (!interleavedQuery && offset + burst.length >= Math.ceil(payloads.length / 2)) {
          interleavedSubmittedEntries = (offset + burst.length) * ENTRIES_PER_FEED;
          interleavedQuery = await worker.queryEntries({ view: 'all', limit: 1, consumerKey: 'refresh-write-interleave' });
        }
        if (mode === 'paced' || offset + burst.length < payloads.length) {
          await yieldToEventLoop();
        }
      }
    } finally {
      store.endSaveBatch();
    }
    await store.flushEntryPersistence();
    const queried = await worker.queryEntries({ view: 'all', limit: 1 });
    totalMs = performance.now() - totalStarted;
    await delay(5);

    const timerDriftSamples = timerDrift.stop();
    eventLoopHistogram.disable();
    const monitorMaxMs = Number(eventLoopHistogram.max) / 1e6;
    const timerDriftMaxMs = timerDriftSamples.length ? Math.max(...timerDriftSamples) : 0;
    const eventLoopMaxMs = Math.max(monitorMaxMs, timerDriftMaxMs);
    const data = store.getData();
    const diskData = JSON.parse(fs.readFileSync(store.file, 'utf8'));
    const storage = worker.readDiagnostics();
    const verification = {
      expectedEntries,
      memoryEntries: data.entries.length,
      memoryFeeds: data.feeds.length,
      queriedEntries: queried.total,
      interleavedQueriedEntries: interleavedQuery?.total || 0,
      interleavedQueryItems: interleavedQuery?.items.length || 0,
      queriedItems: queried.items.length,
      queriedFirstId: queried.items[0]?.id || '',
      queriedFirstBodyBlocks: queried.items[0]?.body?.length || 0,
      jsonFeeds: Array.isArray(diskData.feeds) ? diskData.feeds.length : -1,
      jsonEntries: Array.isArray(diskData.entries) ? diskData.entries.length : -1,
      jsonSaves: jsonSaveMs.length,
      workerEnabled: store.deferEntryStateDb === true,
      adapterAttached: !!store.entryPersistence,
      mainDatabaseClosed: store.entryStateDb === null,
      ...storage
    };
    verification.applyEntryCommandCalls = storage.calls.applyEntryCommands;
    verification.flushCalls = storage.calls.flush;
    verification.queryCalls = storage.calls.queryEntries;

    const perFeed = distribution(perFeedUpsertMs, [0.5, 0.95, 0.99]);
    if (Math.max(...perFeedUpsertMs) > MAX_FEED_UPSERT_MS) {
      failures.push(`per-feed upsert max ${perFeed.maxMs}ms exceeds ${MAX_FEED_UPSERT_MS}ms`);
    }
    if (eventLoopMaxMs > MAX_EVENT_LOOP_DELAY_MS) {
      failures.push(`event-loop max ${rounded(eventLoopMaxMs)}ms exceeds ${MAX_EVENT_LOOP_DELAY_MS}ms`);
    }
    if (!Number.isInteger(verification.threadId) || verification.threadId <= 0) {
      failures.push(`entry storage worker thread id is invalid: ${verification.threadId}`);
    }
    if (verification.interleavedQueriedEntries < 0
        || verification.interleavedQueriedEntries > interleavedSubmittedEntries
        || verification.interleavedQueriedEntries % ENTRIES_PER_FEED !== 0) {
      failures.push(
        `interleaved query expected a committed feed boundary from 0 to ${interleavedSubmittedEntries}, `
          + `received ${verification.interleavedQueriedEntries}`
      );
    }
    const expectedVerification = {
      memoryEntries: expectedEntries,
      memoryFeeds: feedCount,
      queriedEntries: expectedEntries,
      interleavedQueryItems: verification.interleavedQueriedEntries > 0 ? 1 : 0,
      queriedItems: 1,
      queriedFirstId: 'refresh-write-0-0',
      queriedFirstBodyBlocks: 0,
      jsonFeeds: feedCount,
      jsonEntries: 0,
      jsonSaves: 1,
      workerEnabled: true,
      adapterAttached: true,
      mainDatabaseClosed: true,
      workerStartCount: 0,
      callCount: feedCount + 3,
      completedCallCount: feedCount + 3,
      successfulCallCount: feedCount + 3,
      failedCallCount: 0,
      attemptCount: feedCount + 3,
      upsertCallCount: feedCount,
      upsertEntryCount: expectedEntries,
      applyEntryCommandCalls: feedCount,
      flushCalls: 1,
      queryCalls: 2
    };
    for (const [key, expected] of Object.entries(expectedVerification)) {
      if (verification[key] !== expected) failures.push(`${key} expected ${expected}, received ${verification[key]}`);
    }

    return {
      feedCount,
      mode,
      entriesPerFeed: ENTRIES_PER_FEED,
      metrics: {
        perFeedUpsertMs: perFeed,
        finalJsonSaveMs: rounded(jsonSaveMs[0]),
        eventLoop: {
          timerSamples: timerDriftSamples.length,
          timerDriftMaxMs: rounded(timerDriftMaxMs),
          monitorMaxMs: rounded(monitorMaxMs),
          maxMs: rounded(eventLoopMaxMs)
        },
        totalMs: rounded(totalMs)
      },
      verification,
      failures,
      passed: failures.length === 0
    };
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    timerDrift?.stop();
    eventLoopHistogram?.disable();
    const cleanupErrors = await cleanupWriteResources(resources);
    if (cleanupErrors.length) {
      const errors = cleanupErrors.map(({ phase, error }) => (
        Object.assign(error instanceof Error ? error : new Error(String(error)), { cleanupPhase: phase })
      ));
      if (primaryError) primaryError.cleanupErrors = errors;
      else throw new AggregateError(errors, 'refresh write cleanup failed');
    }
  }
}

async function main() {
  const scenarios = [];
  for (const feedCount of FEED_COUNTS) {
    for (const mode of SCENARIO_MODES) scenarios.push(await measureScenario(feedCount, mode));
  }
  const failures = scenarios.flatMap((scenario) => scenario.failures.map((failure) => `${scenario.feedCount} feeds (${scenario.mode}): ${failure}`));
  const report = {
    generatedAt: new Date().toISOString(),
    reportPath: REPORT_PATH,
    configuration: {
      feedCounts: FEED_COUNTS,
      modes: SCENARIO_MODES,
      burstBatchSize: BURST_BATCH_SIZE,
      entriesPerFeed: ENTRIES_PER_FEED,
      maxFeedUpsertMs: MAX_FEED_UPSERT_MS,
      maxEventLoopDelayMs: MAX_EVENT_LOOP_DELAY_MS,
      node: process.version,
      warmup: {
        feedCount: WARMUP_FEED_COUNT,
        entriesPerFeed: WARMUP_ENTRIES_PER_FEED,
        perScenario: true,
        includedInMetrics: false
      }
    },
    scenarios,
    failures,
    passed: failures.length === 0
  };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (REPORT_PATH) {
    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, serialized);
  }
  process.stdout.write(serialized);
  if (failures.length) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { cleanupWriteResources };
