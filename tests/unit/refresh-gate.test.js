'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  assertTemporaryReportDirectory,
  buildGateRuns,
  parseReportDirectoryArgument,
  resolveReportDirectory,
  runRefreshGate,
  validateRunReport
} = require('../perf/refresh-gate');

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-refresh-gate-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function percentile(values, ratio) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function distribution(values) {
  return {
    samples: values.length,
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    maxMs: Math.max(...values)
  };
}

function mainEventLoopPhase(overrides = {}) {
  return {
    available: true,
    sampleCount: 20,
    minMs: 1,
    maxMs: 15,
    meanMs: 4,
    p50Ms: 3,
    p95Ms: 10,
    p99Ms: 15,
    gated: false,
    diagnosticReason: 'electron-native-idle-sleep',
    thresholdP95Ms: 25,
    thresholdMaxMs: 50,
    ...overrides
  };
}

function overlapRawSamples() {
  const category = [10, 11, 12, 13, 14, 15];
  const feed = [16, 17, 18, 19, 20, 21];
  const focus = Array.from({ length: 20 }, (_value, index) => index + 5);
  return {
    click: [...category, ...feed],
    category,
    feed,
    view: [20, 21, 22, 23, 24, 25],
    settings: [18, 20, 22, 24],
    query: Array.from({ length: 12 }, (_value, index) => index + 5),
    scrollFrame: Array.from({ length: 60 }, (_value, index) => 16 + (index % 4)),
    focus,
    focusRounds: focus.map((refocusMs, index) => ({
      round: index + 1,
      startedAtEpochMs: 1_000 + index * 100,
      endedAtEpochMs: 1_050 + index * 100,
      durationMs: 50,
      outcome: 'sampled',
      phase: 'inbound',
      reason: '',
      refocusMs,
      refreshActiveAtStart: true,
      refreshActiveAtInboundStart: true,
      refreshActiveAtEnd: true
    })),
    refreshResults: Array.from({ length: 300 }, (_value, index) => ({
      feedId: `feed-${index}`,
      sourceFeedId: '',
      ok: true,
      skipped: false,
      errorCode: ''
    })),
    futureDiagnosticSamples: [{ ignoredBySyntheticGate: true }]
  };
}

