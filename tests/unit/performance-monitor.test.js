const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createMainPerformanceMonitor } = require('../../src/main/performance-monitor');
const { cleanupWriteResources } = require('../perf/refresh-write-perf');
const {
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
} = require('../perf/refresh-soak-perf');
const {
  classifyEvidenceClass,
  classifyRefreshOverlapRun,
  closeHttpServer,
  defaultSyntheticFeedDelayMs,
  evidencePassed,
  evaluateEvidenceStatus,
  evaluateFocusFailures,
  imageFixtureRequestFailures,
  startImageFixtureServer,
  startEnvironmentSidecar,
  stopEnvironmentSidecar,
  summarizeEnvironmentQualification,
  summarizeFocusAttempts,
  summarizeNetworkHealth,
  summarizeStorageMetadata
} = require('../perf/refresh-overlap-perf');
const { mainEventLoopMeasurementSequenceErrors } = require('../perf/refresh-gate');

const MIB = 1024 * 1024;

function createHistogram(values = {}) {
  const calls = { enable: 0, reset: 0, disable: 0 };
  const histogram = {
    count: values.count || 0,
    min: values.min || 0,
    max: values.max || 0,
    mean: values.mean || 0,
    percentile(percentile) {
      return values.percentiles?.[percentile] || 0;
    },
    enable() { calls.enable += 1; },
    reset() { calls.reset += 1; },
    disable() { calls.disable += 1; }
  };
  return { calls, histogram };
}

function getFixture(url, { abortAfterFirstChunk = false } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, (response) => {
      response.once('error', abortAfterFirstChunk ? resolve : reject);
      if (abortAfterFirstChunk) {
        response.once('data', () => {
          response.destroy();
          resolve();
        });
        return;
      }
      response.resume();
      response.once('end', resolve);
    });
    request.once('error', abortAfterFirstChunk ? resolve : reject);
  });
}

async function waitUntil(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condition was not met before timeout');
}

test('main performance monitor resets and reports event-loop delay in milliseconds', () => {
  const { calls, histogram } = createHistogram({
    count: 4,
    min: 1_250_000,
    max: 52_500_000,
    mean: 12_750_000,
    percentiles: { 50: 8_500_000, 95: 41_250_000, 99: 50_000_000 }
  });
  const monitor = createMainPerformanceMonitor({ createHistogram: () => histogram });

  assert.equal(calls.enable, 1);
  assert.deepEqual(monitor.reset(), { reset: true });
  assert.equal(calls.reset, 1);
  assert.deepEqual(monitor.read(), {
    mainEventLoopDelay: {
      sampleCount: 4,
      minMs: 1.25,
      maxMs: 52.5,
      meanMs: 12.75,
      p50Ms: 8.5,
      p95Ms: 41.25,
      p99Ms: 50
    }
  });

  monitor.close();
  monitor.close();
  assert.equal(calls.disable, 1);
});

test('main performance monitor returns finite zeroes before the first sample', () => {
  const { histogram } = createHistogram({
    count: 0,
    min: Number.MAX_SAFE_INTEGER,
    max: 0,
    mean: Number.NaN,
    percentiles: { 50: 511, 95: 511, 99: 511 }
  });
  const monitor = createMainPerformanceMonitor({ createHistogram: () => histogram });

  assert.deepEqual(monitor.read(), {
    mainEventLoopDelay: {
      sampleCount: 0,
      minMs: 0,
      maxMs: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0
    }
  });
  monitor.close();
});

test('main performance monitor preserves raw millisecond precision for threshold checks', () => {
  const { histogram } = createHistogram({
    count: 1,
    min: 1_000_001,
    max: 100_000_001,
    mean: 12_345_678,
    percentiles: { 50: 9_876_543, 95: 99_999_999, 99: 100_000_001 }
  });
  const monitor = createMainPerformanceMonitor({ createHistogram: () => histogram });

  assert.deepEqual(monitor.read(), {
    mainEventLoopDelay: {
      sampleCount: 1,
      minMs: 1.000001,
      maxMs: 100.000001,
      meanMs: 12.345678,
      p50Ms: 9.876543,
      p95Ms: 99.999999,
      p99Ms: 100.000001
    }
  });
  monitor.close();
});

