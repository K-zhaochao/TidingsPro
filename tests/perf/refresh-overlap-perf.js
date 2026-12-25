const { _electron: electron } = require('@playwright/test');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { TidingsService, ARTICLE_EXTRACT_VERSION } = require('../../src/main/app-service');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');

const REPO_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_OPML = path.resolve(__dirname, '../fixtures/opml-smoke.xml');
const configuredOpmlPath = path.resolve(process.env.TIDINGS_OPML || DEFAULT_OPML);
const suppliedDataDir = process.env.TIDINGS_DATA_DIR || '';
let dataDir = suppliedDataDir;
const DEFAULT_GATE_THRESHOLDS = Object.freeze({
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
  maximumMainEventLoopP95Ms: 25,
  maximumMainEventLoopDelayMs: 50
});
const interactionMs = integerEnv('TIDINGS_REFRESH_OVERLAP_INTERACTION_MS', DEFAULT_GATE_THRESHOLDS.interactionMs, 1_000, 120_000);
const completionTimeoutMs = integerEnv('TIDINGS_REFRESH_OVERLAP_COMPLETION_TIMEOUT_MS', DEFAULT_GATE_THRESHOLDS.completionTimeoutMs, 10_000, 60 * 60_000);
const feedTimeoutMs = integerEnv('TIDINGS_REFRESH_OVERLAP_FEED_TIMEOUT_MS', DEFAULT_GATE_THRESHOLDS.feedTimeoutMs, 3_000, 30_000);
const seedEntryCount = integerEnv('TIDINGS_REFRESH_OVERLAP_SEED_ENTRIES', DEFAULT_GATE_THRESHOLDS.seedEntryCount, 50, 20_000);
const requestedFeedLimit = integerEnv('TIDINGS_REFRESH_OVERLAP_MAX_FEEDS', 0, 0, 10_000);
const syntheticFeedCount = integerEnv('TIDINGS_REFRESH_OVERLAP_SYNTHETIC_FEEDS', 0, 0, 10_000);
const minimumFormalFeeds = integerEnv('TIDINGS_REFRESH_OVERLAP_MIN_FORMAL_FEEDS', DEFAULT_GATE_THRESHOLDS.minimumFormalFeeds, 1, 10_000);
const minimumClickSamples = integerEnv('TIDINGS_REFRESH_OVERLAP_MIN_CLICKS', DEFAULT_GATE_THRESHOLDS.minimumClickSamples, 4, 200);
const minimumViewSwitchSamples = integerEnv('TIDINGS_REFRESH_OVERLAP_MIN_VIEW_SWITCHES', DEFAULT_GATE_THRESHOLDS.minimumViewSwitchSamples, 4, 100);
const targetMemoryGiB = integerEnv('TIDINGS_REFRESH_OVERLAP_TARGET_MEMORY_GIB', 16, 4, 512);
const allowPartial = process.env.TIDINGS_REFRESH_OVERLAP_ALLOW_PARTIAL === '1';
const fetchIcons = process.env.TIDINGS_REFRESH_OVERLAP_FETCH_ICONS !== '0';
const reportPath = String(process.env.TIDINGS_REFRESH_OVERLAP_REPORT || '').trim();
const performanceMode = String(process.env.TIDINGS_PERFORMANCE_MODE || 'low').trim();
const supportedPerformanceModes = new Set(['low', 'balanced', 'performance']);
const refreshTrigger = String(process.env.TIDINGS_REFRESH_OVERLAP_TRIGGER || 'manual').trim().toLowerCase();
const supportedRefreshTriggers = new Set(['manual', 'auto']);
const autoStartupDelayMs = integerEnv('TIDINGS_REFRESH_OVERLAP_AUTO_STARTUP_DELAY_MS', 3_000, 250, 30_000);
const MAIN_EVENT_LOOP_MIN_PHASE_SAMPLES = 20;
const FOCUS_POST_WINDOW_MS = 250;
const ENVIRONMENT_SIDECAR_INTERVAL_MS = 10;
const ENVIRONMENT_HEARTBEAT_SPIKE_MS = 50;
const minimumSettingsSamples = integerEnv('TIDINGS_REFRESH_OVERLAP_MIN_SETTINGS_CLICKS', DEFAULT_GATE_THRESHOLDS.minimumSettingsSamples, 2, 50);
const minimumFocusSamples = integerEnv('TIDINGS_REFRESH_OVERLAP_MIN_FOCUS_CYCLES', DEFAULT_GATE_THRESHOLDS.minimumFocusSamples, 1, 20);

function defaultSyntheticFeedDelayMs({
  interactionDurationMs = interactionMs,
  feedCount = syntheticFeedCount,
  mode = performanceMode
} = {}) {
  if (Number(feedCount) <= 0) return 25;
  const perHostConcurrency = mode === 'low' ? 1 : (mode === 'performance' ? 4 : 3);
  const networkFeedCount = Math.max(1, Number(feedCount) - 1);
  const focusWindowMs = minimumFocusSamples * FOCUS_POST_WINDOW_MS;
  return Math.max(25, Math.ceil((interactionDurationMs + focusWindowMs + 3_000) * perHostConcurrency / networkFeedCount));
}

const syntheticFeedDelayMs = integerEnv(
  'TIDINGS_REFRESH_OVERLAP_SYNTHETIC_FEED_DELAY_MS',
  defaultSyntheticFeedDelayMs(),
  25,
  30_000
);
const minimumFormalUpsertEntries = integerEnv('TIDINGS_REFRESH_OVERLAP_MIN_UPSERT_ENTRIES', DEFAULT_GATE_THRESHOLDS.minimumFormalUpsertEntries, 1, 100_000);
const maximumMainEventLoopP95Ms = integerEnv('TIDINGS_REFRESH_OVERLAP_MAX_MAIN_EVENT_LOOP_P95_MS', DEFAULT_GATE_THRESHOLDS.maximumMainEventLoopP95Ms, 1, 1_000);
const maximumMainEventLoopDelayMs = integerEnv('TIDINGS_REFRESH_OVERLAP_MAX_MAIN_EVENT_LOOP_DELAY_MS', DEFAULT_GATE_THRESHOLDS.maximumMainEventLoopDelayMs, 1, 1_000);
const minimumDecodedThumbnails = 6;
const minimumReconciliationFrameSamples = 2;
const expectedThumbnailFormats = ['png', 'jpeg', 'webp'];
const maximumInteractionP95Ms = 100;
const maximumRendererLongTaskMs = 50;
const maximumScrollFrameP95Ms = 20;
const TARGET_PLATFORM = 'darwin';
const TARGET_CPU_MODEL = 'Apple M1 Max';
const TARGET_MACOS_VERSION = '26.5.2';
const RELEASE_MIN_REAL_NETWORK_SUCCESS_RATE = 0.8;
const RELEASE_MIN_REAL_NETWORK_SUCCESS_COUNT = 50;
const SYNTHETIC_WEBP_BASE = Buffer.from('UklGRjQAAABXRUJQVlA4ICgAAABwAQCdASoQABAAAgA0JZwCdAFAAAD++pQUduJqwLGmN94WxVSYAAAA', 'base64');
const SYNTHETIC_WEBP = (() => {
  const padding = Buffer.alloc(2048, 0x5a);
  const chunk = Buffer.allocUnsafe(8 + padding.length);
  chunk.write('JUNK', 0, 'ascii');
  chunk.writeUInt32LE(padding.length, 4);
  padding.copy(chunk, 8);
  const image = Buffer.concat([SYNTHETIC_WEBP_BASE, chunk]);
  image.writeUInt32LE(image.length - 8, 4);
  return image;
})();
let mainEventLoopMeasurementGeneration = 0;

if (!supportedPerformanceModes.has(performanceMode)) {
  throw new Error(`TIDINGS_PERFORMANCE_MODE must be one of low, balanced, performance; received ${performanceMode || '(empty)'}`);
}
if (!supportedRefreshTriggers.has(refreshTrigger)) {
  throw new Error(`TIDINGS_REFRESH_OVERLAP_TRIGGER must be one of manual, auto; received ${refreshTrigger || '(empty)'}`);
}
if (syntheticFeedCount > 0 && syntheticFeedCount < 3) {
  throw new Error('TIDINGS_REFRESH_OVERLAP_SYNTHETIC_FEEDS must be 0 or at least 3 total refresh feeds, including the image fixture');
}
if (refreshTrigger === 'auto' && requestedFeedLimit > 0) {
  throw new Error('TIDINGS_REFRESH_OVERLAP_MAX_FEEDS cannot scope the real startup Due Pump; use TIDINGS_REFRESH_OVERLAP_SYNTHETIC_FEEDS for bounded auto diagnostics');
}
if (syntheticFeedCount > 0 && requestedFeedLimit > 0) {
  throw new Error('TIDINGS_REFRESH_OVERLAP_SYNTHETIC_FEEDS and TIDINGS_REFRESH_OVERLAP_MAX_FEEDS cannot be combined');
}
const IMAGE_FIXTURES = [
  { path: path.join(REPO_ROOT, 'tests/fixtures/pattern.png'), contentType: 'image/png', kind: 'png' },
  { path: path.join(REPO_ROOT, 'tests/fixtures/pattern.jpg'), contentType: 'image/jpeg', kind: 'jpeg' },
  { body: SYNTHETIC_WEBP, contentType: 'image/webp', kind: 'webp' }
];

function imageKindFromBuffer(value) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value || []);
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'jpeg';
  if (body.length >= 12 && body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return '';
}

function imageFixtureRequestFailures(stats = {}) {
  const events = Array.isArray(stats.events) ? stats.events.filter((event) => event.routeKind === 'image') : [];
  const failures = [];
  for (const kind of expectedThumbnailFormats) {
    const matching = events.filter((event) => event.fixtureKind === kind);
    if (!matching.length) {
      failures.push(`no ${kind.toUpperCase()} fixture request was observed`);
      continue;
    }
    if (matching.some((event) => event.completed !== true || event.status !== 200)) {
      failures.push(`${kind.toUpperCase()} fixture request did not finish with HTTP 200`);
    }
    if (matching.some((event) => event.actualFixtureKind !== kind)) {
      failures.push(`${kind.toUpperCase()} fixture body magic did not match its declared format`);
    }
    const expectedContentType = `image/${kind}`;
    if (matching.some((event) => event.contentType !== expectedContentType)) {
      failures.push(`${kind.toUpperCase()} fixture Content-Type did not match ${expectedContentType}`);
    }
    if (matching.some((event) => !Number.isInteger(event.bodyBytes) || event.bodyBytes <= 0)) {
      failures.push(`${kind.toUpperCase()} fixture response body was empty`);
    }
  }
  if (events.some((event) => event.status === 499)) failures.push('image fixture server recorded an incomplete HTTP response');
  if (events.some((event) => event.status === 503)) failures.push('image fixture server recorded an HTTP 503 response');
  return failures;
}

function integerEnv(name, fallback, minimum, maximum) {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(parsed)));
}

function percentile(values, ratio) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function rounded(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : null;
}

function distribution(values) {
  return {
    samples: values.length,
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    maxMs: values.length ? Math.max(...values) : null
  };
}

function reportDistribution(stats) {
  return {
    samples: stats.samples,
    p50Ms: rounded(stats.p50Ms),
    p95Ms: rounded(stats.p95Ms),
    maxMs: rounded(stats.maxMs)
  };
}

function summarizeFocusAttempts(samples = [], misses = [], attempts = samples.length + misses.length) {
  const safeAttempts = Math.max(0, Number(attempts) || 0);
  const successes = samples.length;
  return {
    attempts: safeAttempts,
    successes,
    missRate: safeAttempts ? misses.length / safeAttempts : null
  };
}

function evaluateFocusFailures(focusApproximation = {}) {
  const samples = Array.isArray(focusApproximation.samples) ? focusApproximation.samples : [];
  const misses = Array.isArray(focusApproximation.misses) ? focusApproximation.misses : [];
  const stats = distribution(samples);
  const failures = [];
  if (samples.length < minimumFocusSamples) {
    failures.push(`only ${samples.length} BrowserWindow refocus overlap samples were collected; expected at least ${minimumFocusSamples}`);
  }
  if (misses.length) {
    failures.push(`${misses.length} BrowserWindow focus attempts missed during refresh overlap`);
  }
  if (stats.p95Ms !== null && stats.p95Ms >= maximumInteractionP95Ms) {
    failures.push(`BrowserWindow refocus p95 ${rounded(stats.p95Ms)}ms must be below ${maximumInteractionP95Ms}ms`);
  }
  return { failures, stats };
}

function summarizeEnvironmentQualification(focusRounds = [], sidecar = {}) {
  const windows = focusRounds
    .filter((round) => Number.isFinite(round?.startedAtEpochMs) && Number.isFinite(round?.endedAtEpochMs))
    .map((round, index) => ({
      round: Number(round.round) || index + 1,
      startedAtEpochMs: round.startedAtEpochMs,
      endedAtEpochMs: round.endedAtEpochMs
    }));
  const samples = (Array.isArray(sidecar.samples) ? sidecar.samples : []).filter((sample) => (
    Number.isFinite(sample?.atEpochMs)
    && windows.some((window) => sample.atEpochMs >= window.startedAtEpochMs && sample.atEpochMs <= window.endedAtEpochMs)
  ));
  const summarizeValues = (values) => reportDistribution(distribution(values.filter(Number.isFinite)));
  const rounds = windows.map((window) => {
    const roundSamples = samples.filter((sample) => (
      sample.atEpochMs >= window.startedAtEpochMs && sample.atEpochMs <= window.endedAtEpochMs
    ));
    return {
      ...window,
      sampleCount: roundSamples.length,
      heartbeatDelay: summarizeValues(roundSamples.map((sample) => sample.heartbeatDelayMs)),
      systemCpuPercent: summarizeValues(roundSamples.map((sample) => sample.systemCpuPercent)),
      loadAverage1m: summarizeValues(roundSamples.map((sample) => sample.loadAverage1m)),
      loadAveragePerCpu: summarizeValues(roundSamples.map((sample) => sample.loadAveragePerCpu))
    };
  });
  const heartbeatSpikes = samples.filter((sample) => sample.heartbeatDelayMs >= ENVIRONMENT_HEARTBEAT_SPIKE_MS);
  const uncoveredRounds = rounds.filter((round) => round.sampleCount === 0).map((round) => round.round);
  const errors = Array.isArray(sidecar.errors) ? sidecar.errors.filter(Boolean) : [];
  const reasons = [];
  if (sidecar.ready !== true) reasons.push('environment sidecar did not become ready');
  if (!windows.length) reasons.push('no completed focus windows were available for environment qualification');
  if (uncoveredRounds.length) reasons.push(`environment sidecar did not sample focus rounds: ${uncoveredRounds.join(', ')}`);
  if (heartbeatSpikes.length) reasons.push(`${heartbeatSpikes.length} in-window sidecar heartbeat samples reached ${ENVIRONMENT_HEARTBEAT_SPIKE_MS}ms`);
  if (errors.length) reasons.push(...errors.map((error) => `environment sidecar error: ${error}`));
  if (sidecar.exitCode !== null && sidecar.exitCode !== undefined && sidecar.exitCode !== 0) {
    reasons.push(`environment sidecar exited with code ${sidecar.exitCode}`);
  }
  const qualified = reasons.length === 0;
  return {
    status: qualified ? 'qualified' : 'environment-unqualified',
    qualified,
    intervalMs: ENVIRONMENT_SIDECAR_INTERVAL_MS,
    heartbeatSpikeThresholdMs: ENVIRONMENT_HEARTBEAT_SPIKE_MS,
    focusRoundCount: windows.length,
    coveredFocusRoundCount: rounds.length - uncoveredRounds.length,
    sampleCount: samples.length,
    heartbeatSpikeCount: heartbeatSpikes.length,
    heartbeatSpikes,
    heartbeatDelay: summarizeValues(samples.map((sample) => sample.heartbeatDelayMs)),
    systemCpuPercent: summarizeValues(samples.map((sample) => sample.systemCpuPercent)),
    loadAverage1m: summarizeValues(samples.map((sample) => sample.loadAverage1m)),
    loadAveragePerCpu: summarizeValues(samples.map((sample) => sample.loadAveragePerCpu)),
    rounds,
    reasons,
    sidecar: {
      pid: Number(sidecar.pid) || null,
      startedAtEpochMs: Number(sidecar.startedAtEpochMs) || null,
      endedAtEpochMs: Number(sidecar.endedAtEpochMs) || null,
      exitCode: sidecar.exitCode ?? null,
      signal: sidecar.signal || null
    }
  };
}

function classifyRefreshOverlapRun(productFailures = [], environmentQualification = {}, networkHealthPassed = true) {
  const productThresholdsSatisfied = productFailures.length === 0 && networkHealthPassed === true;
  const environmentQualified = environmentQualification.qualified === true;
  return {
    productThresholdsSatisfied,
    productGatesPassed: productThresholdsSatisfied && environmentQualified,
    valid: productThresholdsSatisfied && environmentQualified,
    status: !productThresholdsSatisfied
      ? 'product-failed'
      : (environmentQualified ? 'valid' : 'environment-unqualified')
  };
}

function classifyEvidenceClass({
  fixture = {},
  hardwareTargetMatched = false,
  repositoryClean = false,
  gateOverrides = []
} = {}) {
  if (fixture.synthetic === true) return 'synthetic';
  const realNetworkRequestedCount = Number(fixture.realNetworkRequestedCount);
  return fixture.partialScope !== true
    && realNetworkRequestedCount >= DEFAULT_GATE_THRESHOLDS.minimumFormalFeeds
    && hardwareTargetMatched
    && repositoryClean
    && gateOverrides.length === 0
    ? 'release'
    : 'real-network-diagnostic';
}

function evidencePassed({
  evidenceClass,
  interactionPassed = false,
  networkHealthPassed = false,
  releaseEvidenceEligible = false
} = {}) {
  if (evidenceClass === 'release') return releaseEvidenceEligible === true;
  return interactionPassed === true && networkHealthPassed === true;
}

function diagnosticErrorCode(result = {}) {
  const direct = String(result.errorCode || '').trim();
  if (/^[A-Z][A-Z0-9_]{0,79}$/.test(direct)) return direct;
  const status = String(result.error || '').match(/\b(?:HTTP[_ ]?)?(\d{3})\b/i)?.[1];
  return status ? `HTTP_${status}` : 'UNKNOWN';
}