function overlapMetrics(trigger, rawSamples) {
  const expectedSource = trigger === 'auto' ? 'startup' : 'manual';
  const expectedTrigger = trigger === 'auto' ? 'app-startup-auto' : 'renderer-ui-full';
  const decodedRecords = Array.from({ length: 301 }, (_value, index) => ([
    { taskId: index + 1, kind: 'metadata', index: 0, byteLength: 256, decodeMs: 0.1, parseMs: 0.2, totalMs: 0.3 },
    { taskId: index + 1, kind: 'entry', index: 0, byteLength: 512, decodeMs: 0.2, parseMs: 0.3, totalMs: 0.5 }
  ])).flat();
  let measurementGeneration = 1;
  let measurementStartedAt = 10_000;
  const nextMeasurement = () => {
    const measurement = {
      generation: measurementGeneration++,
      startedAtEpochMs: measurementStartedAt,
      endedAtEpochMs: measurementStartedAt + 100
    };
    measurementStartedAt = measurement.endedAtEpochMs;
    return measurement;
  };
  const startupMain = mainEventLoopPhase({ measurement: nextMeasurement() });
  const focusRounds = Array.from({ length: 20 }, () => ({
    available: true,
    sampleCount: 20,
    minMs: 1,
    maxMs: 5,
    meanMs: 2,
    p50Ms: 2,
    p95Ms: 4,
    p99Ms: 5,
    measurement: nextMeasurement()
  }));
  const focusSegments = focusRounds.map((round) => round.measurement);
  const focusMain = mainEventLoopPhase({
    sampleCount: 20,
    minMs: 5,
    maxMs: 5,
    meanMs: 5,
    p50Ms: 5,
    p95Ms: 5,
    p99Ms: 5,
    postFocusWindowP95MaxMs: 4,
    minimumRoundSampleCount: 20,
    measurement: {
      generationStart: focusSegments[0].generation,
      generationEnd: focusSegments.at(-1).generation,
      startedAtEpochMs: focusSegments[0].startedAtEpochMs,
      endedAtEpochMs: focusSegments.at(-1).endedAtEpochMs,
      segments: focusSegments
    },
    rounds: focusRounds
  });
  const interactionMain = mainEventLoopPhase({ measurement: nextMeasurement() });
  const completionMain = mainEventLoopPhase({ measurement: nextMeasurement() });
  const thumbnailEvents = ['png', 'jpeg', 'webp', 'png', 'jpeg', 'webp'].map((format, index) => ({
    startedAtMs: index,
    endedAtMs: index + 1,
    outcome: 'resolved',
    entryId: `thumbnail-${index}`,
    currentEntryId: `thumbnail-${index}`,
    protocolEntryId: `thumbnail-${index}`,
    slotId: index + 1,
    currentSlotId: index + 1,
    dataSrc: `http://127.0.0.1/fixture-${index % 3}.${format === 'jpeg' ? 'jpg' : format}`,
    protocolSource: `http://127.0.0.1/fixture-${index % 3}.${format === 'jpeg' ? 'jpg' : format}`,
    currentSrc: `blob:tidings-thumbnail-${index}`,
    naturalWidth: 100,
    naturalHeight: 100,
    responseStatus: 200,
    isThumbnail: true
  }));
  const lifecycleStart = {
    phase: 'start',
    active: true,
    total: 300,
    completed: 0,
    ok: 0,
    failed: 0,
    scopes: ['all'],
    sources: [expectedSource],
    lastCompletedSource: '',
    lastResult: null
  };
  const done = {
    phase: 'done',
    active: false,
    total: 0,
    completed: 0,
    ok: 0,
    failed: 0,
    scopes: [],
    sources: [],
    lastCompletedSource: expectedSource,
    lastResult: { total: 300, completed: 300, ok: 300, failed: 0, scope: 'all', source: expectedSource }
  };
  return {
    clickToVisibleFrame: {
      all: distribution(rawSamples.click),
      category: distribution(rawSamples.category),
      feed: distribution(rawSamples.feed)
    },
    queryEntriesIpc: distribution(rawSamples.query),
    communityArticleSwitch: distribution(rawSamples.view),
    settingsClickToVisible: distribution(rawSamples.settings),
    browserWindowRefocusApproximation: {
      label: 'secondary BrowserWindow to main-window focus round-trip; not equivalent to Command-Tab',
      ...distribution(rawSamples.focus),
      attempts: 20,
      successes: 20,
      missRate: 0,
      misses: [],
      setupFailures: []
    },
    warmScrollFrame: { ...distribution(rawSamples.scrollFrame), intervalsOver20Ms: 0 },
    refreshActiveImages: {
      frameSamplesWithThumbnails: 10,
      initialVisibleEntryCount: 8,
      offscreenCandidateCount: 6,
      decodedThumbnailCount: 6,
      decodedFormats: ['png', 'jpeg', 'webp'],
      decodedByFormat: { png: 2, jpeg: 2, webp: 2 },
      requiredFormats: ['png', 'jpeg', 'webp'],
      decodeCalls: 6,
      decodeResolved: 6,
      decodeRejected: 0,
      decodeSuccessRate: 1,
      responseStatuses: { 200: 6 },
      status499: 0,
      status503: 0,
      virtualSlotCount: 8,
      reusedSlotCount: 6,
      slotTransitions: thumbnailEvents.map((event) => ({ slotId: event.slotId, toEntryId: event.entryId })),
      bindingMismatches: [],
      events: thumbnailEvents
    },
    rendererLongTasks: {
      observerSupported: true,
      observerCalibrated: true,
      count: 0,
      maxMs: null,
      durationsMs: [],
      events: []
    },
    refreshCompletionReconciliation: {
      observed: true,
      quietFrames: 2,
      frameSamples: 4,
      frameIntervals: [16, 16, 16],
      settledFrameSamples: 2,
      settledFrameIntervals: [16, 16],
      mutationCount: 1,
      longTasks: [],
      visibleEntryCount: 20,
      scopeEntryCount: 2_001,
      unexpectedVisibleEntryIds: [],
      frameInterval: distribution([16, 16]),
      longTaskCount: 0,
      longTaskMaxMs: null
    },
    dom: {
      sidebar: { logicalRows: 300, maxRenderedRows: 80, allowedRows: 90 },
      articleList: { logicalRows: 2_001, maxRenderedRows: 20, allowedRows: 24 }
    },
    rapidSwitch: {
      overlappedRefresh: true,
      finalScopeCorrectDuringRefresh: true,
      finalScopeCorrectAfterRefresh: true,
      finalSelectionVisibleAfterRefresh: true,
      settleMs: 50
    },
    finalScope: {
      feedId: 'image-feed',
      activeFeedId: 'image-feed',
      queryTotal: 2_001,
      queryItemCount: 200,
      unreadCount: 1_715,
      readCount: 286,
      starredCount: 182,
      rendererItemCount: 20,
      sidebarUnreadCount: 1_715,
      sidebarRead: false,
      queryFeedConsistent: true,
      rendererFeedConsistent: true,
      rendererStateConsistent: true,
      consistent: true
    },
    refresh: {
      requestedTrigger: trigger,
      actualTrigger: expectedTrigger,
      expectedTrigger,
      expectedSource,
      scoped: false,
      requestedFeeds: 300,
      resultCount: 300,
      ok: 300,
      failed: 0,
      calls: [{ source: expectedSource, scoped: false }],
      progressEventCount: 302,
      progressCompletedMonotonic: true,
      lifecycleStart,
      start: { ...lifecycleStart },
      done,
      missingResultFeedIds: [],
      unexpectedResultFeedIds: [],
      successfulFeeds: 300,
      minimumSuccessfulFeeds: 300,
      successRate: 1,
      failureCodes: {}
    },
    misses: { clicks: [], ipc: [], settings: [] },
    mainEventLoopDelay: {
      ...interactionMain,
      thresholdP95Ms: 25,
      thresholdMaxMs: 50
    },
    mainEventLoopDelayPhases: {
      refreshStartup: startupMain,
      focus: focusMain,
      interaction: interactionMain,
      refreshTailAndCompletion: completionMain
    },
    entryStorage: {
      threadId: 1,
      workerEnabled: true,
      adapterAttached: true,
      mainDatabaseClosed: true,
      workerStartCount: 0,
      callCount: 310,
      completedCallCount: 310,
      successfulCallCount: 310,
      failedCallCount: 0,
      attemptCount: 310,
      upsertCallCount: 300,
      upsertEntryCount: 300,
      calls: { applyEntryCommands: 300, flush: 4, queryEntries: 6 },
      completedCalls: { applyEntryCommands: 300, flush: 4, queryEntries: 6 },
      successfulCalls: { applyEntryCommands: 300, flush: 4, queryEntries: 6 },
      attempts: { applyEntryCommands: 300, flush: 4, queryEntries: 6 },
      minimumProductUpsertEntries: 1,
      minimumFormalUpsertEntries: 300
    },
    feedNetwork: {
      callCount: 300,
      completedCount: 300,
      failedCount: 0,
      workerResponseCount: 300,
      proxyRequestCount: 0,
      workerThreadIds: [2]
    },
    feedParser: {
      poolSlotCount: 2,
      maxActiveTaskCount: 2,
      startCount: 301,
      recordStartCount: 602,
      metadataRecordStartCount: 301,
      entryRecordStartCount: 301,
      chunkCount: 602,
      recordEndCount: 602,
      metadataRecordEndCount: 301,
      entryRecordEndCount: 301,
      doneCount: 301,
      errorCount: 0,
      legacyResultCount: 0,
      legacyMetadataCount: 0,
      legacyEntryCount: 0,
      invalidChunkCount: 0,
      totalChunkBytes: 120_000,
      maxChunkBytes: 512,
      decodedRecordCount: 602,
      maxRecordBytes: 512,
      maxDecodeMs: 0.2,
      maxParseMs: 0.3,
      maxDecodeParseMs: 0.5,
      decodedRecords,
      largeFoloFixture: {
        required: true,
        started: true,
        completed: true,
        rawInputBytes: 600_000,
        bodyBlocks: 320,
        entryTextChars: 200_000,
        finalMarkerPresent: true,
        error: ''
      },
      workerThreadIds: [3, 4]
    },
    mainLongOperations: [],
    mainEventLoopSpikes: [],
    mainGcEvents: []
  };
}