test('refresh overlap gate requires fully active samples and compares raw p95 values', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../perf/refresh-overlap-perf.js'), 'utf8');
  const fixtureSetup = source.slice(source.indexOf('async function prepareFixture'), source.indexOf('async function startImageFixtureServer'));
  const resultCapture = source.slice(source.indexOf('async function installRefreshResultCapture'), source.indexOf('async function prepareFixture'));
  const refreshStart = source.slice(source.indexOf('async function startRefresh'), source.indexOf('async function waitForRefreshStart'));
  const focus = source.slice(source.indexOf('async function measureFocusApproximation'), source.indexOf('async function measureOverlap'));
  const click = source.slice(source.indexOf('const runClick = async'), source.indexOf('const runViewSwitch = async'));
  const view = source.slice(source.indexOf('const runViewSwitch = async'), source.indexOf('const runSettingsClick = async'));
  const settings = source.slice(source.indexOf('const runSettingsClick = async'), source.indexOf('for (let index = 0; index < minimumSettingsClickSamples'));
  const overlap = source.slice(source.indexOf('async function measureOverlap'), source.indexOf('async function collectCompletion'));
  const completion = source.slice(source.indexOf('async function collectCompletion'), source.indexOf('function evaluateFailures'));
  const runner = source.slice(source.indexOf('async function main()'));

  assert.equal(fixtureSetup.includes('const realNetworkFeedIds = synthetic ? [] : refreshFeeds.map((feed) => feed.id);'), true);
  assert.equal(fixtureSetup.includes('const partialScope = limited;'), true);
  assert.equal(fixtureSetup.includes('const synthetic = syntheticFeedCount > 0;'), true);
  assert.equal(fixtureSetup.includes('const developmentOnly = synthetic;'), true);
  assert.equal(fixtureSetup.includes('const partial = limited || syntheticFeedCount > 0;'), false);
  assert.equal(fixtureSetup.includes('const scopedRefresh = partialScope;'), true);
  assert.match(fixtureSetup, /const localFixtureFeedIds = synthetic[\s\S]*?\[imageFeed\.id, communityFixture\.id\]/);
  assert.equal(fixtureSetup.includes('refreshFeedIds.push(...localFixtureFeedIds);'), true);
  assert.equal(fixtureSetup.includes('refreshableFeedCount: refreshableFeeds.length + localFixtureFeedIds.length,'), true);
  assert.equal(refreshStart.includes('const options = isScoped ? {\n      feedIds,'), true);
  assert.equal(refreshStart.includes('state.refreshPromise = Promise.resolve(window.tidings.refreshAll(options))'), true);
  assert.equal(refreshStart.includes("} else {\n      const refreshButton = document.querySelector('#btnRefresh');"), true);
  assert.equal(resultCapture.includes('Service.prototype.refreshAll = async function capturedRefreshAll'), true);
  assert.equal(resultCapture.includes('const results = await original.call(this, options);'), true);
  assert.equal(resultCapture.includes('function capturedNetworkFetch(...args)'), true);
  assert.equal(resultCapture.includes('capture.feedNetwork.callCount += 1'), true);
  assert.equal(resultCapture.includes('capture.feedNetwork.workerResponseCount += 1'), true);
  assert.equal(resultCapture.includes('capture.feedNetwork.workerThreadIds.push(workerThreadId)'), true);
  assert.equal(resultCapture.includes('function capturedProxyFetch(...args)'), true);
  assert.equal(resultCapture.includes('parser.legacyResultCount += 1'), true);
  assert.equal(resultCapture.includes("message?.type === 'record-chunk'"), true);
  assert.equal(resultCapture.includes('bodyBytes > 64 * 1024'), true);
  assert.equal(runner.includes('await installRefreshResultCapture(app, { includeLargeFoloFixture: fixture.synthetic });'), true);
  assert.equal(runner.includes('Object.assign(completion, await collectCapturedRefreshResults(app));'), true);
  assert.equal(source.includes("const lifecycleStart = progress.find((event) => event.phase === 'start');"), true);
  assert.equal(source.includes('event.total === fixture.refreshFeedIds.length'), true);
  assert.equal(source.includes('lifecycleStart.sources.includes(expectedSource)'), true);
  assert.equal(source.includes('start.total !== fixture.refreshFeedIds.length'), true);
  assert.equal(source.includes('lifecycleStart,\n        start,'), true);
  assert.equal(source.includes('done.lastResult?.completed !== fixture.refreshFeedIds.length'), true);
  assert.equal(source.includes('done.lastCompletedSource !== expectedSource'), true);
  assert.equal(source.includes('completion.refreshResults.length !== fixture.refreshFeedIds.length'), true);
  assert.equal(source.includes('const missingIds = [...requestedIds]'), true);
  assert.equal(source.includes('const unexpectedIds = [...resultIds]'), true);
  assert.match(focus, /activeAtStart && activeAtInboundStart && activeAtEnd/);
  assert.equal(focus.includes('const focusRound = { round: attempts, startedAtEpochMs: Date.now() };'), true);
  assert.match(focus, /endedAtEpochMs/);
  assert.match(focus, /durationMs: endedAtEpochMs - focusRound.startedAtEpochMs/);
  assert.match(focus, /rounds,/);
  assert.equal(source.includes('async function prepareFocusApproximation(app)'), true);
  assert.equal(source.includes("await probe.loadURL('about:blank')"), true);
  assert.equal(source.includes('probe.show()'), true);
  assert.equal(focus.includes('probe.moveTop()'), true);
  assert.equal(focus.includes('probe.isFocused() && !win.isFocused()'), true);
  assert.equal(focus.includes('app.focus?.({ steal: true })'), true);
  assert.equal(focus.includes('win.moveTop()'), true);
  assert.equal(focus.includes('win.isVisible() && win.isFocused()'), true);
  assert.equal(focus.includes('win.hide()'), false);
  assert.match(source, /minimumFocusSamples: 20/);
  assert.match(focus, /probe\.isFocused\(\) && !win\.isFocused\(\)[\s\S]*setupFailures\.push\([\s\S]*app\.focus\?\.\(\{ steal: true \}\)[\s\S]*beginMainEventLoopMeasurement\(page, \{ includeStorage: false \}\)/);
  assert.match(focus, /minimumSamples: MAIN_EVENT_LOOP_MIN_PHASE_SAMPLES,[\s\S]*includeStorage: false,[\s\S]*initialWaitMs: FOCUS_POST_WINDOW_MS/);
  assert.match(focus, /const roundMaxima = mainEventLoopRounds\.map\(\(round\) => round\.maxMs\)/);
  assert.match(focus, /p95Ms: percentile\(roundMaxima, 0\.95\)/);
  assert.match(click, /activeAtStart && activeAtEnd/);
  assert.match(click, /ipcActiveAtStart && ipcActiveAtEnd/);
  assert.match(view, /activeAtStart && activeAtEnd/);
  assert.match(settings, /activeAtStart && activeAtVisible/);
  assert.match(source, /!measurement.refreshActiveAtMeasurementEnd/);
  assert.match(source, /clickStats.p95Ms >= maximumInteractionP95Ms/);
  assert.match(source, /ipcStats.p95Ms >= maximumInteractionP95Ms/);
  assert.match(source, /viewSwitchStats.p95Ms >= maximumInteractionP95Ms/);
  assert.match(source, /settingsStats.p95Ms >= maximumInteractionP95Ms/);
  assert.match(source, /stats.p95Ms >= maximumInteractionP95Ms/);
  assert.match(source, /throw new Error\('test-performance-metrics-api-unavailable'\)/);
  assert.doesNotMatch(source, /p95Ms: rounded\(percentile\(values, 0\.95\)\)/);
  assert.match(source, /durationMs: entry\.duration/);
  assert.match(source, /startTimeMs,/);
  assert.match(source, /endTimeMs,/);
  assert.match(source, /currentAction: state\.currentAction/);
  assert.match(source, /attributedAction:/);
  for (const action of ['click', 'query', 'view', 'settings', 'scroll', 'focus']) {
    assert.match(source, new RegExp(`setCurrentAction\\('${action}'\\)`));
  }
  assert.match(source, /task\.durationMs > maximumRendererLongTaskMs/);
  assert.match(source, /RELEASE_MIN_REAL_NETWORK_SUCCESS_RATE = 0\.8/);
  assert.match(source, /RELEASE_MIN_REAL_NETWORK_SUCCESS_COUNT = 50/);
  assert.match(source, /feed network worker observed .* requests for .* refreshed feeds/);
  assert.match(source, /feed network worker request accounting did not settle/);
  assert.match(source, /feed network responses were not proven to run outside the Main thread/);
  assert.match(source, /feed parser worker used an unbounded legacy result frame/);
  assert.match(source, /feed parser worker result chunks were not bounded transferable payloads/);
  assert.match(source, /minimumProductUpsertEntries: requiredProductUpsertEntries/);
  assert.match(runner, /mainEventLoopDelay: focusPhase,[\s\S]*= await measureFocusApproximation\(app, page\)[\s\S]*beginMainEventLoopMeasurement[\s\S]*measureOverlap[\s\S]*collectMainPerformanceMetrics[\s\S]*beginMainEventLoopMeasurement[\s\S]*collectCompletion/);
  assert.match(source, /mainEventLoopDelayPhases/);
  assert.match(source, /refreshTailAndCompletion/);
  for (const phase of ['refreshStartup', 'focus', 'interaction', 'refreshTailAndCompletion']) {
    assert.equal(source.includes(`${phase}: gateMainEventLoopPhase(`), true);
  }
  for (const phase of ['refreshStartupPhase', 'interactionPhase', 'completionPhase']) {
    assert.match(runner, new RegExp(`const ${phase} = await collectMainPerformanceMetrics\\(page, \{[\\s\\S]*?minimumSamples: MAIN_EVENT_LOOP_MIN_PHASE_SAMPLES[\\s\\S]*?\}\\);`));
  }
  assert.match(overlap, /const maximumViewSwitchAttempts = minimumViewSwitchSamples \+ 2/);
  assert.match(overlap, /viewSwitchSamples\.length < minimumViewSwitchSamples/);
  assert.match(overlap, /performance\.now\(\) < scrollDeadline/);
  assert.match(overlap, /if \(!switched\) break/);
  assert.match(view, /return false/);
  assert.match(view, /return true/);
  assert.match(source, /const syntheticResponseTimers = new Set\(\)/);
  assert.match(source, /syntheticResponseTimers\.add\(timer\)/);
  assert.match(source, /response\.once\('close', clearResponseTimer\)/);
  assert.match(source, /for \(const timer of syntheticResponseTimers\) clearTimeout\(timer\)/);
  assert.match(source, /child\.kill\('SIGTERM'\)/);
  assert.match(source, /child\.kill\('SIGKILL'\)/);
  assert.match(source, /Electron app process did not exit after SIGKILL/);
  assert.equal(source.includes('thresholdP95Ms: maximumMainEventLoopP95Ms'), true);
  assert.equal(source.includes('thresholdMaxMs: maximumMainEventLoopDelayMs'), true);
  assert.equal(source.includes('const ENVIRONMENT_SIDECAR_INTERVAL_MS = 10;'), true);
  assert.equal(source.includes('const ENVIRONMENT_HEARTBEAT_SPIKE_MS = 50;'), true);
  assert.equal(source.includes('environmentSidecar = await startEnvironmentSidecar();'), true);
  assert.equal(source.includes('focusApproximation.rounds,\n      environmentSidecar'), true);
  assert.equal(source.includes('environmentQualified: environmentQualification.qualified'), true);
  assert.equal(source.includes('runStatus: runClassification.status'), true);
  assert.equal(source.includes('runValid: runClassification.valid'), true);
  assert.doesNotMatch(overlap, /observer\.disconnect\(\)/);
  assert.match(completion, /observer\.takeRecords\(\)/);
  assert.match(completion, /observer\.disconnect\(\)/);
  assert.match(source, /HTMLImageElement\.prototype\.decode = function instrumentedDecode/);
  assert.match(completion, /HTMLImageElement\.prototype\.decode = state\.nativeDecode/);
  assert.match(source, /reusedSlotCount < 1/);
  assert.match(source, /imageBindingMismatches/);
  assert.match(source, /refreshCompletionReconciliation/);
  assert.equal(completion.includes('finalScope.queryTotal > 0'), true);
  assert.equal(completion.includes('finalScope.readCount + finalScope.unreadCount === finalScope.queryTotal'), true);
  assert.equal(completion.includes('finalScope.readCount > 0'), true);
  assert.equal(completion.includes('finalScope.unreadCount > 0'), true);
  assert.equal(completion.includes('finalScope.starredCount > 0'), true);
  assert.equal(completion.includes('finalScope.starredCount <= finalScope.queryTotal'), true);
  assert.equal(completion.includes('finalScope.sidebarUnreadCount === finalScope.unreadCount'), true);
  assert.equal(completion.includes('rendererStateConsistent'), true);
  assert.equal(source.includes("const TARGET_PLATFORM = 'darwin';"), true);
  assert.equal(source.includes("const TARGET_CPU_MODEL = 'Apple M1 Max';"), true);
  assert.equal(source.includes("const TARGET_MACOS_VERSION = '26.5.2';"), true);
  assert.equal(source.includes('minimumFormalFeeds: 300,'), true);
  assert.equal(source.includes('platformTargetMatched && cpuTargetMatched && macosTargetMatched && memoryTargetMatched'), true);
  assert.equal(source.includes("['status', '--porcelain=v1', '--untracked-files=all']"), true);
  assert.equal(source.includes('recordedCommit: repository.clean ? repository.commit : null'), true);
  assert.equal(source.includes('&& repositoryClean'), true);
  assert.equal(source.includes('const gateOverrides = overriddenGateThresholds();'), true);
  assert.match(runner, /const evidence = evaluateEvidenceStatus\(/);
  assert.equal(source.includes('&& gateOverrides.length === 0'), true);
  assert.equal(source.includes('overriddenGateThresholds: gateOverrides'), true);
  assert.ok(source.includes('tests/fixtures/pattern.png'));
  assert.match(source, /SYNTHETIC_WEBP_BASE = Buffer\.from/);
  assert.match(source, /const padding = Buffer\.alloc\(2048,/);
  assert.equal(source.includes("const supportedRefreshTriggers = new Set(['manual', 'auto']);"), true);
  assert.equal(source.includes("if (refreshTrigger === 'manual') launchEnv.TIDINGS_DISABLE_AUTO_REFRESH = '1';"), true);
  assert.equal(source.includes('delete launchEnv.TIDINGS_DISABLE_AUTO_REFRESH;'), true);
  assert.equal(source.includes('launchEnv.TIDINGS_STARTUP_REFRESH_DELAY_MS = String(autoStartupDelayMs);'), true);
  assert.equal(source.includes("await armAutomaticRefresh(page, configuredPerformanceMode);"), true);
  assert.equal(source.includes("await waitForRefreshStart(page, refreshTrigger === 'auto' ? 'startup' : 'manual');"), true);
  assert.equal(source.includes("const expectedSource = refreshTrigger === 'auto' ? 'startup' : 'manual';"), true);
  assert.equal(source.includes("? 'app-startup-auto'"), true);
  assert.equal(source.includes(": (fixture.scopedRefresh ? 'renderer-ipc-partial' : 'renderer-ui-full')"), true);
  assert.equal(source.includes('completion.refreshTrigger !== expectedTrigger'), true);
  assert.equal(source.includes('event.sources.includes(expectedSource)'), true);
  assert.equal(source.includes('completion.refreshCalls.some((call) => call.source !== expectedSource'), true);
  assert.equal(source.includes("integerEnv('TIDINGS_REFRESH_OVERLAP_SYNTHETIC_FEEDS', 0, 0, 10_000)"), true);
  assert.equal(source.includes('const opmlFeedCount = syntheticFeedCount - 1;'), true);
  assert.equal(source.includes("['Synthetic Articles', 'article', Math.ceil(opmlFeedCount / 2)]"), true);
  assert.equal(source.includes("['Twitter Community', 'community', Math.floor(opmlFeedCount / 2)]"), true);
  assert.equal(source.includes('refreshFeedIds.length !== syntheticFeedCount'), true);
  assert.equal(source.includes('expected exactly ${syntheticFeedCount} including the image fixture'), true);
  assert.equal(source.includes('syntheticOpmlFeedCount: fixture.synthetic ? fixture.opmlFeedOutlines : 0'), true);
  assert.equal(source.includes('function defaultSyntheticFeedDelayMs('), true);
  assert.equal(source.includes('interactionDurationMs + focusWindowMs + 3_000'), true);
  assert.equal(source.includes('syntheticFeedDelayMs: fixture.synthetic ? syntheticFeedDelayMs : null'), true);
  assert.equal(source.includes('const MAIN_EVENT_LOOP_MIN_PHASE_SAMPLES = 20;'), true);
  assert.match(source, /async function collectMainPerformanceMetrics\(page, \{[\s\S]*minimumSamples = 1/);
  assert.match(runner, /collectMainPerformanceMetrics\(page, \{[\s\S]*?minimumSamples: MAIN_EVENT_LOOP_MIN_PHASE_SAMPLES,[\s\S]*?measurement:/);
  assert.equal(source.includes('syntheticOpmlPath = writeSyntheticOpml(imageFixture.baseUrl);'), true);
  assert.equal(source.includes("['Synthetic Articles', 'article'"), true);
  assert.equal(source.includes("['Twitter Community', 'community'"), true);
  assert.equal(source.includes("/feed-${feedIndex}.xml"), true);
  assert.equal(source.includes("'transfer-encoding': 'chunked'"), true);
  assert.equal(source.includes('if (!response.destroyed) response.end(xml.slice(split));'), true);
  assert.equal(source.includes('formalFullScope: !fixture.partialScope'), true);
  assert.equal(source.includes('formalFullScope: !fixture.partialScope && !fixture.synthetic'), false);
  assert.equal(source.includes('fixture.developmentOnly !== true'), true);
  assert.equal(source.includes('opmlRefreshFeedCount: refreshFeeds.length'), true);
  assert.equal(source.includes('const formalFeedCount = Number(fixture.realNetworkRequestedCount ?? fixture.opmlRefreshFeedCount);'), true);
  assert.match(source, /attempts: focusApproximation\.attempts/);
  assert.match(source, /successes: focusApproximation\.successes/);
  assert.match(source, /missRate: rounded\(focusApproximation\.missRate\)/);
  assert.equal(source.includes('scoped: fixture.scopedRefresh'), true);
  assert.equal(source.includes('partial: fixture.partialScope'), true);
  assert.equal(source.includes('synthetic: fixture.synthetic'), true);
  assert.equal(source.includes('developmentOnly: fixture.developmentOnly'), true);
  assert.equal(source.includes('if (syntheticOpmlPath) fs.rmSync(syntheticOpmlPath, { force: true });'), true);
});

test('refresh write gate exercises deferred worker persistence in paced and burst modes', async () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../perf/refresh-write-perf.js'), 'utf8');

  assert.match(source, /new JsonStore\(resources\.dataDir, \{ deferEntryStateDb: true/);
  assert.match(source, /new EntryQueryWorker\(resources\.dataDir\)/);
  assert.match(source, /attachEntryPersistence\(new EntryPersistenceAdapter\(resources\.worker\)\)/);
  assert.match(source, /SCENARIO_MODES = \['paced', 'burst'\]/);
  assert.match(source, /BURST_BATCH_SIZE = 24/);
  assert.match(source, /await store\.flushEntryPersistence\(\)/);
  assert.match(source, /refresh-write-interleave/);
  assert.doesNotMatch(source, /flushes\.push\(store\.flushEntryPersistence\(\)\)/);
  assert.match(source, /await worker\.queryEntries\(\{ view: 'all', limit: 1 \}\)/);
  assert.match(source, /threadId/);
  assert.match(source, /upsertEntryCount/);
  assert.doesNotMatch(source, /store\.entryStateDb\.db/);
  assert.match(source, /async function cleanupWriteResources/);
  assert.match(source, /const resources = \{/);
  assert.match(source, /await cleanupWriteResources\(resources\)/);
  assert.match(source, /if \(require\.main === module\)/);
  await assertWriteCleanupContinues();
});

test('refresh overlap keeps product gates separate from immutable release evidence requirements', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../perf/refresh-overlap-perf.js'), 'utf8');

  assert.match(source, /function evaluateEvidenceStatus\(/);
  assert.match(source, /formalFeedCount >= DEFAULT_GATE_THRESHOLDS\.minimumFormalFeeds/);
  assert.match(source, /const productGatesPassed = productFailures\.length === 0/);
  assert.match(source, /formalFeedTargetMatched,/);
  assert.match(source, /releaseEvidenceEligible:/);
  assert.doesNotMatch(source, /formalEvidenceCandidate && fixture\.refreshFeedIds\.length < minimumFormalFeeds/);

  const partialFormalRun = evaluateEvidenceStatus({
    fixture: { opmlRefreshFeedCount: 221, partialScope: false, developmentOnly: false },
    storage: { upsertEntryCount: 500 },
    hardwareTargetMatched: true,
    repositoryClean: true,
    gateOverrides: [],
    productFailures: []
  });
  assert.deepEqual(partialFormalRun, {
    formalFeedTargetMatched: false,
    formalUpsertTargetMatched: true,
    productGatesPassed: true,
    releaseEvidenceEligible: false
  });

  const completeFormalRun = evaluateEvidenceStatus({
    fixture: { opmlRefreshFeedCount: 300, partialScope: false, developmentOnly: false },
    storage: { upsertEntryCount: 300 },
    hardwareTargetMatched: true,
    repositoryClean: true,
    gateOverrides: [],
    productFailures: []
  });
  assert.equal(completeFormalRun.formalFeedTargetMatched, true);
  assert.equal(completeFormalRun.formalUpsertTargetMatched, true);
  assert.equal(completeFormalRun.productGatesPassed, true);
  assert.equal(completeFormalRun.releaseEvidenceEligible, true);
});

test('refresh overlap requires healthy network evidence for every evidence class', () => {
  assert.equal(classifyEvidenceClass({ fixture: { synthetic: true } }), 'synthetic');
  assert.equal(classifyEvidenceClass({
    fixture: { synthetic: false, partialScope: false, realNetworkRequestedCount: 220 },
    hardwareTargetMatched: true,
    repositoryClean: true,
    gateOverrides: []
  }), 'real-network-diagnostic');
  assert.equal(classifyEvidenceClass({
    fixture: { synthetic: false, partialScope: false, realNetworkRequestedCount: 300 },
    hardwareTargetMatched: true,
    repositoryClean: true,
    gateOverrides: []
  }), 'release');

  assert.equal(evidencePassed({
    evidenceClass: 'real-network-diagnostic',
    interactionPassed: true,
    networkHealthPassed: false,
    releaseEvidenceEligible: false
  }), false);
  assert.equal(evidencePassed({
    evidenceClass: 'real-network-diagnostic',
    interactionPassed: true,
    networkHealthPassed: true,
    releaseEvidenceEligible: false
  }), true);
  assert.equal(evidencePassed({
    evidenceClass: 'release',
    interactionPassed: true,
    networkHealthPassed: false,
    releaseEvidenceEligible: false
  }), false);
});

test('refresh overlap keeps real-network health separate and redacts failed feed diagnostics', () => {
  const realNetworkFeedIds = Array.from({ length: 60 }, (_value, index) => `real-${index}`);
  const fixture = {
    synthetic: false,
    realNetworkFeedIds,
    localFixtureFeedIds: ['fixture-article', 'fixture-community'],
    requestedFeedDiagnostics: [
      ...realNetworkFeedIds.map((feedId, index) => ({
        feedId,
        title: index === 48 ? 'https://user:password@example.com/rss?token=secret' : `Real ${index}`,
        host: 'example.com'
      })),
      { feedId: 'fixture-article', title: 'Article fixture', host: '127.0.0.1' },
      { feedId: 'fixture-community', title: 'Community fixture', host: '127.0.0.1' }
    ]
  };
  const results = [
    ...realNetworkFeedIds.map((feedId, index) => ({
      feedId,
      ok: index < 50,
      error: index < 50 ? '' : 'HTTP 503 https://user:password@example.com/rss?token=secret'
    })),
    { feedId: 'fixture-article', ok: true },
    { feedId: 'fixture-community', ok: true }
  ];

  const health = summarizeNetworkHealth({ fixture, refreshResults: results });
  assert.equal(health.passed, true);
  assert.equal(health.realNetworkRequestedCount, 60);
  assert.equal(health.localFixtureRequestedCount, 2);
  assert.equal(health.realNetwork.successfulCount, 50);
  assert.equal(health.realNetwork.successRate, 0.83);
  assert.equal(health.localFixture.successfulCount, 2);
  assert.equal(health.localFixturePassed, true);
  assert.deepEqual(Object.keys(health.realNetwork.failedFeeds[0]).sort(), ['errorCode', 'feedId', 'host', 'title']);
  assert.equal(health.realNetwork.failedFeeds[0].errorCode, 'HTTP_503');
  assert.equal(health.realNetwork.failedFeeds[0].host, 'example.com');
  assert.doesNotMatch(JSON.stringify(health.realNetwork.failedFeeds), /password|secret|token=/i);

  const brokenFixture = summarizeNetworkHealth({
    fixture,
    refreshResults: results.map((result) => (result.feedId === 'fixture-community'
      ? { ...result, ok: false, errorCode: 'ECONNRESET' }
      : result))
  });
  assert.equal(brokenFixture.passed, false);
  assert.equal(brokenFixture.localFixturePassed, false);
  assert.deepEqual(brokenFixture.fixtureFailures, ['only 1/2 local fixture feeds refreshed successfully']);

  results[49].ok = false;
  assert.equal(summarizeNetworkHealth({ fixture, refreshResults: results }).passed, false);
  assert.equal(evaluateEvidenceStatus({
    fixture: { realNetworkRequestedCount: 300, partialScope: false, developmentOnly: false },
    storage: { upsertEntryCount: 300 },
    hardwareTargetMatched: true,
    repositoryClean: true,
    gateOverrides: [],
    productFailures: [],
    networkHealthPassed: false
  }).releaseEvidenceEligible, false);
  assert.equal(evaluateEvidenceStatus({
    fixture: { realNetworkRequestedCount: 60, partialScope: true, developmentOnly: false },
    storage: { upsertEntryCount: 1 },
    productFailures: [],
    environmentQualified: true,
    networkHealthPassed: false
  }).productGatesPassed, false);
  assert.equal(classifyRefreshOverlapRun([], { qualified: true }, false).valid, false);
});

test('image fixture records only finished responses as 200 and incomplete closes as 499', async (t) => {
  const fixture = await startImageFixtureServer();
  t.after(() => closeHttpServer(fixture.server, fixture.syntheticResponseTimers));

  await Promise.all([
    getFixture(`${fixture.baseUrl}/fixture-0.png`),
    getFixture(`${fixture.baseUrl}/fixture-1.jpg`),
    getFixture(`${fixture.baseUrl}/fixture-2.webp`)
  ]);
  await getFixture(`${fixture.baseUrl}/feed-0.xml`, { abortAfterFirstChunk: true });
  await waitUntil(() => fixture.getStats().statuses[499] === 1);

  const stats = fixture.getStats();
  const imageRequests = stats.events.filter((event) => event.routeKind === 'image');
  assert.equal(stats.statuses[200], 3);
  assert.equal(stats.statuses[499], 1);
  assert.deepEqual(imageRequests.map((event) => event.fixtureKind).sort(), ['jpeg', 'png', 'webp']);
  assert.ok(imageRequests.every((event) => event.completed === true && event.status === 200));
  assert.ok(imageRequests.every((event) => event.fixtureKind === event.actualFixtureKind));
  assert.ok(imageRequests.every((event) => event.contentType === `image/${event.fixtureKind}`));
  assert.ok(imageRequests.every((event) => event.bodyBytes >= 1_024));
  assert.deepEqual(imageFixtureRequestFailures(stats), []);

  const wrongMime = structuredClone(stats);
  wrongMime.events.find((event) => event.fixtureKind === 'webp').contentType = 'image/png';
  assert.match(imageFixtureRequestFailures(wrongMime).join('\n'), /WebP.*Content-Type/i);
});

test('refresh overlap gives the four Main ELD phases ordered non-overlapping measurement identities', () => {
  const phases = [
    { measurement: { generation: 1, startedAtEpochMs: 100, endedAtEpochMs: 200 } },
    { measurement: { generation: 2, startedAtEpochMs: 200, endedAtEpochMs: 300 } },
    { measurement: { generation: 3, startedAtEpochMs: 301, endedAtEpochMs: 400 } },
    { measurement: { generation: 4, startedAtEpochMs: 400, endedAtEpochMs: 500 } }
  ];
  assert.deepEqual(mainEventLoopMeasurementSequenceErrors(phases), []);

  phases[2].measurement.generation = 2;
  phases[3].measurement.startedAtEpochMs = 399;
  assert.match(mainEventLoopMeasurementSequenceErrors(phases).join('\n'), /generation.*strictly increasing/i);
  assert.match(mainEventLoopMeasurementSequenceErrors(phases).join('\n'), /overlap/i);
});

test('refresh startup measurement begins before the trigger and is not reset after active refresh is observed', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../perf/refresh-overlap-perf.js'), 'utf8');
  const runner = source.slice(source.indexOf('async function main()'));
  const measurementAt = runner.indexOf('const refreshStartupMeasurement = await beginMainEventLoopMeasurement(page);');
  const manualTriggerAt = runner.indexOf("if (refreshTrigger === 'manual')", measurementAt);
  const observedAt = runner.indexOf('await waitForRefreshStart(');
  const startupCollectedAt = runner.indexOf('const refreshStartupPhase = await collectMainPerformanceMetrics', observedAt);
  const startupWindow = runner.slice(observedAt, startupCollectedAt);

  assert.ok(measurementAt >= 0 && manualTriggerAt > measurementAt && observedAt > manualTriggerAt && startupCollectedAt > observedAt);
  assert.match(runner.slice(startupCollectedAt, runner.indexOf('});', startupCollectedAt) + 3), /measurement: refreshStartupMeasurement/);
  assert.doesNotMatch(startupWindow, /beginMainEventLoopMeasurement/);
  assert.doesNotMatch(startupWindow, /resetMainEventLoopDelay/);
  assert.doesNotMatch(startupWindow, /settleMainEventLoopMonitor/);
  assert.doesNotMatch(startupWindow, /waitForTimeout\(50\)/);
});

test('refresh overlap storage metadata reports icon footprint without exposing data URLs', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-overlap-metadata-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const dataUrl = 'data:image/png;base64,c2VjcmV0LWltYWdl';
  const serialized = JSON.stringify({
    feeds: [
      { id: 'with-icon', iconUrl: dataUrl },
      { id: 'remote-icon', iconUrl: 'https://example.com/icon.png' },
      { id: 'without-icon', iconUrl: '' }
    ]
  });
  fs.writeFileSync(path.join(directory, 'tidings-data.json'), serialized);

  const metadata = summarizeStorageMetadata(directory);
  assert.deepEqual(metadata, {
    tidingsDataJsonBytes: Buffer.byteLength(serialized),
    feedCount: 3,
    feedIconDataUrlCount: 1,
    feedIconDataBytes: Buffer.byteLength(dataUrl),
    maxFeedIconDataBytes: Buffer.byteLength(dataUrl)
  });
  assert.doesNotMatch(JSON.stringify(metadata), /c2VjcmV0LWltYWdl/);
});

test('refresh overlap exposes raw samples and sanitized refresh results for independent recomputation', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../perf/refresh-overlap-perf.js'), 'utf8');
  const rawSamples = source.slice(source.indexOf('rawSamples: {'), source.indexOf('storageMetadata:'));

  assert.match(rawSamples, /rawSamples: \{/);
  for (const field of ['click', 'category', 'feed', 'view', 'settings', 'query', 'scrollFrame', 'focus', 'focusRounds']) {
    assert.match(rawSamples, new RegExp(`${field}:`));
  }
  assert.match(rawSamples, /refreshResults: sanitizeRefreshResults\(completion\.refreshResults\)/);
  assert.match(source, /feedId:/);
  assert.match(source, /sourceFeedId:/);
  assert.match(source, /ok:/);
  assert.match(source, /skipped:/);
  assert.match(source, /errorCode: diagnosticErrorCode\(result\)/);
  assert.doesNotMatch(rawSamples, /refreshResults: completion\.refreshResults/);
});

test('refresh overlap adds an isolated local community fixture without counting it as real OPML traffic', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../perf/refresh-overlap-perf.js'), 'utf8');
  const fixtureSetup = source.slice(source.indexOf('async function prepareFixture'), source.indexOf('async function startImageFixtureServer'));

  assert.match(fixtureSetup, /const communityFixture = syntheticFeedCount > 0/);
  assert.match(fixtureSetup, /type: 'x'/);
  assert.match(fixtureSetup, /communityFixtureEntryCount/);
  assert.match(fixtureSetup, /realNetworkFeedIds/);
  assert.match(fixtureSetup, /localFixtureFeedIds/);
  assert.match(fixtureSetup, /opmlImportedUniqueCount: imported.imported/);
  assert.match(fixtureSetup, /opmlDuplicateCount: imported.duplicates/);
  assert.match(fixtureSetup, /opmlInvalidCount: imported.invalid/);
  assert.match(source, /writeNow', \(store\) => storeMetadata\(store\)/);
  assert.match(source, /feedIconDataBytes/);
  assert.match(source, /storageMetadata: summarizeStorageMetadata\(dataDir\)/);
});

test('real OPML overlap keeps local fixture delay below the feed timeout', () => {
  assert.equal(defaultSyntheticFeedDelayMs({ feedCount: 0, interactionDurationMs: 12_000, mode: 'low' }), 25);
  assert.ok(defaultSyntheticFeedDelayMs({ feedCount: 300, interactionDurationMs: 12_000, mode: 'low' }) > 25);
});

test('refresh overlap reports every focus attempt and fails any inbound miss', () => {
  const samples = Array.from({ length: 20 }, (_, index) => index + 1);
  const misses = [{ phase: 'inbound', reason: 'main-focus-timeout' }];
  assert.deepEqual(summarizeFocusAttempts(samples, misses, 21), {
    attempts: 21,
    successes: 20,
    missRate: 1 / 21
  });
  assert.deepEqual(evaluateFocusFailures({ samples, misses }).failures, [
    '1 BrowserWindow focus attempts missed during refresh overlap'
  ]);
});

test('refresh overlap qualifies only sidecar samples inside focus epoch windows', () => {
  const qualification = summarizeEnvironmentQualification([{
    round: 1,
    startedAtEpochMs: 1_000,
    endedAtEpochMs: 1_100
  }], {
    ready: true,
    pid: 123,
    exitCode: 0,
    samples: [
      { atEpochMs: 999, heartbeatDelayMs: 500, systemCpuPercent: 100, loadAverage1m: 10, loadAveragePerCpu: 5 },
      { atEpochMs: 1_050, heartbeatDelayMs: 4, systemCpuPercent: 40, loadAverage1m: 2, loadAveragePerCpu: 1 },
      { atEpochMs: 1_101, heartbeatDelayMs: 500, systemCpuPercent: 100, loadAverage1m: 10, loadAveragePerCpu: 5 }
    ],
    errors: []
  });

  assert.equal(qualification.status, 'qualified');
  assert.equal(qualification.qualified, true);
  assert.equal(qualification.sampleCount, 1);
  assert.equal(qualification.heartbeatSpikeCount, 0);
  assert.equal(qualification.rounds[0].sampleCount, 1);
  assert.equal(qualification.systemCpuPercent.maxMs, 40);
  assert.equal(qualification.loadAverage1m.maxMs, 2);
});

test('refresh overlap never turns an environment spike into a product pass', () => {
  const environmentQualification = summarizeEnvironmentQualification([{
    round: 1,
    startedAtEpochMs: 1_000,
    endedAtEpochMs: 1_100
  }], {
    ready: true,
    exitCode: 0,
    samples: [{
      atEpochMs: 1_050,
      heartbeatDelayMs: 50,
      systemCpuPercent: 99,
      loadAverage1m: 12,
      loadAveragePerCpu: 3
    }],
    errors: []
  });

  assert.equal(environmentQualification.status, 'environment-unqualified');
  assert.equal(environmentQualification.qualified, false);
  assert.equal(classifyRefreshOverlapRun([], environmentQualification).status, 'environment-unqualified');
  assert.equal(classifyRefreshOverlapRun([], environmentQualification).productGatesPassed, false);
  assert.equal(classifyRefreshOverlapRun(['Main max 51ms'], environmentQualification).status, 'product-failed');
  assert.equal(classifyRefreshOverlapRun(['Main max 51ms'], environmentQualification).productThresholdsSatisfied, false);
  assert.equal(evaluateEvidenceStatus({
    fixture: { opmlRefreshFeedCount: 300, partialScope: false, developmentOnly: false },
    storage: { upsertEntryCount: 300 },
    hardwareTargetMatched: true,
    repositoryClean: true,
    gateOverrides: [],
    productFailures: [],
    environmentQualified: false
  }).productGatesPassed, false);
});

test('refresh overlap environment sidecar samples from an independent child process', async () => {
  const sidecar = await startEnvironmentSidecar();
  try {
    assert.equal(sidecar.ready, true);
    assert.notEqual(sidecar.pid, process.pid);
    await new Promise((resolve) => setTimeout(resolve, 60));
  } finally {
    await stopEnvironmentSidecar(sidecar);
  }
  assert.equal(sidecar.exitCode, 0);
  assert.ok(sidecar.samples.length >= 1);
  assert.ok(sidecar.samples.every((sample) => Number.isFinite(sample.atEpochMs)));
  assert.ok(sidecar.samples.every((sample) => Number.isFinite(sample.heartbeatDelayMs)));
  assert.ok(sidecar.samples.every((sample) => Number.isFinite(sample.systemCpuPercent)));
  assert.ok(sidecar.samples.every((sample) => Number.isFinite(sample.loadAverage1m)));
});

async function assertWriteCleanupContinues() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-write-cleanup-unit-'));
  const closeError = new Error('worker close failed');
  const errors = await cleanupWriteResources({
    dataDir,
    store: { cacheEnforcementTimer: null },
    worker: { close: async () => { throw closeError; } }
  });

  assert.deepEqual(errors, [{ phase: 'worker', error: closeError }]);
  assert.equal(fs.existsSync(dataDir), false);
}

async function assertSoakCleanupContinues() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-soak-cleanup-unit-'));
  const calls = [];
  const shutdownError = new Error('shutdown failed');
  const persistenceError = new Error('flush failed');
  const worker = {
    worker: {},
    queryWorker: {},
    queue: [],
    pending: new Map(),
    activeJob: null,
    activeQueryJob: null,
    restartPromise: null,
    queryRestartPromise: null,
    closed: false,
    async close() {
      calls.push('worker');
      this.closed = true;
      this.worker = null;
      this.queryWorker = null;
    }
  };
  const service = {
    entryQueryWorker: worker,
    store: {
      cacheEnforcementTimer: null,
      entryPersistence: { pending: new Set(), flushPromise: null },
      async flushEntryPersistence() { calls.push('persistence'); throw persistenceError; }
    },
    refreshOperations: new Map(),
    feedRefreshTasks: new Map(),
    refreshBatchTasks: new Set(),
    imageResultCache: new Map(),
    imageResultCacheBytes: 0,
    imageResultTasks: new Map(),
    imageRequestControllers: new Map(),
    beginShutdown() { calls.push('shutdown'); throw shutdownError; },
    async waitForStorageProducers() { calls.push('producers'); }
  };

  const result = await cleanupSoakResources({ dataDir, service, worker });

  assert.deepEqual(calls, ['shutdown', 'producers', 'persistence', 'worker']);
  assert.deepEqual(result.errors, [
    { phase: 'shutdown', error: shutdownError },
    { phase: 'persistence', error: persistenceError }
  ]);
  assert.equal(result.cleanup.workerClosed, true);
  assert.equal(result.cleanup.tempRemoved, true);
  assert.equal(fs.existsSync(dataDir), false);
}

test('refresh soak gate repeats a deterministic full refresh and drains resources every round', async () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../perf/refresh-soak-perf.js'), 'utf8');
  const packageJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));

  assert.equal(packageJson.scripts['test:perf:refresh-soak'], 'node --expose-gc tests/perf/refresh-soak-perf.js');
  assert.match(source, /MIN_WARMUP_ITERATIONS = 5/);
  assert.match(source, /MAX_WARMUP_ITERATIONS = 50/);
  assert.match(source, /MEASURED_ITERATIONS = 5/);
  assert.match(source, /MAX_TOTAL_ITERATIONS = MAX_WARMUP_ITERATIONS \+ MEASURED_ITERATIONS/);
  assert.match(source, /TIDINGS_REFRESH_SOAK_FEEDS', 300, 300/);
  assert.match(source, /new TidingsService\(resources\.dataDir, \{[\s\S]*useEntryStorageWorker: true/);
  assert.match(source, /service\.parseFeed = async \(url\)/);
  assert.match(source, /return createParsedFeed\(feed, iteration\)/);
  assert.doesNotMatch(source, /service\.refreshFeedNowUncommitted\s*=/);
  assert.match(source, /await service\.refreshAll\(\{[\s\S]*source: 'manual'[\s\S]*fetchIcon: false/);
  assert.match(source, /runAdaptiveSoak\(\(iteration, expectInsertions\)/);
  assert.match(source, /flushEntryPersistence/);
  assert.match(source, /applyEntryCommandCalls: 1/);
  assert.match(source, /flushCalls[^\n]*1/);
  assert.match(source, /workerFlushCalls: storage\.calls\.flush/);
  assert.match(source, /workerQueueDepth: worker\.queue\.length/);
  assert.match(source, /workerPendingCount: worker\.pending\.size/);
  assert.match(source, /persistencePendingCount: persistence\.pending\.size/);
  assert.match(source, /const writerWorkerCount = worker\?\.worker \? 1 : 0/);
  assert.match(source, /const queryWorkerCount = worker\?\.queryWorker \? 1 : 0/);
  assert.match(source, /totalWorkerCount: writerWorkerCount \+ queryWorkerCount/);
  assert.match(source, /activeWorkerJobCount: \(worker\?\.activeJob \? 1 : 0\) \+ \(worker\?\.activeQueryJob \? 1 : 0\)/);
  assert.match(source, /writerWorkerCount !== 1/);
  assert.match(source, /queryWorkerCount !== 1/);
  assert.match(source, /totalWorkerCount !== 2/);
  assert.match(source, /workerStartCount: storage\.workerStartCount/);
  assert.match(source, /imageCacheEntryCount: service\.imageResultCache\.size/);
  assert.match(source, /imageTaskCount: service\.imageResultTasks\.size/);
  assert.match(source, /process\.memoryUsage\(\)/);
  assert.match(source, /significantMonotonicGrowth/);
  assert.match(source, /rssPeakFailures\(allMemorySamples\)/);
  assert.match(source, /process\.memoryUsage only exposes aggregate process memory/);
  assert.match(source, /terminalResources = readResources\(service\)/);
  assert.match(source, /cleanupHasWork/);
  assert.match(source, /fs\.rmSync\(dataDir, \{ recursive: true, force: true \}\)/);
  assert.doesNotMatch(source, /TIDINGS_OPML/);
  assert.match(source, /async function cleanupSoakResources/);
  assert.match(source, /const resources = \{/);
  assert.match(source, /await cleanupSoakResources\(resources\)/);
  await assertSoakCleanupContinues();
});

test('refresh soak detects an RSS plateau from bounded positive growth while allowing allocator release', () => {
  const samples = (rssMiB) => rssMiB.map((value) => ({ rssBytes: value * MIB }));
  const observed = samples([175.5, 210, 235, 249, 253, 254.4, 254.5, 254.86, 254.88, 254.91, 254.92]);

  assert.equal(detectRssPlateau(observed.slice(0, 8)).stable, false);
  const plateau = detectRssPlateau(observed.slice(0, 9));
  assert.equal(plateau.stable, true);
  assert.equal(plateau.sampleCount, 4);
  assert.deepEqual(plateau.positiveJumpsBytes.map((value) => Number((value / MIB).toFixed(2))), [0.1, 0.36, 0.02]);
  assert.equal(Number((plateau.maxPositiveJumpBytes / MIB).toFixed(2)), 0.36);
  assert.equal(Number((plateau.endpointGrowthBytes / MIB).toFixed(2)), 0.48);
  assert.equal(detectRssPlateau(samples([100, 100.8, 101.6, 102.4])).stable, false);
  assert.equal(detectRssPlateau(samples([100.5, 100.2, 100.1, 100])).stable, true);
});

test('refresh soak runner waits for a plateau and then runs exactly five measured iterations', async () => {
  const rssMiB = [175.5, 210, 235, 249, 253, 254.4, 254.5, 254.86, 254.88, 254.91, 254.92, 255, 255.1, 255.08, 255.12, 255.15];
  const calls = [];
  const result = await runAdaptiveSoak(async (iteration, expectInsertions) => {
    calls.push({ iteration, expectInsertions });
    return { iteration, memory: { rssBytes: rssMiB[iteration - 1] * MIB }, failures: [], passed: true };
  });

  assert.equal(result.plateau.detectedAtIteration, 9);
  assert.equal(result.warmupIterations.length, 9);
  assert.deepEqual(result.iterations.map((iteration) => iteration.measuredIteration), [1, 2, 3, 4, 5]);
  assert.deepEqual(calls.map((call) => call.iteration), Array.from({ length: 14 }, (_value, index) => index + 1));
  assert.deepEqual(calls.filter((call) => call.expectInsertions), [{ iteration: 1, expectInsertions: true }]);
  assert.deepEqual(result.failures, []);
});

test('refresh soak runner rejects a false plateau, folds the candidate into warmup, and continues', async () => {
  const rssMiB = [
    100, 100.1, 100.2, 100.2, 100.2,
    102, 104, 106, 108, 110, 110.1, 110.15, 110.2,
    110.2, 110.25, 110.3, 110.31, 110.32
  ];
  const result = await runAdaptiveSoak(async (iteration) => ({
    iteration,
    memory: { rssBytes: rssMiB[iteration - 1] * MIB },
    failures: [],
    passed: true
  }));

  assert.deepEqual(result.rejectedPlateaus, [{
    detectedAtIteration: 5,
    invalidatedAtIteration: 6,
    failures: ['candidate RSS positive jump exceeded 1 MiB']
  }]);
  assert.equal(result.plateau.detectedAtIteration, 13);
  assert.equal(result.warmupIterations.length, 13);
  assert.deepEqual(result.warmupIterations.map((item) => item.iteration), Array.from({ length: 13 }, (_value, index) => index + 1));
  assert.deepEqual(result.iterations.map((item) => item.iteration), [14, 15, 16, 17, 18]);
  assert.deepEqual(result.failures, []);
});

test('refresh soak rejects a full candidate window whose trend exceeds the measured limit', () => {
  const samples = (rssMiB) => rssMiB.map((rssBytes) => ({ rssBytes: rssBytes * MIB }));
  assert.deepEqual(candidateRssFailures(
    samples([100, 100.1, 100.2, 100.2, 100.2]),
    samples([100.8, 101.6, 102.4, 103.2, 104])
  ), ['measured RSS Theil-Sen slope exceeded 0.5 MiB per iteration']);
});

test('refresh soak allows a plateau at iteration 50 only when five measured iterations fit the total limit', async () => {
  const rssMiB = [
    ...Array.from({ length: 46 }, (_value, index) => 100 + index * 2),
    192, 192.1, 192.2, 192.25,
    192.3, 192.35, 192.4, 192.45, 192.5
  ];
  const calls = [];
  const result = await runAdaptiveSoak(async (iteration) => {
    calls.push(iteration);
    return { iteration, memory: { rssBytes: rssMiB[iteration - 1] * MIB }, failures: [], passed: true };
  });

  assert.equal(result.plateau.detectedAtIteration, 50);
  assert.equal(result.warmupIterations.length, 50);
  assert.equal(result.iterations.length, 5);
  assert.deepEqual(calls, Array.from({ length: 55 }, (_value, index) => index + 1));
  assert.deepEqual(result.failures, []);
});

test('refresh soak runner fails when no plateau is followed by five stable measured iterations', async () => {
  const result = await runAdaptiveSoak(async (iteration) => ({
    iteration,
    memory: { rssBytes: (175 + iteration * 2) * MIB },
    failures: [],
    passed: true
  }));

  assert.equal(result.warmupIterations.length, 50);
  assert.equal(result.iterations.length, 0);
  assert.equal(result.plateau, null);
  assert.deepEqual(result.failures, ['RSS allocator plateau was not followed by 5 stable measured iterations within 55 total iterations']);
});

test('refresh soak measured RSS gates catch slope, peak growth, jump, and the former last-delta escape', () => {
  const samples = (rssMiB) => rssMiB.map((value) => ({ rssBytes: value * MIB }));
  const stable = samples([254.92, 255.1, 255.02, 255.2, 255.18]);
  assert.deepEqual(measuredRssFailures(stable), []);
  assert.equal(theilSenSlope(stable, 'rssBytes'), measuredRssMetrics(stable).theilSenSlopeBytesPerIteration);

  assert.deepEqual(measuredRssFailures(samples([100, 100.6, 101.2, 101.8, 102.4])), [
    'measured RSS Theil-Sen slope exceeded 0.5 MiB per iteration'
  ]);
  assert.deepEqual(measuredRssFailures(samples([100, 103, 106.1, 100, 100])), [
    'measured RSS peak growth exceeded 6 MiB'
  ]);
  assert.deepEqual(measuredRssFailures(samples([100, 104, 97.5, 101.5, 101])), []);
  assert.deepEqual(measuredRssFailures(samples([100, 104.1, 100, 100, 100])), [
    'measured RSS contained a positive jump above 4 MiB'
  ]);
  const stoppedAtEnd = samples([100, 101, 102, 103, 103]);
  assert.equal(significantMonotonicGrowth(stoppedAtEnd, 'rssBytes', MIB), true);
  assert.deepEqual(measuredRssFailures(stoppedAtEnd), [
    'measured RSS Theil-Sen slope exceeded 0.5 MiB per iteration'
  ]);
});

test('refresh soak keeps the 96 MiB RSS hard budget anchored to the first full refresh and all-time peak', () => {
  const samples = [175.5, 230, 271.6, 250, 251].map((value) => ({ rssBytes: value * MIB }));
  const growth = rssPeakGrowth(samples);
  assert.equal(growth.baselineBytes, 175.5 * MIB);
  assert.equal(growth.peakBytes, 271.6 * MIB);
  assert.equal(Number((growth.peakGrowthBytes / MIB).toFixed(1)), 96.1);
  assert.deepEqual(rssPeakFailures(samples), ['rssBytes peak growth exceeded the 96 MiB hard budget']);
  assert.deepEqual(rssPeakFailures([
    { rssBytes: 175.5 * MIB },
    { rssBytes: 271.5 * MIB },
    { rssBytes: 200 * MIB }
  ]), []);
});