function sanitizeDiagnosticTitle(value = '') {
  return String(value)
    .replace(/https?:\/\/[^\s]+/gi, (candidate) => {
      try {
        const parsed = new URL(candidate);
        return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}${parsed.pathname}`;
      } catch {
        return '[redacted-url]';
      }
    })
    .replace(/(?:access[_-]?token|api[_-]?key|auth|credential|key|password|secret|sig|signature|token)=[^&\s]+/gi, '[redacted-credential]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 300);
}

function sanitizeDiagnosticFeedId(value = '') {
  const source = String(value || '').trim();
  if (!source) return '';
  if (/^https?:\/\//i.test(source) || /[?&](?:access[_-]?token|api[_-]?key|auth|credential|key|password|secret|sig|signature|token)=/i.test(source)) {
    return sanitizeDiagnosticTitle(source);
  }
  return source.slice(0, 200);
}

function summarizeNetworkPartition(requestedIds = [], refreshResults = [], metadataById = new Map()) {
  const requested = new Set(requestedIds);
  const results = refreshResults.filter((result) => requested.has(result.sourceFeedId || result.feedId));
  const resultIds = new Set(results.map((result) => result.sourceFeedId || result.feedId));
  const successfulCount = results.filter((result) => result.ok).length;
  const failedFeeds = results.filter((result) => !result.ok).map((result) => {
    const sourceId = result.sourceFeedId || result.feedId || '';
    const metadata = metadataById.get(sourceId) || {};
    return {
      feedId: sanitizeDiagnosticFeedId(sourceId),
      title: sanitizeDiagnosticTitle(metadata.title || ''),
      errorCode: diagnosticErrorCode(result),
      host: String(metadata.host || '').toLowerCase().slice(0, 253)
    };
  });
  for (const feedId of requested) {
    if (resultIds.has(feedId)) continue;
    const metadata = metadataById.get(feedId) || {};
    failedFeeds.push({
      feedId: sanitizeDiagnosticFeedId(feedId),
      title: sanitizeDiagnosticTitle(metadata.title || ''),
      errorCode: 'MISSING_RESULT',
      host: String(metadata.host || '').toLowerCase().slice(0, 253)
    });
  }
  const failureCodes = failedFeeds.reduce((counts, failure) => {
    counts[failure.errorCode] = (counts[failure.errorCode] || 0) + 1;
    return counts;
  }, {});
  return {
    requestedCount: requested.size,
    resultCount: results.length,
    successfulCount,
    failedCount: Math.max(0, requested.size - successfulCount),
    successRate: requested.size ? successfulCount / requested.size : null,
    failureCodes,
    failedFeeds
  };
}

function summarizeNetworkHealth({ fixture = {}, refreshResults = [] } = {}) {
  const metadataById = new Map((fixture.requestedFeedDiagnostics || []).map((feed) => [feed.feedId, feed]));
  const realNetwork = summarizeNetworkPartition(fixture.realNetworkFeedIds || [], refreshResults, metadataById);
  const localFixture = summarizeNetworkPartition(fixture.localFixtureFeedIds || [], refreshResults, metadataById);
  const synthetic = fixture.synthetic === true;
  const syntheticTraffic = summarizeNetworkPartition([
    ...(fixture.syntheticOpmlFeedIds || []),
    ...(fixture.localFixtureFeedIds || [])
  ], refreshResults, metadataById);
  const measured = synthetic ? syntheticTraffic : realNetwork;
  const minimumSuccessfulCount = synthetic
    ? measured.requestedCount
    : RELEASE_MIN_REAL_NETWORK_SUCCESS_COUNT;
  const minimumSuccessRate = synthetic ? 1 : RELEASE_MIN_REAL_NETWORK_SUCCESS_RATE;
  const successCountPassed = measured.successfulCount >= minimumSuccessfulCount;
  const successRatePassed = minimumSuccessRate === null
    || (measured.successRate !== null && measured.successRate >= minimumSuccessRate);
  const localFixturePassed = localFixture.requestedCount > 0
    && localFixture.resultCount === localFixture.requestedCount
    && localFixture.successfulCount === localFixture.requestedCount;
  const failures = [];
  if (!successCountPassed) {
    failures.push(`only ${measured.successfulCount} ${synthetic ? 'synthetic' : 'real-network'} feeds refreshed successfully; expected at least ${minimumSuccessfulCount}`);
  }
  if (!successRatePassed) {
    failures.push(`${synthetic ? 'synthetic' : 'real-network'} success rate ${rounded(measured.successRate * 100)}% is below ${minimumSuccessRate * 100}%`);
  }
  const fixtureFailures = localFixturePassed
    ? []
    : [`only ${localFixture.successfulCount}/${localFixture.requestedCount} local fixture feeds refreshed successfully`];
  return {
    passed: successCountPassed && successRatePassed && localFixturePassed,
    releaseThresholdPassed: !synthetic && successCountPassed && successRatePassed,
    localFixturePassed,
    minimumSuccessfulCount,
    minimumSuccessRate,
    realNetworkRequestedCount: realNetwork.requestedCount,
    localFixtureRequestedCount: localFixture.requestedCount,
    realNetwork: { ...realNetwork, successRate: rounded(realNetwork.successRate) },
    localFixture: { ...localFixture, successRate: rounded(localFixture.successRate) },
    synthetic: { ...syntheticTraffic, successRate: rounded(syntheticTraffic.successRate) },
    failures: [...failures, ...fixtureFailures],
    fixtureFailures
  };
}

function sanitizeRefreshResults(refreshResults = []) {
  return refreshResults.map((result) => ({
    feedId: sanitizeDiagnosticFeedId(result.feedId),
    sourceFeedId: sanitizeDiagnosticFeedId(result.sourceFeedId),
    ok: result.ok === true,
    skipped: result.skipped === true,
    errorCode: result.ok ? '' : diagnosticErrorCode(result)
  }));
}

function summarizeStorageMetadata(dataDirectory) {
  const dataPath = path.join(dataDirectory, 'tidings-data.json');
  try {
    const serialized = fs.readFileSync(dataPath, 'utf8');
    const data = JSON.parse(serialized);
    const iconBytes = (Array.isArray(data.feeds) ? data.feeds : [])
      .map((feed) => String(feed?.iconUrl || ''))
      .filter((iconUrl) => /^data:/i.test(iconUrl))
      .map((iconUrl) => Buffer.byteLength(iconUrl));
    return {
      tidingsDataJsonBytes: Buffer.byteLength(serialized),
      feedCount: Array.isArray(data.feeds) ? data.feeds.length : 0,
      feedIconDataUrlCount: iconBytes.length,
      feedIconDataBytes: iconBytes.reduce((total, bytes) => total + bytes, 0),
      maxFeedIconDataBytes: iconBytes.length ? Math.max(...iconBytes) : 0
    };
  } catch (error) {
    return {
      tidingsDataJsonBytes: null,
      feedCount: null,
      feedIconDataUrlCount: null,
      feedIconDataBytes: null,
      maxFeedIconDataBytes: null,
      errorCode: error?.code || 'METADATA_READ_FAILED'
    };
  }
}

async function startEnvironmentSidecar(intervalMs = ENVIRONMENT_SIDECAR_INTERVAL_MS) {
  const sidecar = {
    child: null,
    pid: null,
    ready: false,
    startedAtEpochMs: null,
    endedAtEpochMs: null,
    exitCode: null,
    signal: null,
    samples: [],
    errors: []
  };
  const source = `
    const os = require('node:os');
    const { performance } = require('node:perf_hooks');
    const intervalMs = Math.max(1, Number(process.argv[1]) || 10);
    const snapshotCpu = () => os.cpus().reduce((summary, cpu) => {
      const times = Object.values(cpu.times);
      summary.idle += Number(cpu.times.idle) || 0;
      summary.total += times.reduce((total, value) => total + (Number(value) || 0), 0);
      return summary;
    }, { idle: 0, total: 0 });
    const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
    let previousCpu = snapshotCpu();
    let expectedAt = performance.now() + intervalMs;
    send({ type: 'ready', atEpochMs: Date.now(), pid: process.pid });
    const timer = setInterval(() => {
      const now = performance.now();
      const currentCpu = snapshotCpu();
      const totalDelta = currentCpu.total - previousCpu.total;
      const idleDelta = currentCpu.idle - previousCpu.idle;
      previousCpu = currentCpu;
      const loadAverage1m = os.loadavg()[0];
      send({
        type: 'sample',
        atEpochMs: Date.now(),
        heartbeatDelayMs: Math.max(0, now - expectedAt),
        systemCpuPercent: totalDelta > 0 ? Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100)) : null,
        loadAverage1m,
        loadAveragePerCpu: loadAverage1m / Math.max(1, os.cpus().length)
      });
      expectedAt = now + intervalMs;
    }, intervalMs);
    const stop = () => {
      clearInterval(timer);
      send({ type: 'stopped', atEpochMs: Date.now() });
      process.exit(0);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  `;
  const child = spawn(process.execPath, ['-e', source, String(intervalMs)], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  sidecar.child = child;
  sidecar.pid = child.pid || null;
  let stdoutBuffer = '';
  let readyResolve;
  const ready = new Promise((resolve) => { readyResolve = resolve; });
  const markNotReady = (message) => {
    if (!sidecar.ready && message) sidecar.errors.push(message);
    readyResolve(sidecar);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split('\n');
    stdoutBuffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (message.type === 'ready') {
          sidecar.ready = true;
          sidecar.startedAtEpochMs = message.atEpochMs;
          readyResolve(sidecar);
        } else if (message.type === 'sample') {
          sidecar.samples.push(message);
        } else if (message.type === 'stopped') {
          sidecar.endedAtEpochMs = message.atEpochMs;
        }
      } catch (error) {
        sidecar.errors.push(`invalid sidecar sample: ${error?.message || String(error)}`);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    const message = chunk.trim();
    if (message) sidecar.errors.push(message);
  });
  child.once('error', (error) => markNotReady(error?.message || String(error)));
  child.once('close', (code, signal) => {
    sidecar.exitCode = code;
    sidecar.signal = signal || null;
    sidecar.endedAtEpochMs ||= Date.now();
    markNotReady('environment sidecar exited before reporting ready');
  });
  let readyTimer = null;
  await Promise.race([
    ready,
    new Promise((resolve) => {
      readyTimer = setTimeout(() => {
        markNotReady('environment sidecar did not report ready within 5000ms');
        resolve(sidecar);
      }, 5_000);
    })
  ]);
  if (readyTimer) clearTimeout(readyTimer);
  return sidecar;
}

async function stopEnvironmentSidecar(sidecar, timeoutMs = 2_000) {
  const child = sidecar?.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    if (sidecar) sidecar.endedAtEpochMs ||= Date.now();
    return sidecar;
  }
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.kill('SIGTERM');
  let timer = null;
  const stopped = await Promise.race([
    closed.then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })
  ]);
  if (timer) clearTimeout(timer);
  if (!stopped && child.exitCode === null && child.signalCode === null) {
    sidecar.errors.push('environment sidecar did not stop after SIGTERM');
    child.kill('SIGKILL');
    await closed;
  }
  sidecar.endedAtEpochMs ||= Date.now();
  return sidecar;
}

function evaluateEvidenceStatus({
  fixture = {},
  storage = {},
  hardwareTargetMatched = false,
  repositoryClean = false,
  gateOverrides = [],
  productFailures = [],
  environmentQualified = true,
  networkHealthPassed = true
} = {}) {
  const formalFeedCount = Number(fixture.realNetworkRequestedCount ?? fixture.opmlRefreshFeedCount);
  const formalFeedTargetMatched = formalFeedCount >= DEFAULT_GATE_THRESHOLDS.minimumFormalFeeds;
  const formalUpsertTargetMatched = Number(storage.upsertEntryCount) >= DEFAULT_GATE_THRESHOLDS.minimumFormalUpsertEntries;
  const productGatesPassed = productFailures.length === 0 && environmentQualified && networkHealthPassed;
  return {
    formalFeedTargetMatched,
    formalUpsertTargetMatched,
    productGatesPassed,
    releaseEvidenceEligible: fixture.partialScope !== true
      && fixture.developmentOnly !== true
      && formalFeedTargetMatched
      && formalUpsertTargetMatched
      && hardwareTargetMatched
      && repositoryClean
      && gateOverrides.length === 0
      && networkHealthPassed
      && productGatesPassed
  };
}

function currentCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function gitState() {
  try {
    const commit = currentCommit();
    const status = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: REPO_ROOT, encoding: 'utf8' });
    return { commit, clean: status.length === 0, status };
  } catch (error) {
    return { commit: '', clean: false, status: '', error: error?.message || String(error) };
  }
}

function macosVersion() {
  if (process.platform !== 'darwin') return '';
  try {
    return execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function currentThresholds() {
  return {
    interactionMs,
    completionTimeoutMs,
    feedTimeoutMs,
    seedEntryCount,
    minimumFormalFeeds,
    minimumClickSamples,
    minimumViewSwitchSamples,
    minimumSettingsSamples,
    minimumFocusSamples,
    minimumFormalUpsertEntries,
    maximumMainEventLoopP95Ms,
    maximumMainEventLoopDelayMs,
    targetMemoryGiB,
    minimumDecodedThumbnails,
    minimumReconciliationFrameSamples,
    maximumInteractionP95Ms,
    maximumRendererLongTaskMs,
    maximumScrollFrameP95Ms
  };
}

function overriddenGateThresholds() {
  const actual = currentThresholds();
  return Object.keys(DEFAULT_GATE_THRESHOLDS).filter((name) => actual[name] !== DEFAULT_GATE_THRESHOLDS[name]);
}

function escapeXml(value = '') {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

function writeSyntheticOpml(imageBaseUrl) {
  if (!syntheticFeedCount) return '';
  const opmlFeedCount = syntheticFeedCount - 1;
  const groups = [
    ['Synthetic Articles', 'article', Math.ceil(opmlFeedCount / 2)],
    ['Twitter Community', 'community', Math.floor(opmlFeedCount / 2)]
  ];
  let index = 0;
  const outlines = groups.map(([category, kind, count]) => {
    const feeds = Array.from({ length: count }, () => {
      const feedIndex = index++;
      const title = `${kind === 'community' ? 'Twitter ' : ''}Synthetic ${feedIndex}`;
      return `      <outline text="${title}" title="${title}" xmlUrl="${escapeXml(`${imageBaseUrl}/feed-${feedIndex}.xml`)}" htmlUrl="${escapeXml(imageBaseUrl)}"/>`;
    }).join('\n');
    return `    <outline text="${category}">\n${feeds}\n    </outline>`;
  }).join('\n');
  const filePath = path.join(dataDir, `refresh-overlap-synthetic-${process.pid}.opml`);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(filePath, `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0"><head><title>Tidings synthetic overlap</title></head><body>\n${outlines}\n</body></opml>\n`);
  return filePath;
}

async function closeElectronApp(appInstance, timeoutMs = 10_000) {
  if (!appInstance) return;
  const child = appInstance.process?.();
  const waitForExit = (waitMs) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer = setTimeout(() => {
        timer = null;
        child.removeListener('exit', onExit);
        resolve(false);
      }, waitMs);
      const onExit = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        resolve(true);
      };
      child.once('exit', onExit);
    });
  };
  let timer = null;
  const closed = await Promise.race([
    appInstance.close().then(() => true, () => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })
  ]);
  if (timer) clearTimeout(timer);
  if (await waitForExit(closed ? 1_000 : 1)) return;
  child.kill('SIGTERM');
  if (await waitForExit(2_000)) return;
  child.kill('SIGKILL');
  if (!await waitForExit(2_000)) throw new Error('Electron app process did not exit after SIGKILL');
}

async function closeHttpServer(server, syntheticResponseTimers = new Set(), timeoutMs = 2_000) {
  for (const timer of syntheticResponseTimers) clearTimeout(timer);
  syntheticResponseTimers.clear();
  server.closeAllConnections?.();
  await new Promise((resolve) => {
    let timer = setTimeout(() => {
      timer = null;
      resolve();
    }, timeoutMs);
    server.close(() => {
      if (timer) clearTimeout(timer);
      timer = null;
      resolve();
    });
  });
}

function signalWhenAppCloses(appInstance) {
  return new Promise((resolve) => {
    appInstance.once('close', () => resolve(new Error('Electron app closed before the refresh-overlap run completed')));
  });
}