function passingReport(run) {
  if (run.name === 'refresh-write') {
    const scenarios = [100, 300].flatMap((feedCount) => ['paced', 'burst'].map((mode) => {
      const expectedEntries = feedCount * 25;
      return {
        feedCount,
        mode,
        entriesPerFeed: 25,
        metrics: {
          perFeedUpsertMs: { samples: feedCount, p50Ms: 1, p95Ms: 2, p99Ms: 3, maxMs: 4 },
          finalJsonSaveMs: 1,
          eventLoop: { timerSamples: 10, timerDriftMaxMs: 2, monitorMaxMs: 3, maxMs: 3 },
          totalMs: 100
        },
        verification: {
          expectedEntries,
          memoryEntries: expectedEntries,
          memoryFeeds: feedCount,
          queriedEntries: expectedEntries,
          interleavedQueriedEntries: Math.ceil(feedCount / (mode === 'paced' ? 2 : 48)) * (mode === 'paced' ? 1 : 24) * 25,
          interleavedQueryItems: 1,
          queriedItems: 1,
          queriedFirstId: 'refresh-write-0-0',
          queriedFirstBodyBlocks: 0,
          jsonFeeds: feedCount,
          jsonEntries: 0,
          jsonSaves: 1,
          workerEnabled: true,
          adapterAttached: true,
          mainDatabaseClosed: true,
          threadId: 1,
          workerStartCount: 0,
          callCount: feedCount + 3,
          completedCallCount: feedCount + 3,
          successfulCallCount: feedCount + 3,
          failedCallCount: 0,
          attemptCount: feedCount + 3,
          upsertCallCount: feedCount,
          upsertEntryCount: expectedEntries,
          calls: { applyEntryCommands: feedCount, flush: 1, queryEntries: 2 },
          applyEntryCommandCalls: feedCount,
          flushCalls: 1,
          queryCalls: 2
        },
        failures: [],
        passed: true
      };
    }));
    return {
      passed: true,
      failures: [],
      scenarios,
      configuration: {
        feedCounts: [100, 300],
        modes: ['paced', 'burst'],
        burstBatchSize: 24,
        entriesPerFeed: 25,
        maxFeedUpsertMs: 50,
        maxEventLoopDelayMs: 50,
        warmup: { feedCount: 4, entriesPerFeed: 25, perScenario: true, includedInMetrics: false }
      }
    };
  }
  if (run.name.startsWith('refresh-soak-')) {
    const warmupRssMiB = [175.5, 210, 235, 249, 253, 254.4, 254.5, 254.86, 254.88, 254.91, 254.92];
    const warmupIterations = warmupRssMiB.map((rssMiB, index) => ({
      iteration: index + 1,
      passed: true,
      memory: { rssBytes: rssMiB * 1024 * 1024 }
    }));
    const measuredRssMiB = [255, 255.1, 255.08, 255.12, 255.15];
    const iterations = Array.from({ length: 5 }, (_value, index) => ({
      iteration: warmupIterations.length + index + 1,
      measuredIteration: index + 1,
      passed: true,
      memory: { rssBytes: measuredRssMiB[index] * 1024 * 1024 }
    }));
    return {
      passed: true,
      failures: [],
      warmup: {
        passed: true,
        plateau: {
          stable: true,
          detectedAtIteration: warmupIterations.length,
          sampleCount: 4,
          maxPositiveJumpBytes: 0.03 * 1024 * 1024,
          endpointGrowthBytes: 0.06 * 1024 * 1024,
          theilSenSlopeBytesPerIteration: 0.02 * 1024 * 1024,
          rangeBytes: 0.06 * 1024 * 1024
        },
        iterations: warmupIterations
      },
      iterations,
      configuration: {
        adaptiveWarmup: true,
        minWarmupIterations: 5,
        maxWarmupIterations: 50,
        measuredIterations: 5,
        maxTotalIterations: 55,
        plateauWindow: 4,
        plateauMaxPositiveJumpMiB: 1,
        plateauMaxEndpointGrowthMiB: 1,
        plateauMaxTheilSenSlopeMiBPerIteration: 0.25,
        candidateRssMaxPositiveJumpMiB: 1,
        feedCount: 300,
        entriesPerFeed: 4,
        concurrency: 24,
        maxHeapGrowthMiB: 32,
        maxRssPeakGrowthMiB: 96,
        measuredRssMaxEndpointGrowthMiB: 4,
        measuredRssMaxTheilSenSlopeMiBPerIteration: 0.5,
        measuredRssMaxPeakGrowthMiB: 6,
        measuredRssMaxPositiveJumpMiB: 4,
        monotonicNoiseMiB: 1
      },
      memory: {
        warmupSamples: warmupRssMiB.map((rssMiB) => ({ rssMiB })),
        samples: measuredRssMiB.map((rssMiB) => ({ rssMiB })),
        rssPeakGrowthMiB: 79.42,
        rssMeasuredEndpointGrowthMiB: 0.23,
        rssMeasuredTheilSenSlopeMiBPerIteration: 0.06,
        rssMeasuredPeakGrowthMiB: 0.23,
        rssMeasuredMaxPositiveJumpMiB: 0.1
      }
    };
  }
  const [, , performanceMode, trigger] = run.name.split('-');
  const rawSamples = overlapRawSamples();
  return {
    formalFullScope: true,
    developmentOnly: true,
    evidenceClass: 'synthetic',
    passed: true,
    productThresholdsSatisfied: true,
    productGatesPassed: true,
    runStatus: 'valid',
    runValid: true,
    environmentQualification: { qualified: true },
    formalFeedTargetMatched: false,
    formalUpsertTargetMatched: true,
    releaseEvidenceEligible: false,
    interactionPerformance: { passed: true, status: 'valid', failures: [], environmentQualified: true },
    networkHealth: {
      passed: true,
      releaseThresholdPassed: false,
      minimumSuccessfulCount: 300,
      minimumSuccessRate: 1,
      realNetworkRequestedCount: 0,
      localFixtureRequestedCount: 2,
      synthetic: {
        requestedCount: 300,
        resultCount: 300,
        successfulCount: 300,
        failedCount: 0,
        successRate: 1,
        failureCodes: {},
        failedFeeds: []
      },
      failures: []
    },
    failures: [],
    configuration: {
      scoped: false,
      partial: false,
      synthetic: true,
      developmentOnly: true,
      syntheticFeedCount: 300,
      syntheticOpmlFeedCount: 298,
      refreshedFeeds: 300,
      opmlRefreshFeeds: 298,
      imageFixtureRefreshFeeds: 1,
      communityFixtureRefreshFeeds: 1,
      localFixtureRequestedCount: 2,
      refreshableFeeds: 300,
      seededCachedEntries: 2_000,
      performanceMode,
      trigger,
      interactionMs: 12_000,
      completionTimeoutMs: 30 * 60_000,
      feedTimeoutMs: 12_000,
      overriddenGateThresholds: [],
      thresholds: {
        interactionMs: 12_000,
        completionTimeoutMs: 30 * 60_000,
        feedTimeoutMs: 12_000,
        seedEntryCount: 2_000,
        minimumFormalFeeds: 300,
        minimumClickSamples: 12,
        minimumViewSwitchSamples: 6,
        minimumSettingsSamples: 4,
        minimumFocusSamples: 20,
        minimumFormalUpsertEntries: 300,
        minimumDecodedThumbnails: 6,
        minimumReconciliationFrameSamples: 2,
        maximumInteractionP95Ms: 100,
        maximumRendererLongTaskMs: 50,
        maximumScrollFrameP95Ms: 20,
        maximumMainEventLoopP95Ms: 25,
        maximumMainEventLoopDelayMs: 50
      }
    },
    metrics: overlapMetrics(trigger, rawSamples),
    rawSamples,
    imageFixtureRequests: {
      total: 3,
      paths: { '/fixture-0.png': 1, '/fixture-1.jpg': 1, '/fixture-2.webp': 1 },
      statuses: { 200: 3 },
      events: [
        { path: '/fixture-0.png', routeKind: 'image', fixtureKind: 'png', actualFixtureKind: 'png', contentType: 'image/png', bodyBytes: 1_024, completed: true, status: 200 },
        { path: '/fixture-1.jpg', routeKind: 'image', fixtureKind: 'jpeg', actualFixtureKind: 'jpeg', contentType: 'image/jpeg', bodyBytes: 1_024, completed: true, status: 200 },
        { path: '/fixture-2.webp', routeKind: 'image', fixtureKind: 'webp', actualFixtureKind: 'webp', contentType: 'image/webp', bodyBytes: 1_024, completed: true, status: 200 }
      ],
      successful: 3,
      failed: 0,
      status499: 0,
      status503: 0,
      successRate: 1
    },
    futureRealOpmlDiagnostic: { ignoredBySyntheticGate: true }
  };
}

