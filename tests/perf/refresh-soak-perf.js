'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { TidingsService } = require('../../src/main/app-service');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');

const MIN_WARMUP_ITERATIONS = 5;
const MAX_WARMUP_ITERATIONS = 50;
const MEASURED_ITERATIONS = 5;
const MAX_TOTAL_ITERATIONS = MAX_WARMUP_ITERATIONS + MEASURED_ITERATIONS;
const PLATEAU_WINDOW = 4;
const PLATEAU_MAX_POSITIVE_JUMP_BYTES = 1 * 1024 * 1024;
const PLATEAU_MAX_ENDPOINT_GROWTH_BYTES = 1 * 1024 * 1024;
const PLATEAU_MAX_SLOPE_BYTES = 0.25 * 1024 * 1024;
const MAX_CANDIDATE_RSS_POSITIVE_JUMP_BYTES = 1 * 1024 * 1024;
const MAX_MEASURED_RSS_ENDPOINT_GROWTH_BYTES = 4 * 1024 * 1024;
const MAX_MEASURED_RSS_SLOPE_BYTES = 0.5 * 1024 * 1024;
const MAX_MEASURED_RSS_PEAK_GROWTH_BYTES = 6 * 1024 * 1024;
const MAX_MEASURED_RSS_POSITIVE_JUMP_BYTES = 4 * 1024 * 1024;
const FEED_COUNT = integerEnv('TIDINGS_REFRESH_SOAK_FEEDS', 300, 300, 10_000);
const ENTRIES_PER_FEED = integerEnv('TIDINGS_REFRESH_SOAK_ENTRIES_PER_FEED', 4, 1, 100);
const CONCURRENCY = integerEnv('TIDINGS_REFRESH_SOAK_CONCURRENCY', 24, 1, 24);
const MAX_HEAP_GROWTH_BYTES = integerEnv('TIDINGS_REFRESH_SOAK_MAX_HEAP_GROWTH_MB', 32, 1, 2_048) * 1024 * 1024;
const MAX_RSS_GROWTH_BYTES = 96 * 1024 * 1024;
const MONOTONIC_NOISE_BYTES = integerEnv('TIDINGS_REFRESH_SOAK_MONOTONIC_NOISE_MB', 1, 0, 128) * 1024 * 1024;
const REPORT_PATH_INPUT = String(process.env.TIDINGS_REFRESH_SOAK_REPORT || '').trim();
const REPORT_PATH = REPORT_PATH_INPUT ? path.resolve(REPORT_PATH_INPUT) : null;

// This gate replaces TidingsService's parser so it exercises the complete
// refresh merge/persistence path without depending on the public network or a
// user's OPML. The parser pool is intentionally outside this gate; its bounded
// queue and shutdown behavior have dedicated unit coverage.