async function installRefreshResultCapture(appInstance, { includeLargeFoloFixture = false } = {}) {
  await appInstance.evaluate(({ app }, modulePaths) => {
    const { TidingsService: Service } = process.mainModule.require(modulePaths.appServicePath);
    const { JsonStore } = process.mainModule.require(modulePaths.storePath);
    const { FeedParserPool, parseFeedInWorker } = process.mainModule.require(modulePaths.feedParserPoolPath);
    const { FeedNetworkClient } = process.mainModule.require(modulePaths.feedNetworkClientPath);
    const { EntryQueryWorker } = process.mainModule.require(modulePaths.entryQueryWorkerPath);
    if (global.__tidingsRefreshOverlapCapture) return;
    const original = Service.prototype.refreshAll;
    const capture = {
      calls: [],
      inFlight: 0,
      mainOperations: [],
      mainEventLoopSpikes: [],
      gcEvents: [],
      diagnostics: [],
      feedNetwork: {
        callCount: 0, completedCount: 0, failedCount: 0,
        workerResponseCount: 0, proxyRequestCount: 0, workerThreadIds: []
      },
      feedParser: {
        poolSlotCount: 0,
        maxActiveTaskCount: 0,
        startCount: 0,
        recordStartCount: 0,
        metadataRecordStartCount: 0,
        entryRecordStartCount: 0,
        chunkCount: 0,
        recordEndCount: 0,
        metadataRecordEndCount: 0,
        entryRecordEndCount: 0,
        doneCount: 0,
        errorCount: 0,
        legacyResultCount: 0,
        legacyMetadataCount: 0,
        legacyEntryCount: 0,
        invalidChunkCount: 0,
        totalChunkBytes: 0,
        maxChunkBytes: 0,
        decodedRecordCount: 0,
        maxRecordBytes: 0,
        maxDecodeMs: 0,
        maxParseMs: 0,
        maxDecodeParseMs: 0,
        decodedRecords: [],
        largeFoloFixture: {
          required: modulePaths.includeLargeFoloFixture === true,
          started: false,
          completed: false,
          rawInputBytes: 0,
          bodyBlocks: 0,
          entryTextChars: 0,
          finalMarkerPresent: false,
          error: ''
        },
        workerThreadIds: []
      }
    };
    if (capture.feedParser.largeFoloFixture.required) {
      const paragraphs = Array.from({ length: 320 }, (_value, index) => (
        `<p>Folo overlap paragraph ${index} ${'正文'.repeat(192)}</p>`
      ));
      global.__tidingsLargeFoloOverlapPayload = JSON.stringify({
        code: 0,
        data: {
          feed: {
            id: 'refresh-overlap-large-folo',
            title: 'Refresh overlap large Folo',
            siteUrl: 'https://example.com/refresh-overlap-large-folo'
          },
          entries: [{
            id: 'refresh-overlap-large-entry',
            title: 'Refresh overlap large Folo entry',
            url: 'https://example.com/refresh-overlap-large-folo/entry',
            content: paragraphs.join(''),
            publishedAt: '2026-08-26T00:00:00.000Z'
          }]
        }
      });
      capture.feedParser.largeFoloFixture.rawInputBytes = Buffer.byteLength(global.__tidingsLargeFoloOverlapPayload);
    }
    global.__tidingsRefreshOverlapCapture = capture;
    const { PerformanceObserver: MainPerformanceObserver } = process.getBuiltinModule('node:perf_hooks');
    global.__tidingsRefreshOverlapGcObserver = new MainPerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration >= 10) {
          capture.gcEvents.push({
            atEpochMs: Date.now(),
            durationMs: entry.duration,
            kind: entry.detail?.kind ?? entry.kind ?? null,
            flags: entry.detail?.flags ?? entry.flags ?? null,
            refreshCallInFlight: capture.inFlight
          });
        }
      }
    });
    global.__tidingsRefreshOverlapGcObserver.observe({ entryTypes: ['gc'] });
    let expectedTickAt = performance.now() + 10;
    global.__tidingsRefreshOverlapTimer = setInterval(() => {
      const now = performance.now();
      const delayMs = Math.max(0, now - expectedTickAt);
      if (delayMs >= 25) {
        capture.mainEventLoopSpikes.push({
          atEpochMs: Date.now(),
          delayMs,
          refreshCallInFlight: capture.inFlight,
          refreshOperationCount: [...global.__tidingsServiceInstances || []]
            .reduce((total, service) => total + (Number(service?.refreshOperations?.size) || 0), 0)
        });
      }
      expectedTickAt = now + 10;
    }, 10);
    // Keep this heartbeat referenced while the gate is active. Otherwise an
    // idle Electron Main loop may sleep until the 60ms foreground-yield poll,
    // and monitorEventLoopDelay reports that intentional sleep as blocking.
    const record = (name, startedAtEpochMs, startedAt, details = {}) => {
      const durationMs = performance.now() - startedAt;
      if (durationMs < 25) return;
      capture.mainOperations.push({
        name,
        startedAtEpochMs,
        endedAtEpochMs: Date.now(),
        durationMs,
        refreshCallInFlight: capture.inFlight,
        ...details
      });
    };
    const recordDiagnostic = (event) => {
      if (capture.diagnostics.length < 4_000) capture.diagnostics.push(event);
    };
    const storeMetadata = (store) => {
      const feeds = Array.isArray(store?.data?.feeds) ? store.data.feeds : [];
      return {
        feedCount: feeds.length,
        feedIconDataBytes: feeds.reduce((total, feed) => {
          const iconUrl = String(feed?.iconUrl || '');
          return total + (/^data:/i.test(iconUrl) ? Buffer.byteLength(iconUrl) : 0);
        }, 0)
      };
    };
    const wrapSync = (prototype, name, detailsFor = () => ({})) => {
      const implementation = prototype[name];
      if (typeof implementation !== 'function' || implementation.__tidingsPerfWrapped) return;
      const wrapped = function timedMainOperation(...args) {
        const before = detailsFor(this, 'before', args);
        const startedAtEpochMs = Date.now();
        const startedAt = performance.now();
        try {
          return implementation.apply(this, args);
        } finally {
          const durationMs = performance.now() - startedAt;
          const details = { ...before, ...detailsFor(this, 'after', args) };
          record(name, startedAtEpochMs, startedAt, details);
          if (durationMs >= 2 && ['upsertEntries', 'persistEntriesById'].includes(name)) {
            recordDiagnostic({
              type: `sync:${name}`,
              startedAtEpochMs,
              endedAtEpochMs: Date.now(),
              durationMs,
              ...details
            });
          }
        }
      };
      wrapped.__tidingsPerfWrapped = true;
      prototype[name] = wrapped;
    };
    const wrapMaybeAsync = (prototype, name) => {
      const implementation = prototype[name];
      if (typeof implementation !== 'function' || implementation.__tidingsPerfWrapped) return;
      const wrapped = function timedMainOperation(...args) {
        const startedAtEpochMs = Date.now();
        const startedAt = performance.now();
        let result;
        try {
          result = implementation.apply(this, args);
        } catch (error) {
          record(name, startedAtEpochMs, startedAt, { asyncWallClock: false, rejected: true });
          throw error;
        }
        if (!result || typeof result.then !== 'function') {
          record(name, startedAtEpochMs, startedAt, { asyncWallClock: false });
          return result;
        }
        return Promise.resolve(result).then((value) => {
          record(name, startedAtEpochMs, startedAt, { asyncWallClock: true, rejected: false });
          return value;
        }, (error) => {
          record(name, startedAtEpochMs, startedAt, { asyncWallClock: true, rejected: true });
          throw error;
        });
      };
      wrapped.__tidingsPerfWrapped = true;
      prototype[name] = wrapped;
    };
    global.__tidingsServiceInstances ||= new Set();
    const originalInit = Service.prototype.init;
    if (typeof originalInit === 'function' && !originalInit.__tidingsPerfWrapped) {
      const wrappedInit = async function capturedServiceInit(...args) {
        global.__tidingsServiceInstances.add(this);
        return originalInit.apply(this, args);
      };
      wrappedInit.__tidingsPerfWrapped = true;
      Service.prototype.init = wrappedInit;
    }
    wrapSync(JsonStore.prototype, 'writeNow', (store) => storeMetadata(store));
    wrapSync(JsonStore.prototype, 'upsertEntries', (store, _phase, args) => ({
      entryCount: Array.isArray(args?.[1]) ? args[1].length : 0,
      canonicalEntryRevision: Number(store?.canonicalEntryRevision) || 0
    }));
    wrapSync(JsonStore.prototype, 'persistEntriesById', (_store, _phase, args) => ({
      entryCount: Number(args?.[0]?.size) || (Array.isArray(args?.[0]) ? args[0].length : 0)
    }));
    wrapSync(JsonStore.prototype, 'endSaveBatch', (store, phase) => ({
      [`${phase}SaveBatchDepth`]: Number(store?.saveBatchDepth) || 0,
      [`${phase}PendingSave`]: !!store?.pendingSave,
      ...storeMetadata(store)
    }));
    wrapSync(JsonStore.prototype, 'enforceCacheLimitNow');
    wrapSync(Service.prototype, 'hasDueAutomaticRefreshWork');
    wrapSync(Service.prototype, 'beginAutomaticRefreshOperation');
    wrapSync(Service.prototype, 'beginRefreshOperation');
    wrapSync(Service.prototype, 'broadcastRefreshState');
    wrapMaybeAsync(JsonStore.prototype, 'startCacheEnforcementTask');
    wrapMaybeAsync(Service.prototype, 'updateDockBadge');
    wrapMaybeAsync(Service.prototype, 'finishAutomaticRefreshOperation');
    wrapMaybeAsync(Service.prototype, 'queryEntriesAsync');
    wrapMaybeAsync(Service.prototype, 'readShellAggregate');
    wrapMaybeAsync(Service.prototype, 'buildShellSnapshotAsync');
    const originalNetworkFetch = FeedNetworkClient.prototype.fetchBounded;
    if (typeof originalNetworkFetch === 'function' && !originalNetworkFetch.__tidingsPerfWrapped) {
      const wrappedNetworkFetch = function capturedNetworkFetch(...args) {
        const tracked = capture.inFlight > 0;
        if (tracked) capture.feedNetwork.callCount += 1;
        let result;
        try {
          result = originalNetworkFetch.apply(this, args);
        } catch (error) {
          if (tracked) capture.feedNetwork.failedCount += 1;
          throw error;
        }
        return Promise.resolve(result).then((value) => {
          if (tracked) {
            capture.feedNetwork.completedCount += 1;
            const workerThreadId = Number(value?.workerThreadId);
            if (Number.isInteger(workerThreadId) && workerThreadId > 0) {
              capture.feedNetwork.workerResponseCount += 1;
              if (!capture.feedNetwork.workerThreadIds.includes(workerThreadId)) {
                capture.feedNetwork.workerThreadIds.push(workerThreadId);
              }
            }
          }
          return value;
        }, (error) => {
          if (tracked) capture.feedNetwork.failedCount += 1;
          throw error;
        });
      };
      wrappedNetworkFetch.__tidingsPerfWrapped = true;
      FeedNetworkClient.prototype.fetchBounded = wrappedNetworkFetch;
    }
    const originalProxyFetch = FeedNetworkClient.prototype.fetchProxyForWorker;
    if (typeof originalProxyFetch === 'function' && !originalProxyFetch.__tidingsPerfWrapped) {
      const wrappedProxyFetch = function capturedProxyFetch(...args) {
        if (capture.inFlight > 0) capture.feedNetwork.proxyRequestCount += 1;
        return originalProxyFetch.apply(this, args);
      };
      wrappedProxyFetch.__tidingsPerfWrapped = true;
      FeedNetworkClient.prototype.fetchProxyForWorker = wrappedProxyFetch;
    }
    const originalWaitForForegroundIdle = Service.prototype.waitForForegroundIdle;
    if (typeof originalWaitForForegroundIdle === 'function' && !originalWaitForForegroundIdle.__tidingsPerfWrapped) {
      const wrappedWaitForForegroundIdle = async function timedForegroundGate(...args) {
        const startedAtEpochMs = Date.now();
        const startedAt = performance.now();
        const busyBeforeMs = Number(this.foregroundBusyRemainingMs?.()) || 0;
        const result = await originalWaitForForegroundIdle.apply(this, args);
        const durationMs = performance.now() - startedAt;
        const busyAfterMs = Number(this.foregroundBusyRemainingMs?.()) || 0;
        if (durationMs >= 20 || busyAfterMs > 0) {
          recordDiagnostic({
            type: 'foreground-gate',
            startedAtEpochMs,
            endedAtEpochMs: Date.now(),
            durationMs,
            busyBeforeMs,
            busyAfterMs,
            releaseReason: busyAfterMs > 0 ? 'hard-deadline' : 'idle'
          });
        }
        return result;
      };
      wrappedWaitForForegroundIdle.__tidingsPerfWrapped = true;
      Service.prototype.waitForForegroundIdle = wrappedWaitForForegroundIdle;
    }
    const originalHandleWorkerMessage = FeedParserPool.prototype.handleWorkerMessage;
    if (typeof originalHandleWorkerMessage === 'function' && !originalHandleWorkerMessage.__tidingsPerfWrapped) {
      const wrappedHandleWorkerMessage = function timedParserFrame(...args) {
        const message = args[2];
        if (capture.inFlight > 0) {
          const parser = capture.feedParser;
          const workerThreadId = Number(args[1]?.threadId);
          if (Number.isInteger(workerThreadId) && workerThreadId > 0
              && !parser.workerThreadIds.includes(workerThreadId)) {
            parser.workerThreadIds.push(workerThreadId);
          }
          if (Object.hasOwn(message || {}, 'error')) parser.errorCount += 1;
          else if (!message?.type && Object.hasOwn(message || {}, 'result')) parser.legacyResultCount += 1;
          else if (message?.type === 'start') parser.startCount += 1;
          else if (message?.type === 'record-start') {
            parser.recordStartCount += 1;
            if (message.kind === 'metadata') parser.metadataRecordStartCount += 1;
            if (message.kind === 'entry') parser.entryRecordStartCount += 1;
          } else if (message?.type === 'record-chunk') {
            parser.chunkCount += 1;
            const bodyBytes = message.body instanceof ArrayBuffer ? message.body.byteLength : -1;
            if (bodyBytes < 1 || bodyBytes > 64 * 1024) parser.invalidChunkCount += 1;
            if (bodyBytes > 0) {
              parser.totalChunkBytes += bodyBytes;
              parser.maxChunkBytes = Math.max(parser.maxChunkBytes, bodyBytes);
            }
          } else if (message?.type === 'record-end') {
            parser.recordEndCount += 1;
            if (message.kind === 'metadata') parser.metadataRecordEndCount += 1;
            if (message.kind === 'entry') parser.entryRecordEndCount += 1;
          } else if (message?.type === 'done') parser.doneCount += 1;
          else if (message?.type === 'metadata') parser.legacyMetadataCount += 1;
          else if (message?.type === 'entry') parser.legacyEntryCount += 1;
        }
        const receivedAtEpochMs = Date.now();
        const startedAt = performance.now();
        try {
          return originalHandleWorkerMessage.apply(this, args);
        } finally {
          const handlerDurationMs = performance.now() - startedAt;
          const workerSentAt = Number(message?.workerSentAt);
          const queueAndDeserializeMs = Number.isFinite(workerSentAt)
            ? Math.max(0, receivedAtEpochMs - workerSentAt)
            : null;
          if (handlerDurationMs >= 2 || queueAndDeserializeMs >= 10) {
            const entry = message?.entry;
            recordDiagnostic({
              type: 'parser-frame',
              frameType: message?.type || (message?.error ? 'error' : 'legacy'),
              taskId: Number(message?.id) || 0,
              seq: Number.isInteger(message?.seq) ? message.seq : null,
              workerSentAt: Number.isFinite(workerSentAt) ? workerSentAt : null,
              receivedAtEpochMs,
              queueAndDeserializeMs,
              handlerDurationMs,
              entryContentChars: entry
                ? String(entry.contentHtml || '').length + String(entry.text || '').length
                : 0,
              entryCount: Number(message?.entryCount) || 0
            });
          }
        }
      };
      wrappedHandleWorkerMessage.__tidingsPerfWrapped = true;
      FeedParserPool.prototype.handleWorkerMessage = wrappedHandleWorkerMessage;
    }
    const originalParserDispatch = FeedParserPool.prototype.dispatch;
    if (typeof originalParserDispatch === 'function' && !originalParserDispatch.__tidingsPerfWrapped) {
      const wrappedParserDispatch = function capturedParserDispatch(...args) {
        try {
          return originalParserDispatch.apply(this, args);
        } finally {
          if (capture.inFlight > 0) {
            const parser = capture.feedParser;
            parser.poolSlotCount = Math.max(parser.poolSlotCount, Number(this.slots?.length) || 0);
            parser.maxActiveTaskCount = Math.max(
              parser.maxActiveTaskCount,
              Number(this.activeTasks?.().length) || 0
            );
          }
        }
      };
      wrappedParserDispatch.__tidingsPerfWrapped = true;
      FeedParserPool.prototype.dispatch = wrappedParserDispatch;
    }
    const originalParserRun = FeedParserPool.prototype.run;
    if (typeof originalParserRun === 'function' && !originalParserRun.__tidingsPerfWrapped) {
      const wrappedParserRun = function capturedParserDecode(payload, options = {}) {
        const existingCallback = options.onResultRecordDecoded;
        return originalParserRun.call(this, payload, {
          ...options,
          onResultRecordDecoded: async (record) => {
            if (capture.inFlight > 0) {
              const parser = capture.feedParser;
              const raw = {
                taskId: Number(record.taskId),
                kind: record.kind,
                index: Number(record.index),
                byteLength: Number(record.byteLength),
                decodeMs: Number(record.decodeMs),
                parseMs: Number(record.parseMs),
                totalMs: Number(record.totalMs)
              };
              parser.decodedRecords.push(raw);
              parser.decodedRecordCount += 1;
              parser.maxRecordBytes = Math.max(parser.maxRecordBytes, raw.byteLength);
              parser.maxDecodeMs = Math.max(parser.maxDecodeMs, raw.decodeMs);
              parser.maxParseMs = Math.max(parser.maxParseMs, raw.parseMs);
              parser.maxDecodeParseMs = Math.max(parser.maxDecodeParseMs, raw.totalMs);
            }
            await existingCallback?.(record);
          }
        });
      };
      wrappedParserRun.__tidingsPerfWrapped = true;
      FeedParserPool.prototype.run = wrappedParserRun;
    }
    const originalStorageHandleMessage = EntryQueryWorker.prototype.handleMessage;
    if (typeof originalStorageHandleMessage === 'function' && !originalStorageHandleMessage.__tidingsPerfWrapped) {
      const wrappedStorageHandleMessage = function timedStorageFrame(...args) {
        const [lane, _worker, message] = args;
        const startedAtEpochMs = Date.now();
        const startedAt = performance.now();
        try {
          return originalStorageHandleMessage.apply(this, args);
        } finally {
          const durationMs = performance.now() - startedAt;
          if (durationMs >= 2) {
            recordDiagnostic({
              type: 'storage-frame',
              lane,
              jobId: Number(message?.id) || 0,
              checkpoint: message?.checkpoint || '',
              resultItemCount: Array.isArray(message?.result?.items) ? message.result.items.length : 0,
              startedAtEpochMs,
              endedAtEpochMs: Date.now(),
              durationMs
            });
          }
        }
      };
      wrappedStorageHandleMessage.__tidingsPerfWrapped = true;
      EntryQueryWorker.prototype.handleMessage = wrappedStorageHandleMessage;
    }
    Service.prototype.refreshAll = async function capturedRefreshAll(options = {}) {
      global.__tidingsServiceInstances.add(this);
      capture.inFlight += 1;
      let largeFoloOutcome = null;
      if (capture.feedParser.largeFoloFixture.required
          && !capture.feedParser.largeFoloFixture.started) {
        capture.feedParser.largeFoloFixture.started = true;
        largeFoloOutcome = parseFeedInWorker({
          fetched: {
            url: 'https://api.folo.is/feeds?id=refresh-overlap-large-folo',
            contentType: 'application/json',
            text: global.__tidingsLargeFoloOverlapPayload
          },
          options: {
            kind: 'folo',
            share: { id: 'refresh-overlap-large-folo', view: '1' },
            shareUrl: 'https://app.folo.is/share/feeds/refresh-overlap-large-folo?view=1',
            limit: 1
          }
        }, {
          maxConcurrency: 2,
          waitForCapacity: true,
          beforeResultChunk: () => this.waitForBackgroundParseAdmission({ requireIdle: true })
        }).then((result) => ({ result }), (error) => ({ error }));
      }
      try {
        const results = await original.call(this, options);
        if (largeFoloOutcome) {
          const outcome = await largeFoloOutcome;
          if (outcome.error) {
            capture.feedParser.largeFoloFixture.error = outcome.error?.message || String(outcome.error);
            throw outcome.error;
          }
          const entry = outcome.result?.entries?.[0];
          capture.feedParser.largeFoloFixture.completed = true;
          capture.feedParser.largeFoloFixture.bodyBlocks = Array.isArray(entry?.body) ? entry.body.length : 0;
          capture.feedParser.largeFoloFixture.entryTextChars = String(entry?.text || '').length;
          capture.feedParser.largeFoloFixture.finalMarkerPresent = String(entry?.text || '').includes('Folo overlap paragraph 319');
        }
        capture.calls.push({
          source: options.source || '',
          scoped: Array.isArray(options.feedIds),
          results: (Array.isArray(results) ? results : []).map((result) => ({
            feedId: result?.feedId || '',
            sourceFeedId: result?.sourceFeedId || '',
            accountId: result?.accountId || '',
            ok: !!result?.ok,
            duplicate: !!result?.duplicate,
            skipped: !!result?.skipped,
            errorCode: result?.errorCode || '',
            error: result?.error || ''
          }))
        });
        return results;
      } finally {
        capture.inFlight -= 1;
      }
    };
  }, {
    appServicePath: path.join(REPO_ROOT, 'src/main/app-service.js'),
    storePath: path.join(REPO_ROOT, 'src/main/store.js'),
    feedParserPoolPath: path.join(REPO_ROOT, 'src/main/feed-parser-pool.js'),
    entryQueryWorkerPath: path.join(REPO_ROOT, 'src/main/entry-query-worker.js'),
    feedNetworkClientPath: path.join(REPO_ROOT, 'src/main/feed-network-client.js'),
    includeLargeFoloFixture
  });
}