test('refresh overlap Main heartbeat stays referenced during measurement', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../perf/refresh-overlap-perf.js'), 'utf8');
  assert.match(source, /__tidingsRefreshOverlapTimer = setInterval\(/);
  assert.doesNotMatch(source, /__tidingsRefreshOverlapTimer\.unref/);
});

test('builds the fixed full refresh matrix and strips inherited weakening overrides', (t) => {
  const reportDirectory = temporaryDirectory(t);
  const baseEnv = {
    PATH: process.env.PATH,
    TIDINGS_REFRESH_WRITE_FEED_COUNTS: '1',
    TIDINGS_REFRESH_SOAK_ITERATIONS: '1',
    TIDINGS_REFRESH_OVERLAP_INTERACTION_MS: '1000',
    TIDINGS_REFRESH_OVERLAP_MIN_CLICKS: '4',
    TIDINGS_REFRESH_OVERLAP_MAX_MAIN_EVENT_LOOP_DELAY_MS: '999',
    TIDINGS_PERFORMANCE_MODE: 'low',
    TIDINGS_OPML: '/tmp/smaller.opml',
    TIDINGS_DATA_DIR: '/tmp/shared-data'
  };
  const { runs, removed } = buildGateRuns(reportDirectory, baseEnv);

  assert.deepEqual(runs.map((run) => run.name), [
    'refresh-write',
    'refresh-soak-1',
    'refresh-soak-2',
    'refresh-soak-3',
    'refresh-overlap-low-manual',
    'refresh-overlap-low-auto',
    'refresh-overlap-balanced-manual',
    'refresh-overlap-balanced-auto',
    'refresh-overlap-performance-manual',
    'refresh-overlap-performance-auto'
  ]);
  assert.deepEqual(runs[0].args, ['tests/perf/refresh-write-perf.js']);
  assert.deepEqual(runs[1].args, ['--expose-gc', 'tests/perf/refresh-soak-perf.js']);
  assert.deepEqual(runs[2].args, ['--expose-gc', 'tests/perf/refresh-soak-perf.js']);
  assert.deepEqual(runs[3].args, ['--expose-gc', 'tests/perf/refresh-soak-perf.js']);
  assert.equal(runs[0].timeoutMs, 5 * 60_000);
  assert.equal(runs[1].timeoutMs, 10 * 60_000);
  assert.equal(runs[4].timeoutMs, 35 * 60_000);
  assert.ok(removed.includes('TIDINGS_REFRESH_OVERLAP_INTERACTION_MS'));
  for (const run of runs) {
    assert.equal(run.env.TIDINGS_REFRESH_WRITE_FEED_COUNTS, undefined);
    assert.equal(run.env.TIDINGS_REFRESH_SOAK_ITERATIONS, undefined);
    assert.equal(run.env.TIDINGS_REFRESH_OVERLAP_INTERACTION_MS, undefined);
    assert.equal(run.env.TIDINGS_REFRESH_OVERLAP_MIN_CLICKS, undefined);
    assert.equal(run.env.TIDINGS_REFRESH_OVERLAP_MAX_MAIN_EVENT_LOOP_DELAY_MS, undefined);
    assert.equal(run.env.TIDINGS_OPML, undefined);
    assert.equal(run.env.TIDINGS_DATA_DIR, undefined);
    assert.equal(path.dirname(run.reportPath), reportDirectory);
  }
  for (const run of runs.slice(4)) {
    assert.equal(run.env.TIDINGS_REFRESH_OVERLAP_SYNTHETIC_FEEDS, '300');
    assert.equal(run.env.TIDINGS_PERFORMANCE_MODE, run.name.split('-')[2]);
    assert.equal(run.env.TIDINGS_REFRESH_OVERLAP_TRIGGER, run.name.split('-')[3]);
  }
});