function integerEnv(name, fallback, minimum, maximum) {
  if (process.env[name] === undefined) return fallback;
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function roundedMiB(bytes) {
  return Number((Number(bytes || 0) / 1024 / 1024).toFixed(2));
}

function forceGc() {
  if (typeof global.gc !== 'function') {
    throw new Error('refresh soak requires node --expose-gc');
  }
  // A single full GC can leave sweeping work for a later turn, which shifts
  // native allocator growth into the next refresh sample. Two consecutive
  // collections make each sample comparable without hiding a refresh round.
  global.gc();
  global.gc();
}

function sampleMemory() {
  forceGc();
  const sample = process.memoryUsage();
  return {
    rssBytes: sample.rss,
    heapUsedBytes: sample.heapUsed,
    externalBytes: sample.external,
    arrayBuffersBytes: sample.arrayBuffers
  };
}

function significantMonotonicGrowth(samples, field, noiseBytes) {
  if (samples.length < 3) return false;
  const values = samples.map((sample) => Number(sample[field]));
  if (values.some((value) => !Number.isFinite(value))) return false;
  const intervals = values.length - 1;
  const cumulativeGrowth = values.at(-1) - values[0];
  if (cumulativeGrowth <= noiseBytes * 2) return false;
  const midpoint = intervals / 2;
  const denominator = values.reduce((total, _value, index) => total + ((index - midpoint) ** 2), 0);
  const mean = values.reduce((total, value) => total + value, 0) / values.length;
  const slope = values.reduce((total, value, index) => total + ((index - midpoint) * (value - mean)), 0) / denominator;
  return slope > noiseBytes / 2;
}

function growthExceedsLimit(samples, field, limitBytes) {
  if (samples.length < 2) return false;
  const baseline = samples[0][field];
  const final = samples.at(-1)[field];
  return final - baseline > limitBytes;
}

function growthFailures(samples, field, limitBytes, noiseBytes) {
  const failures = [];
  if (significantMonotonicGrowth(samples, field, noiseBytes)) {
    failures.push(`${field} showed sustained cumulative growth above the noise budget`);
  }
  if (growthExceedsLimit(samples, field, limitBytes)) {
    failures.push(`${field} growth exceeded the ${roundedMiB(limitBytes)} MiB budget`);
  }
  return failures;
}

function finiteValues(samples, field) {
  const values = samples.map((sample) => Number(sample?.[field]));
  return values.every(Number.isFinite) ? values : null;
}

function detectRssPlateau(samples, {
  windowSize = PLATEAU_WINDOW,
  maxPositiveJumpBytes = PLATEAU_MAX_POSITIVE_JUMP_BYTES,
  maxEndpointGrowthBytes = PLATEAU_MAX_ENDPOINT_GROWTH_BYTES,
  maxSlopeBytes = PLATEAU_MAX_SLOPE_BYTES
} = {}) {
  const values = finiteValues(samples, 'rssBytes');
  if (!values || values.length < windowSize) return { stable: false, sampleCount: values?.length || 0 };
  const window = values.slice(-windowSize);
  const positiveJumps = window.slice(1).map((value, index) => Math.max(0, value - window[index]));
  const endpointGrowthBytes = window.at(-1) - window[0];
  const slopeBytesPerIteration = theilSenSlope(
    window.map((rssBytes) => ({ rssBytes })),
    'rssBytes'
  );
  const rangeBytes = Math.max(...window) - Math.min(...window);
  const maxPositiveJump = Math.max(...positiveJumps);
  return {
    stable: maxPositiveJump <= maxPositiveJumpBytes
      && endpointGrowthBytes <= maxEndpointGrowthBytes
      && slopeBytesPerIteration <= maxSlopeBytes,
    sampleCount: window.length,
    positiveJumpsBytes: positiveJumps,
    maxPositiveJumpBytes: maxPositiveJump,
    endpointGrowthBytes,
    theilSenSlopeBytesPerIteration: slopeBytesPerIteration,
    rangeBytes
  };
}

function theilSenSlope(samples, field) {
  const values = finiteValues(samples, field);
  if (!values || values.length < 2) return Number.NaN;
  const slopes = [];
  for (let left = 0; left < values.length - 1; left += 1) {
    for (let right = left + 1; right < values.length; right += 1) {
      slopes.push((values[right] - values[left]) / (right - left));
    }
  }
  slopes.sort((left, right) => left - right);
  const middle = Math.floor(slopes.length / 2);
  return slopes.length % 2 ? slopes[middle] : (slopes[middle - 1] + slopes[middle]) / 2;
}

function measuredRssMetrics(samples) {
  const values = finiteValues(samples, 'rssBytes');
  if (!values || values.length < 2) return null;
  const positiveJumps = values.slice(1).map((value, index) => Math.max(0, value - values[index]));
  return {
    endpointGrowthBytes: values.at(-1) - values[0],
    theilSenSlopeBytesPerIteration: theilSenSlope(samples, 'rssBytes'),
    peakGrowthBytes: Math.max(...values) - values[0],
    maxPositiveJumpBytes: Math.max(...positiveJumps)
  };
}

function measuredRssFailures(samples) {
  if (samples.length !== MEASURED_ITERATIONS) {
    return [`measured RSS window expected ${MEASURED_ITERATIONS} samples, received ${samples.length}`];
  }
  const metrics = measuredRssMetrics(samples);
  if (!metrics) return ['measured RSS window contains invalid samples'];
  const failures = [];
  if (metrics.endpointGrowthBytes > MAX_MEASURED_RSS_ENDPOINT_GROWTH_BYTES) {
    failures.push('measured RSS endpoint growth exceeded 4 MiB');
  }
  if (metrics.theilSenSlopeBytesPerIteration > MAX_MEASURED_RSS_SLOPE_BYTES) {
    failures.push('measured RSS Theil-Sen slope exceeded 0.5 MiB per iteration');
  }
  if (metrics.peakGrowthBytes > MAX_MEASURED_RSS_PEAK_GROWTH_BYTES) {
    failures.push('measured RSS peak growth exceeded 6 MiB');
  }
  if (metrics.maxPositiveJumpBytes > MAX_MEASURED_RSS_POSITIVE_JUMP_BYTES) {
    failures.push('measured RSS contained a positive jump above 4 MiB');
  }
  return failures;
}

function candidateRssFailures(warmupSamples, candidateSamples) {
  if (!warmupSamples.length || !candidateSamples.length) return [];
  const previous = candidateSamples.length > 1
    ? candidateSamples.at(-2).rssBytes
    : warmupSamples.at(-1).rssBytes;
  const current = candidateSamples.at(-1).rssBytes;
  if (current - previous > MAX_CANDIDATE_RSS_POSITIVE_JUMP_BYTES) {
    return ['candidate RSS positive jump exceeded 1 MiB'];
  }
  return candidateSamples.length === MEASURED_ITERATIONS
    ? measuredRssFailures(candidateSamples)
    : [];
}

function rssPeakGrowth(samples) {
  const values = finiteValues(samples, 'rssBytes');
  if (!values?.length) return null;
  const peakBytes = Math.max(...values);
  return {
    baselineBytes: values[0],
    peakBytes,
    peakGrowthBytes: peakBytes - values[0]
  };
}

function rssPeakFailures(samples) {
  const growth = rssPeakGrowth(samples);
  if (!growth) return ['RSS peak window contains invalid samples'];
  return growth.peakGrowthBytes > MAX_RSS_GROWTH_BYTES
    ? [`rssBytes peak growth exceeded the ${roundedMiB(MAX_RSS_GROWTH_BYTES)} MiB hard budget`]
    : [];
}

async function runAdaptiveSoak(runIterationImpl) {
  const warmupIterations = [];
  const iterations = [];
  const rejectedPlateaus = [];
  let plateau = null;
  let iteration = 0;

  while (iteration < MAX_WARMUP_ITERATIONS) {
    iteration += 1;
    const result = await runIterationImpl(iteration, iteration === 1);
    warmupIterations.push(result);
    if (iteration >= MIN_WARMUP_ITERATIONS) {
      const candidate = detectRssPlateau(warmupIterations.map((item) => item.memory));
      if (candidate.stable) {
        plateau = { detectedAtIteration: iteration, ...candidate };
        const candidateIterations = [];
        let candidateFailures = [];
        for (let measuredIteration = 1; measuredIteration <= MEASURED_ITERATIONS; measuredIteration += 1) {
          iteration += 1;
          const measured = await runIterationImpl(iteration, false);
          candidateIterations.push({ ...measured, measuredIteration });
          candidateFailures = candidateRssFailures(
            warmupIterations.map((item) => item.memory),
            candidateIterations.map((item) => item.memory)
          );
          if (candidateFailures.length) break;
        }
        if (!candidateFailures.length && candidateIterations.length === MEASURED_ITERATIONS) {
          iterations.push(...candidateIterations);
          break;
        }
        rejectedPlateaus.push({
          detectedAtIteration: plateau.detectedAtIteration,
          invalidatedAtIteration: iteration,
          failures: candidateFailures
        });
        warmupIterations.push(...candidateIterations.map(({ measuredIteration: _measuredIteration, ...item }) => item));
        plateau = null;
        if (iteration >= MAX_WARMUP_ITERATIONS) break;
      }
    }
  }

  const failures = warmupIterations.flatMap((item) => (item.failures || [])
    .map((failure) => `warmup iteration ${item.iteration}: ${failure}`));
  failures.push(...iterations.flatMap((item) => (item.failures || [])
    .map((failure) => `measured iteration ${item.measuredIteration}: ${failure}`)));
  if (!plateau || iterations.length !== MEASURED_ITERATIONS) {
    failures.push(`RSS allocator plateau was not followed by ${MEASURED_ITERATIONS} stable measured iterations within ${MAX_TOTAL_ITERATIONS} total iterations`);
  }

  return { warmupIterations, iterations, plateau, rejectedPlateaus, failures };
}

function createEntry(feed, feedIndex, entryIndex, iteration) {
  const sequence = feedIndex * ENTRIES_PER_FEED + entryIndex;
  const publishedAt = new Date(Date.UTC(2026, 7, 24, 8) - sequence * 60_000).toISOString();
  const stable = `Deterministic soak article ${sequence}`;
  return {
    id: `refresh-soak-${feedIndex}-${entryIndex}`,
    title: stable,
    sourceTitle: feed.title,
    link: `https://fixture.invalid/feed-${feedIndex}/entry-${entryIndex}`,
    type: 'articles',
    publishedAt,
    updatedAt: publishedAt,
    summary: `${stable}; refresh iteration ${iteration}.`,
    text: `${stable}; refresh iteration ${iteration}.`,
    contentHtml: `<p>${stable}; refresh iteration ${iteration}.</p>`,
    body: [{ t: 'p', zh: `${stable}; refresh iteration ${iteration}.` }],
    imageUrl: `https://fixture.invalid/images/${sequence % 24}.png`,
    fullTextStatus: 'feed'
  };
}

function createParsedFeed(feed, iteration) {
  const feedIndex = Number(feed.xmlUrl.match(/feed-(\d+)\.xml$/)?.[1]);
  if (!Number.isInteger(feedIndex)) throw new Error(`invalid deterministic feed URL: ${feed.xmlUrl}`);
  return {
    title: feed.title,
    feedUrl: feed.xmlUrl,
    htmlUrl: `https://fixture.invalid/feed-${feedIndex}`,
    iconUrl: '',
    iconSourceUrl: '',
    entries: Array.from(
      { length: ENTRIES_PER_FEED },
      (_, entryIndex) => createEntry(feed, feedIndex, entryIndex, iteration)
    )
  };
}

function readResources(service) {
  const worker = service.entryQueryWorker;
  const persistence = service.store.entryPersistence;
  const writerWorkerCount = worker?.worker ? 1 : 0;
  const queryWorkerCount = worker?.queryWorker ? 1 : 0;
  return {
    writerWorkerCount,
    queryWorkerCount,
    totalWorkerCount: writerWorkerCount + queryWorkerCount,
    workerQueueDepth: worker.queue.length,
    workerPendingCount: worker.pending.size,
    activeWorkerJobCount: (worker?.activeJob ? 1 : 0) + (worker?.activeQueryJob ? 1 : 0),
    workerRestartCount: (worker?.restartPromise ? 1 : 0) + (worker?.queryRestartPromise ? 1 : 0),
    persistencePendingCount: persistence.pending.size,
    persistenceFlushCount: persistence.flushPromise ? 1 : 0,
    refreshOperationCount: service.refreshOperations.size,
    feedRefreshTaskCount: service.feedRefreshTasks.size,
    refreshBatchTaskCount: service.refreshBatchTasks.size,
    imageCacheEntryCount: service.imageResultCache.size,
    imageCacheBytes: service.imageResultCacheBytes,
    imageTaskCount: service.imageResultTasks.size,
    imageRequestCount: service.imageRequestControllers.size,
    protocolImageMetrics: { available: false, reason: 'media protocol does not expose cache or queue diagnostics' }
  };
}

function appendResourceFailures(failures, resources) {
  for (const [key, value] of Object.entries(resources)) {
    if (['writerWorkerCount', 'queryWorkerCount', 'totalWorkerCount', 'protocolImageMetrics'].includes(key)) continue;
    if (value !== 0) failures.push(`${key} expected 0, received ${value}`);
  }
  if (resources.writerWorkerCount !== 1) failures.push(`writerWorkerCount expected 1, received ${resources.writerWorkerCount}`);
  if (resources.queryWorkerCount !== 1) failures.push(`queryWorkerCount expected 1, received ${resources.queryWorkerCount}`);
  if (resources.totalWorkerCount !== 2) failures.push(`totalWorkerCount expected 2, received ${resources.totalWorkerCount}`);
}

async function prepareFixture(resources = {}) {
  resources.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-refresh-soak-'));
  resources.worker = new EntryQueryWorker(resources.dataDir);
  resources.service = new TidingsService(resources.dataDir, {
    useEntryStorageWorker: true,
    entryQueryWorker: resources.worker
  });
  await resources.service.init();
  clearTimeout(resources.service.store.cacheEnforcementTimer);
  resources.service.store.cacheEnforcementTimer = null;
  resources.service.store.cacheEnforcementDelayMs = 60 * 60_000;
  resources.service.store.beginSaveBatch();
  try {
    for (let feedIndex = 0; feedIndex < FEED_COUNT; feedIndex += 1) {
      resources.service.store.upsertFeed({
        category: `Soak ${feedIndex % 10}`,
        title: `Deterministic soak feed ${feedIndex + 1}`,
        xmlUrl: `https://fixture.invalid/feed-${feedIndex}.xml`,
        type: 'articles'
      });
    }
  } finally {
    resources.service.store.endSaveBatch();
  }
  await resources.service.store.flushEntryPersistence();
  return resources;
}

async function cleanupSoakResources(resources = {}) {
  const errors = [];
  const settle = async (phase, operation) => {
    try {
      await operation();
    } catch (error) {
      errors.push({ phase, error });
    }
  };
  const { dataDir, service, worker } = resources;
  await settle('cache-timer', () => {
    clearTimeout(service?.store?.cacheEnforcementTimer);
    if (service?.store) service.store.cacheEnforcementTimer = null;
  });
  await settle('shutdown', () => service?.beginShutdown?.());
  await settle('producers', () => service?.waitForStorageProducers?.());
  await settle('persistence', () => service?.store?.flushEntryPersistence?.());
  await settle('worker', () => worker?.close?.());
  let terminalResources = null;
  await settle('diagnostics', () => {
    if (service) terminalResources = readResources(service);
  });
  await settle('temp-data', () => {
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    cleanup: {
      workerClosed: !worker || worker.closed === true,
      ...(terminalResources || {}),
      tempRemoved: !dataDir || !fs.existsSync(dataDir)
    },
    errors
  };
}

async function runIteration(service, worker, iteration, expectInsertions = false) {
  await worker.resetDiagnostics();
  let flushCalls = 0;
  const originalFlush = service.store.flushEntryPersistence.bind(service.store);
  const originalParseFeed = service.parseFeed;
  service.store.flushEntryPersistence = async (...args) => {
    flushCalls += 1;
    return originalFlush(...args);
  };
  let results;
  const started = performance.now();
  try {
    service.parseFeed = async (url) => {
      const feed = service.data.feeds.find((item) => item.xmlUrl === url);
      if (!feed) throw new Error(`missing deterministic feed for ${url}`);
      return createParsedFeed(feed, iteration);
    };
    results = await service.refreshAll({
      source: 'manual',
      fetchIcon: false,
      concurrency: CONCURRENCY,
      perHostConcurrency: CONCURRENCY
    });
  } finally {
    service.parseFeed = originalParseFeed;
    service.store.flushEntryPersistence = originalFlush;
  }
  clearTimeout(service.store.cacheEnforcementTimer);
  service.store.cacheEnforcementTimer = null;

  const expectedEntries = FEED_COUNT * ENTRIES_PER_FEED;
  const queried = await worker.queryEntries({ view: 'all', limit: 1, consumerKey: `refresh-soak-${iteration}` });
  const storage = worker.readDiagnostics();
  const persistence = service.store.entryPersistence;
  const resources = readResources(service);
  const failures = [];
  const expected = {
    resultCount: FEED_COUNT,
    successfulResults: FEED_COUNT,
    distinctResultFeeds: FEED_COUNT,
    refreshedEntries: expectedEntries,
    insertedEntries: expectInsertions ? expectedEntries : 0,
    memoryFeeds: FEED_COUNT,
    memoryEntries: expectedEntries,
    sqliteRows: expectedEntries,
    applyEntryCommandCalls: 1,
    upsertEntryCount: expectedEntries,
    flushCalls: 1,
    workerFlushCalls: 1,
    workerCallCount: 3,
    completedWorkerCallCount: 3,
    workerQueryCalls: 1,
    workerStartCount: expectInsertions ? 1 : 0,
    failedWorkerCalls: 0
  };
  const actual = {
    resultCount: results.length,
    successfulResults: results.filter((result) => result.ok).length,
    distinctResultFeeds: new Set(results.map((result) => result.sourceFeedId)).size,
    refreshedEntries: results.reduce((total, result) => total + Number(result.count || 0), 0),
    insertedEntries: results.reduce((total, result) => total + Number(result.inserted || 0), 0),
    memoryFeeds: service.data.feeds.length,
    memoryEntries: service.data.entries.length,
    sqliteRows: queried.total,
    applyEntryCommandCalls: storage.calls.applyEntryCommands,
    upsertEntryCount: storage.upsertEntryCount,
    flushCalls,
    workerFlushCalls: storage.calls.flush,
    workerCallCount: storage.callCount,
    completedWorkerCallCount: storage.completedCallCount,
    workerQueryCalls: storage.calls.queryEntries,
    workerStartCount: storage.workerStartCount,
    failedWorkerCalls: storage.failedCallCount
  };
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] !== value) failures.push(`${key} expected ${value}, received ${actual[key]}`);
  }
  if (!Number.isInteger(storage.threadId) || storage.threadId <= 0) {
    failures.push(`storage worker thread id is invalid: ${storage.threadId}`);
  }
  appendResourceFailures(failures, resources);

  return {
    iteration,
    durationMs: Number((performance.now() - started).toFixed(2)),
    expected,
    actual,
    storage,
    resources,
    memory: sampleMemory(),
    failures,
    passed: failures.length === 0
  };
}