async function collectCapturedRefreshResults(appInstance) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const capture = await appInstance.evaluate(() => global.__tidingsRefreshOverlapCapture || { calls: [], inFlight: 0 });
    if (capture.calls.length && capture.inFlight === 0) {
      await appInstance.evaluate(() => {
        clearInterval(global.__tidingsRefreshOverlapTimer);
        global.__tidingsRefreshOverlapTimer = null;
        global.__tidingsRefreshOverlapGcObserver?.disconnect?.();
        global.__tidingsRefreshOverlapGcObserver = null;
        global.__tidingsServiceInstances?.clear?.();
        global.__tidingsLargeFoloOverlapPayload = null;
      });
      return {
        refreshCalls: capture.calls.map(({ source, scoped }) => ({ source, scoped })),
        refreshResults: capture.calls.flatMap((call) => call.results || []),
        mainOperations: Array.isArray(capture.mainOperations) ? capture.mainOperations : [],
        mainEventLoopSpikes: Array.isArray(capture.mainEventLoopSpikes) ? capture.mainEventLoopSpikes : [],
        gcEvents: Array.isArray(capture.gcEvents) ? capture.gcEvents : [],
        diagnostics: Array.isArray(capture.diagnostics) ? capture.diagnostics : [],
        feedNetwork: { ...capture.feedNetwork, workerThreadIds: [...capture.feedNetwork.workerThreadIds] },
        feedParser: {
          ...capture.feedParser,
          decodedRecords: capture.feedParser.decodedRecords.map((record) => ({ ...record })),
          workerThreadIds: [...capture.feedParser.workerThreadIds]
        }
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('refresh result capture did not settle within 5000ms');
}

async function prepareFixture(imageBaseUrl, opmlPath) {
  if (!fs.existsSync(opmlPath)) throw new Error(`OPML file not found: ${opmlPath}`);
  const opmlText = fs.readFileSync(opmlPath, 'utf8');
  const opmlFeedOutlines = (opmlText.match(/\bxmlUrl\s*=/gi) || []).length;
  const service = new TidingsService(dataDir, {
    useEntryStorageWorker: true,
    entryQueryWorkerFactory: (workerDataDir) => new EntryQueryWorker(workerDataDir)
  });
  try {
    await service.init();
    const imported = service.importOpml(opmlPath);
    service.updateSettings({
      general: {
        performanceMode,
        categoryDisplayMode: 'expanded',
        hideRead: false
      }
    });

    const articleFeeds = service.data.feeds.filter((feed) => feed.type === 'articles');
    if (!articleFeeds.length) throw new Error('OPML did not produce any article feeds for the scroll fixture');
    const imageFeed = service.store.upsertFeed({
      category: 'Refresh image fixture',
      title: 'Refresh image fixture',
      xmlUrl: `${imageBaseUrl}/feed.xml`,
      htmlUrl: imageBaseUrl,
      type: 'articles'
    });
    const communityFixture = syntheticFeedCount > 0
      ? service.data.feeds.find((feed) => feed.type === 'x')
      : service.store.upsertFeed({
          category: 'Refresh community fixture',
          title: 'Refresh community fixture',
          xmlUrl: `${imageBaseUrl}/feed-community.xml`,
          htmlUrl: imageBaseUrl,
          type: 'x'
        });
    if (!communityFixture) throw new Error('refresh overlap fixture could not provide a community feed');
    const entriesByFeed = new Map([
      [imageFeed.id, []],
      [communityFixture.id, []]
    ]);
    const imageExtensions = ['png', 'jpg', 'webp'];
    const base = Date.now() + 24 * 60 * 60 * 1_000;
    for (let index = 0; index < seedEntryCount; index += 1) {
      const type = index % 2 === 0 ? 'articles' : 'x';
      const read = index % 7 === 0;
      const starred = index % 11 === 0;
      const fixtureFeed = type === 'x' ? communityFixture : imageFeed;
      entriesByFeed.get(fixtureFeed.id).push({
        id: `refresh-overlap-${index}`,
        title: `Refresh overlap cached ${type} ${index}`,
        summary: `Deterministic cached article ${index} keeps the list scrollable while the real OPML refresh is running.`,
        text: `Cached body ${index}`,
        body: [{ t: 'p', zh: `Cached body ${index}` }],
        link: `${imageBaseUrl}/article-${index}`,
        imageUrl: `${imageBaseUrl}/fixture-${index % 3}.${imageExtensions[index % imageExtensions.length]}`,
        sourceTitle: fixtureFeed.title,
        type,
        publishedAt: new Date(base - index * 60_000).toISOString(),
        read,
        starred,
        fullTextStatus: 'full',
        fullTextVersion: ARTICLE_EXTRACT_VERSION
      });
    }
    service.store.withSaveBatchSync(() => {
      for (const [feedId, entries] of entriesByFeed) {
        if (entries.length) service.store.upsertEntries(feedId, entries);
      }
    });
    const seededEntries = [...entriesByFeed.values()].flat();
    service.store.updateEntriesRead(seededEntries.filter((_entry, index) => index % 7 === 0).map((entry) => entry.id), true);
    service.store.updateEntries(seededEntries.filter((_entry, index) => index % 11 === 0).map((entry) => entry.id), { starred: true });

    const feedsById = new Map(service.data.feeds.map((feed) => [feed.id, feed]));
    const refreshableFeeds = imported.feedIds
      .map((feedId) => feedsById.get(feedId))
      .filter((feed) => feed && /^https?:\/\//i.test(feed.xmlUrl || ''));
    const refreshFeeds = requestedFeedLimit > 0 ? refreshableFeeds.slice(0, requestedFeedLimit) : refreshableFeeds;
    const limited = refreshFeeds.length !== refreshableFeeds.length;
    const partialScope = limited;
    const scopedRefresh = partialScope;
    const synthetic = syntheticFeedCount > 0;
    const developmentOnly = synthetic;
    if (limited && !allowPartial) {
      throw new Error('TIDINGS_REFRESH_OVERLAP_MAX_FEEDS requires TIDINGS_REFRESH_OVERLAP_ALLOW_PARTIAL=1; partial runs are not release evidence');
    }
    const refreshFeedIds = refreshFeeds.map((feed) => feed.id);
    const localFixtureFeedIds = synthetic
      ? [imageFeed.id]
      : [imageFeed.id, communityFixture.id];
    refreshFeedIds.push(...localFixtureFeedIds);
    if (synthetic && refreshFeedIds.length !== syntheticFeedCount) {
      throw new Error(`synthetic refresh scope produced ${refreshFeedIds.length} feeds; expected exactly ${syntheticFeedCount} including the image fixture`);
    }
    await service.store.flushEntryPersistence();
    const articleFixtureEntryCount = entriesByFeed.get(imageFeed.id).length;
    const communityFixtureEntryCount = entriesByFeed.get(communityFixture.id).length;
    const persistedArticles = await service.entryQueryWorker.queryEntries({ view: 'articles', feedIds: [imageFeed.id], limit: 1 });
    const persistedCommunity = await service.entryQueryWorker.queryEntries({ view: 'x', feedIds: [communityFixture.id], limit: 1 });
    if (persistedArticles.total !== articleFixtureEntryCount || persistedCommunity.total !== communityFixtureEntryCount) {
      throw new Error(`refresh overlap fixture persisted ${persistedArticles.total} article and ${persistedCommunity.total} community entries; expected ${articleFixtureEntryCount} and ${communityFixtureEntryCount}`);
    }
    const requestedFeedDiagnostics = [...refreshFeeds, ...localFixtureFeedIds.map((feedId) => feedsById.get(feedId))]
      .filter(Boolean)
      .map((feed) => {
        let host = '';
        try { host = new URL(feed.xmlUrl).hostname; } catch {}
        return { feedId: feed.id, title: feed.title || feed.text || '', host };
      });
    const realNetworkFeedIds = synthetic ? [] : refreshFeeds.map((feed) => feed.id);
    const syntheticOpmlFeedIds = synthetic ? refreshFeeds.map((feed) => feed.id) : [];
    return {
      imported,
      opmlFeedOutlines,
      opmlOutlineCount: opmlFeedOutlines,
      opmlImportedUniqueCount: imported.imported,
      opmlDuplicateCount: imported.duplicates,
      opmlInvalidCount: imported.invalid,
      feedCount: service.data.feeds.length,
      categoryCount: service.data.categories.length,
      refreshableFeedCount: refreshableFeeds.length + localFixtureFeedIds.length,
      opmlRefreshFeedCount: refreshFeeds.length,
      realNetworkRequestedCount: realNetworkFeedIds.length,
      localFixtureRequestedCount: localFixtureFeedIds.length,
      syntheticRequestedCount: synthetic ? refreshFeedIds.length : 0,
      imageFixtureRefreshFeedCount: localFixtureFeedIds.includes(imageFeed.id) ? 1 : 0,
      communityFixtureRefreshFeedCount: localFixtureFeedIds.includes(communityFixture.id) ? 1 : 0,
      articleFixtureEntryCount,
      communityFixtureEntryCount,
      refreshFeedIds,
      realNetworkFeedIds,
      syntheticOpmlFeedIds,
      localFixtureFeedIds,
      requestedFeedDiagnostics,
      imageFeedId: imageFeed.id,
      communityFixtureFeedId: communityFixture.id,
      opmlPath,
      synthetic,
      developmentOnly,
      scopedRefresh,
      partialScope
    };
  } finally {
    clearTimeout(service.feedIconRetryTimer);
    clearTimeout(service.store.cacheEnforcementTimer);
    await service.entryQueryWorker?.close();
  }
}

async function startImageFixtureServer() {
  const fixtures = IMAGE_FIXTURES.map((fixture) => ({
    body: fixture.body || fs.readFileSync(fixture.path),
    contentType: fixture.contentType,
    kind: fixture.kind
  }));
  const requests = { total: 0, paths: {}, statuses: {}, events: [] };
  const syntheticResponseTimers = new Set();
  const server = http.createServer((request, response) => {
    requests.total += 1;
    requests.paths[request.url] = (requests.paths[request.url] || 0) + 1;
    const recordResponse = ({ routeKind, body, contentType, fixtureKind = '' }) => {
      const event = {
        path: request.url,
        routeKind,
        fixtureKind,
        actualFixtureKind: routeKind === 'image' ? imageKindFromBuffer(body) : '',
        contentType,
        bodyBytes: Buffer.byteLength(body),
        completed: false,
        status: null
      };
      requests.events.push(event);
      let recorded = false;
      const finish = (status) => {
        if (recorded) return;
        recorded = true;
        event.status = status;
        event.completed = status === 200;
        requests.statuses[status] = (requests.statuses[status] || 0) + 1;
      };
      response.once('finish', () => finish(response.statusCode || 200));
      response.once('close', () => {
        if (!response.writableFinished) finish(499);
      });
    };
    if (/\/(?:feed(?:-\d+)?|feed-community)\.xml(?:\?|$)/.test(request.url)) {
      const feedIndex = request.url.startsWith('/feed-community.xml')
        ? syntheticFeedCount + 1
        : Number(request.url.match(/feed-(\d+)/)?.[1] || syntheticFeedCount);
      const extension = ['png', 'jpg', 'webp'][feedIndex % 3];
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const itemUrl = `${baseUrl}/synthetic-entry-${feedIndex}`;
      const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Synthetic ${feedIndex}</title><link>${baseUrl}</link><description>Refresh overlap fixture</description><item><guid>${itemUrl}</guid><title>Synthetic refreshed entry ${feedIndex}</title><link>${itemUrl}</link><pubDate>${new Date().toUTCString()}</pubDate><description><![CDATA[<p>Synthetic refresh body ${feedIndex}</p><img src="${baseUrl}/fixture-${feedIndex % 3}.${extension}">]]></description></item></channel></rss>`;
      const split = Math.ceil(xml.length / 2);
      recordResponse({ routeKind: 'feed', body: xml, contentType: 'application/rss+xml' });
      response.writeHead(200, {
        'content-type': 'application/rss+xml; charset=utf-8',
        'cache-control': 'no-store',
        'transfer-encoding': 'chunked'
      });
      response.write(xml.slice(0, split));
      const clearResponseTimer = () => {
        if (!timer) return;
        clearTimeout(timer);
        syntheticResponseTimers.delete(timer);
        timer = null;
      };
      let timer = setTimeout(() => {
        syntheticResponseTimers.delete(timer);
        timer = null;
        if (!response.destroyed) response.end(xml.slice(split));
      }, syntheticFeedDelayMs);
      syntheticResponseTimers.add(timer);
      response.once('close', clearResponseTimer);
      return;
    }
    const fixtureIndex = Math.abs(Number(request.url.match(/fixture-(\d+)/)?.[1]) || 0) % fixtures.length;
    const fixture = fixtures[fixtureIndex];
    recordResponse({
      routeKind: /\/fixture-\d+\.(?:png|jpe?g|webp)(?:[?#]|$)/i.test(request.url) ? 'image' : 'auxiliary',
      body: fixture.body,
      contentType: fixture.contentType,
      fixtureKind: fixture.kind
    });
    response.setHeader('content-type', fixture.contentType);
    response.setHeader('cache-control', 'public, max-age=3600');
    response.end(fixture.body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    server,
    syntheticResponseTimers,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    getStats: () => ({
      total: requests.total,
      paths: { ...requests.paths },
      statuses: { ...requests.statuses },
      events: requests.events.map((event) => ({ ...event }))
    })
  };
}

function buildTargets(shell, imageFeedId) {
  const rows = Array.isArray(shell.feeds?.articles) ? shell.feeds.articles : [];
  const targets = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row.type !== 'group') continue;
    const queryFeedIds = [];
    let firstFeed = null;
    for (let cursor = index + 1; cursor < rows.length && rows[cursor].type !== 'group'; cursor += 1) {
      queryFeedIds.push(rows[cursor].id);
      if (!firstFeed) firstFeed = { kind: 'feed', id: rows[cursor].id, rowIndex: cursor + 2, queryFeedIds: [rows[cursor].id] };
    }
    targets.push({ kind: 'category', id: row.id, rowIndex: index + 2, queryFeedIds });
    if (firstFeed) targets.push(firstFeed);
    if (targets.filter((target) => target.kind === 'category').length >= 4 && targets.filter((target) => target.kind === 'feed').length >= 4) break;
  }
  const imageFeedIndex = rows.findIndex((row) => row.type === 'feed' && row.id === imageFeedId);
  if (imageFeedIndex >= 0 && !targets.some((target) => target.id === imageFeedId)) {
    targets.push({ kind: 'feed', id: imageFeedId, rowIndex: imageFeedIndex + 2, queryFeedIds: [imageFeedId] });
  }
  return targets;
}

async function installMeasurement(page) {
  return page.evaluate(async () => {
    const waitFrames = (count = 2) => new Promise((resolve) => {
      const step = () => (--count <= 0 ? resolve() : requestAnimationFrame(step));
      requestAnimationFrame(step);
    });
    const supported = typeof PerformanceObserver === 'function'
      && Array.isArray(PerformanceObserver.supportedEntryTypes)
      && PerformanceObserver.supportedEntryTypes.includes('longtask');
    const calibration = [];
    const measurement = [];
    const longTaskWindows = [];
    let phase = 'calibration';
    let state = null;
    let observer = null;
    let observerError = '';
    const captureLongTasks = (entries) => {
      if (!state) return;
      const capturedAtMs = performance.now();
      const openWindow = {
        action: state.currentAction,
        startTimeMs: state.currentActionStartedAt,
        endTimeMs: capturedAtMs
      };
      const windows = [...state.actionWindows, openWindow];
      for (const entry of entries) {
        const startTimeMs = entry.startTime;
        const endTimeMs = startTimeMs + entry.duration;
        const measuredPhases = longTaskWindows
          .filter((window) => Math.min(endTimeMs, window.endTimeMs) > Math.max(startTimeMs, window.startTimeMs))
          .map((window) => window.phase);
        if (!measuredPhases.length) continue;
        const attributed = windows
          .map((window) => ({
            action: window.action,
            overlapMs: Math.max(0, Math.min(endTimeMs, window.endTimeMs) - Math.max(startTimeMs, window.startTimeMs))
          }))
          .sort((left, right) => right.overlapMs - left.overlapMs)[0];
        measurement.push({
          durationMs: entry.duration,
          startTimeMs,
          endTimeMs,
          capturedAtMs,
          currentAction: state.currentAction,
          attributedAction: attributed?.overlapMs > 0 ? attributed.action : state.currentAction,
          refreshActive: measuredPhases.includes('interaction'),
          phases: measuredPhases
        });
      }
    };
    if (supported) {
      try {
        observer = new PerformanceObserver((entryList) => {
          if (phase === 'calibration') calibration.push(...entryList.getEntries().map((entry) => entry.duration));
          else captureLongTasks(entryList.getEntries());
        });
        observer.observe({ type: 'longtask', buffered: false });
      } catch (error) {
        observerError = error?.message || String(error);
      }
    }
    await waitFrames(2);
    if (observer) {
      const started = performance.now();
      while (performance.now() - started < 65) {
        // Intentional one-time probe: proves the Long Task observer is live.
      }
      await waitFrames(3);
      calibration.push(...observer.takeRecords().map((entry) => entry.duration));
    }
    const calibrated = calibration.some((duration) => duration >= 50);
    calibration.length = 0;
    phase = 'measurement';
    await waitFrames(2);
    if (observer) observer.takeRecords();

    const progressEvents = [];
    const decodeEvents = [];
    const slotIds = new WeakMap();
    let nextSlotId = 1;
    const slotIdFor = (row) => {
      if (!row) return 0;
      if (!slotIds.has(row)) slotIds.set(row, nextSlotId++);
      return slotIds.get(row);
    };
    const nativeDecode = HTMLImageElement.prototype.decode;
    if (typeof nativeDecode === 'function') {
      HTMLImageElement.prototype.decode = function instrumentedDecode(...args) {
        const image = this;
        const row = image.closest?.('.art-item[data-entry-id]');
        const event = {
          startedAtMs: performance.now(),
          startedAtEpochMs: Date.now(),
          endedAtMs: null,
          endedAtEpochMs: null,
          outcome: 'pending',
          entryId: row?.dataset.entryId || image.dataset.entryId || '',
          slotId: slotIdFor(row),
          dataSrc: image.dataset.src || '',
          src: image.currentSrc || image.src || '',
          isThumbnail: image.classList?.contains('art-thumb') || false
        };
        decodeEvents.push(event);
        return nativeDecode.apply(image, args).then((value) => {
          event.endedAtMs = performance.now();
          event.endedAtEpochMs = Date.now();
          event.outcome = 'resolved';
          event.currentEntryId = image.closest?.('.art-item[data-entry-id]')?.dataset.entryId || image.dataset.entryId || '';
          event.currentSlotId = slotIdFor(image.closest?.('.art-item[data-entry-id]'));
          event.currentSrc = image.currentSrc || image.src || '';
          try {
            const requestUrl = new URL(image.dataset.proxyRequestUrl || '');
            event.protocolEntryId = requestUrl.protocol === 'tidings-media:'
              ? decodeURIComponent(requestUrl.pathname.replace(/^\//, ''))
              : '';
            event.protocolSource = requestUrl.searchParams.get('url') || '';
          } catch {
            event.protocolEntryId = '';
            event.protocolSource = '';
          }
          event.naturalWidth = image.naturalWidth || 0;
          event.naturalHeight = image.naturalHeight || 0;
          event.responseStatus = Number(performance.getEntriesByName(event.currentSrc).at(-1)?.responseStatus || 0);
          return value;
        }, (error) => {
          event.endedAtMs = performance.now();
          event.endedAtEpochMs = Date.now();
          event.outcome = 'rejected';
          event.error = error?.message || String(error);
          event.currentSrc = image.currentSrc || image.src || '';
          event.responseStatus = Number(performance.getEntriesByName(event.currentSrc).at(-1)?.responseStatus || 0);
          throw error;
        });
      };
    }
    state = {
      observer,
      observerSupported: supported,
      observerCalibrated: calibrated,
      observerError,
      measurement,
      slotIdFor,
      longTaskWindows,
      openLongTaskWindow(name) {
        const window = { phase: String(name), startTimeMs: performance.now(), endTimeMs: Infinity };
        this.longTaskWindows.push(window);
        return window;
      },
      closeLongTaskWindow(window) {
        if (window && !Number.isFinite(window.endTimeMs)) window.endTimeMs = performance.now();
      },
      currentAction: 'idle',
      currentActionStartedAt: performance.now(),
      actionWindows: [],
      captureLongTasks,
      setCurrentAction(action) {
        const next = String(action || 'idle');
        if (next === this.currentAction) return;
        const now = performance.now();
        this.actionWindows.push({ action: this.currentAction, startTimeMs: this.currentActionStartedAt, endTimeMs: now });
        this.currentAction = next;
        this.currentActionStartedAt = now;
      },
      progressEvents,
      decodeEvents,
      nativeDecode,
      refreshDoneAt: null,
      reconciliationWindow: null,
      reconciliationFrameIntervals: [],
      reconciliationFrameCount: 0,
      reconciliationFrameRequest: 0,
      reconciliationFinished: false,
      reconciliationMutationCount: 0,
      lastReconciliationMutationAt: 0,
      startReconciliationMeasurement() {
        if (this.reconciliationWindow) return;
        this.reconciliationWindow = this.openLongTaskWindow('reconciliation');
        let previousFrame = null;
        const sampleFrame = (now) => {
          if (previousFrame !== null) this.reconciliationFrameIntervals.push(now - previousFrame);
          previousFrame = now;
          this.reconciliationFrameCount += 1;
          if (!this.reconciliationFinished) this.reconciliationFrameRequest = requestAnimationFrame(sampleFrame);
        };
        this.reconciliationFrameRequest = requestAnimationFrame(sampleFrame);
      },
      progressState: null,
      refreshSettled: false,
      refreshError: '',
      refreshResults: [],
      refreshTrigger: '',
      refreshPromise: null,
      unsubscribeProgress: null
    };
    state.unsubscribeProgress = window.tidings.onRefreshProgress((progress = {}) => {
      const event = {
        at: performance.now(),
        phase: progress.phase || '',
        active: !!progress.active,
        total: Number(progress.total) || 0,
        completed: Number(progress.completed) || 0,
        ok: Number(progress.ok) || 0,
        failed: Number(progress.failed) || 0,
        operationCount: Number(progress.operationCount) || 0,
        scopes: Array.isArray(progress.scopes) ? [...progress.scopes] : [],
        sources: Array.isArray(progress.sources) ? [...progress.sources] : [],
        lastCompletedSource: progress.lastCompletedSource || '',
        lastResult: progress.lastResult ? {
          total: Number(progress.lastResult.total) || 0,
          completed: Number(progress.lastResult.completed) || 0,
          ok: Number(progress.lastResult.ok) || 0,
          failed: Number(progress.lastResult.failed) || 0,
          scope: progress.lastResult.scope || '',
          source: progress.lastResult.source || ''
        } : null
      };
      state.progressState = event;
      progressEvents.push(event);
      if (event.phase === 'done' && !event.active) {
        state.refreshDoneAt = event.at;
        state.setCurrentAction('reconciliation');
        state.startReconciliationMeasurement();
      }
      if (event.phase === 'done' && !event.active) state.refreshSettled = true;
    });
    state.listObserver = new MutationObserver(() => {
      if (state.refreshDoneAt === null) return;
      state.reconciliationMutationCount += 1;
      state.lastReconciliationMutationAt = performance.now();
    });
    const listBody = document.querySelector('#listBody');
    if (listBody) {
      state.listObserver.observe(listBody, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['aria-busy', 'class', 'data-entry-id', 'src']
      });
    }
    window.__tidingsRefreshOverlap = state;
    return { supported, calibrated, observerError };
  });
}

async function configurePerformanceModeAndSettleStorage(page) {
  return page.evaluate(async (requestedPerformanceMode) => {
    const settings = await window.tidings.updateSettings({
      general: { performanceMode: requestedPerformanceMode, categoryDisplayMode: 'expanded', hideRead: false }
    });
    return settings?.general?.performanceMode || '';
  }, performanceMode);
}

async function startRefresh(page, refreshFeedIds, scopedRefresh, settingsMode) {
  await page.evaluate(async ({ feedIds, isScoped, timeoutMs, shouldFetchIcons, configuredPerformanceMode }) => {
    const state = window.__tidingsRefreshOverlap;
    state.settingsMode = configuredPerformanceMode;
    const options = isScoped ? {
      feedIds,
      timeoutMs,
      fetchIcon: shouldFetchIcons,
      awaitIcons: shouldFetchIcons,
      fetchSubtitles: false,
      source: 'manual'
    } : null;
    state.refreshTrigger = isScoped ? 'renderer-ipc-partial' : 'renderer-ui-full';
    if (isScoped) {
      state.refreshPromise = Promise.resolve(window.tidings.refreshAll(options))
        .then(() => { state.refreshSettled = true; })
        .catch((error) => {
          state.refreshError = error?.message || String(error);
          state.refreshSettled = true;
        });
    } else {
      const refreshButton = document.querySelector('#btnRefresh');
      if (!refreshButton) throw new Error('global refresh button is unavailable');
      const EventType = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
      refreshButton.dispatchEvent(new EventType('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      refreshButton.dispatchEvent(new EventType('pointerup', { bubbles: true, cancelable: true, button: 0 }));
      refreshButton.click();
    }
  }, { feedIds: refreshFeedIds, isScoped: scopedRefresh, timeoutMs: feedTimeoutMs, shouldFetchIcons: fetchIcons, configuredPerformanceMode: settingsMode });
}

async function armAutomaticRefresh(page, settingsMode) {
  await page.evaluate((configuredPerformanceMode) => {
    const state = window.__tidingsRefreshOverlap;
    state.settingsMode = configuredPerformanceMode;
    state.refreshTrigger = 'app-startup-auto';
  }, settingsMode);
}

async function waitForRefreshStart(page, expectedSource) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const current = window.__tidingsRefreshOverlap;
      return {
        active: !!current?.progressState?.active,
        events: current?.progressEvents?.length || 0,
        settled: !!current?.refreshSettled,
        error: current?.refreshError || '',
        sources: current?.progressState?.sources || []
      };
    });
    if (state.active && state.sources.includes(expectedSource)) return state;
    if (state.settled) throw new Error(`refresh settled before an active overlap window was observed: ${state.error || 'no active progress event'}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`refresh did not publish an active ${expectedSource} progress state within 15 seconds`);
}

async function collectMainPerformanceMetrics(page, {
  minimumSamples = 1,
  timeoutMs = 1_000,
  includeStorage = true,
  initialWaitMs = 0,
  measurement = null
} = {}) {
  if (initialWaitMs > 0) await new Promise((resolve) => setTimeout(resolve, initialWaitMs));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const metrics = await page.evaluate(async (shouldIncludeStorage) => {
    if (typeof window.tidings.getTestPerformanceMetrics !== 'function') {
      throw new Error('test-performance-metrics-api-unavailable');
    }
      return window.tidings.getTestPerformanceMetrics({ includeStorage: shouldIncludeStorage });
    }, includeStorage);
    const eventLoopDelay = metrics?.mainEventLoopDelay || null;
    const sampleCount = Number(eventLoopDelay?.sampleCount);
    const p95Ms = Number(eventLoopDelay?.p95Ms);
    const maxMs = Number(eventLoopDelay?.maxMs);
    const storage = metrics?.storage;
    if (includeStorage && (!storage || storage.workerEnabled !== true || storage.adapterAttached !== true
        || storage.mainDatabaseClosed !== true || !Number.isInteger(storage.threadId) || storage.threadId <= 0)) {
      throw new Error('test-performance-metrics-api-returned-invalid-storage-worker-state');
    }
    if (Number.isInteger(sampleCount) && sampleCount >= minimumSamples) {
      if (!Number.isFinite(p95Ms) || !Number.isFinite(maxMs)) {
        throw new Error('test-performance-metrics-api-returned-no-main-event-loop-delay');
      }
      return {
        available: true,
        ...eventLoopDelay,
        sampleCount,
        p95Ms,
        maxMs,
        ...(measurement ? { measurement: { ...measurement, endedAtEpochMs: Date.now() } } : {}),
        storage
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`test-performance-metrics-api-returned-fewer-than-${minimumSamples}-samples`);
}

async function beginMainEventLoopMeasurement(page, options = {}) {
  await resetMainEventLoopDelay(page, options);
  return {
    generation: ++mainEventLoopMeasurementGeneration,
    startedAtEpochMs: Date.now()
  };
}

async function resetMainEventLoopDelay(page, { includeStorage = true } = {}) {
  return page.evaluate(async (shouldIncludeStorage) => {
    if (typeof window.tidings.resetTestPerformanceMetrics !== 'function') {
      throw new Error('test-performance-metrics-reset-api-unavailable');
    }
    const result = await window.tidings.resetTestPerformanceMetrics({ includeStorage: shouldIncludeStorage });
    if (result?.reset !== true) throw new Error('test-performance-metrics-reset-failed');
    const storage = result?.storage;
    if (shouldIncludeStorage && (!storage || storage.workerEnabled !== true || storage.adapterAttached !== true
        || storage.mainDatabaseClosed !== true || !Number.isInteger(storage.threadId) || storage.threadId <= 0)) {
      throw new Error('test-performance-metrics-reset-returned-invalid-storage-worker-state');
    }
    return storage;
  }, includeStorage);
}

async function settleMainEventLoopMonitor(page) {
  await resetMainEventLoopDelay(page);
  await page.waitForTimeout(50);
  await resetMainEventLoopDelay(page);
}

async function prepareFocusApproximation(app) {
  return app.evaluate(async ({ app, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) return false;
    const probe = new BrowserWindow({
      show: false, width: 8, height: 8, x: -10_000, y: -10_000,
      focusable: true, skipTaskbar: true, webPreferences: { sandbox: true }
    });
    await probe.loadURL('about:blank');
    const waitUntil = async (predicate, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return false;
    };
    probe.show();
    probe.moveTop();
    probe.focus();
    await waitUntil(() => probe.isFocused(), 1_000);
    app.focus?.({ steal: true });
    win.moveTop();
    win.focus();
    await waitUntil(() => win.isFocused(), 1_000);
    globalThis.__tidingsRefreshMainWindowId = win.id;
    globalThis.__tidingsRefreshFocusProbe = probe;
    return true;
  });
}

function sumStorageDiagnostics(...snapshots) {
  const valid = snapshots.filter(Boolean);
  if (!valid.length) return null;
  const sumFields = ['workerStartCount', 'callCount', 'completedCallCount', 'successfulCallCount', 'canceledCallCount', 'failedCallCount', 'attemptCount', 'upsertCallCount', 'upsertEntryCount'];
  const sumMaps = ['calls', 'completedCalls', 'successfulCalls', 'canceledCalls', 'attempts'];
  const combined = {
    threadId: valid.at(-1).threadId,
    workerEnabled: valid.every((item) => item.workerEnabled === true),
    adapterAttached: valid.every((item) => item.adapterAttached === true),
    mainDatabaseClosed: valid.every((item) => item.mainDatabaseClosed === true)
  };
  for (const field of sumFields) combined[field] = valid.reduce((total, item) => total + (Number(item[field]) || 0), 0);
  for (const field of sumMaps) {
    combined[field] = {};
    for (const item of valid) {
      for (const [name, count] of Object.entries(item[field] || {})) {
        combined[field][name] = (combined[field][name] || 0) + (Number(count) || 0);
      }
    }
  }
  return combined;
}

function gateMainEventLoopPhase(_failures, _name, metrics) {
  return {
    ...metrics,
    gated: false,
    diagnosticReason: 'electron-native-idle-sleep',
    thresholdP95Ms: maximumMainEventLoopP95Ms,
    thresholdMaxMs: maximumMainEventLoopDelayMs
  };
}

async function measureFocusApproximation(app, page) {
  const samples = [];
  const misses = [];
  const setupFailures = [];
  const rounds = [];
  const mainEventLoopRounds = [];
  let attempts = 0;
  const maximumAttempts = minimumFocusSamples * 2;
  for (let index = 0; index < maximumAttempts && samples.length < minimumFocusSamples; index += 1) {
    const activeAtStart = await page.evaluate(() => !!window.__tidingsRefreshOverlap?.progressState?.active);
    if (!activeAtStart) break;
    const setupStartedAtEpochMs = Date.now();
    const outbound = await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.fromId(globalThis.__tidingsRefreshMainWindowId);
      const probe = globalThis.__tidingsRefreshFocusProbe;
      if (!win || win.isDestroyed() || !probe || probe.isDestroyed()) {
        return { ok: false, reason: 'browser-window-unavailable' };
      }
      const deadline = Date.now() + 1_000;
      probe.show();
      probe.moveTop();
      probe.focus();
      while (Date.now() < deadline) {
        if (probe.isFocused() && !win.isFocused()) return { ok: true };
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return { ok: false, reason: 'probe-focus-timeout', focused: win.isFocused() };
    });
    if (!outbound.ok) {
      const endedAtEpochMs = Date.now();
      setupFailures.push({
        setupAttempt: index + 1,
        startedAtEpochMs: setupStartedAtEpochMs,
        endedAtEpochMs,
        durationMs: endedAtEpochMs - setupStartedAtEpochMs,
        reason: outbound.reason || 'unknown',
        focused: !!outbound.focused,
        refreshActiveAtStart: activeAtStart
      });
      continue;
    }
    attempts += 1;
    const focusRound = { round: attempts, startedAtEpochMs: Date.now() };
    rounds.push(focusRound);
    await page.evaluate(() => window.__tidingsRefreshOverlap?.setCurrentAction('focus'));
    const activeAtInboundStart = await page.evaluate(() => !!window.__tidingsRefreshOverlap?.progressState?.active);
    let result = { ok: false, reason: 'main-focus-not-attempted' };
    let round = null;
    try {
      result = await app.evaluate(async ({ app, BrowserWindow }) => {
        const win = BrowserWindow.fromId(globalThis.__tidingsRefreshMainWindowId);
        const probe = globalThis.__tidingsRefreshFocusProbe;
        if (!win || win.isDestroyed() || !probe || probe.isDestroyed()) {
          return { ok: false, reason: 'browser-window-unavailable' };
        }
        const waitUntil = async (predicate, timeoutMs) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return true;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          return false;
        };
        const started = performance.now();
        app.focus?.({ steal: true });
        win.moveTop();
        win.focus();
        const focused = await waitUntil(() => win.isVisible() && win.isFocused(), 1_000);
        return { ok: focused, switched: true, focused, refocusMs: performance.now() - started };
      });
      const roundMeasurement = await beginMainEventLoopMeasurement(page, { includeStorage: false });
      round = await collectMainPerformanceMetrics(page, {
        minimumSamples: MAIN_EVENT_LOOP_MIN_PHASE_SAMPLES,
        includeStorage: false,
        initialWaitMs: FOCUS_POST_WINDOW_MS,
        measurement: roundMeasurement
      });
    } finally {
      await page.evaluate(() => {
        const harness = window.__tidingsRefreshOverlap;
        if (harness?.observer) harness.captureLongTasks(harness.observer.takeRecords());
        harness?.setCurrentAction('idle');
      });
    }
    const activeAtEnd = await page.evaluate(() => !!window.__tidingsRefreshOverlap?.progressState?.active);
    const endedAtEpochMs = Date.now();
    Object.assign(focusRound, {
      endedAtEpochMs,
      durationMs: endedAtEpochMs - focusRound.startedAtEpochMs,
      outcome: result.ok && round && activeAtStart && activeAtInboundStart && activeAtEnd ? 'sampled' : 'miss',
      phase: 'inbound',
      reason: result.ok ? '' : (result.reason || 'unknown'),
      refocusMs: Number.isFinite(result.refocusMs) ? result.refocusMs : null,
      refreshActiveAtStart: activeAtStart,
      refreshActiveAtInboundStart: activeAtInboundStart,
      refreshActiveAtEnd: activeAtEnd
    });
    if (result.ok && round && activeAtStart && activeAtInboundStart && activeAtEnd) {
      samples.push(result.refocusMs);
      mainEventLoopRounds.push(round);
    } else {
      misses.push({ phase: 'inbound', ...result, activeAtStart, activeAtInboundStart, activeAtEnd });
    }
  }
  await app.evaluate(({ BrowserWindow }) => {
    const probe = globalThis.__tidingsRefreshFocusProbe;
    const win = BrowserWindow.fromId(globalThis.__tidingsRefreshMainWindowId);
    if (probe && !probe.isDestroyed()) probe.hide();
    if (win && !win.isDestroyed()) win.focus();
  });
  const storage = (await collectMainPerformanceMetrics(page, {
    minimumSamples: 1,
    includeStorage: true
  })).storage;
  const roundMaxima = mainEventLoopRounds.map((round) => round.maxMs);
  const roundP95Values = mainEventLoopRounds.map((round) => round.p95Ms);
  const focusEventStats = distribution(roundMaxima);
  const attemptSummary = summarizeFocusAttempts(samples, misses, attempts);
  const measurementSegments = mainEventLoopRounds
    .map((round) => round.measurement)
    .filter(Boolean);
  return {
    label: 'secondary BrowserWindow to main-window focus round-trip; not equivalent to Command-Tab',
    samples,
    misses,
    setupFailures,
    rounds,
    ...attemptSummary,
    storage,
    mainEventLoopDelay: {
      available: mainEventLoopRounds.length > 0,
      sampleCount: mainEventLoopRounds.length,
      minMs: focusEventStats.samples ? Math.min(...roundMaxima) : null,
      maxMs: focusEventStats.maxMs,
      meanMs: focusEventStats.samples
        ? roundMaxima.reduce((total, value) => total + value, 0) / roundMaxima.length
        : null,
      p50Ms: focusEventStats.p50Ms,
      p95Ms: percentile(roundMaxima, 0.95),
      p99Ms: percentile(roundMaxima, 0.99),
      postFocusWindowP95MaxMs: roundP95Values.length ? Math.max(...roundP95Values) : null,
      minimumRoundSampleCount: mainEventLoopRounds.length
        ? Math.min(...mainEventLoopRounds.map((round) => round.sampleCount))
        : 0,
      measurement: measurementSegments.length ? {
        generationStart: measurementSegments[0].generation,
        generationEnd: measurementSegments.at(-1).generation,
        startedAtEpochMs: measurementSegments[0].startedAtEpochMs,
        endedAtEpochMs: measurementSegments.at(-1).endedAtEpochMs,
        segments: measurementSegments
      } : null,
      rounds: mainEventLoopRounds.map(({ storage: _storage, ...round }) => round)
    }
  };
}

async function measureOverlap(page, targets, imageFeedId) {
  return page.evaluate(async ({ interactionDurationMs, minimumSamples, minimumSettingsClickSamples, minimumViewSwitchSamples, actionTargets, finalFeedId }) => {
    const harness = window.__tidingsRefreshOverlap;
    const interactionLongTaskWindow = harness.openLongTaskWindow('interaction');
    harness.setCurrentAction('scroll');
    const waitFrames = (count = 2) => new Promise((resolve) => {
      const step = () => (--count <= 0 ? resolve() : requestAnimationFrame(step));
      requestAnimationFrame(step);
    });
    const waitUntil = async (predicate, timeoutMs = 3_000) => {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        if (predicate()) return true;
        await waitFrames(1);
      }
      return false;
    };
    const selectorFor = (target) => target.kind === 'category'
      ? `.feed-group[data-category-id="${CSS.escape(target.id)}"] .feed-group-select`
      : `.feed-item[data-feed-id="${CSS.escape(target.id)}"]`;
    const activeFor = (target) => {
      if (target.kind === 'category') {
        const group = document.querySelector(`.feed-group[data-category-id="${CSS.escape(target.id)}"]`);
        return !!group?.classList.contains('active') && group.querySelector('.feed-group-select')?.getAttribute('aria-current') === 'page';
      }
      const feed = document.querySelector(`.feed-item[data-feed-id="${CSS.escape(target.id)}"]`);
      return !!feed?.classList.contains('active') && feed.getAttribute('aria-current') === 'page';
    };
    const ensureTarget = async (target) => {
      const body = document.querySelector('#feedsBody');
      body.scrollTop = Math.max(0, target.rowIndex * 34 - body.clientHeight / 2);
      body.dispatchEvent(new Event('scroll', { bubbles: false }));
      await waitFrames(2);
      return document.querySelector(selectorFor(target));
    };
    const pointerClick = (element) => {
      const EventType = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
      element.dispatchEvent(new EventType('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      element.dispatchEvent(new EventType('pointerup', { bubbles: true, cancelable: true, button: 0 }));
      element.click();
    };
    const restoreGlobal = async () => {
      const title = document.querySelector('#feedsTitle');
      if (!title) return false;
      pointerClick(title);
      const settled = await waitUntil(() => !document.querySelector('#feedsBody [aria-current="page"]'), 3_000);
      await waitFrames(2);
      return settled;
    };

    const clickSamples = [];
    const clickByKind = { category: [], feed: [] };
    const ipcSamples = [];
    const clickMisses = [];
    const ipcMisses = [];
    const viewSwitchSamples = [];
    const viewSwitchMisses = [];
    const settingsSamples = [];
    const settingsMisses = [];
    let overlapClickSamples = 0;
    const frameIntervals = [];
    const initialVisibleEntryIds = new Set(
      [...document.querySelectorAll('#listBody .art-item[data-entry-id]')].map((row) => row.dataset.entryId)
    );
    const slotEntries = new Map();
    const reusedSlotIds = new Set();
    const slotTransitions = [];
    const imageCandidates = new Map();
    let activeImageFrameSamples = 0;
    let maximumSidebarRows = 0;
    let maximumSidebarLogicalRows = 0;
    let maximumListRows = 0;
    let maximumListLogicalRows = 0;
    let sidebarAllowedRows = 0;
    let listAllowedRows = 0;

    const sampleDom = () => {
      const sidebar = document.querySelector('#feedsBody');
      const list = document.querySelector('#listBody');
      const sidebarRows = document.querySelectorAll('#feedsBody .feed-group, #feedsBody .feed-item, #feedsBody .feed-fav-entry').length;
      const listRows = document.querySelectorAll('#listBody .art-item').length;
      const sidebarLogical = Math.round((parseFloat(document.querySelector('#feedsBody .feed-tree-spacer')?.style.height || '0') || 0) / 34) || sidebarRows;
      const listLogical = Math.round((parseFloat(document.querySelector('#listBody .list-virtual-spacer')?.style.height || '0') || 0) / 92) || listRows;
      maximumSidebarRows = Math.max(maximumSidebarRows, sidebarRows);
      maximumSidebarLogicalRows = Math.max(maximumSidebarLogicalRows, sidebarLogical);
      maximumListRows = Math.max(maximumListRows, listRows);
      maximumListLogicalRows = Math.max(maximumListLogicalRows, listLogical);
      sidebarAllowedRows = Math.max(sidebarAllowedRows, Math.ceil((sidebar?.clientHeight || 600) / 34) + 60);
      listAllowedRows = Math.max(listAllowedRows, Math.ceil((list?.clientHeight || 600) / 92) + 16);
      if (harness.progressState?.active) {
        for (const row of document.querySelectorAll('#listBody .list-virtual-window > .art-item[data-entry-id]')) {
          const slotId = harness.slotIdFor(row);
          const entryId = row.dataset.entryId || '';
          const previousEntryId = slotEntries.get(slotId);
          if (previousEntryId && previousEntryId !== entryId) {
            slotTransitions.push({ atMs: performance.now(), slotId, fromEntryId: previousEntryId, toEntryId: entryId });
            reusedSlotIds.add(slotId);
          }
          slotEntries.set(slotId, entryId);
          const thumbnail = row.querySelector('.art-thumb');
          if (!thumbnail || initialVisibleEntryIds.has(entryId) || !reusedSlotIds.has(slotId)) continue;
          const key = `${slotId}:${entryId}`;
          imageCandidates.set(key, {
            slotId,
            entryId,
            dataSrc: thumbnail.dataset.src || '',
            src: thumbnail.currentSrc || thumbnail.src || ''
          });
        }
      }
    };

    sampleDom();
    const measurementStarted = performance.now();
    const scrollDeadline = measurementStarted + interactionDurationMs;
    const scrollPump = new Promise((resolve) => {
      let previous = 0;
      let previousWasActive = false;
      const step = (now) => {
        const refreshActive = !!harness.progressState?.active;
        if (refreshActive && previousWasActive && previous) frameIntervals.push(now - previous);
        previous = now;
        previousWasActive = refreshActive;
        const list = document.querySelector('#listBody');
        if (list && refreshActive) {
          const thumbnails = [...list.querySelectorAll('.art-thumb')];
          if (thumbnails.length) activeImageFrameSamples += 1;
        }
        sampleDom();
        if (now < scrollDeadline) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });

    const imageScrollPositions = [0.2, 0.72, 0.38, 0.9, 0.55, 0.08];
    for (const ratio of imageScrollPositions) {
      if (!harness.progressState?.active || performance.now() >= scrollDeadline - 2_000) break;
      const list = document.querySelector('#listBody');
      const maximum = Math.max(0, (list?.scrollHeight || 0) - (list?.clientHeight || 0));
      if (!list || maximum <= 0) break;
      list.scrollTop = ratio * maximum;
      list.dispatchEvent(new Event('scroll', { bubbles: false }));
      await waitFrames(3);
      sampleDom();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await waitFrames(2);
      sampleDom();
    }

    const runClick = async (target) => {
      const element = await ensureTarget(target);
      if (!element) {
        clickMisses.push({ kind: target.kind, id: target.id, reason: 'target-not-rendered' });
        return;
      }
      const activeAtStart = !!harness.progressState?.active;
      harness.setCurrentAction('click');
      const started = performance.now();
      pointerClick(element);
      const settled = await waitUntil(() => activeFor(target));
      await waitFrames(2);
      const activeAtEnd = !!harness.progressState?.active;
      const elapsed = performance.now() - started;
      if (!settled) {
        clickMisses.push({ kind: target.kind, id: target.id, reason: 'visible-scope-timeout', elapsedMs: elapsed });
      } else if (activeAtStart && activeAtEnd) {
        clickSamples.push(elapsed);
        clickByKind[target.kind].push(elapsed);
        overlapClickSamples += 1;
      } else clickMisses.push({ kind: target.kind, id: target.id, reason: activeAtStart ? 'refresh-ended-before-visible-frame' : 'refresh-inactive-at-start', elapsedMs: elapsed });
      if (harness.observer) harness.captureLongTasks(harness.observer.takeRecords());
      harness.setCurrentAction('scroll');

      const ipcActiveAtStart = !!harness.progressState?.active;
      harness.setCurrentAction('query');
      const ipcStarted = performance.now();
      try {
        const query = await window.tidings.queryEntries({ view: 'all', feedIds: target.queryFeedIds, limit: 200 });
        const ipcElapsed = performance.now() - ipcStarted;
        const ipcActiveAtEnd = !!harness.progressState?.active;
        if (ipcActiveAtStart && ipcActiveAtEnd && query && Array.isArray(query.items)) ipcSamples.push(ipcElapsed);
        else ipcMisses.push({ kind: target.kind, id: target.id, reason: !ipcActiveAtStart ? 'refresh-inactive-at-start' : (!ipcActiveAtEnd ? 'refresh-ended-before-ipc-returned' : 'invalid-query-result') });
      } catch (error) {
        ipcMisses.push({ kind: target.kind, id: target.id, reason: error?.message || String(error) });
      } finally {
        if (harness.observer) harness.captureLongTasks(harness.observer.takeRecords());
        harness.setCurrentAction('scroll');
      }
      await restoreGlobal();
    };

    const runViewSwitch = async (view) => {
      const tab = document.querySelector(`[data-view-key="${CSS.escape(view)}"]`);
      if (!tab) {
        viewSwitchMisses.push({ view, reason: 'tab-not-rendered' });
        return false;
      }
      const activeAtStart = !!harness.progressState?.active;
      harness.setCurrentAction('view');
      const started = performance.now();
      pointerClick(tab);
      const settled = await waitUntil(() => (
        document.querySelector(`[data-view-key="${CSS.escape(view)}"]`)?.classList.contains('active')
        && document.querySelector('#listBody')?.getAttribute('aria-busy') === 'false'
        && document.querySelectorAll('#listBody .art-item').length > 0
      ), 5_000);
      await waitFrames(2);
      const activeAtEnd = !!harness.progressState?.active;
      const elapsed = performance.now() - started;
      const succeeded = settled && activeAtStart && activeAtEnd;
      if (!settled) viewSwitchMisses.push({ view, reason: 'visible-view-timeout', elapsedMs: elapsed });
      else if (succeeded) viewSwitchSamples.push(elapsed);
      else viewSwitchMisses.push({ view, reason: activeAtStart ? 'refresh-ended-before-visible-frame' : 'refresh-inactive-at-start', elapsedMs: elapsed });
      if (harness.observer) harness.captureLongTasks(harness.observer.takeRecords());
      harness.setCurrentAction('scroll');
      if (!succeeded) return false;
      return true;
    };

    const runSettingsClick = async () => {
      const button = document.querySelector('#btnSettings');
      const modal = document.querySelector('#settingsModal');
      if (!button || !modal) {
        settingsMisses.push({ reason: 'settings-shell-unavailable' });
        return;
      }
      const activeAtStart = !!harness.progressState?.active;
      harness.setCurrentAction('settings');
      const started = performance.now();
      pointerClick(button);
      const visible = await waitUntil(() => {
        const rect = modal.getBoundingClientRect();
        return modal.classList.contains('open')
          && getComputedStyle(modal).visibility !== 'hidden'
          && rect.width > 0
          && rect.height > 0;
      }, 3_000);
      await waitFrames(1);
      const activeAtVisible = !!harness.progressState?.active;
      const elapsed = performance.now() - started;
      if (visible && activeAtStart && activeAtVisible) settingsSamples.push(elapsed);
      else settingsMisses.push({ reason: !activeAtStart ? 'refresh-inactive-at-start' : (visible ? 'refresh-ended-before-settings-visible' : 'settings-visible-timeout'), elapsedMs: elapsed });
      const close = modal.querySelector('#settingsClose');
      if (close) pointerClick(close);
      else document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
      await waitUntil(() => !modal.classList.contains('open'), 1_000);
      await waitFrames(1);
      if (harness.observer) harness.captureLongTasks(harness.observer.takeRecords());
      harness.setCurrentAction('scroll');
    };

    for (let index = 0; index < minimumSettingsClickSamples && harness.progressState?.active; index += 1) {
      await runSettingsClick();
    }

    let index = 0;
    while (performance.now() < scrollDeadline - 1_800 && clickSamples.length < Math.max(minimumSamples, actionTargets.length * 3)) {
      await runClick(actionTargets[index % actionTargets.length]);
      index += 1;
      if (!harness.progressState?.active && clickSamples.length < minimumSamples) break;
    }

    const maximumViewSwitchAttempts = minimumViewSwitchSamples + 2;
    for (let index = 0; index < maximumViewSwitchAttempts
      && viewSwitchSamples.length < minimumViewSwitchSamples
      && harness.progressState?.active
      && performance.now() < scrollDeadline; index += 1) {
      const switched = await runViewSwitch(index % 2 === 0 ? 'x' : 'articles');
      if (!switched) break;
    }

    const pairCategory = actionTargets.find((target) => target.kind === 'category');
    const pairFeed = actionTargets.find((target) => target.kind === 'feed' && target.id === finalFeedId);
    let rapidFinalScopeCorrect = false;
    let rapidSettleMs = null;
    let rapidOverlap = false;
    if (pairCategory && pairFeed) {
      const rapidActiveAtStart = !!harness.progressState?.active;
      harness.setCurrentAction('click');
      const rapidStarted = performance.now();
      const sequence = [pairCategory, pairFeed, pairCategory, pairFeed, pairCategory, pairFeed];
      for (const target of sequence) {
        const element = await ensureTarget(target);
        if (element) pointerClick(element);
        await waitFrames(1);
      }
      rapidFinalScopeCorrect = await waitUntil(() => activeFor(pairFeed), 5_000);
      await waitFrames(2);
      const rapidActiveAtEnd = !!harness.progressState?.active;
      rapidSettleMs = performance.now() - rapidStarted;
      rapidOverlap = rapidActiveAtStart && rapidActiveAtEnd;
      if (harness.observer) harness.captureLongTasks(harness.observer.takeRecords());
      harness.setCurrentAction('scroll');
    }

    await scrollPump;
    await waitFrames(3);
    if (harness.observer) {
      harness.captureLongTasks(harness.observer.takeRecords());
    }
    harness.closeLongTaskWindow(interactionLongTaskWindow);
    harness.setCurrentAction('idle');
    sampleDom();
    const decodeEvents = harness.decodeEvents.filter((event) => event.isThumbnail
      && event.startedAtMs >= interactionLongTaskWindow.startTimeMs
      && event.startedAtMs <= interactionLongTaskWindow.endTimeMs);
    const candidateKeys = new Set(imageCandidates.keys());
    const fixtureDecodeEvents = decodeEvents.filter((event) => /\/fixture-\d+\.(?:png|jpe?g|webp)(?:[?#]|$)/i.test(event.dataSrc));
    const successfulDecodeEvents = fixtureDecodeEvents.filter((event) => (
      event.outcome === 'resolved'
      && event.entryId === event.currentEntryId
      && event.entryId === event.protocolEntryId
      && event.dataSrc === event.protocolSource
      && event.slotId === event.currentSlotId
      && event.naturalWidth > 0
      && event.naturalHeight > 0
      && candidateKeys.has(`${event.slotId}:${event.entryId}`)
    ));
    const decodedFormats = [...new Set(successfulDecodeEvents.map((event) => (
      event.dataSrc.match(/\.(png|jpe?g|webp)(?:[?#]|$)/i)?.[1]?.toLowerCase().replace('jpg', 'jpeg') || ''
    )).filter(Boolean))];
    const decodedByFormat = successfulDecodeEvents.reduce((counts, event) => {
      const format = event.dataSrc.match(/\.(png|jpe?g|webp)(?:[?#]|$)/i)?.[1]?.toLowerCase().replace('jpg', 'jpeg') || '';
      if (format) counts[format] = (counts[format] || 0) + 1;
      return counts;
    }, {});
    const imageBindingMismatches = fixtureDecodeEvents.filter((event) => event.outcome === 'resolved' && (
      event.entryId !== event.currentEntryId
      || event.entryId !== event.protocolEntryId
      || event.dataSrc !== event.protocolSource
      || event.slotId !== event.currentSlotId
      || !event.dataSrc.includes(`/fixture-${Number(String(event.entryId).match(/(\d+)$/)?.[1] || -1) % 3}.`)
    ));
    return {
      clickSamples,
      clickByKind,
      ipcSamples,
      clickMisses,
      ipcMisses,
      viewSwitchSamples,
      viewSwitchMisses,
      settingsSamples,
      settingsMisses,
      overlapClickSamples,
      frameIntervals,
      activeImageFrameSamples,
      initialVisibleEntryCount: initialVisibleEntryIds.size,
      offscreenImageCandidateCount: imageCandidates.size,
      decodedThumbnailCount: new Set(successfulDecodeEvents.map((event) => event.entryId)).size,
      decodedFormats,
      decodedByFormat,
      decodeEvents,
      imageBindingMismatches,
      virtualSlotCount: slotEntries.size,
      reusedSlotCount: reusedSlotIds.size,
      slotTransitions,
      rapidFinalScopeCorrect,
      rapidFinalTargetId: pairFeed?.id || '',
      rapidSettleMs,
      rapidOverlap,
      maximumSidebarRows,
      maximumSidebarLogicalRows,
      maximumListRows,
      maximumListLogicalRows,
      sidebarAllowedRows,
      listAllowedRows,
      longTasks: [...harness.measurement],
      activeWindowOnly: true,
      refreshActiveAtMeasurementEnd: !!harness.progressState?.active
    };
  }, {
    interactionDurationMs: interactionMs,
    minimumSamples: minimumClickSamples,
    minimumSettingsClickSamples: minimumSettingsSamples,
    minimumViewSwitchSamples,
    actionTargets: targets,
    finalFeedId: imageFeedId
  });
}

async function collectCompletion(page, finalTargetId) {
  const deadline = Date.now() + completionTimeoutMs;
  while (Date.now() < deadline) {
    const settled = await page.evaluate(() => !!window.__tidingsRefreshOverlap?.refreshSettled);
    if (settled) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return page.evaluate(async ({ timedOut, expectedFeedId, minimumSettledFrames }) => {
    const state = window.__tidingsRefreshOverlap;
    const waitFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const waitFrames = async (count) => {
      for (let index = 0; index < count; index += 1) await waitFrame();
    };
    if (!state.reconciliationWindow) {
      state.setCurrentAction('reconciliation');
      state.startReconciliationMeasurement();
    }
    const shell = await window.tidings.getShellSnapshot();
    const rows = Array.isArray(shell.feeds?.articles) ? shell.feeds.articles : [];
    const targetIndex = rows.findIndex((row) => row.type === 'feed' && row.id === expectedFeedId);
    const body = document.querySelector('#feedsBody');
    if (body && targetIndex >= 0) {
      body.scrollTop = Math.max(0, (targetIndex + 2) * 34 - body.clientHeight / 2);
      body.dispatchEvent(new Event('scroll', { bubbles: false }));
      await waitFrames(2);
    }
    const target = body && targetIndex >= 0
      ? document.querySelector(`.feed-item[data-feed-id="${CSS.escape(expectedFeedId)}"]`)
      : null;
    const mutationBaseline = state.reconciliationMutationCount;
    target?.click();
    let quietFrames = 0;
    let lastMutationCount = state.reconciliationMutationCount;
    const reconciliationDeadline = performance.now() + 5_000;
    while (performance.now() < reconciliationDeadline && quietFrames < 2) {
      await Promise.race([waitFrame(), new Promise((resolve) => setTimeout(resolve, 100))]);
      const listIdle = document.querySelector('#listBody')?.getAttribute('aria-busy') !== 'true';
      const currentTarget = document.querySelector(`.feed-item[data-feed-id="${CSS.escape(expectedFeedId)}"]`);
      const selectionReady = currentTarget?.getAttribute('aria-current') === 'page';
      const mutationObserved = state.reconciliationMutationCount > mutationBaseline;
      if (listIdle && selectionReady && mutationObserved && state.reconciliationMutationCount === lastMutationCount) quietFrames += 1;
      else quietFrames = 0;
      lastMutationCount = state.reconciliationMutationCount;
    }
    const finalSelectionVisible = !!expectedFeedId
      && document.querySelector(`.feed-item.active[data-feed-id="${CSS.escape(expectedFeedId)}"]`)?.getAttribute('aria-current') === 'page';
    const scopeQuery = expectedFeedId
      ? await window.tidings.queryEntries({ view: 'articles', feedIds: [expectedFeedId], limit: 200, consumer: 'refresh-overlap-verification' })
      : { items: [] };
    const unreadQuery = expectedFeedId
      ? await window.tidings.queryEntries({ view: 'articles', feedIds: [expectedFeedId], read: false, limit: 1, consumer: 'refresh-overlap-verification' })
      : { items: [], total: 0 };
    const readQuery = expectedFeedId
      ? await window.tidings.queryEntries({ view: 'articles', feedIds: [expectedFeedId], read: true, limit: 1, consumer: 'refresh-overlap-verification' })
      : { items: [], total: 0 };
    const starredQuery = expectedFeedId
      ? await window.tidings.queryEntries({ view: 'articles', feedIds: [expectedFeedId], starred: true, limit: 1, consumer: 'refresh-overlap-verification' })
      : { items: [], total: 0 };
    const currentItems = typeof currentListItems === 'function' ? currentListItems() : [];
    const currentById = new Map(currentItems.map((item) => [item.id, item]));
    const queryItems = scopeQuery?.items || [];
    const queryFeedConsistent = queryItems.every((item) => (item.feedIds || [item.feedId]).includes(expectedFeedId));
    const rendererFeedConsistent = currentItems.every((item) => (item.feedIds || [item.feedId]).includes(expectedFeedId));
    const rendererStateConsistent = queryItems.every((item) => {
      const rendered = currentById.get(item.id);
      return !!rendered && rendered.unread === item.unread && rendered.starred === item.starred;
    });
    const latestShell = await window.tidings.getShellSnapshot();
    const sidebarFeed = (latestShell.feeds?.articles || []).find((row) => row.type === 'feed' && row.id === expectedFeedId);
    const finalScope = {
      feedId: expectedFeedId,
      activeFeedId: document.querySelector('#feedsBody .feed-item.active[data-feed-id]')?.dataset.feedId || '',
      queryTotal: Number(scopeQuery?.total) || 0,
      queryItemCount: queryItems.length,
      unreadCount: Number(unreadQuery?.total) || 0,
      readCount: Number(readQuery?.total) || 0,
      starredCount: Number(starredQuery?.total) || 0,
      rendererItemCount: currentItems.length,
      sidebarUnreadCount: Number(sidebarFeed?.num) || 0,
      sidebarRead: !!sidebarFeed?.read,
      queryFeedConsistent,
      rendererFeedConsistent,
      rendererStateConsistent
    };
    finalScope.consistent = !!expectedFeedId
      && finalScope.activeFeedId === expectedFeedId
      && finalScope.queryTotal > 0
      && finalScope.queryItemCount > 0
      && finalScope.rendererItemCount > 0
      && finalScope.rendererItemCount <= finalScope.queryTotal
      && finalScope.readCount > 0
      && finalScope.unreadCount > 0
      && finalScope.starredCount > 0
      && finalScope.readCount + finalScope.unreadCount === finalScope.queryTotal
      && finalScope.starredCount <= finalScope.queryTotal
      && finalScope.sidebarUnreadCount === finalScope.unreadCount
      && finalScope.sidebarRead === (finalScope.unreadCount === 0)
      && queryFeedConsistent
      && rendererFeedConsistent
      && rendererStateConsistent;
    const scopeEntryIds = new Set((scopeQuery?.items || []).map((item) => item.id));
    const visibleEntryIds = [...document.querySelectorAll('#listBody .art-item[data-entry-id]')].map((row) => row.dataset.entryId);
    const unexpectedVisibleEntryIds = visibleEntryIds.filter((id) => !scopeEntryIds.has(id));
    const settledFrameIntervals = [];
    let previousFrame = await waitFrame();
    for (let index = 0; index < minimumSettledFrames; index += 1) {
      const currentFrame = await waitFrame();
      settledFrameIntervals.push(currentFrame - previousFrame);
      previousFrame = currentFrame;
    }
    if (state.observer) {
      state.captureLongTasks(state.observer.takeRecords());
      await new Promise((resolve) => setTimeout(resolve, 0));
      state.captureLongTasks(state.observer.takeRecords());
      state.observer.disconnect();
    }
    state.closeLongTaskWindow(state.reconciliationWindow);
    state.reconciliationFinished = true;
    if (state.reconciliationFrameRequest) cancelAnimationFrame(state.reconciliationFrameRequest);
    state.listObserver?.disconnect();
    if (state.nativeDecode) HTMLImageElement.prototype.decode = state.nativeDecode;
    state.setCurrentAction('idle');
    state.unsubscribeProgress?.();
    const reconciliationLongTasks = state.measurement.filter((task) => task.phases?.includes('reconciliation'));
    return {
      timedOut,
      settingsMode: state.settingsMode || '',
      refreshError: state.refreshError || '',
      refreshSettled: !!state.refreshSettled,
      refreshResults: state.refreshResults || [],
      refreshTrigger: state.refreshTrigger || '',
      progressEvents: state.progressEvents || [],
      observerSupported: !!state.observerSupported,
      observerCalibrated: !!state.observerCalibrated,
      observerError: state.observerError || '',
      finalSelectionVisible,
      finalScopeCorrect: targetIndex >= 0 && finalSelectionVisible && unexpectedVisibleEntryIds.length === 0 && finalScope.consistent,
      finalScope,
      reconciliation: {
        observed: state.refreshDoneAt !== null,
        quietFrames,
        frameSamples: state.reconciliationFrameCount,
        frameIntervals: state.reconciliationFrameIntervals,
        settledFrameSamples: settledFrameIntervals.length,
        settledFrameIntervals,
        mutationCount: state.reconciliationMutationCount,
        longTasks: reconciliationLongTasks,
        visibleEntryCount: visibleEntryIds.length,
        scopeEntryCount: scopeEntryIds.size,
        unexpectedVisibleEntryIds
      },
      allLongTasks: [...state.measurement]
    };
  }, {
    timedOut: Date.now() >= deadline,
    expectedFeedId: finalTargetId,
    minimumSettledFrames: minimumReconciliationFrameSamples
  });
}

function evaluateFailures({ fixture, shell, measurement, completion }) {
  const failures = [];
  const requestedIds = new Set(fixture.refreshFeedIds);
  const resultIds = new Set(completion.refreshResults.map((result) => result.sourceFeedId || result.feedId).filter(Boolean));
  const missingIds = [...requestedIds].filter((id) => !resultIds.has(id));
  const unexpectedIds = [...resultIds].filter((id) => !requestedIds.has(id));
  const clickStats = distribution(measurement.clickSamples);
  const ipcStats = distribution(measurement.ipcSamples);
  const viewSwitchStats = distribution(measurement.viewSwitchSamples);
  const settingsStats = distribution(measurement.settingsSamples);
  const scrollStats = distribution(measurement.frameIntervals);
  const progress = completion.progressEvents;
  const lifecycleStart = progress.find((event) => event.phase === 'start');
  const done = [...progress].reverse().find((event) => event.phase === 'done');
  const expectedScope = fixture.scopedRefresh ? 'feeds' : 'all';
  const expectedSource = refreshTrigger === 'auto' ? 'startup' : 'manual';
  const start = progress.find((event) => event.active
    && event.total === fixture.refreshFeedIds.length
    && event.scopes.includes(expectedScope)
    && event.sources.includes(expectedSource));
  const expectedTrigger = refreshTrigger === 'auto'
    ? 'app-startup-auto'
    : (fixture.scopedRefresh ? 'renderer-ipc-partial' : 'renderer-ui-full');
  const activeProgress = progress.filter((event) => event.active);
  const progressMonotonic = activeProgress.every((event, index) => index === 0 || event.completed >= activeProgress[index - 1].completed);
  const interactionLongTasks = completion.allLongTasks.filter((task) => task.phases?.includes('interaction'));
  const reconciliationLongTasks = completion.reconciliation.longTasks;
  const longTaskMax = interactionLongTasks.length ? Math.max(...interactionLongTasks.map((task) => task.durationMs)) : null;
  const reconciliationLongTaskMax = reconciliationLongTasks.length
    ? Math.max(...reconciliationLongTasks.map((task) => task.durationMs))
    : null;
  const reconciliationFrameStats = distribution(completion.reconciliation.settledFrameIntervals);

  if (fixture.feedCount < fixture.opmlFeedOutlines - fixture.imported.duplicates) failures.push(`only ${fixture.feedCount} unique feeds were imported from ${fixture.opmlFeedOutlines} OPML outlines`);
  if (shell.settings?.general?.performanceMode !== performanceMode || completion.settingsMode !== performanceMode) failures.push(`Electron did not run with performanceMode=${performanceMode}`);
  if (!completion.observerSupported || !completion.observerCalibrated) failures.push(`Long Task observer calibration failed${completion.observerError ? `: ${completion.observerError}` : ''}`);
  if (interactionLongTasks.some((task) => task.durationMs > maximumRendererLongTaskMs)) failures.push(`renderer Long Task reached ${longTaskMax.toFixed(1)}ms during the overlap window`);
  if (!completion.reconciliation.observed || completion.reconciliation.quietFrames < 2
      || completion.reconciliation.settledFrameSamples < minimumReconciliationFrameSamples) {
    failures.push('refresh completion reconciliation was not observed through at least two settled frames');
  }
  if (reconciliationLongTasks.some((task) => task.durationMs > maximumRendererLongTaskMs)) {
    failures.push(`renderer Long Task reached ${reconciliationLongTaskMax.toFixed(1)}ms during refresh completion reconciliation`);
  }
  if (reconciliationFrameStats.p95Ms !== null && reconciliationFrameStats.p95Ms > maximumScrollFrameP95Ms) {
    failures.push(`refresh completion reconciliation frame p95 ${rounded(reconciliationFrameStats.p95Ms)}ms exceeds ${maximumScrollFrameP95Ms}ms`);
  }
  if (!measurement.refreshActiveAtMeasurementEnd) failures.push('refresh ended before the overlap measurement window completed');
  if (measurement.clickSamples.length < minimumClickSamples) failures.push(`only ${measurement.clickSamples.length} click-to-visible-frame overlap samples were collected; expected at least ${minimumClickSamples}`);
  if (measurement.ipcSamples.length < minimumClickSamples) failures.push(`only ${measurement.ipcSamples.length} IPC overlap samples were collected; expected at least ${minimumClickSamples}`);
  if (measurement.frameIntervals.length < 30) failures.push(`only ${measurement.frameIntervals.length} scroll frame samples were collected`);
  if (measurement.activeImageFrameSamples < 1 || measurement.offscreenImageCandidateCount < minimumDecodedThumbnails
      || measurement.decodedThumbnailCount < minimumDecodedThumbnails) {
    failures.push(`only ${measurement.decodedThumbnailCount} offscreen raster thumbnails completed decode during refresh-active scrolling; expected at least ${minimumDecodedThumbnails}`);
  }
  const underSampledFormats = expectedThumbnailFormats.filter((format) => (measurement.decodedByFormat[format] || 0) < 2);
  if (underSampledFormats.length) failures.push(`refresh-active offscreen thumbnail decode did not cover at least two each of: ${underSampledFormats.join(', ')}`);
  if (measurement.reusedSlotCount < 1) failures.push('no virtual article-list slot was reused during refresh-active scrolling');
  if (measurement.imageBindingMismatches.length) failures.push(`${measurement.imageBindingMismatches.length} decoded thumbnails were bound to a stale virtual-list slot or entry`);
  if (clickStats.p95Ms === null || clickStats.p95Ms >= maximumInteractionP95Ms) failures.push(`click-to-visible-frame p95 ${rounded(clickStats.p95Ms) ?? 'unavailable'}ms must be below ${maximumInteractionP95Ms}ms`);
  if (ipcStats.p95Ms === null || ipcStats.p95Ms >= maximumInteractionP95Ms) failures.push(`queryEntries IPC p95 ${rounded(ipcStats.p95Ms) ?? 'unavailable'}ms must be below ${maximumInteractionP95Ms}ms`);
  if (measurement.viewSwitchSamples.length < minimumViewSwitchSamples) failures.push(`only ${measurement.viewSwitchSamples.length} community/article view switches were collected; expected at least ${minimumViewSwitchSamples}`);
  if (viewSwitchStats.p95Ms === null || viewSwitchStats.p95Ms >= maximumInteractionP95Ms) failures.push(`community/article switch p95 ${rounded(viewSwitchStats.p95Ms) ?? 'unavailable'}ms must be below ${maximumInteractionP95Ms}ms`);
  if (measurement.viewSwitchMisses.length) failures.push(`${measurement.viewSwitchMisses.length} community/article switches did not reach a visible settled frame`);
  if (measurement.settingsSamples.length < minimumSettingsSamples) failures.push(`only ${measurement.settingsSamples.length} Settings click overlap samples were collected; expected at least ${minimumSettingsSamples}`);
  if (settingsStats.p95Ms === null || settingsStats.p95Ms >= maximumInteractionP95Ms) failures.push(`Settings click-to-visible p95 ${rounded(settingsStats.p95Ms) ?? 'unavailable'}ms must be below ${maximumInteractionP95Ms}ms`);
  if (scrollStats.p95Ms === null || scrollStats.p95Ms > maximumScrollFrameP95Ms) failures.push(`warm-scroll frame p95 ${scrollStats.p95Ms ?? 'unavailable'}ms exceeds ${maximumScrollFrameP95Ms}ms`);
  if (measurement.clickMisses.length) failures.push(`${measurement.clickMisses.length} category/feed clicks did not reach a visible selected frame`);
  if (measurement.ipcMisses.length) failures.push(`${measurement.ipcMisses.length} queryEntries IPC calls did not return a valid result`);
  if (!measurement.rapidOverlap || !measurement.rapidFinalScopeCorrect) failures.push('rapid category/feed switching did not settle on the final requested feed during refresh');
  if (!completion.finalScopeCorrect) failures.push('final selected Feed/query scope changed after refresh completion reconciliation');
  if (measurement.maximumSidebarLogicalRows <= 10) failures.push('full subscription tree was not present in the measured sidebar');
  if (measurement.maximumSidebarRows > measurement.sidebarAllowedRows) failures.push(`sidebar DOM reached ${measurement.maximumSidebarRows} rows; absolute viewport budget is ${measurement.sidebarAllowedRows}`);
  if (measurement.maximumListLogicalRows <= 10) failures.push('scroll fixture did not expose a list larger than 10 items');
  if (measurement.maximumListRows > measurement.listAllowedRows) failures.push(`article list DOM reached ${measurement.maximumListRows} rows; absolute viewport budget is ${measurement.listAllowedRows}`);
  if (!lifecycleStart || !lifecycleStart.scopes.includes(expectedScope) || !lifecycleStart.sources.includes(expectedSource)) failures.push('refresh lifecycle start event did not describe the requested trigger and full/partial scope');
  if (!start || start.total !== fixture.refreshFeedIds.length) failures.push('refresh start scope did not contain the complete requested feed count');
  if (!done || done.lastCompletedSource !== expectedSource || done.lastResult?.completed !== fixture.refreshFeedIds.length || done.lastResult?.total !== fixture.refreshFeedIds.length) failures.push('refresh done event did not complete the requested trigger and scope');
  if (!progressMonotonic) failures.push('refresh progress completed count moved backwards');
  if (completion.timedOut || !completion.refreshSettled) failures.push(`refresh did not settle within ${completionTimeoutMs}ms`);
  if (completion.refreshError) failures.push(`refresh failed: ${completion.refreshError}`);
  if (completion.refreshTrigger !== expectedTrigger) failures.push(`refresh trigger was ${completion.refreshTrigger || 'missing'}; expected ${expectedTrigger}`);
  if (completion.refreshResults.length !== fixture.refreshFeedIds.length) failures.push(`refresh returned ${completion.refreshResults.length} results for ${fixture.refreshFeedIds.length} requested feeds`);
  if (missingIds.length || unexpectedIds.length) failures.push(`refresh result scope mismatch: ${missingIds.length} missing, ${unexpectedIds.length} unexpected feed ids`);
  const resultOk = completion.refreshResults.filter((result) => result.ok).length;
  const resultFailed = completion.refreshResults.length - resultOk;
  if (done && (done.lastResult?.ok !== resultOk || done.lastResult?.failed !== resultFailed)) failures.push('refresh done result totals did not match the per-feed results');
  if (!completion.refreshCalls.length
      || completion.refreshCalls.some((call) => call.source !== expectedSource || call.scoped !== fixture.scopedRefresh)) {
    failures.push('refresh result capture did not match the requested trigger and full/partial path');
  }

  return {
    failures,
    metrics: {
      clickToVisibleFrame: {
        all: reportDistribution(clickStats),
        category: reportDistribution(distribution(measurement.clickByKind.category)),
        feed: reportDistribution(distribution(measurement.clickByKind.feed))
      },
      queryEntriesIpc: reportDistribution(ipcStats),
      communityArticleSwitch: reportDistribution(viewSwitchStats),
      settingsClickToVisible: reportDistribution(settingsStats),
      warmScrollFrame: {
        ...reportDistribution(scrollStats),
        intervalsOver20Ms: measurement.frameIntervals.filter((value) => value > 20).length
      },
      refreshActiveImages: {
        frameSamplesWithThumbnails: measurement.activeImageFrameSamples,
        initialVisibleEntryCount: measurement.initialVisibleEntryCount,
        offscreenCandidateCount: measurement.offscreenImageCandidateCount,
        decodedThumbnailCount: measurement.decodedThumbnailCount,
        decodedFormats: measurement.decodedFormats,
        decodedByFormat: measurement.decodedByFormat,
        requiredFormats: expectedThumbnailFormats,
        decodeCalls: measurement.decodeEvents.length,
        decodeResolved: measurement.decodeEvents.filter((event) => event.outcome === 'resolved').length,
        decodeRejected: measurement.decodeEvents.filter((event) => event.outcome === 'rejected').length,
        decodeSuccessRate: measurement.decodeEvents.length
          ? rounded(measurement.decodeEvents.filter((event) => event.outcome === 'resolved').length / measurement.decodeEvents.length)
          : null,
        responseStatuses: measurement.decodeEvents.reduce((counts, event) => {
          const status = String(event.responseStatus || 'unobservable');
          counts[status] = (counts[status] || 0) + 1;
          return counts;
        }, {}),
        status499: measurement.decodeEvents.filter((event) => event.responseStatus === 499).length,
        status503: measurement.decodeEvents.filter((event) => event.responseStatus === 503).length,
        virtualSlotCount: measurement.virtualSlotCount,
        reusedSlotCount: measurement.reusedSlotCount,
        slotTransitions: measurement.slotTransitions,
        bindingMismatches: measurement.imageBindingMismatches,
        events: measurement.decodeEvents
      },
      rendererLongTasks: {
        observerSupported: completion.observerSupported,
        observerCalibrated: completion.observerCalibrated,
        count: interactionLongTasks.length,
        maxMs: rounded(longTaskMax),
        durationsMs: interactionLongTasks.map((task) => rounded(task.durationMs)),
        events: interactionLongTasks
      },
      refreshCompletionReconciliation: {
        ...completion.reconciliation,
        frameInterval: reportDistribution(reconciliationFrameStats),
        longTaskCount: reconciliationLongTasks.length,
        longTaskMaxMs: rounded(reconciliationLongTaskMax)
      },
      dom: {
        sidebar: { logicalRows: measurement.maximumSidebarLogicalRows, maxRenderedRows: measurement.maximumSidebarRows, allowedRows: measurement.sidebarAllowedRows },
        articleList: { logicalRows: measurement.maximumListLogicalRows, maxRenderedRows: measurement.maximumListRows, allowedRows: measurement.listAllowedRows }
      },
      rapidSwitch: {
        overlappedRefresh: measurement.rapidOverlap,
        finalScopeCorrectDuringRefresh: measurement.rapidFinalScopeCorrect,
        finalScopeCorrectAfterRefresh: completion.finalScopeCorrect,
        finalSelectionVisibleAfterRefresh: completion.finalSelectionVisible,
        settleMs: rounded(measurement.rapidSettleMs)
      },
      finalScope: completion.finalScope,
      refresh: {
        requestedTrigger: refreshTrigger,
        actualTrigger: completion.refreshTrigger,
        expectedTrigger,
        expectedSource,
        scoped: fixture.scopedRefresh,
        requestedFeeds: fixture.refreshFeedIds.length,
        resultCount: completion.refreshResults.length,
        ok: completion.refreshResults.filter((result) => result.ok).length,
        failed: completion.refreshResults.filter((result) => !result.ok).length,
        calls: completion.refreshCalls,
        progressEventCount: progress.length,
        progressCompletedMonotonic: progressMonotonic,
        lifecycleStart,
        start,
        done,
        missingResultFeedIds: missingIds,
        unexpectedResultFeedIds: unexpectedIds
      },
      misses: { clicks: measurement.clickMisses, ipc: measurement.ipcMisses, settings: measurement.settingsMisses }
    }
  };
}

async function main() {
  if (!dataDir) dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-refresh-overlap-'));
  const imageFixture = await startImageFixtureServer();
  let syntheticOpmlPath = '';
  let app = null;
  let environmentSidecar = null;
  try {
    syntheticOpmlPath = writeSyntheticOpml(imageFixture.baseUrl);
    const fixture = await prepareFixture(imageFixture.baseUrl, syntheticOpmlPath || configuredOpmlPath);
    const launchEnv = {
      ...process.env,
      TIDINGS_DATA_DIR: dataDir,
      TIDINGS_ENABLE_TEST_API: '1',
      TIDINGS_UI_LOCALE: 'zh-CN'
    };
    if (refreshTrigger === 'manual') launchEnv.TIDINGS_DISABLE_AUTO_REFRESH = '1';
    else {
      delete launchEnv.TIDINGS_DISABLE_AUTO_REFRESH;
      launchEnv.TIDINGS_STARTUP_REFRESH_DELAY_MS = String(autoStartupDelayMs);
    }
    app = await electron.launch({
      args: ['.'],
      env: launchEnv
    });
    const appClosed = signalWhenAppCloses(app);
    const page = await app.firstWindow();
    await installRefreshResultCapture(app, { includeLargeFoloFixture: fixture.synthetic });
    await page.locator('#listBody .art-item').first().waitFor({ state: 'visible', timeout: 30_000 });
    const configuredPerformanceMode = await configurePerformanceModeAndSettleStorage(page);
    const shell = await page.evaluate(() => window.tidings.getShellSnapshot());
    await page.evaluate(() => window.tidings.queryEntries({
      view: 'articles', limit: 1, consumer: 'article-list'
    }));
    const targets = buildTargets(shell, fixture.imageFeedId);
    if (targets.filter((target) => target.kind === 'category').length < 2 || targets.filter((target) => target.kind === 'feed').length < 2) {
      throw new Error('full OPML tree did not expose at least two categories and two feeds for switching');
    }
    const observer = await installMeasurement(page);
    await prepareFocusApproximation(app);
    environmentSidecar = await startEnvironmentSidecar();
    await settleMainEventLoopMonitor(page);
    const refreshStartupMeasurement = await beginMainEventLoopMeasurement(page);
    if (refreshTrigger === 'manual') {
      await startRefresh(page, fixture.refreshFeedIds, fixture.scopedRefresh, configuredPerformanceMode);
    } else {
      await armAutomaticRefresh(page, configuredPerformanceMode);
    }
    await waitForRefreshStart(page, refreshTrigger === 'auto' ? 'startup' : 'manual');
    // The measurement starts immediately before the manual trigger or the
    // automatic trigger is armed. It therefore includes the first refresh
    // callback instead of resetting away the most failure-prone startup turn.
    const refreshStartupPhase = await collectMainPerformanceMetrics(page, {
      minimumSamples: MAIN_EVENT_LOOP_MIN_PHASE_SAMPLES,
      measurement: refreshStartupMeasurement
    });
    // Focus rounds reset only the Main histogram so their storage diagnostics
    // remain cumulative. Reset storage once here to keep phase totals disjoint.
    await resetMainEventLoopDelay(page);
    const {
      mainEventLoopDelay: focusPhase,
      storage: focusStorage,
      ...focusApproximation
    } = await measureFocusApproximation(app, page);
    await stopEnvironmentSidecar(environmentSidecar);
    const environmentQualification = summarizeEnvironmentQualification(
      focusApproximation.rounds,
      environmentSidecar
    );
    environmentSidecar = null;
    const interactionMeasurement = await beginMainEventLoopMeasurement(page);
    const measurement = await measureOverlap(page, targets, fixture.imageFeedId);
    const interactionPhase = await collectMainPerformanceMetrics(page, {
      minimumSamples: MAIN_EVENT_LOOP_MIN_PHASE_SAMPLES,
      measurement: interactionMeasurement
    });
    const completionMeasurement = await beginMainEventLoopMeasurement(page);
    const completion = await Promise.race([
      collectCompletion(page, measurement.rapidFinalTargetId),
      appClosed.then((error) => Promise.reject(error))
    ]);
    const completionPhase = await collectMainPerformanceMetrics(page, {
      minimumSamples: MAIN_EVENT_LOOP_MIN_PHASE_SAMPLES,
      measurement: completionMeasurement
    });
    await resetMainEventLoopDelay(page);
    Object.assign(completion, await collectCapturedRefreshResults(app));
    const storage = sumStorageDiagnostics(
      refreshStartupPhase.storage,
      focusStorage,
      interactionPhase.storage,
      completionPhase.storage
    );
    const { storage: _startupStorage, ...refreshStartupMainEventLoopDelay } = refreshStartupPhase;
    const focusMainEventLoopDelay = focusPhase;
    const { storage: _interactionStorage, ...mainEventLoopDelay } = interactionPhase;
    const { storage: _completionStorage, ...completionMainEventLoopDelay } = completionPhase;
    const evaluated = evaluateFailures({ fixture, shell, measurement, completion });
    const networkHealth = summarizeNetworkHealth({ fixture, refreshResults: completion.refreshResults });
    evaluated.failures.push(...networkHealth.failures);
    const imageFixtureStats = imageFixture.getStats();
    evaluated.failures.push(...imageFixtureRequestFailures(imageFixtureStats));
    const { failures: focusFailures, stats: focusStats } = evaluateFocusFailures(focusApproximation);
    evaluated.failures.push(...focusFailures);
    const mainEventLoopDelayPhases = {
      refreshStartup: gateMainEventLoopPhase(evaluated.failures, 'refresh startup', refreshStartupMainEventLoopDelay),
      focus: gateMainEventLoopPhase(evaluated.failures, 'focus', focusMainEventLoopDelay),
      interaction: gateMainEventLoopPhase(evaluated.failures, 'interaction', mainEventLoopDelay),
      refreshTailAndCompletion: gateMainEventLoopPhase(evaluated.failures, 'refresh tail and completion', completionMainEventLoopDelay)
    };
    const successfulFeeds = completion.refreshResults.filter((result) => result.ok).length;
    const requiredProductUpsertEntries = 1;
    if (!Number.isInteger(storage.upsertEntryCount) || storage.upsertEntryCount < requiredProductUpsertEntries) {
      evaluated.failures.push(`entry storage worker upserted ${storage.upsertEntryCount || 0} entries; expected at least ${requiredProductUpsertEntries}`);
    }
    if (!Number.isInteger(storage.callCount) || storage.callCount <= 0
        || !Number.isInteger(storage.completedCallCount) || storage.completedCallCount <= 0
        || storage.completedCallCount !== storage.successfulCallCount + storage.canceledCallCount + storage.failedCallCount
        || storage.failedCallCount !== 0
        || storage.canceledCallCount !== (storage.canceledCalls?.queryEntries || 0)
        || !Number.isInteger(storage.upsertCallCount) || storage.upsertCallCount <= 0
        || !Number.isInteger(storage.calls?.applyEntryCommands) || storage.calls.applyEntryCommands <= 0
        || !Number.isInteger(storage.calls?.flush) || storage.calls.flush <= 0
        || !Number.isInteger(storage.calls?.queryEntries) || storage.calls.queryEntries <= 0) {
      evaluated.failures.push('entry storage worker did not report completed write, flush, and query calls');
    }
    evaluated.metrics.browserWindowRefocusApproximation = {
      label: focusApproximation.label,
      ...reportDistribution(focusStats),
      attempts: focusApproximation.attempts,
      successes: focusApproximation.successes,
      missRate: rounded(focusApproximation.missRate),
      misses: focusApproximation.misses,
      setupFailures: focusApproximation.setupFailures
    };
    evaluated.metrics.mainEventLoopDelay = {
      ...mainEventLoopDelay,
      thresholdP95Ms: maximumMainEventLoopP95Ms,
      thresholdMaxMs: maximumMainEventLoopDelayMs
    };
    evaluated.metrics.mainEventLoopDelayPhases = mainEventLoopDelayPhases;
    evaluated.metrics.entryStorage = {
      ...storage,
      minimumProductUpsertEntries: requiredProductUpsertEntries,
      minimumFormalUpsertEntries: DEFAULT_GATE_THRESHOLDS.minimumFormalUpsertEntries
    };
    evaluated.metrics.feedNetwork = completion.feedNetwork || {
      callCount: 0, completedCount: 0, failedCount: 0,
      workerResponseCount: 0, proxyRequestCount: 0, workerThreadIds: []
    };
    if (evaluated.metrics.feedNetwork.callCount < fixture.refreshFeedIds.length) {
      evaluated.failures.push(`feed network worker observed ${evaluated.metrics.feedNetwork.callCount} requests for ${fixture.refreshFeedIds.length} refreshed feeds`);
    }
    if (evaluated.metrics.feedNetwork.completedCount + evaluated.metrics.feedNetwork.failedCount
        !== evaluated.metrics.feedNetwork.callCount) {
      evaluated.failures.push('feed network worker request accounting did not settle');
    }
    if (evaluated.metrics.feedNetwork.workerResponseCount < networkHealth.minimumSuccessfulCount
        || !evaluated.metrics.feedNetwork.workerThreadIds.length
        || evaluated.metrics.feedNetwork.workerThreadIds.some((id) => !Number.isInteger(id) || id <= 0)) {
      evaluated.failures.push('feed network responses were not proven to run outside the Main thread');
    }
    evaluated.metrics.feedParser = completion.feedParser || {
      poolSlotCount: 0, maxActiveTaskCount: 0,
      startCount: 0, recordStartCount: 0, metadataRecordStartCount: 0, entryRecordStartCount: 0,
      chunkCount: 0, recordEndCount: 0, metadataRecordEndCount: 0, entryRecordEndCount: 0,
      doneCount: 0, errorCount: 0, legacyResultCount: 0, legacyMetadataCount: 0,
      legacyEntryCount: 0, invalidChunkCount: 0, totalChunkBytes: 0, maxChunkBytes: 0,
      decodedRecordCount: 0, maxRecordBytes: 0, maxDecodeMs: 0, maxParseMs: 0,
      maxDecodeParseMs: 0, decodedRecords: [],
      workerThreadIds: []
    };
    const parser = evaluated.metrics.feedParser;
    if (parser.startCount < networkHealth.minimumSuccessfulCount
        || parser.doneCount < networkHealth.minimumSuccessfulCount) {
      evaluated.failures.push('feed parser worker did not complete the required refresh results');
    }
    if (parser.startCount !== parser.doneCount
        || parser.recordStartCount !== parser.recordEndCount
        || parser.metadataRecordStartCount !== parser.startCount
        || parser.metadataRecordEndCount !== parser.doneCount
        || parser.entryRecordStartCount !== parser.entryRecordEndCount) {
      evaluated.failures.push('feed parser worker chunk protocol accounting did not settle');
    }
    if (parser.legacyResultCount || parser.legacyMetadataCount || parser.legacyEntryCount) {
      evaluated.failures.push('feed parser worker used an unbounded legacy result frame');
    }
    if (parser.invalidChunkCount || parser.maxChunkBytes > 64 * 1024
        || parser.chunkCount < parser.recordStartCount || parser.totalChunkBytes <= 0) {
      evaluated.failures.push('feed parser worker result chunks were not bounded transferable payloads');
    }
    const decodedRecords = Array.isArray(parser.decodedRecords) ? parser.decodedRecords : [];
    const validDecodedRecords = decodedRecords.length > 0 && decodedRecords.every((record) => (
      Number.isInteger(record.taskId) && record.taskId > 0
      && ['metadata', 'entry'].includes(record.kind)
      && Number.isInteger(record.index) && record.index >= 0
      && Number.isInteger(record.byteLength) && record.byteLength > 0 && record.byteLength <= 2 * 1024 * 1024
      && Number.isFinite(record.decodeMs) && record.decodeMs >= 0
      && Number.isFinite(record.parseMs) && record.parseMs >= 0
      && Number.isFinite(record.totalMs) && record.totalMs >= 0
      && record.totalMs + 0.001 >= record.decodeMs + record.parseMs
    ));
    const recordKeys = new Set(decodedRecords.map((record) => `${record.taskId}:${record.kind}:${record.index}`));
    const metadataRecords = decodedRecords.filter((record) => record.kind === 'metadata');
    const entryRecords = decodedRecords.filter((record) => record.kind === 'entry');
    const rawMax = (field) => decodedRecords.length
      ? Math.max(...decodedRecords.map((record) => Number(record[field])))
      : NaN;
    if (!validDecodedRecords || recordKeys.size !== decodedRecords.length
        || parser.decodedRecordCount !== decodedRecords.length
        || decodedRecords.length !== parser.recordEndCount
        || metadataRecords.length !== parser.metadataRecordEndCount
        || entryRecords.length !== parser.entryRecordEndCount
        || Math.abs(parser.maxRecordBytes - rawMax('byteLength')) > 0.001
        || Math.abs(parser.maxDecodeMs - rawMax('decodeMs')) > 0.001
        || Math.abs(parser.maxParseMs - rawMax('parseMs')) > 0.001
        || Math.abs(parser.maxDecodeParseMs - rawMax('totalMs')) > 0.001) {
      evaluated.failures.push('feed parser decode/JSON.parse aggregates do not match complete raw record timing evidence');
    }
    if (parser.maxDecodeParseMs > 25 || parser.maxRecordBytes > 2 * 1024 * 1024) {
      evaluated.failures.push('feed parser record decode/JSON.parse exceeded the 25ms or 2 MiB limit');
    }
    if (!Number.isInteger(parser.poolSlotCount) || parser.poolSlotCount < 1 || parser.poolSlotCount > 2
        || !Number.isInteger(parser.maxActiveTaskCount) || parser.maxActiveTaskCount < 1
        || parser.maxActiveTaskCount > parser.poolSlotCount
        || !parser.workerThreadIds.length
        || parser.workerThreadIds.some((id) => !Number.isInteger(id) || id <= 0)) {
      evaluated.failures.push('feed parser results were not produced by the bounded parser worker pool');
    }
    const largeFoloFixture = parser.largeFoloFixture;
    if (fixture.synthetic && (!largeFoloFixture?.required || !largeFoloFixture.started
        || !largeFoloFixture.completed || largeFoloFixture.error
        || largeFoloFixture.rawInputBytes < 256 * 1024
        || largeFoloFixture.bodyBlocks !== 320
        || largeFoloFixture.entryTextChars < 320 * 192
        || largeFoloFixture.finalMarkerPresent !== true)) {
      evaluated.failures.push('large Folo parser overlap fixture did not complete intact in the bounded parser worker');
    }
    evaluated.metrics.mainLongOperations = Array.isArray(completion.mainOperations)
      ? completion.mainOperations.map((operation) => ({
          ...operation,
          durationMs: rounded(operation.durationMs)
        }))
      : [];
    if (evaluated.metrics.mainLongOperations.some((operation) => (
      operation.asyncWallClock !== true && operation.durationMs > 50
    ))) {
      evaluated.failures.push('Main synchronous operation exceeded 50ms');
    }
    evaluated.metrics.mainEventLoopSpikes = Array.isArray(completion.mainEventLoopSpikes)
      ? completion.mainEventLoopSpikes.map((spike) => ({
          ...spike,
          delayMs: rounded(spike.delayMs)
        }))
      : [];
    evaluated.metrics.mainGcEvents = Array.isArray(completion.gcEvents)
      ? completion.gcEvents.map((event) => ({ ...event, durationMs: rounded(event.durationMs) }))
      : [];
    evaluated.metrics.mainDiagnostics = Array.isArray(completion.diagnostics)
      ? completion.diagnostics.map((event) => ({
          ...event,
          durationMs: Number.isFinite(event.durationMs) ? rounded(event.durationMs) : event.durationMs,
          busyBeforeMs: Number.isFinite(event.busyBeforeMs) ? rounded(event.busyBeforeMs) : event.busyBeforeMs,
          busyAfterMs: Number.isFinite(event.busyAfterMs) ? rounded(event.busyAfterMs) : event.busyAfterMs,
          queueAndDeserializeMs: Number.isFinite(event.queueAndDeserializeMs)
            ? rounded(event.queueAndDeserializeMs)
            : event.queueAndDeserializeMs,
          handlerDurationMs: Number.isFinite(event.handlerDurationMs)
            ? rounded(event.handlerDurationMs)
            : event.handlerDurationMs
        }))
      : [];
    evaluated.metrics.refresh.successfulFeeds = successfulFeeds;
    evaluated.metrics.refresh.minimumSuccessfulFeeds = networkHealth.minimumSuccessfulCount;
    evaluated.metrics.refresh.successRate = fixture.refreshFeedIds.length
      ? rounded(successfulFeeds / fixture.refreshFeedIds.length)
      : null;
    evaluated.metrics.refresh.failureCodes = completion.refreshResults.reduce((counts, result) => {
      if (result.ok) return counts;
      const code = diagnosticErrorCode(result);
      counts[code] = (counts[code] || 0) + 1;
      return counts;
    }, {});
    const repository = gitState();
    const thresholds = currentThresholds();
    const gateOverrides = overriddenGateThresholds();
    const actualMemoryGiB = os.totalmem() / (1024 ** 3);
    const cpuModel = os.cpus()[0]?.model || '';
    const actualMacosVersion = macosVersion();
    const platformTargetMatched = process.platform === TARGET_PLATFORM;
    const cpuTargetMatched = cpuModel === TARGET_CPU_MODEL;
    const macosTargetMatched = actualMacosVersion === TARGET_MACOS_VERSION;
    const memoryTargetMatched = Math.abs(actualMemoryGiB - targetMemoryGiB) < 1;
    const hardwareTargetMatched = platformTargetMatched && cpuTargetMatched && macosTargetMatched && memoryTargetMatched;
    const evidence = evaluateEvidenceStatus({
      fixture,
      storage,
      hardwareTargetMatched,
      repositoryClean: repository.clean,
      gateOverrides,
      productFailures: evaluated.failures,
      environmentQualified: environmentQualification.qualified,
      networkHealthPassed: networkHealth.passed
    });
    const runClassification = classifyRefreshOverlapRun(
      evaluated.failures,
      environmentQualification,
      networkHealth.passed
    );
    const evidenceClass = classifyEvidenceClass({
      fixture,
      hardwareTargetMatched,
      repositoryClean: repository.clean,
      gateOverrides
    });
    const passed = evidencePassed({
      evidenceClass,
      interactionPassed: runClassification.valid,
      networkHealthPassed: networkHealth.passed,
      releaseEvidenceEligible: evidence.releaseEvidenceEligible
    });
    const { formalFeedTargetMatched, formalUpsertTargetMatched } = evidence;
    const limitations = [];
    if (!hardwareTargetMatched) {
      limitations.push(`formal target is ${TARGET_CPU_MODEL} on macOS ${TARGET_MACOS_VERSION} with ${targetMemoryGiB}GB; this machine reports ${cpuModel || 'unknown CPU'} on ${process.platform} ${actualMacosVersion || os.release()} with ${rounded(actualMemoryGiB)}GB`);
    }
    if (!repository.clean) limitations.push('worktree is dirty; no commit is recorded for release evidence');
    if (gateOverrides.length) limitations.push(`non-default gate thresholds: ${gateOverrides.join(', ')}`);
    if (fixture.developmentOnly) {
      limitations.push('synthetic fixture is development-only and cannot be used as release evidence');
    } else if (!formalFeedTargetMatched) {
      limitations.push(`formal OPML target is at least ${DEFAULT_GATE_THRESHOLDS.minimumFormalFeeds} actual feeds; this file produced ${fixture.opmlRefreshFeedCount}`);
    }
    if (!formalUpsertTargetMatched) {
      limitations.push(`formal write target is at least ${DEFAULT_GATE_THRESHOLDS.minimumFormalUpsertEntries} upserted entries; this run produced ${storage.upsertEntryCount || 0}`);
    }
    if (focusApproximation.samples.length < minimumFocusSamples) {
      limitations.push('BrowserWindow blur/focus automation did not produce enough reliable overlap samples; it is not equivalent to Command-Tab');
    }
    if (!environmentQualification.qualified) {
      limitations.push(`environment qualification failed: ${environmentQualification.reasons.join('; ')}`);
    }
    const output = {
      generatedAt: new Date().toISOString(),
      recordedCommit: repository.clean ? repository.commit : null,
      sourceRevision: {
        headCommit: repository.commit || null,
        worktreeClean: repository.clean,
        dirtyStatus: repository.clean ? '' : repository.status,
        error: repository.error || ''
      },
      formalFullScope: !fixture.partialScope,
      developmentOnly: fixture.developmentOnly,
      evidenceClass,
      passed,
      opmlOutlineCount: fixture.opmlOutlineCount,
      opmlImportedUniqueCount: fixture.opmlImportedUniqueCount,
      opmlDuplicateCount: fixture.opmlDuplicateCount,
      opmlInvalidCount: fixture.opmlInvalidCount,
      realNetworkRequestedCount: fixture.realNetworkRequestedCount,
      localFixtureRequestedCount: fixture.localFixtureRequestedCount,
      productThresholdsSatisfied: runClassification.productThresholdsSatisfied,
      productGatesPassed: runClassification.productGatesPassed,
      runStatus: runClassification.status,
      runValid: runClassification.valid,
      environmentQualification,
      formalFeedTargetMatched,
      formalUpsertTargetMatched,
      releaseEvidenceEligible: evidence.releaseEvidenceEligible,
      interactionPerformance: {
        passed: runClassification.valid,
        status: runClassification.status,
        failures: evaluated.failures,
        environmentQualified: environmentQualification.qualified
      },
      networkHealth,
      configuration: {
        opmlPath: fixture.opmlPath,
        scoped: fixture.scopedRefresh,
        partial: fixture.partialScope,
        synthetic: fixture.synthetic,
        developmentOnly: fixture.developmentOnly,
        syntheticFeedCount,
        syntheticOpmlFeedCount: fixture.synthetic ? fixture.opmlFeedOutlines : 0,
        syntheticFeedDelayMs: fixture.synthetic ? syntheticFeedDelayMs : null,
        trigger: refreshTrigger,
        autoStartupDelayMs: refreshTrigger === 'auto' ? autoStartupDelayMs : null,
        opmlFeedOutlines: fixture.opmlOutlineCount,
        opmlOutlineCount: fixture.opmlOutlineCount,
        importedFeeds: fixture.opmlImportedUniqueCount,
        opmlImportedUniqueCount: fixture.opmlImportedUniqueCount,
        opmlDuplicateCount: fixture.opmlDuplicateCount,
        opmlInvalidCount: fixture.opmlInvalidCount,
        categories: fixture.categoryCount,
        refreshableFeeds: fixture.refreshableFeedCount,
        refreshedFeeds: fixture.refreshFeedIds.length,
        opmlRefreshFeeds: fixture.opmlRefreshFeedCount,
        realNetworkRequestedCount: fixture.realNetworkRequestedCount,
        localFixtureRequestedCount: fixture.localFixtureRequestedCount,
        imageFixtureRefreshFeeds: fixture.imageFixtureRefreshFeedCount,
        communityFixtureRefreshFeeds: fixture.communityFixtureRefreshFeedCount,
        minimumFormalFeeds,
        minimumFormalUpsertEntries,
        seededCachedEntries: seedEntryCount,
        imageFixtureOrigin: imageFixture.baseUrl,
        performanceMode: completion.settingsMode,
        interactionMs,
        completionTimeoutMs,
        feedTimeoutMs,
        fetchIcons: fixture.scopedRefresh ? fetchIcons : false,
        thresholds,
        defaultGateThresholds: DEFAULT_GATE_THRESHOLDS,
        overriddenGateThresholds: gateOverrides
      },
      hardware: {
        platform: process.platform,
        targetPlatform: TARGET_PLATFORM,
        platformTargetMatched,
        arch: process.arch,
        release: os.release(),
        macosVersion: actualMacosVersion,
        targetMacosVersion: TARGET_MACOS_VERSION,
        macosTargetMatched,
        totalMemoryBytes: os.totalmem(),
        totalMemoryGiB: rounded(actualMemoryGiB),
        targetMemoryGiB,
        memoryTargetMatched,
        cpuCount: os.cpus().length,
        cpuModel,
        targetCpuModel: TARGET_CPU_MODEL,
        cpuTargetMatched,
        targetMatched: hardwareTargetMatched
      },
      observerProbe: observer,
      metrics: evaluated.metrics,
      rawSamples: {
        click: [...measurement.clickSamples],
        category: [...measurement.clickByKind.category],
        feed: [...measurement.clickByKind.feed],
        view: [...measurement.viewSwitchSamples],
        settings: [...measurement.settingsSamples],
        query: [...measurement.ipcSamples],
        scrollFrame: [...measurement.frameIntervals],
        focus: [...focusApproximation.samples],
        focusRounds: focusApproximation.rounds,
        refreshResults: sanitizeRefreshResults(completion.refreshResults)
      },
      storageMetadata: summarizeStorageMetadata(dataDir),
      imageFixtureRequests: (() => {
        const stats = imageFixtureStats;
        const successful = Number(stats.statuses[200]) || 0;
        const failed = Math.max(0, stats.total - successful);
        return {
          ...stats,
          successful,
          failed,
          status499: Number(stats.statuses[499]) || 0,
          status503: Number(stats.statuses[503]) || 0,
          successRate: stats.total ? rounded(successful / stats.total) : null
        };
      })(),
      limitations,
      failures: evaluated.failures
    };
    const serialized = `${JSON.stringify(output, null, 2)}\n`;
    process.stdout.write(serialized);
    if (reportPath) {
      fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
      fs.writeFileSync(path.resolve(reportPath), serialized);
    }
    if (!output.passed) process.exitCode = 1;
  } finally {
    await stopEnvironmentSidecar(environmentSidecar);
    if (app) {
      try {
        await app.evaluate(() => {
          const probe = globalThis.__tidingsRefreshFocusProbe;
          if (probe && !probe.isDestroyed()) probe.destroy();
          globalThis.__tidingsRefreshFocusProbe = null;
          globalThis.__tidingsRefreshMainWindowId = null;
        });
      } catch {}
    }
    await closeElectronApp(app);
    await closeHttpServer(imageFixture.server, imageFixture.syntheticResponseTimers);
    if (syntheticOpmlPath) fs.rmSync(syntheticOpmlPath, { force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => {
    if (!suppliedDataDir && dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });
}

module.exports = {
  classifyEvidenceClass,
  classifyRefreshOverlapRun,
  defaultSyntheticFeedDelayMs,
  evidencePassed,
  evaluateEvidenceStatus,
  evaluateFocusFailures,
  closeHttpServer,
  imageFixtureRequestFailures,
  startImageFixtureServer,
  startEnvironmentSidecar,
  stopEnvironmentSidecar,
  summarizeEnvironmentQualification,
  summarizeFocusAttempts,
  summarizeNetworkHealth,
  sanitizeRefreshResults,
  summarizeStorageMetadata
};