test('continues after a child failure, preserves every report path, and returns a failing summary', (t) => {
  const reportDirectory = temporaryDirectory(t);
  const plannedRuns = buildGateRuns(reportDirectory, {}).runs;
  const calls = [];
  const failuresAtCallCounts = [];
  let output = '';
  const summary = runRefreshGate({
    reportDirectory,
    baseEnv: {},
    output: { write: (chunk) => { output += chunk; } },
    onFailure() {
      failuresAtCallCounts.push(calls.length);
    },
    spawnSyncImpl(command, args, options) {
      const reportPath = [
        options.env.TIDINGS_REFRESH_WRITE_REPORT,
        options.env.TIDINGS_REFRESH_SOAK_REPORT,
        options.env.TIDINGS_REFRESH_OVERLAP_REPORT
      ].find(Boolean);
      const run = plannedRuns.find((candidate) => candidate.reportPath === reportPath);
      calls.push({ command, args, options, run });
      fs.writeFileSync(reportPath, JSON.stringify(passingReport(run)));
      return { status: run.name === 'refresh-soak-2' ? 7 : 0, signal: null };
    }
  });

  assert.equal(calls.length, 10);
  assert.equal(summary.passed, false);
  assert.equal(summary.releaseEvidenceEligible, false);
  assert.equal(summary.results[2].exitCode, 7);
  assert.equal(summary.results[2].passed, false);
  assert.equal(summary.results.filter((result) => result.passed).length, 9);
  assert.deepEqual(failuresAtCallCounts, [3]);
  assert.equal(calls.every(({ options, run }) => (
    options.timeout === run.timeoutMs && options.killSignal === 'SIGTERM'
  )), true);
  assert.deepEqual(summary.reports, plannedRuns.map((run) => run.reportPath));
  assert.equal(fs.existsSync(summary.summaryPath), true);
  for (const reportPath of summary.reports) assert.match(output, new RegExp(reportPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('fails closed with an explicit diagnostic when a child gate times out', (t) => {
  const reportDirectory = temporaryDirectory(t);
  const plannedRuns = buildGateRuns(reportDirectory, {}).runs;
  const summary = runRefreshGate({
    reportDirectory,
    baseEnv: {},
    output: { write() {} },
    spawnSyncImpl(_command, _args, options) {
      const reportPath = [
        options.env.TIDINGS_REFRESH_WRITE_REPORT,
        options.env.TIDINGS_REFRESH_SOAK_REPORT,
        options.env.TIDINGS_REFRESH_OVERLAP_REPORT
      ].find(Boolean);
      const run = plannedRuns.find((candidate) => candidate.reportPath === reportPath);
      if (run.name === 'refresh-soak-1') {
        const error = new Error('spawnSync timed out');
        error.code = 'ETIMEDOUT';
        return { status: null, signal: 'SIGTERM', error };
      }
      fs.writeFileSync(reportPath, JSON.stringify(passingReport(run)));
      return { status: 0, signal: null };
    }
  });

  const timedOut = summary.results.find((result) => result.name === 'refresh-soak-1');
  assert.equal(summary.passed, false);
  assert.equal(timedOut.passed, false);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.timeoutMs, 10 * 60_000);
  assert.equal(timedOut.executionError, 'timed out after 600000ms');
  assert.deepEqual(timedOut.validationErrors, ['child did not write its report']);
});

test('fails a zero-exit child when its report weakens the fixed product gate', (t) => {
  const reportDirectory = temporaryDirectory(t);
  const plannedRuns = buildGateRuns(reportDirectory, {}).runs;
  const summary = runRefreshGate({
    reportDirectory,
    baseEnv: {},
    output: { write() {} },
    spawnSyncImpl(_command, _args, options) {
      const reportPath = [
        options.env.TIDINGS_REFRESH_WRITE_REPORT,
        options.env.TIDINGS_REFRESH_SOAK_REPORT,
        options.env.TIDINGS_REFRESH_OVERLAP_REPORT
      ].find(Boolean);
      const run = plannedRuns.find((candidate) => candidate.reportPath === reportPath);
      const report = passingReport(run);
      if (run.name === 'refresh-overlap-low-manual') {
        report.configuration.thresholds.interactionMs = 1_000;
        report.releaseEvidenceEligible = true;
      }
      fs.writeFileSync(reportPath, JSON.stringify(report));
      return { status: 0, signal: null };
    }
  });

  const weakened = summary.results.find((result) => result.name === 'refresh-overlap-low-manual');
  assert.equal(summary.passed, false);
  assert.equal(weakened.passed, false);
  assert.match(weakened.validationErrors.join('\n'), /interaction duration fell below 12000ms/);
  assert.match(weakened.validationErrors.join('\n'), /must never be release evidence/);
});

test('rejects partial or scoped synthetic overlap reports even when their summary says passed', () => {
  const run = { name: 'refresh-overlap-low-manual' };
  assert.deepEqual(validateRunReport(run, passingReport(run)), []);

  for (const [name, corrupt] of [
    ['formal full scope', (report) => { report.formalFullScope = false; }],
    ['partial configuration', (report) => { report.configuration.partial = true; }],
    ['scoped configuration', (report) => { report.configuration.scoped = true; report.metrics.refresh.scoped = true; }]
  ]) {
    const report = structuredClone(passingReport(run));
    corrupt(report);
    assert.notDeepEqual(validateRunReport(run, report), [], name);
  }
});

test('requires complete synthetic overlap metrics and the available raw sample arrays', () => {
  const run = { name: 'refresh-overlap-balanced-auto' };
  assert.deepEqual(validateRunReport(run, passingReport(run)), []);

  for (const [name, corrupt] of [
    ['metrics', (report) => { delete report.metrics; }],
    ['renderer long-task events', (report) => { delete report.metrics.rendererLongTasks.events; }],
    ['thumbnail decode events', (report) => { delete report.metrics.refreshActiveImages.events; }],
    ['reconciliation frame samples', (report) => { delete report.metrics.refreshCompletionReconciliation.settledFrameIntervals; }],
    ['reconciliation long tasks', (report) => { delete report.metrics.refreshCompletionReconciliation.longTasks; }],
    ['focus Main rounds', (report) => { delete report.metrics.mainEventLoopDelayPhases.focus.rounds; }],
    ['Main measurement identity', (report) => { delete report.metrics.mainEventLoopDelayPhases.interaction.measurement; }],
    ['image fixture events', (report) => { delete report.imageFixtureRequests.events; }],
    ['raw samples', (report) => { delete report.rawSamples; }],
    ['raw click samples', (report) => { delete report.rawSamples.click; }],
    ['raw focus rounds', (report) => { delete report.rawSamples.focusRounds; }],
    ['raw refresh results', (report) => { delete report.rawSamples.refreshResults; }],
    ['refresh result mismatch sets', (report) => { delete report.metrics.refresh.missingResultFeedIds; }],
    ['feed network worker metrics', (report) => { delete report.metrics.feedNetwork; }],
    ['feed parser worker metrics', (report) => { delete report.metrics.feedParser; }]
  ]) {
    const report = structuredClone(passingReport(run));
    corrupt(report);
    assert.notDeepEqual(validateRunReport(run, report), [], name);
  }
});

test('revalidates every synthetic overlap interaction and Main synchronous-operation gate from detailed metrics', () => {
  const run = { name: 'refresh-overlap-performance-manual' };
  const asyncWallClockReport = structuredClone(passingReport(run));
  asyncWallClockReport.metrics.mainLongOperations = [{
    name: 'startCacheEnforcementTask',
    startedAtEpochMs: 1_000,
    endedAtEpochMs: 1_200,
    durationMs: 200,
    asyncWallClock: true,
    rejected: false
  }];
  assert.deepEqual(validateRunReport(run, asyncWallClockReport), []);
  const corruptions = [
    ['click', (report) => { report.metrics.clickToVisibleFrame.all.p95Ms = 100; }],
    ['query', (report) => { report.metrics.queryEntriesIpc.samples = 11; }],
    ['view', (report) => { report.metrics.communityArticleSwitch.p95Ms = 100; }],
    ['settings', (report) => { report.metrics.settingsClickToVisible.samples = 3; }],
    ['focus', (report) => { report.metrics.browserWindowRefocusApproximation.misses.push({ reason: 'timeout' }); }],
    ['scroll', (report) => { report.metrics.warmScrollFrame.p95Ms = 20.01; }],
    ['Main synchronous operation', (report) => {
      report.metrics.mainLongOperations = [{
        name: 'refreshAll',
        startedAtEpochMs: 1_000,
        endedAtEpochMs: 1_051,
        durationMs: 51
      }];
    }],
    ['Renderer long task', (report) => {
      report.metrics.rendererLongTasks.count = 1;
      report.metrics.rendererLongTasks.maxMs = 51;
      report.metrics.rendererLongTasks.durationsMs = [51];
      report.metrics.rendererLongTasks.events = [{ durationMs: 51, phases: ['interaction'] }];
    }],
    ['raw click p95', (report) => { report.rawSamples.click[report.rawSamples.click.length - 1] = 101; }],
    ['raw query p95', (report) => { report.rawSamples.query[report.rawSamples.query.length - 1] = 101; }],
    ['raw view p95', (report) => { report.rawSamples.view[report.rawSamples.view.length - 1] = 101; }],
    ['raw settings p95', (report) => { report.rawSamples.settings[report.rawSamples.settings.length - 1] = 101; }],
    ['raw focus p95', (report) => {
      report.rawSamples.focus[report.rawSamples.focus.length - 1] = 101;
      report.rawSamples.focusRounds[report.rawSamples.focusRounds.length - 1].refocusMs = 101;
    }],
    ['raw scroll p95', (report) => { report.rawSamples.scrollFrame.fill(21); }]
  ];
  for (const [name, corrupt] of corruptions) {
    const report = structuredClone(passingReport(run));
    corrupt(report);
    assert.notDeepEqual(validateRunReport(run, report), [], name);
  }
});

test('recomputes overlap raw thumbnail, reconciliation, and focus Main evidence', () => {
  const run = { name: 'refresh-overlap-low-auto' };
  const corruptions = [
    ['thumbnail aggregate', (report) => { report.metrics.refreshActiveImages.decodedThumbnailCount = 7; }],
    ['thumbnail binding', (report) => { report.metrics.refreshActiveImages.events[0].currentEntryId = 'stale-entry'; }],
    ['fixture response interrupted', (report) => { report.imageFixtureRequests.events[0].completed = false; report.imageFixtureRequests.events[0].status = 499; }],
    ['fixture MIME mismatch', (report) => { report.imageFixtureRequests.events[1].contentType = 'image/png'; }],
    ['fixture body magic mismatch', (report) => { report.imageFixtureRequests.events[2].actualFixtureKind = 'png'; }],
    ['Main measurement generation', (report) => {
      report.metrics.mainEventLoopDelayPhases.interaction.measurement.generation =
        report.metrics.mainEventLoopDelayPhases.focus.measurement.generationEnd;
    }],
    ['Main measurement overlap', (report) => {
      report.metrics.mainEventLoopDelayPhases.refreshTailAndCompletion.measurement.startedAtEpochMs =
        report.metrics.mainEventLoopDelayPhases.interaction.measurement.endedAtEpochMs - 1;
    }],
    ['reconciliation frame p95', (report) => {
      report.metrics.refreshCompletionReconciliation.settledFrameIntervals = [16, 21];
      report.metrics.refreshCompletionReconciliation.frameInterval.p95Ms = 16;
    }],
    ['reconciliation long task', (report) => {
      report.metrics.refreshCompletionReconciliation.longTasks = [{ durationMs: 51, phases: ['reconciliation'] }];
    }],
    ['focus Main rounds', (report) => {
      report.metrics.mainEventLoopDelayPhases.focus.rounds.at(-1).maxMs = 51;
    }]
  ];
  for (const [name, corrupt] of corruptions) {
    const report = structuredClone(passingReport(run));
    corrupt(report);
    assert.notDeepEqual(validateRunReport(run, report), [], name);
  }
});

test('validates the complete 300-feed result set and refresh lifecycle aggregates', () => {
  const run = { name: 'refresh-overlap-balanced-manual' };
  const corruptions = [
    ['fixture composition', (report) => { report.configuration.syntheticOpmlFeedCount = 297; }],
    ['result count', (report) => { report.metrics.refresh.resultCount = 299; }],
    ['result totals', (report) => { report.metrics.refresh.ok = 299; }],
    ['result set', (report) => { report.metrics.refresh.missingResultFeedIds.push('missing-feed'); }],
    ['start lifecycle', (report) => { report.metrics.refresh.start.total = 299; }],
    ['done lifecycle', (report) => { report.metrics.refresh.done.lastResult.completed = 299; }],
    ['progress monotonicity', (report) => { report.metrics.refresh.progressCompletedMonotonic = false; }],
    ['refresh call scope', (report) => { report.metrics.refresh.calls[0].scoped = true; }],
    ['storage results', (report) => { report.metrics.entryStorage.upsertEntryCount = 299; }],
    ['network request count', (report) => { report.metrics.feedNetwork.callCount = 299; }],
    ['network unsettled request', (report) => { report.metrics.feedNetwork.completedCount = 299; }],
    ['network worker response count', (report) => { report.metrics.feedNetwork.workerResponseCount = 299; }],
    ['network worker id missing', (report) => { report.metrics.feedNetwork.workerThreadIds = []; }],
    ['network worker id is Main', (report) => { report.metrics.feedNetwork.workerThreadIds = [0]; }],
    ['multiple network workers', (report) => { report.metrics.feedNetwork.workerThreadIds = [2, 3]; }]
    ,['parser result count', (report) => { report.metrics.feedParser.doneCount = 299; }]
    ,['parser record accounting', (report) => { report.metrics.feedParser.recordEndCount = 599; }]
    ,['parser oversized chunk', (report) => { report.metrics.feedParser.maxChunkBytes = 65_537; }]
    ,['parser invalid chunk', (report) => { report.metrics.feedParser.invalidChunkCount = 1; }]
    ,['parser legacy result', (report) => { report.metrics.feedParser.legacyResultCount = 1; }]
    ,['parser raw timing missing', (report) => { delete report.metrics.feedParser.decodedRecords; }]
    ,['parser raw timing count', (report) => { report.metrics.feedParser.decodedRecords.pop(); }]
    ,['parser raw timing duplicate', (report) => {
      report.metrics.feedParser.decodedRecords[1] = { ...report.metrics.feedParser.decodedRecords[0] };
    }]
    ,['parser raw timing negative', (report) => { report.metrics.feedParser.decodedRecords[0].decodeMs = -1; }]
    ,['parser raw timing NaN', (report) => { report.metrics.feedParser.decodedRecords[0].parseMs = Number.NaN; }]
    ,['parser timing aggregate', (report) => { report.metrics.feedParser.maxDecodeParseMs = 1; }]
    ,['parser timing threshold', (report) => {
      report.metrics.feedParser.decodedRecords[0].totalMs = 26;
      report.metrics.feedParser.maxDecodeParseMs = 26;
    }]
    ,['parser record byte threshold', (report) => {
      report.metrics.feedParser.decodedRecords[0].byteLength = 2 * 1024 * 1024 + 1;
      report.metrics.feedParser.maxRecordBytes = 2 * 1024 * 1024 + 1;
    }]
    ,['large Folo overlap fixture', (report) => { report.metrics.feedParser.largeFoloFixture.finalMarkerPresent = false; }]
    ,['parser Main thread id', (report) => { report.metrics.feedParser.workerThreadIds = [0]; }]
    ,['too many active parser tasks', (report) => { report.metrics.feedParser.maxActiveTaskCount = 3; }]
    ,['duplicate raw result id', (report) => {
      report.rawSamples.refreshResults[299].feedId = report.rawSamples.refreshResults[0].feedId;
    }]
  ];
  for (const [name, corrupt] of corruptions) {
    const report = structuredClone(passingReport(run));
    corrupt(report);
    assert.notDeepEqual(validateRunReport(run, report), [], name);
  }
});

test('revalidates refresh-write scenarios from their most detailed retained metrics', () => {
  const run = { name: 'refresh-write' };
  assert.deepEqual(validateRunReport(run, passingReport(run)), []);

  for (const [name, corrupt] of [
    ['missing metrics', (report) => { delete report.scenarios[0].metrics; }],
    ['upsert maximum', (report) => { report.scenarios[0].metrics.perFeedUpsertMs.maxMs = 50.01; }],
    ['upsert sample count', (report) => { report.scenarios[0].metrics.perFeedUpsertMs.samples = 99; }],
    ['event-loop maximum', (report) => { report.scenarios[0].metrics.eventLoop.maxMs = 50.01; }],
    ['entry total', (report) => { report.scenarios[0].verification.upsertEntryCount -= 1; }],
    ['worker call total', (report) => { report.scenarios[0].verification.completedCallCount -= 1; }],
    ['scenario failures', (report) => { report.scenarios[0].failures.push('hidden failure'); }]
  ]) {
    const report = structuredClone(passingReport(run));
    corrupt(report);
    assert.notDeepEqual(validateRunReport(run, report), [], name);
  }
});

test('rejects every adaptive soak threshold or sample-count downgrade in a passing report', () => {
  const run = { name: 'refresh-soak-1' };
  assert.deepEqual(validateRunReport(run, passingReport(run)), []);

  const weakenings = [
    ['minimum warmup', (report) => { report.configuration.minWarmupIterations = 4; }],
    ['maximum warmup', (report) => { report.configuration.maxWarmupIterations = 51; }],
    ['measured count', (report) => { report.iterations.pop(); report.memory.samples.pop(); }],
    ['plateau positive jump', (report) => { report.configuration.plateauMaxPositiveJumpMiB = 1.01; }],
    ['plateau endpoint', (report) => { report.configuration.plateauMaxEndpointGrowthMiB = 1.01; }],
    ['plateau slope', (report) => { report.configuration.plateauMaxTheilSenSlopeMiBPerIteration = 0.26; }],
    ['candidate jump', (report) => { report.configuration.candidateRssMaxPositiveJumpMiB = 1.01; }],
    ['observed plateau positive jump', (report) => { report.warmup.plateau.maxPositiveJumpBytes = 1.01 * 1024 * 1024; }],
    ['observed plateau endpoint', (report) => { report.warmup.plateau.endpointGrowthBytes = 1.01 * 1024 * 1024; }],
    ['observed plateau slope', (report) => { report.warmup.plateau.theilSenSlopeBytesPerIteration = 0.26 * 1024 * 1024; }],
    ['RSS peak budget', (report) => { report.configuration.maxRssPeakGrowthMiB = 97; }],
    ['endpoint threshold', (report) => { report.configuration.measuredRssMaxEndpointGrowthMiB = 4.1; }],
    ['slope threshold', (report) => { report.configuration.measuredRssMaxTheilSenSlopeMiBPerIteration = 0.51; }],
    ['peak-growth threshold', (report) => { report.configuration.measuredRssMaxPeakGrowthMiB = 6.1; }],
    ['jump threshold', (report) => { report.configuration.measuredRssMaxPositiveJumpMiB = 4.1; }]
  ];
  for (const [name, weaken] of weakenings) {
    const report = structuredClone(passingReport(run));
    weaken(report);
    assert.notDeepEqual(validateRunReport(run, report), [], name);
  }
});

test('recomputes adaptive soak gates from raw iteration samples and rejects reordered or falsified reports', () => {
  const run = { name: 'refresh-soak-1' };
  const corruptions = [
    ['measured ordering', (report) => { report.iterations[0].iteration = 10; }],
    ['plateau samples', (report) => { report.warmup.iterations.at(-2).memory.rssBytes += 2 * 1024 * 1024; }],
    ['measured slope', (report) => { report.iterations.forEach((item, index) => { item.memory.rssBytes += index * 0.8 * 1024 * 1024; }); }],
    ['all-time peak', (report) => { report.warmup.iterations[4].memory.rssBytes = report.warmup.iterations[0].memory.rssBytes + 97 * 1024 * 1024; }]
  ];
  for (const [name, corrupt] of corruptions) {
    const report = structuredClone(passingReport(run));
    corrupt(report);
    assert.notDeepEqual(validateRunReport(run, report), [], name);
  }
});

test('accepts CLI or environment report directories only under temporary roots', (t) => {
  const temporaryRoot = temporaryDirectory(t);
  const environmentDirectory = path.join(temporaryRoot, 'from-environment');
  const cliDirectory = path.join(temporaryRoot, 'from-cli');
  assert.equal(parseReportDirectoryArgument(['--report-dir', '/tmp/tidings-gate']), '/tmp/tidings-gate');
  assert.equal(parseReportDirectoryArgument(['--report-dir=/tmp/tidings-gate']), '/tmp/tidings-gate');
  assert.throws(() => parseReportDirectoryArgument(['--feeds=1']), /unknown refresh gate argument/);
  assert.equal(resolveReportDirectory({
    env: { TIDINGS_REFRESH_GATE_REPORT_DIR: environmentDirectory },
    temporaryRoot
  }), environmentDirectory);
  assert.equal(resolveReportDirectory({
    argv: ['--report-dir', cliDirectory],
    env: { TIDINGS_REFRESH_GATE_REPORT_DIR: environmentDirectory },
    temporaryRoot
  }), cliDirectory);
  assert.equal(assertTemporaryReportDirectory('/tmp/tidings-gate'), path.resolve('/tmp/tidings-gate'));
  assert.throws(() => assertTemporaryReportDirectory('/home/reader/tidings-gate'), /must stay under a temporary directory/);
});

test('rejects repository-local TMPDIR roots and symbolic-link report paths', (t) => {
  const temporaryRoot = temporaryDirectory(t);
  const target = path.join(temporaryRoot, 'target');
  const link = path.join(temporaryRoot, 'link');
  fs.mkdirSync(target);
  fs.symlinkSync(target, link, 'dir');

  assert.throws(() => resolveReportDirectory({
    argv: ['--report-dir', path.join(path.resolve(__dirname, '../..'), 'refresh-gate-report')],
    env: {},
    temporaryRoot: path.resolve(__dirname, '../..')
  }), /repository/i);
  assert.throws(() => assertTemporaryReportDirectory(link, [temporaryRoot]), /symbolic link/i);
});

test('reserves explicit report directories atomically to prevent concurrent collisions', (t) => {
  const temporaryRoot = temporaryDirectory(t);
  const requested = path.join(temporaryRoot, 'explicit-run');

  assert.equal(resolveReportDirectory({
    argv: ['--report-dir', requested],
    env: {},
    temporaryRoot
  }), requested);
  assert.equal(fs.statSync(requested).isDirectory(), true);
  assert.throws(() => resolveReportDirectory({
    argv: ['--report-dir', requested],
    env: {},
    temporaryRoot
  }), /already exists|exclusive|collision/i);
});