async function main() {
  const resources = {};
  let dataDir = null;
  let service = null;
  let worker = null;
  let warmupIterations = [];
  let plateau = null;
  let rejectedPlateaus = [];
  const iterations = [];
  const failures = [];
  let cleanup = { workerClosed: false, tempRemoved: false };
  let primaryError = null;
  try {
    ({ dataDir, service, worker } = await prepareFixture(resources));
    const soak = await runAdaptiveSoak((iteration, expectInsertions) => (
      runIteration(service, worker, iteration, expectInsertions)
    ));
    warmupIterations = soak.warmupIterations;
    plateau = soak.plateau;
    rejectedPlateaus = soak.rejectedPlateaus;
    iterations.push(...soak.iterations);
    failures.push(...soak.failures);

    const allMemorySamples = [...warmupIterations, ...iterations].map((iteration) => iteration.memory);
    failures.push(...rssPeakFailures(allMemorySamples));
    if (plateau) {
      const memorySamples = iterations.map((iteration) => iteration.memory);
      failures.push(...measuredRssFailures(memorySamples));
      failures.push(...growthFailures(memorySamples, 'heapUsedBytes', MAX_HEAP_GROWTH_BYTES, MONOTONIC_NOISE_BYTES));
    }
  } catch (error) {
    primaryError = error;
  } finally {
    const cleanupResult = await cleanupSoakResources(resources);
    cleanup = cleanupResult.cleanup;
    if (cleanupResult.errors.length) {
      const cleanupMessage = cleanupResult.errors
        .map(({ phase, error }) => `${phase}: ${error?.message || error}`)
        .join('; ');
      if (primaryError) primaryError.cleanupErrors = cleanupResult.errors;
      else failures.push(`cleanup failed: ${cleanupMessage}`);
    }
  }
  if (primaryError) throw primaryError;
  const cleanupHasWork = Object.entries(cleanup).some(([key, value]) => (
    !['workerClosed', 'tempRemoved', 'protocolImageMetrics'].includes(key) && value !== 0
  ));
  if (!cleanup.workerClosed || cleanupHasWork) {
    failures.push('storage worker did not close with all work drained');
  }
  if (!cleanup.tempRemoved) failures.push('temporary data directory was not removed');

  const warmupMemorySamples = warmupIterations.map((iteration) => iteration.memory);
  const memorySamples = iterations.map((iteration) => iteration.memory);
  const allMemorySamples = [...warmupMemorySamples, ...memorySamples];
  const peakGrowth = rssPeakGrowth(allMemorySamples);
  const measuredMetrics = measuredRssMetrics(memorySamples);
  const report = {
    generatedAt: new Date().toISOString(),
    reportPath: REPORT_PATH,
    configuration: {
      adaptiveWarmup: true,
      minWarmupIterations: MIN_WARMUP_ITERATIONS,
      maxWarmupIterations: MAX_WARMUP_ITERATIONS,
      measuredIterations: MEASURED_ITERATIONS,
      maxTotalIterations: MAX_TOTAL_ITERATIONS,
      plateauWindow: PLATEAU_WINDOW,
      plateauMaxPositiveJumpMiB: roundedMiB(PLATEAU_MAX_POSITIVE_JUMP_BYTES),
      plateauMaxEndpointGrowthMiB: roundedMiB(PLATEAU_MAX_ENDPOINT_GROWTH_BYTES),
      plateauMaxTheilSenSlopeMiBPerIteration: roundedMiB(PLATEAU_MAX_SLOPE_BYTES),
      candidateRssMaxPositiveJumpMiB: roundedMiB(MAX_CANDIDATE_RSS_POSITIVE_JUMP_BYTES),
      feedCount: FEED_COUNT,
      entriesPerFeed: ENTRIES_PER_FEED,
      concurrency: CONCURRENCY,
      expectedEntries: FEED_COUNT * ENTRIES_PER_FEED,
      maxHeapGrowthMiB: roundedMiB(MAX_HEAP_GROWTH_BYTES),
      maxRssPeakGrowthMiB: roundedMiB(MAX_RSS_GROWTH_BYTES),
      measuredRssMaxEndpointGrowthMiB: roundedMiB(MAX_MEASURED_RSS_ENDPOINT_GROWTH_BYTES),
      measuredRssMaxTheilSenSlopeMiBPerIteration: roundedMiB(MAX_MEASURED_RSS_SLOPE_BYTES),
      measuredRssMaxPeakGrowthMiB: roundedMiB(MAX_MEASURED_RSS_PEAK_GROWTH_BYTES),
      measuredRssMaxPositiveJumpMiB: roundedMiB(MAX_MEASURED_RSS_POSITIVE_JUMP_BYTES),
      monotonicNoiseMiB: roundedMiB(MONOTONIC_NOISE_BYTES),
      node: process.version,
      fixture: 'in-process parser replacement; no network or OPML'
    },
    memory: {
      warmupSamples: warmupMemorySamples.map((sample) => Object.fromEntries(
        Object.entries(sample).map(([key, value]) => [key.replace(/Bytes$/, 'MiB'), roundedMiB(value)])
      )),
      samples: memorySamples.map((sample) => Object.fromEntries(
        Object.entries(sample).map(([key, value]) => [key.replace(/Bytes$/, 'MiB'), roundedMiB(value)])
      )),
      rssBaselineMiB: roundedMiB(peakGrowth?.baselineBytes),
      rssPeakMiB: roundedMiB(peakGrowth?.peakBytes),
      rssPeakGrowthMiB: roundedMiB(peakGrowth?.peakGrowthBytes),
      heapUsedGrowthMiB: roundedMiB((memorySamples.at(-1)?.heapUsedBytes || 0) - (memorySamples[0]?.heapUsedBytes || 0)),
      rssGrowthMiB: roundedMiB((memorySamples.at(-1)?.rssBytes || 0) - (memorySamples[0]?.rssBytes || 0)),
      rssMeasuredEndpointGrowthMiB: roundedMiB(measuredMetrics?.endpointGrowthBytes),
      rssMeasuredTheilSenSlopeMiBPerIteration: roundedMiB(measuredMetrics?.theilSenSlopeBytesPerIteration),
      rssMeasuredPeakGrowthMiB: roundedMiB(measuredMetrics?.peakGrowthBytes),
      rssMeasuredMaxPositiveJumpMiB: roundedMiB(measuredMetrics?.maxPositiveJumpBytes),
      heapSignificantMonotonicGrowth: significantMonotonicGrowth(memorySamples, 'heapUsedBytes', MONOTONIC_NOISE_BYTES),
      rssSignificantMonotonicGrowth: significantMonotonicGrowth(memorySamples, 'rssBytes', MONOTONIC_NOISE_BYTES)
    },
    warmup: {
      passed: warmupIterations.every((iteration) => iteration.passed) && plateau !== null,
      plateau,
      rejectedPlateaus,
      iterations: warmupIterations
    },
    iterations,
    failedIterationIndexes: iterations.filter((iteration) => !iteration.passed).map((iteration) => iteration.iteration),
    limitations: [
      'protocol image cache and queue diagnostics are not exposed by the product',
      'process.memoryUsage only exposes aggregate process memory; writer and query isolate heaps are not sampled separately'
    ],
    cleanup,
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

module.exports = {
  candidateRssFailures,
  cleanupSoakResources,
  detectRssPlateau,
  growthExceedsLimit,
  growthFailures,
  measuredRssFailures,
  measuredRssMetrics,
  rssPeakFailures,
  rssPeakGrowth,
  runAdaptiveSoak,
  significantMonotonicGrowth,
  theilSenSlope
};
