'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const REPORT_DIRECTORY_ENV = 'TIDINGS_REFRESH_GATE_REPORT_DIR';
const CHILD_OVERRIDE_PREFIXES = [
  'TIDINGS_REFRESH_WRITE_',
  'TIDINGS_REFRESH_SOAK_',
  'TIDINGS_REFRESH_OVERLAP_'
];
const CHILD_OVERRIDE_KEYS = new Set([
  'TIDINGS_DATA_DIR',
  'TIDINGS_DISABLE_AUTO_REFRESH',
  'TIDINGS_OPML',
  'TIDINGS_PERFORMANCE_MODE',
  'TIDINGS_STARTUP_REFRESH_DELAY_MS'
]);
const OVERLAP_MODES = ['low', 'balanced', 'performance'];
const OVERLAP_TRIGGERS = ['manual', 'auto'];
const WRITE_TIMEOUT_MS = 5 * 60_000;
const SOAK_TIMEOUT_MS = 10 * 60_000;
const OVERLAP_TIMEOUT_MS = 35 * 60_000;
const MIB = 1024 * 1024;
const REQUIRED_OVERLAP_THRESHOLDS = Object.freeze({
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
});

function memoryValues(iterations, field) {
  const values = iterations.map((iteration) => Number(iteration?.memory?.[field]));
  return values.every(Number.isFinite) ? values : null;
}

function theilSenSlope(values) {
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

function percentile(values, ratio) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function rounded(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : null;
}

function numbers(values, project = (value) => value) {
  if (!Array.isArray(values)) return null;
  const result = values.map(project);
  return result.every((value) => typeof value === 'number' && Number.isFinite(value)) ? result : null;
}

function sameNumber(left, right, tolerance = 0.011) {
  return Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= tolerance;
}

function validateDistribution(expect, metric, label, { minimumSamples = 1, maximumP95Ms, p95Exclusive = false, requireP99 = false } = {}) {
  expect(metric && typeof metric === 'object', `${label} metrics are missing`);
  if (!metric || typeof metric !== 'object') return;
  expect(Number.isInteger(metric.samples) && metric.samples >= minimumSamples, `${label} sample count is below ${minimumSamples}`);
  const fields = ['p50Ms', 'p95Ms', ...(requireP99 ? ['p99Ms'] : []), 'maxMs'];
  expect(fields.every((field) => Number.isFinite(metric[field]) && metric[field] >= 0), `${label} distribution is incomplete`);
  const values = fields.map((field) => metric[field]);
  expect(values.every((value, index) => index === 0 || value >= values[index - 1]), `${label} distribution is not monotonic`);
  if (Number.isFinite(maximumP95Ms)) {
    expect(p95Exclusive ? metric.p95Ms < maximumP95Ms : metric.p95Ms <= maximumP95Ms, `${label} p95 exceeds ${maximumP95Ms}ms`);
  }
}

function compareRawDistribution(expect, metric, samples, label) {
  if (!samples) {
    expect(false, `${label} raw samples are missing or invalid`);
    return;
  }
  expect(metric.samples === samples.length, `${label} sample count does not match raw samples`);
  expect(sameNumber(metric.p50Ms, rounded(percentile(samples, 0.5))), `${label} p50 does not match raw samples`);
  expect(sameNumber(metric.p95Ms, rounded(percentile(samples, 0.95))), `${label} p95 does not match raw samples`);
  expect(sameNumber(metric.maxMs, rounded(Math.max(...samples))), `${label} max does not match raw samples`);
}

function sameStringSet(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && JSON.stringify([...new Set(left)].sort()) === JSON.stringify([...new Set(right)].sort());
}

function sameNumberMultiset(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length
    && [...left].sort((a, b) => a - b).every((value, index) => value === [...right].sort((a, b) => a - b)[index]);
}

function mainEventLoopMeasurementSequenceErrors(phases = []) {
  const errors = [];
  let previousGeneration = 0;
  let previousEndedAt = -Infinity;
  for (let index = 0; index < phases.length; index += 1) {
    const measurement = phases[index]?.measurement;
    const label = `Main event-loop phase ${index + 1}`;
    if (!measurement || typeof measurement !== 'object') {
      errors.push(`${label} measurement identity is missing`);
      continue;
    }
    const segments = Array.isArray(measurement.segments) && measurement.segments.length
      ? measurement.segments
      : [measurement];
    let segmentPreviousGeneration = previousGeneration;
    let segmentPreviousEndedAt = previousEndedAt;
    for (const segment of segments) {
      const generation = Number(segment?.generation);
      const startedAt = Number(segment?.startedAtEpochMs);
      const endedAt = Number(segment?.endedAtEpochMs);
      if (!Number.isInteger(generation) || generation <= segmentPreviousGeneration) {
        errors.push(`${label} measurement generation is not strictly increasing`);
      }
      if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) {
        errors.push(`${label} measurement interval is invalid`);
      } else if (startedAt < segmentPreviousEndedAt) {
        errors.push(`${label} measurement interval overlaps the preceding interval`);
      }
      if (Number.isInteger(generation)) segmentPreviousGeneration = generation;
      if (Number.isFinite(endedAt)) segmentPreviousEndedAt = endedAt;
    }
    const first = segments[0];
    const last = segments.at(-1);
    const generationStart = Number(measurement.generationStart ?? first?.generation);
    const generationEnd = Number(measurement.generationEnd ?? last?.generation);
    if (generationStart !== Number(first?.generation) || generationEnd !== Number(last?.generation)) {
      errors.push(`${label} aggregate generation range does not match its segments`);
    }
    if (Number(measurement.startedAtEpochMs) !== Number(first?.startedAtEpochMs)
        || Number(measurement.endedAtEpochMs) !== Number(last?.endedAtEpochMs)) {
      errors.push(`${label} aggregate interval does not match its segments`);
    }
    previousGeneration = segmentPreviousGeneration;
    previousEndedAt = segmentPreviousEndedAt;
  }
  return errors;
}

function parseReportDirectoryArgument(argv = []) {
  let reportDirectory = '';
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--report-dir') {
      reportDirectory = String(argv[index + 1] || '').trim();
      if (!reportDirectory) throw new Error('--report-dir requires a path under a temporary directory');
      index += 1;
    } else if (argument.startsWith('--report-dir=')) {
      reportDirectory = argument.slice('--report-dir='.length).trim();
      if (!reportDirectory) throw new Error('--report-dir requires a path under a temporary directory');
    } else {
      throw new Error(`unknown refresh gate argument: ${argument}`);
    }
  }
  return reportDirectory;
}

function isWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function existingRealPath(candidate) {
  let cursor = path.resolve(candidate);
  const suffix = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  const real = fs.realpathSync.native(cursor);
  return path.join(real, ...suffix);
}

function assertNoSymbolicLinkBelow(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  let cursor = path.resolve(root);
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    if (!fs.existsSync(cursor)) break;
    if (fs.lstatSync(cursor).isSymbolicLink()) {
      throw new Error(`refresh gate report path must not contain a symbolic link: ${cursor}`);
    }
  }
}

function assertTemporaryReportDirectory(reportDirectory, temporaryRoots = [os.tmpdir(), '/tmp']) {
  const resolved = path.resolve(reportDirectory);
  const matchingRoot = temporaryRoots.find((root) => root && isWithin(root, resolved));
  if (!matchingRoot) {
    throw new Error(`refresh gate reports must stay under a temporary directory: ${resolved}`);
  }
  if (isWithin(REPO_ROOT, resolved) || isWithin(fs.realpathSync.native(REPO_ROOT), existingRealPath(resolved))) {
    throw new Error(`refresh gate report directory must not be inside the repository: ${resolved}`);
  }
  assertNoSymbolicLinkBelow(matchingRoot, resolved);
  return resolved;
}

function resolveReportDirectory({ argv = [], env = process.env, temporaryRoot = os.tmpdir() } = {}) {
  const requested = parseReportDirectoryArgument(argv) || String(env[REPORT_DIRECTORY_ENV] || '').trim();
  if (requested) {
    const resolved = assertTemporaryReportDirectory(requested, [temporaryRoot, '/tmp']);
    try {
      fs.mkdirSync(resolved, { mode: 0o700 });
    } catch (error) {
      if (error?.code === 'EEXIST') {
        throw new Error(`refresh gate report directory already exists; refusing a concurrent collision: ${resolved}`);
      }
      throw error;
    }
    return resolved;
  }
  const root = assertTemporaryReportDirectory(temporaryRoot, [temporaryRoot, '/tmp']);
  return fs.mkdtempSync(path.join(root, 'tidings-refresh-gate-'));
}

function sanitizeChildEnvironment(baseEnv = process.env) {
  const env = { ...baseEnv };
  const removed = [];
  for (const key of Object.keys(env)) {
    if (CHILD_OVERRIDE_KEYS.has(key) || CHILD_OVERRIDE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      removed.push(key);
      delete env[key];
    }
  }
  return { env, removed: removed.sort() };
}

function buildGateRuns(reportDirectory, baseEnv = process.env) {
  const resolvedDirectory = assertTemporaryReportDirectory(reportDirectory);
  const { env: cleanEnv, removed } = sanitizeChildEnvironment(baseEnv);
  const run = (name, script, reportEnv, timeoutMs, args = [], overrides = {}) => {
    const reportPath = path.join(resolvedDirectory, `${name}.json`);
    return {
      name,
      reportPath,
      timeoutMs,
      args: [...args, script],
      env: { ...cleanEnv, ...overrides, [reportEnv]: reportPath }
    };
  };
  const runs = [
    run('refresh-write', 'tests/perf/refresh-write-perf.js', 'TIDINGS_REFRESH_WRITE_REPORT', WRITE_TIMEOUT_MS),
    ...[1, 2, 3].map((attempt) => run(
      `refresh-soak-${attempt}`,
      'tests/perf/refresh-soak-perf.js',
      'TIDINGS_REFRESH_SOAK_REPORT',
      SOAK_TIMEOUT_MS,
      ['--expose-gc']
    ))
  ];
  for (const mode of OVERLAP_MODES) {
    for (const trigger of OVERLAP_TRIGGERS) {
      runs.push(run(
        `refresh-overlap-${mode}-${trigger}`,
        'tests/perf/refresh-overlap-perf.js',
        'TIDINGS_REFRESH_OVERLAP_REPORT',
        OVERLAP_TIMEOUT_MS,
        [],
        {
          TIDINGS_REFRESH_OVERLAP_SYNTHETIC_FEEDS: '300',
          TIDINGS_PERFORMANCE_MODE: mode,
          TIDINGS_REFRESH_OVERLAP_TRIGGER: trigger
        }
      ));
    }
  }
  return { runs, removed };
}

function validateMainEventLoopPhase(expect, phase, label, { rawRounds = false } = {}) {
  expect(phase && typeof phase === 'object', `${label} metrics are missing`);
  if (!phase || typeof phase !== 'object') return;
  expect(phase.available === true, `${label} metrics are unavailable`);
  expect(Number.isInteger(phase.sampleCount) && phase.sampleCount >= 20, `${label} sample count is below 20`);
  expect(['minMs', 'maxMs', 'meanMs', 'p50Ms', 'p95Ms', 'p99Ms']
    .every((field) => Number.isFinite(phase[field]) && phase[field] >= 0), `${label} distribution is incomplete`);
  expect(phase.minMs <= phase.p50Ms && phase.p50Ms <= phase.p95Ms
    && phase.p95Ms <= phase.p99Ms && phase.p99Ms <= phase.maxMs, `${label} distribution is not monotonic`);
  expect(phase.gated === false, `${label} must remain diagnostic-only in Electron`);
  expect(phase.diagnosticReason === 'electron-native-idle-sleep', `${label} diagnostic reason is invalid`);
  expect(phase.thresholdP95Ms === REQUIRED_OVERLAP_THRESHOLDS.maximumMainEventLoopP95Ms
    && phase.thresholdMaxMs === REQUIRED_OVERLAP_THRESHOLDS.maximumMainEventLoopDelayMs, `${label} thresholds do not match the fixed gate`);
  if (!rawRounds) return;

  const rounds = Array.isArray(phase.rounds) ? phase.rounds : null;
  expect(rounds !== null, `${label} raw rounds are missing`);
  if (!rounds) return;
  expect(rounds.length === phase.sampleCount, `${label} round count does not match its summary`);
  const maxima = numbers(rounds, (round) => round?.maxMs);
  const p95Values = numbers(rounds, (round) => round?.p95Ms);
  expect(maxima !== null && p95Values !== null, `${label} raw rounds contain invalid values`);
  expect(rounds.every((round) => Number.isInteger(round?.sampleCount) && round.sampleCount >= 20), `${label} raw rounds contain too few event-loop samples`);
  if (!maxima || !p95Values || !maxima.length) return;
  expect(sameNumber(phase.minMs, Math.min(...maxima)), `${label} min does not match raw rounds`);
  expect(sameNumber(phase.maxMs, Math.max(...maxima)), `${label} max does not match raw rounds`);
  expect(sameNumber(phase.meanMs, maxima.reduce((total, value) => total + value, 0) / maxima.length), `${label} mean does not match raw rounds`);
  expect(sameNumber(phase.p50Ms, percentile(maxima, 0.5)), `${label} p50 does not match raw rounds`);
  expect(sameNumber(phase.p95Ms, percentile(maxima, 0.95)), `${label} p95 does not match raw rounds`);
  expect(sameNumber(phase.p99Ms, percentile(maxima, 0.99)), `${label} p99 does not match raw rounds`);
  expect(sameNumber(phase.postFocusWindowP95MaxMs, Math.max(...p95Values)), `${label} post-focus p95 max does not match raw rounds`);
  expect(phase.minimumRoundSampleCount === Math.min(...rounds.map((round) => round.sampleCount)), `${label} minimum round sample count does not match raw rounds`);
}

function validateOverlapReport(run, report, expect, atLeast, atMost) {
  const [, , expectedMode, expectedTrigger] = run.name.split('-');
  const expectedSource = expectedTrigger === 'auto' ? 'startup' : 'manual';
  const expectedRefreshTrigger = expectedTrigger === 'auto' ? 'app-startup-auto' : 'renderer-ui-full';
  const configuration = report?.configuration || {};
  const thresholds = configuration.thresholds || {};
  const metrics = report?.metrics;
  const rawSamples = report?.rawSamples;

  expect(report?.productGatesPassed === true, 'refresh-overlap product gates did not pass');
  expect(report?.formalFullScope === true, 'refresh-overlap must be a formal full-scope run');
  expect(configuration.partial === false, 'refresh-overlap must not use a partial configuration');
  expect(configuration.scoped === false, 'refresh-overlap must not use a scoped refresh');
  expect(report?.developmentOnly === true && configuration.synthetic === true, 'refresh-overlap must use the deterministic synthetic fixture');
  expect(configuration.developmentOnly === true, 'refresh-overlap synthetic configuration must be development-only');
  expect(report?.releaseEvidenceEligible === false, 'synthetic refresh-overlap must never be release evidence');
  expect(configuration.syntheticFeedCount === 300 && configuration.refreshedFeeds === 300, 'refresh-overlap must exercise exactly 300 total refresh feeds');
  expect(configuration.refreshableFeeds === 300, 'refresh-overlap must expose exactly 300 refreshable feeds');
  const localFixtureFeeds = Number(configuration.imageFixtureRefreshFeeds)
    + (Number.isFinite(configuration.communityFixtureRefreshFeeds) ? configuration.communityFixtureRefreshFeeds : 0);
  expect(Number.isInteger(configuration.syntheticOpmlFeedCount)
    && configuration.syntheticOpmlFeedCount + localFixtureFeeds === 300, 'refresh-overlap synthetic OPML and local fixture counts must total 300');
  expect(configuration.opmlRefreshFeeds === configuration.syntheticOpmlFeedCount, 'refresh-overlap OPML refresh count does not match the synthetic fixture');
  if (configuration.localFixtureRequestedCount !== undefined) {
    expect(configuration.localFixtureRequestedCount === localFixtureFeeds, 'refresh-overlap local fixture count is inconsistent');
  }
  expect(configuration.seededCachedEntries >= 2_000, 'refresh-overlap seeded entries fell below 2000');
  expect(configuration.performanceMode === expectedMode, `refresh-overlap mode must be ${expectedMode}`);
  expect(configuration.trigger === expectedTrigger, `refresh-overlap trigger must be ${expectedTrigger}`);
  for (const [name, required] of Object.entries(REQUIRED_OVERLAP_THRESHOLDS)) {
    if (name.startsWith('minimum') || name === 'interactionMs' || name === 'seedEntryCount') {
      const message = name === 'interactionMs'
        ? 'refresh-overlap interaction duration fell below 12000ms'
        : `refresh-overlap ${name} threshold is weaker than ${required}`;
      atLeast(thresholds[name], required, message);
    } else {
      atMost(thresholds[name], required, `refresh-overlap ${name} threshold is weaker than ${required}`);
    }
  }
  expect(configuration.interactionMs === thresholds.interactionMs
    && configuration.completionTimeoutMs === thresholds.completionTimeoutMs
    && configuration.feedTimeoutMs === thresholds.feedTimeoutMs
    && configuration.seededCachedEntries === thresholds.seedEntryCount, 'refresh-overlap configuration does not match its threshold snapshot');
  expect(Array.isArray(configuration.overriddenGateThresholds) && configuration.overriddenGateThresholds.length === 0, 'refresh-overlap used non-default gate thresholds');
  expect(metrics && typeof metrics === 'object', 'refresh-overlap metrics are missing');
  expect(rawSamples && typeof rawSamples === 'object', 'refresh-overlap raw samples are missing');
  if (!metrics || typeof metrics !== 'object' || !rawSamples || typeof rawSamples !== 'object') return;

  const click = metrics.clickToVisibleFrame;
  validateDistribution(expect, click?.all, 'refresh-overlap click', { minimumSamples: 12, maximumP95Ms: 100, p95Exclusive: true });
  validateDistribution(expect, click?.category, 'refresh-overlap category click', { minimumSamples: 1, maximumP95Ms: 100, p95Exclusive: true });
  validateDistribution(expect, click?.feed, 'refresh-overlap feed click', { minimumSamples: 1, maximumP95Ms: 100, p95Exclusive: true });
  expect(click?.all?.samples === click?.category?.samples + click?.feed?.samples, 'refresh-overlap click sample partitions do not match the total');
  validateDistribution(expect, metrics.queryEntriesIpc, 'refresh-overlap queryEntries IPC', { minimumSamples: 12, maximumP95Ms: 100, p95Exclusive: true });
  validateDistribution(expect, metrics.communityArticleSwitch, 'refresh-overlap view switch', { minimumSamples: 6, maximumP95Ms: 100, p95Exclusive: true });
  validateDistribution(expect, metrics.settingsClickToVisible, 'refresh-overlap settings click', { minimumSamples: 4, maximumP95Ms: 100, p95Exclusive: true });
  validateDistribution(expect, metrics.warmScrollFrame, 'refresh-overlap warm scroll', { minimumSamples: 30, maximumP95Ms: 20 });
  expect(Number.isInteger(metrics.warmScrollFrame?.intervalsOver20Ms)
    && metrics.warmScrollFrame.intervalsOver20Ms >= 0
    && metrics.warmScrollFrame.intervalsOver20Ms <= metrics.warmScrollFrame.samples, 'refresh-overlap scroll over-budget count is invalid');
  const rawDistributions = [
    ['click', metrics.clickToVisibleFrame?.all, 12, 100, true],
    ['category', metrics.clickToVisibleFrame?.category, 1, 100, true],
    ['feed', metrics.clickToVisibleFrame?.feed, 1, 100, true],
    ['view', metrics.communityArticleSwitch, 6, 100, true],
    ['settings', metrics.settingsClickToVisible, 4, 100, true],
    ['query', metrics.queryEntriesIpc, 12, 100, true],
    ['scrollFrame', metrics.warmScrollFrame, 30, 20, false],
    ['focus', metrics.browserWindowRefocusApproximation, 20, 100, true]
  ];
  for (const [name, summary, minimumSamples, maximumP95Ms, exclusive] of rawDistributions) {
    const samples = numbers(rawSamples[name]);
    expect(samples !== null, `refresh-overlap ${name} raw samples are missing or invalid`);
    if (!samples) continue;
    expect(samples.length >= minimumSamples, `refresh-overlap ${name} raw sample count is below ${minimumSamples}`);
    compareRawDistribution(expect, summary || {}, samples, `refresh-overlap ${name}`);
    const p95 = percentile(samples, 0.95);
    expect(exclusive ? p95 < maximumP95Ms : p95 <= maximumP95Ms, `refresh-overlap ${name} raw p95 exceeds ${maximumP95Ms}ms`);
  }
  const rawClick = numbers(rawSamples.click);
  const rawCategory = numbers(rawSamples.category);
  const rawFeed = numbers(rawSamples.feed);
  expect(rawClick !== null && rawCategory !== null && rawFeed !== null
    && sameNumberMultiset(rawClick, [...rawCategory, ...rawFeed]), 'refresh-overlap raw category/feed samples do not partition click samples');
  const rawScroll = numbers(rawSamples.scrollFrame);
  if (rawScroll) {
    expect(metrics.warmScrollFrame.intervalsOver20Ms === rawScroll.filter((value) => value > 20).length, 'refresh-overlap scroll over-budget count does not match raw samples');
  }

  const focus = metrics.browserWindowRefocusApproximation;
  validateDistribution(expect, focus, 'refresh-overlap focus', { minimumSamples: 20, maximumP95Ms: 100, p95Exclusive: true });
  expect(Array.isArray(focus?.misses), 'refresh-overlap focus misses are missing');
  expect(focus?.misses?.length === 0, 'refresh-overlap contains focus misses');
  expect(Array.isArray(focus?.setupFailures), 'refresh-overlap focus setup diagnostics are missing');
  if (Array.isArray(focus?.setupFailures)) {
    expect(focus.setupFailures.every((failure) => Number.isInteger(failure?.setupAttempt)
      && failure.setupAttempt > 0
      && Number.isFinite(failure.startedAtEpochMs)
      && Number.isFinite(failure.endedAtEpochMs)
      && failure.endedAtEpochMs >= failure.startedAtEpochMs
      && failure.refreshActiveAtStart === true
      && typeof failure.reason === 'string' && failure.reason), 'refresh-overlap focus setup diagnostics are invalid');
  }
  expect(focus?.successes === focus?.samples && focus?.attempts === focus?.successes + focus?.misses?.length, 'refresh-overlap focus attempt totals are inconsistent');
  expect(sameNumber(focus?.missRate, 0), 'refresh-overlap focus miss rate must be zero');
  const focusRounds = Array.isArray(rawSamples.focusRounds) ? rawSamples.focusRounds : null;
  expect(focusRounds !== null, 'refresh-overlap raw focus rounds are missing');
  if (focusRounds) {
    const sampledRounds = focusRounds.filter((round) => round?.outcome === 'sampled');
    const sampledRefocusMs = numbers(sampledRounds, (round) => round?.refocusMs);
    expect(focusRounds.length === focus?.attempts && sampledRounds.length === focus?.successes, 'refresh-overlap raw focus round totals are inconsistent');
    expect(focusRounds.every((round, index) => round?.round === index + 1
      && Number.isFinite(round?.startedAtEpochMs) && Number.isFinite(round?.endedAtEpochMs)
      && round.endedAtEpochMs >= round.startedAtEpochMs
      && round.refreshActiveAtStart === true && round.refreshActiveAtInboundStart === true
      && round.refreshActiveAtEnd === true), 'refresh-overlap raw focus rounds contain an invalid lifecycle');
    expect(sampledRefocusMs !== null && sameNumberMultiset(sampledRefocusMs, rawSamples.focus), 'refresh-overlap raw focus samples do not match sampled focus rounds');
  }

  const phases = metrics.mainEventLoopDelayPhases;
  expect(phases && typeof phases === 'object', 'refresh-overlap Main event-loop phases are missing');
  for (const name of ['refreshStartup', 'focus', 'interaction', 'refreshTailAndCompletion']) {
    validateMainEventLoopPhase(expect, phases?.[name], `refresh-overlap ${name} Main event loop`, { rawRounds: name === 'focus' });
  }
  for (const error of mainEventLoopMeasurementSequenceErrors([
    phases?.refreshStartup,
    phases?.focus,
    phases?.interaction,
    phases?.refreshTailAndCompletion
  ])) expect(false, error);
  const interactionMain = metrics.mainEventLoopDelay;
  expect(interactionMain && typeof interactionMain === 'object', 'refresh-overlap interaction Main event-loop summary is missing');
  if (interactionMain && phases?.interaction) {
    for (const field of ['sampleCount', 'minMs', 'maxMs', 'meanMs', 'p50Ms', 'p95Ms', 'p99Ms']) {
      expect(sameNumber(interactionMain[field], phases.interaction[field]), `refresh-overlap interaction Main ${field} summaries disagree`);
    }
    expect(interactionMain.thresholdP95Ms === 25 && interactionMain.thresholdMaxMs === 50, 'refresh-overlap interaction Main thresholds are invalid');
  }

  const mainLongOperations = Array.isArray(metrics.mainLongOperations) ? metrics.mainLongOperations : null;
  expect(mainLongOperations !== null, 'refresh-overlap Main synchronous operation evidence is missing');
  if (mainLongOperations) {
    expect(mainLongOperations.every((operation) => typeof operation?.name === 'string' && operation.name
      && Number.isFinite(operation.startedAtEpochMs)
      && Number.isFinite(operation.endedAtEpochMs)
      && operation.endedAtEpochMs >= operation.startedAtEpochMs
      && Number.isFinite(operation.durationMs) && operation.durationMs >= 25), 'refresh-overlap Main synchronous operation evidence is invalid');
    expect(mainLongOperations.every((operation) => (
      operation.asyncWallClock === true || operation.durationMs <= 50
    )), 'refresh-overlap Main synchronous operation exceeded 50ms');
  }

  const renderer = metrics.rendererLongTasks;
  const rendererDurations = numbers(renderer?.durationsMs);
  const rendererEvents = Array.isArray(renderer?.events) ? renderer.events : null;
  expect(renderer?.observerSupported === true && renderer?.observerCalibrated === true, 'refresh-overlap Renderer Long Task observer is unavailable');
  expect(rendererDurations !== null, 'refresh-overlap Renderer Long Task raw durations are missing or invalid');
  expect(rendererEvents !== null, 'refresh-overlap Renderer Long Task raw events are missing');
  if (rendererDurations && rendererEvents) {
    const eventDurations = numbers(rendererEvents, (event) => event?.durationMs);
    expect(renderer.count === rendererDurations.length && renderer.count === rendererEvents.length, 'refresh-overlap Renderer Long Task count does not match raw events');
    expect(eventDurations !== null && eventDurations.length === rendererDurations.length
      && eventDurations.every((value, index) => sameNumber(value, rendererDurations[index])), 'refresh-overlap Renderer Long Task summaries do not match raw events');
    const rendererMax = rendererDurations.length ? Math.max(...rendererDurations) : null;
    expect(rendererMax === null ? renderer.maxMs === null : sameNumber(renderer.maxMs, rendererMax), 'refresh-overlap Renderer Long Task max does not match raw events');
    expect(rendererDurations.every((value) => value <= 50), 'refresh-overlap Renderer Long Task exceeded 50ms');
    expect(rendererEvents.every((event) => event?.phases?.includes('interaction')), 'refresh-overlap Renderer Long Task event escaped the interaction window');
  }

  const images = metrics.refreshActiveImages;
  const imageEvents = Array.isArray(images?.events) ? images.events : null;
  expect(imageEvents !== null, 'refresh-overlap thumbnail raw events are missing');
  expect(Array.isArray(images?.bindingMismatches) && images.bindingMismatches.length === 0, 'refresh-overlap thumbnail binding mismatches were reported');
  expect(Array.isArray(images?.slotTransitions) && images.reusedSlotCount >= 1, 'refresh-overlap did not retain virtual-slot reuse evidence');
  atLeast(images?.frameSamplesWithThumbnails, 1, 'refresh-overlap did not observe thumbnail frames');
  atLeast(images?.offscreenCandidateCount, 6, 'refresh-overlap offscreen thumbnail candidates fell below 6');
  if (imageEvents) {
    const resolved = imageEvents.filter((event) => event?.outcome === 'resolved');
    const rejected = imageEvents.filter((event) => event?.outcome === 'rejected');
    const fixtureEvents = imageEvents.filter((event) => /\/fixture-\d+\.(?:png|jpe?g|webp)(?:[?#]|$)/i.test(event?.dataSrc || ''));
    const rawBindingMismatches = fixtureEvents.filter((event) => event?.outcome === 'resolved' && (
      event.entryId !== event.currentEntryId || event.entryId !== event.protocolEntryId
      || event.dataSrc !== event.protocolSource
      || event.slotId !== event.currentSlotId
      || !String(event.dataSrc).includes(`/fixture-${Number(String(event.entryId).match(/(\d+)$/)?.[1] || -1) % 3}.`)
    ));
    const successful = fixtureEvents.filter((event) => event?.outcome === 'resolved'
      && event.entryId && event.entryId === event.currentEntryId
      && event.entryId === event.protocolEntryId && event.dataSrc === event.protocolSource
      && event.slotId === event.currentSlotId
      && event.naturalWidth > 0 && event.naturalHeight > 0
      && /\.(?:png|jpe?g|webp)(?:[?#]|$)/i.test(event.dataSrc || ''));
    const decodedByFormat = successful.reduce((counts, event) => {
      const format = event.dataSrc.match(/\.(png|jpe?g|webp)(?:[?#]|$)/i)?.[1]?.toLowerCase().replace('jpg', 'jpeg');
      if (format) counts[format] = (counts[format] || 0) + 1;
      return counts;
    }, {});
    const decodedIds = new Set(successful.map((event) => event.entryId));
    const responseStatuses = imageEvents.reduce((counts, event) => {
      const status = String(event.responseStatus || 'unobservable');
      counts[status] = (counts[status] || 0) + 1;
      return counts;
    }, {});
    expect(images.decodeCalls === imageEvents.length && images.decodeResolved === resolved.length
      && images.decodeRejected === rejected.length, 'refresh-overlap thumbnail decode totals do not match raw events');
    expect(sameNumber(images.decodeSuccessRate, imageEvents.length ? resolved.length / imageEvents.length : null), 'refresh-overlap thumbnail success rate does not match raw events');
    expect(images.bindingMismatches.length === rawBindingMismatches.length, 'refresh-overlap thumbnail binding mismatch summary does not match raw events');
    expect(images.decodedThumbnailCount <= decodedIds.size, 'refresh-overlap decoded thumbnail count exceeds raw eligible events');
    expect(images.decodedThumbnailCount >= 6, 'refresh-overlap decoded thumbnail count fell below 6');
    expect(Array.isArray(images.decodedFormats)
      && images.decodedFormats.every((format) => Object.hasOwn(decodedByFormat, format)), 'refresh-overlap decoded thumbnail formats are not supported by raw events');
    expect(['png', 'jpeg', 'webp'].every((format) => decodedByFormat[format] >= 2
      && images.decodedByFormat?.[format] >= 2
      && images.decodedByFormat[format] <= decodedByFormat[format]), 'refresh-overlap thumbnail format coverage is incomplete');
    expect(JSON.stringify(images.responseStatuses) === JSON.stringify(responseStatuses), 'refresh-overlap thumbnail response statuses do not match raw events');
    expect(images.status499 === (responseStatuses['499'] || 0) && images.status503 === (responseStatuses['503'] || 0), 'refresh-overlap thumbnail error status totals do not match raw events');
  }
  const imageFixtureRequests = report?.imageFixtureRequests;
  const serverImageEvents = Array.isArray(imageFixtureRequests?.events)
    ? imageFixtureRequests.events.filter((event) => event?.routeKind === 'image')
    : null;
  expect(serverImageEvents !== null, 'refresh-overlap image fixture server events are missing');
  if (serverImageEvents) {
    for (const format of ['png', 'jpeg', 'webp']) {
      const formatEvents = serverImageEvents.filter((event) => event?.fixtureKind === format);
      expect(formatEvents.length >= 1, `refresh-overlap ${format} fixture request is missing`);
      expect(formatEvents.every((event) => event?.completed === true && event?.status === 200), `refresh-overlap ${format} fixture response did not finish with HTTP 200`);
      expect(formatEvents.every((event) => event?.actualFixtureKind === format), `refresh-overlap ${format} fixture body magic is invalid`);
      expect(formatEvents.every((event) => event?.contentType === `image/${format}`), `refresh-overlap ${format} fixture Content-Type is invalid`);
      expect(formatEvents.every((event) => Number.isInteger(event?.bodyBytes) && event.bodyBytes > 0), `refresh-overlap ${format} fixture body is empty`);
    }
    expect(serverImageEvents.every((event) => event.status !== 499 && event.status !== 503), 'refresh-overlap image fixture server recorded 499/503');
  }

  const reconciliation = metrics.refreshCompletionReconciliation;
  const settledFrames = numbers(reconciliation?.settledFrameIntervals);
  const reconciliationFrames = numbers(reconciliation?.frameIntervals);
  const reconciliationTasks = Array.isArray(reconciliation?.longTasks) ? reconciliation.longTasks : null;
  expect(settledFrames !== null, 'refresh-overlap reconciliation raw settled-frame samples are missing or invalid');
  expect(reconciliationFrames !== null, 'refresh-overlap reconciliation raw frame samples are missing or invalid');
  expect(reconciliationTasks !== null, 'refresh-overlap reconciliation raw Long Tasks are missing');
  expect(reconciliation?.observed === true && reconciliation?.quietFrames >= 2 && reconciliation?.mutationCount >= 1, 'refresh-overlap reconciliation was not observed to settle');
  if (settledFrames) {
    expect(reconciliation.settledFrameSamples === settledFrames.length && settledFrames.length >= 2, 'refresh-overlap reconciliation settled-frame count is inconsistent');
    compareRawDistribution(expect, reconciliation.frameInterval || {}, settledFrames, 'refresh-overlap reconciliation frame');
    expect(percentile(settledFrames, 0.95) <= 20, 'refresh-overlap reconciliation frame p95 exceeds 20ms');
  }
  if (reconciliationFrames) expect(reconciliation.frameSamples >= reconciliationFrames.length, 'refresh-overlap reconciliation frame count is inconsistent');
  if (reconciliationTasks) {
    const durations = numbers(reconciliationTasks, (task) => task?.durationMs);
    expect(durations !== null, 'refresh-overlap reconciliation Long Tasks contain invalid durations');
    expect(reconciliation.longTaskCount === reconciliationTasks.length, 'refresh-overlap reconciliation Long Task count does not match raw events');
    if (durations) {
      const maximum = durations.length ? Math.max(...durations) : null;
      expect(maximum === null ? reconciliation.longTaskMaxMs === null : sameNumber(reconciliation.longTaskMaxMs, maximum), 'refresh-overlap reconciliation Long Task max does not match raw events');
      expect(durations.every((value) => value <= 50), 'refresh-overlap reconciliation Long Task exceeded 50ms');
    }
  }
  expect(Array.isArray(reconciliation?.unexpectedVisibleEntryIds) && reconciliation.unexpectedVisibleEntryIds.length === 0, 'refresh-overlap reconciliation contains unexpected visible entries');

  const misses = metrics.misses;
  expect(['clicks', 'ipc', 'settings'].every((name) => Array.isArray(misses?.[name]) && misses[name].length === 0), 'refresh-overlap contains interaction misses');
  const dom = metrics.dom;
  expect(dom?.sidebar?.logicalRows > 10 && dom.sidebar.maxRenderedRows <= dom.sidebar.allowedRows, 'refresh-overlap sidebar DOM is not bounded');
  expect(dom?.articleList?.logicalRows > 10 && dom.articleList.maxRenderedRows <= dom.articleList.allowedRows, 'refresh-overlap article-list DOM is not bounded');
  const rapid = metrics.rapidSwitch;
  expect(rapid?.overlappedRefresh === true && rapid?.finalScopeCorrectDuringRefresh === true
    && rapid?.finalScopeCorrectAfterRefresh === true && rapid?.finalSelectionVisibleAfterRefresh === true, 'refresh-overlap rapid switching did not preserve the final scope');
  const finalScope = metrics.finalScope;
  expect(finalScope?.consistent === true && finalScope.feedId && finalScope.activeFeedId === finalScope.feedId
    && finalScope.queryTotal > 0 && finalScope.queryItemCount > 0 && finalScope.rendererItemCount > 0
    && finalScope.rendererItemCount <= finalScope.queryTotal
    && finalScope.readCount > 0 && finalScope.unreadCount > 0
    && finalScope.readCount + finalScope.unreadCount === finalScope.queryTotal
    && finalScope.starredCount > 0 && finalScope.starredCount <= finalScope.queryTotal
    && finalScope.sidebarUnreadCount === finalScope.unreadCount && finalScope.sidebarRead === false
    && finalScope.queryFeedConsistent === true && finalScope.rendererFeedConsistent === true
    && finalScope.rendererStateConsistent === true, 'refresh-overlap final query/render scope is inconsistent');

  const refresh = metrics.refresh;
  const rawRefreshResults = Array.isArray(rawSamples.refreshResults) ? rawSamples.refreshResults : null;
  expect(rawRefreshResults !== null, 'refresh-overlap raw refresh results are missing');
  expect(refresh && typeof refresh === 'object', 'refresh-overlap refresh lifecycle metrics are missing');
  if (refresh && rawRefreshResults) {
    const resultIds = rawRefreshResults.map((result) => String(result?.sourceFeedId || result?.feedId || ''));
    const uniqueResultIds = new Set(resultIds);
    const rawOk = rawRefreshResults.filter((result) => result?.ok === true).length;
    const rawFailed = rawRefreshResults.length - rawOk;
    const rawFailureCodes = rawRefreshResults.reduce((counts, result) => {
      if (result?.ok === true) return counts;
      const code = String(result?.errorCode || 'UNKNOWN');
      counts[code] = (counts[code] || 0) + 1;
      return counts;
    }, {});
    expect(rawRefreshResults.length === 300 && resultIds.every(Boolean) && uniqueResultIds.size === 300, 'refresh-overlap raw refresh results must contain 300 unique feed ids');
    expect(rawRefreshResults.every((result) => typeof result?.feedId === 'string'
      && typeof result?.sourceFeedId === 'string' && typeof result?.ok === 'boolean'
      && typeof result?.skipped === 'boolean' && typeof result?.errorCode === 'string'
      && (!result.ok || result.errorCode === '')), 'refresh-overlap raw refresh results are malformed');
    expect(refresh.requestedTrigger === expectedTrigger && refresh.actualTrigger === expectedRefreshTrigger
      && refresh.expectedTrigger === expectedRefreshTrigger && refresh.expectedSource === expectedSource, 'refresh-overlap refresh trigger lifecycle is inconsistent');
    expect(refresh.scoped === false && refresh.requestedFeeds === 300 && refresh.resultCount === 300, 'refresh-overlap refresh result set must contain exactly 300 requested results');
    expect(Number.isInteger(refresh.ok) && Number.isInteger(refresh.failed) && refresh.ok + refresh.failed === 300, 'refresh-overlap refresh result totals do not equal 300');
    expect(refresh.successfulFeeds === refresh.ok
      && sameNumber(refresh.successRate, refresh.ok / 300)
      && Number.isInteger(refresh.minimumSuccessfulFeeds) && refresh.successfulFeeds >= refresh.minimumSuccessfulFeeds, 'refresh-overlap refresh success summary is inconsistent');
    expect(Array.isArray(refresh.calls) && refresh.calls.length > 0
      && refresh.calls.every((call) => call?.source === expectedSource && call?.scoped === false), 'refresh-overlap refresh calls do not match the full-scope trigger');
    expect(Array.isArray(refresh.missingResultFeedIds) && refresh.missingResultFeedIds.length === 0
      && Array.isArray(refresh.unexpectedResultFeedIds) && refresh.unexpectedResultFeedIds.length === 0, 'refresh-overlap 300-feed result set contains missing or unexpected ids');
    expect(refresh.progressCompletedMonotonic === true && Number.isInteger(refresh.progressEventCount) && refresh.progressEventCount >= 2, 'refresh-overlap refresh progress lifecycle is invalid');
    expect(refresh.lifecycleStart?.phase === 'start' && refresh.lifecycleStart?.scopes?.includes('all')
      && refresh.lifecycleStart?.sources?.includes(expectedSource), 'refresh-overlap lifecycle start event is invalid');
    expect(refresh.start?.active === true && refresh.start?.total === 300
      && refresh.start?.scopes?.includes('all') && refresh.start?.sources?.includes(expectedSource), 'refresh-overlap active start event is invalid');
    expect(refresh.done?.phase === 'done' && refresh.done?.lastCompletedSource === expectedSource
      && refresh.done?.lastResult?.total === 300 && refresh.done?.lastResult?.completed === 300
      && refresh.done?.lastResult?.ok === refresh.ok && refresh.done?.lastResult?.failed === refresh.failed, 'refresh-overlap done event is inconsistent with the 300-feed result set');
    const failureCodeTotal = Object.values(refresh.failureCodes || {}).reduce((total, value) => total + (Number(value) || 0), 0);
    expect(failureCodeTotal === refresh.failed, 'refresh-overlap failure-code totals do not match failed results');
    expect(refresh.resultCount === rawRefreshResults.length && refresh.ok === rawOk && refresh.failed === rawFailed
      && refresh.successfulFeeds === rawOk && sameNumber(refresh.successRate, rawOk / rawRefreshResults.length), 'refresh-overlap refresh summary does not match raw results');
    expect(JSON.stringify(refresh.failureCodes || {}) === JSON.stringify(rawFailureCodes), 'refresh-overlap failure-code summary does not match raw results');
  }

  const storage = metrics.entryStorage;
  expect(storage?.workerEnabled === true && storage?.adapterAttached === true && storage?.mainDatabaseClosed === true
    && Number.isInteger(storage?.threadId) && storage.threadId > 0, 'refresh-overlap entry storage worker state is invalid');
  atLeast(storage?.upsertEntryCount, 300, 'refresh-overlap entry storage upsert count fell below 300');
  expect(Number.isInteger(storage?.callCount) && storage.callCount > 0
    && storage.completedCallCount === storage.callCount
    && storage.completedCallCount === storage.successfulCallCount + (storage.canceledCallCount || 0) + storage.failedCallCount
    && storage.failedCallCount === 0
    && (storage.canceledCallCount || 0) === (storage.canceledCalls?.queryEntries || 0)
    && storage.calls?.applyEntryCommands > 0 && storage.calls?.flush > 0 && storage.calls?.queryEntries > 0, 'refresh-overlap entry storage call totals are inconsistent');

  const feedNetwork = metrics.feedNetwork;
  expect(feedNetwork && typeof feedNetwork === 'object', 'refresh-overlap feed network worker metrics are missing');
  if (feedNetwork) {
    expect(Number.isInteger(feedNetwork.callCount) && feedNetwork.callCount >= 300, 'refresh-overlap feed network worker handled fewer than 300 requests');
    expect(feedNetwork.completedCount + feedNetwork.failedCount === feedNetwork.callCount, 'refresh-overlap feed network worker accounting did not settle');
    expect(Number.isInteger(feedNetwork.workerResponseCount) && feedNetwork.workerResponseCount >= 300, 'refresh-overlap successful feed responses were not produced by the network worker');
    expect(Array.isArray(feedNetwork.workerThreadIds) && feedNetwork.workerThreadIds.length === 1
      && Number.isInteger(feedNetwork.workerThreadIds[0]) && feedNetwork.workerThreadIds[0] > 0, 'refresh-overlap did not use one persistent non-Main network worker');
    expect(Number.isInteger(feedNetwork.proxyRequestCount) && feedNetwork.proxyRequestCount >= 0, 'refresh-overlap proxy request count is invalid');
  }

  const feedParser = metrics.feedParser;
  expect(feedParser && typeof feedParser === 'object', 'refresh-overlap feed parser worker metrics are missing');
  if (feedParser) {
    expect(feedParser.startCount === 301 && feedParser.doneCount === 301, 'refresh-overlap feed parser worker did not complete 300 refresh results plus the large Folo fixture');
    expect(feedParser.metadataRecordStartCount === 301 && feedParser.metadataRecordEndCount === 301
      && feedParser.entryRecordStartCount === 301 && feedParser.entryRecordEndCount === 301
      && feedParser.recordStartCount === 602 && feedParser.recordEndCount === 602, 'refresh-overlap feed parser record accounting is incomplete');
    expect(Number.isInteger(feedParser.chunkCount) && feedParser.chunkCount >= 602
      && Number.isInteger(feedParser.totalChunkBytes) && feedParser.totalChunkBytes > 0
      && Number.isInteger(feedParser.maxChunkBytes) && feedParser.maxChunkBytes > 0
      && feedParser.maxChunkBytes <= 64 * 1024 && feedParser.invalidChunkCount === 0, 'refresh-overlap feed parser chunks are not bounded to 64 KiB');
    expect(feedParser.legacyResultCount === 0 && feedParser.legacyMetadataCount === 0
      && feedParser.legacyEntryCount === 0, 'refresh-overlap feed parser used an unbounded legacy result frame');
    const decodedRecords = Array.isArray(feedParser.decodedRecords) ? feedParser.decodedRecords : null;
    const validDecodedRecords = decodedRecords && decodedRecords.length > 0 && decodedRecords.every((record) => (
      Number.isInteger(record.taskId) && record.taskId > 0
      && ['metadata', 'entry'].includes(record.kind)
      && Number.isInteger(record.index) && record.index >= 0
      && Number.isInteger(record.byteLength) && record.byteLength > 0 && record.byteLength <= 2 * MIB
      && Number.isFinite(record.decodeMs) && record.decodeMs >= 0
      && Number.isFinite(record.parseMs) && record.parseMs >= 0
      && Number.isFinite(record.totalMs) && record.totalMs >= 0
      && record.totalMs + 0.001 >= record.decodeMs + record.parseMs
    ));
    expect(!!validDecodedRecords, 'refresh-overlap feed parser raw decode/JSON.parse timing evidence is missing or invalid');
    if (decodedRecords) {
      const rawKeys = new Set(decodedRecords.map((record) => `${record.taskId}:${record.kind}:${record.index}`));
      const metadataRecords = decodedRecords.filter((record) => record.kind === 'metadata');
      const entryRecords = decodedRecords.filter((record) => record.kind === 'entry');
      const rawMax = (field) => decodedRecords.length
        ? Math.max(...decodedRecords.map((record) => Number(record[field])))
        : NaN;
      expect(rawKeys.size === decodedRecords.length, 'refresh-overlap feed parser raw timing evidence contains duplicate records');
      expect(feedParser.decodedRecordCount === decodedRecords.length
        && decodedRecords.length === feedParser.recordEndCount
        && metadataRecords.length === feedParser.metadataRecordEndCount
        && entryRecords.length === feedParser.entryRecordEndCount, 'refresh-overlap feed parser raw timing record counts do not match protocol accounting');
      expect(sameNumber(feedParser.maxRecordBytes, rawMax('byteLength'))
        && sameNumber(feedParser.maxDecodeMs, rawMax('decodeMs'))
        && sameNumber(feedParser.maxParseMs, rawMax('parseMs'))
        && sameNumber(feedParser.maxDecodeParseMs, rawMax('totalMs')), 'refresh-overlap feed parser timing aggregates do not match raw evidence');
      expect(feedParser.maxDecodeParseMs <= 25, 'refresh-overlap feed parser record decode/JSON.parse exceeded 25ms');
      expect(feedParser.maxRecordBytes <= 2 * MIB, 'refresh-overlap feed parser record exceeded 2 MiB');
    }
    const largeFoloFixture = feedParser.largeFoloFixture;
    expect(largeFoloFixture?.required === true && largeFoloFixture.started === true
      && largeFoloFixture.completed === true && !largeFoloFixture.error
      && largeFoloFixture.rawInputBytes >= 256 * 1024
      && largeFoloFixture.bodyBlocks === 320
      && largeFoloFixture.entryTextChars >= 320 * 192
      && largeFoloFixture.finalMarkerPresent === true, 'refresh-overlap large Folo parser fixture did not complete intact');
    expect(Number.isInteger(feedParser.poolSlotCount) && feedParser.poolSlotCount >= 1
      && feedParser.poolSlotCount <= 2, 'refresh-overlap feed parser pool slot count is invalid');
    expect(Number.isInteger(feedParser.maxActiveTaskCount) && feedParser.maxActiveTaskCount >= 1
      && feedParser.maxActiveTaskCount <= feedParser.poolSlotCount, 'refresh-overlap feed parser active-task count exceeded its bounded pool');
    expect(Array.isArray(feedParser.workerThreadIds) && feedParser.workerThreadIds.length >= 1
      && feedParser.workerThreadIds.every((id) => Number.isInteger(id) && id > 0), 'refresh-overlap feed parser did not use a non-Main worker');
  }

  expect(report?.passed === true, 'refresh-overlap synthetic report did not pass');
  expect(report?.evidenceClass === 'synthetic', 'refresh-overlap evidence class must be synthetic');
  expect(report?.productThresholdsSatisfied === true && report?.runValid === true, 'refresh-overlap run is not valid');
  expect(report?.interactionPerformance?.passed === true
    && Array.isArray(report?.interactionPerformance?.failures)
    && report.interactionPerformance.failures.length === 0, 'refresh-overlap interaction performance did not pass');
  expect(report?.environmentQualification?.qualified === true, 'refresh-overlap environment qualification did not pass');
  const networkHealth = report?.networkHealth;
  expect(networkHealth?.passed === true
    && networkHealth?.synthetic?.requestedCount === 300
    && networkHealth?.synthetic?.resultCount === 300
    && networkHealth.synthetic.successfulCount + networkHealth.synthetic.failedCount === 300
    && Array.isArray(networkHealth.synthetic.failedFeeds)
    && networkHealth.synthetic.failedFeeds.length === networkHealth.synthetic.failedCount, 'refresh-overlap synthetic network health is inconsistent');
  if (rawRefreshResults && networkHealth?.synthetic) {
    const rawOk = rawRefreshResults.filter((result) => result?.ok === true).length;
    const failedIds = rawRefreshResults.filter((result) => result?.ok !== true)
      .map((result) => String(result.sourceFeedId || result.feedId)).sort();
    expect(networkHealth.synthetic.successfulCount === rawOk
      && networkHealth.synthetic.failedCount === rawRefreshResults.length - rawOk
      && sameNumber(networkHealth.synthetic.successRate, rawOk / rawRefreshResults.length), 'refresh-overlap network health does not match raw results');
    expect(networkHealth.synthetic.failedFeeds.map((failure) => failure.feedId).sort().join('\n') === failedIds.join('\n'), 'refresh-overlap failed-feed diagnostics do not match raw results');
  }
}

function validateRunReport(run, report) {
  const errors = [];
  const expect = (condition, message) => {
    if (!condition) errors.push(message);
  };
  const atLeast = (value, minimum, message) => expect(Number.isFinite(value) && value >= minimum, message);
  const atMost = (value, maximum, message) => expect(Number.isFinite(value) && value <= maximum, message);
  const configuration = report?.configuration || {};
  if (run.name === 'refresh-write') {
    const requiredFeedCounts = [100, 300];
    const requiredModes = ['paced', 'burst'];
    const scenarios = Array.isArray(report?.scenarios) ? report.scenarios : [];
    const scenariosByKey = new Map(scenarios.map((scenario) => [`${scenario?.feedCount}:${scenario?.mode}`, scenario]));
    expect(report?.passed === true, 'refresh-write report did not pass');
    expect(Array.isArray(configuration.feedCounts)
      && configuration.feedCounts.length === requiredFeedCounts.length
      && requiredFeedCounts.every((value) => configuration.feedCounts.includes(value)), 'refresh-write feed matrix must be exactly 100,300');
    expect(Array.isArray(configuration.modes)
      && configuration.modes.length === requiredModes.length
      && requiredModes.every((value) => configuration.modes.includes(value)), 'refresh-write mode matrix must be exactly paced,burst');
    expect(scenarios.length === requiredFeedCounts.length * requiredModes.length
      && requiredFeedCounts.every((feedCount) => requiredModes.every((mode) => scenariosByKey.has(`${feedCount}:${mode}`))), 'refresh-write report is missing or duplicating a required scenario');
    expect(configuration.entriesPerFeed === 25, 'refresh-write entries per feed must be 25');
    expect(configuration.maxFeedUpsertMs === 50, 'refresh-write upsert threshold must be 50ms');
    expect(configuration.maxEventLoopDelayMs === 50, 'refresh-write event-loop threshold must be 50ms');
    expect(configuration.burstBatchSize === 24, 'refresh-write burst batch size must be 24');
    expect(configuration.warmup?.feedCount === 4 && configuration.warmup?.entriesPerFeed === 25
      && configuration.warmup?.perScenario === true && configuration.warmup?.includedInMetrics === false, 'refresh-write warmup configuration is invalid');
    for (const feedCount of requiredFeedCounts) {
      for (const mode of requiredModes) {
        const label = `refresh-write ${feedCount} feeds (${mode})`;
        const scenario = scenariosByKey.get(`${feedCount}:${mode}`);
        expect(scenario?.passed === true, `${label} did not pass`);
        expect(Array.isArray(scenario?.failures) && scenario.failures.length === 0, `${label} contains failures`);
        expect(scenario?.entriesPerFeed === configuration.entriesPerFeed, `${label} entries per feed do not match configuration`);
        const metrics = scenario?.metrics;
        const verification = scenario?.verification;
        expect(metrics && typeof metrics === 'object', `${label} metrics are missing`);
        expect(verification && typeof verification === 'object', `${label} verification is missing`);
        if (!metrics || !verification) continue;
        validateDistribution(expect, metrics.perFeedUpsertMs, `${label} per-feed upsert`, { minimumSamples: feedCount, requireP99: true });
        expect(metrics.perFeedUpsertMs?.samples === feedCount, `${label} per-feed upsert sample count must equal feed count`);
        atMost(metrics.perFeedUpsertMs?.maxMs, configuration.maxFeedUpsertMs, `${label} per-feed upsert max exceeded 50ms`);
        expect(metrics.eventLoop && typeof metrics.eventLoop === 'object', `${label} event-loop metrics are missing`);
        atLeast(metrics.eventLoop?.timerSamples, 1, `${label} event-loop timer samples are missing`);
        atMost(metrics.eventLoop?.maxMs, configuration.maxEventLoopDelayMs, `${label} event-loop max exceeded 50ms`);
        expect(sameNumber(metrics.eventLoop?.maxMs, Math.max(metrics.eventLoop?.timerDriftMaxMs, metrics.eventLoop?.monitorMaxMs)), `${label} event-loop max does not match retained measurements`);

        const expectedEntries = feedCount * configuration.entriesPerFeed;
        const expectedCalls = feedCount + 3;
        const expectedValues = {
          expectedEntries, memoryEntries: expectedEntries, memoryFeeds: feedCount, queriedEntries: expectedEntries,
          queriedItems: 1, queriedFirstId: 'refresh-write-0-0', queriedFirstBodyBlocks: 0, jsonFeeds: feedCount,
          jsonEntries: 0, jsonSaves: 1, workerEnabled: true, adapterAttached: true, mainDatabaseClosed: true,
          workerStartCount: 0, callCount: expectedCalls, completedCallCount: expectedCalls, successfulCallCount: expectedCalls,
          failedCallCount: 0, attemptCount: expectedCalls, upsertCallCount: feedCount, upsertEntryCount: expectedEntries,
          applyEntryCommandCalls: feedCount, flushCalls: 1, queryCalls: 2
        };
        for (const [field, expected] of Object.entries(expectedValues)) {
          expect(verification[field] === expected, `${label} verification.${field} must equal ${expected}`);
        }
        expect(Number.isInteger(verification.threadId) && verification.threadId > 0, `${label} worker thread id is invalid`);
        expect(Number.isInteger(verification.interleavedQueriedEntries)
          && verification.interleavedQueriedEntries >= 0
          && verification.interleavedQueriedEntries <= expectedEntries
          && verification.interleavedQueriedEntries % configuration.entriesPerFeed === 0, `${label} interleaved query did not observe a committed feed boundary`);
        expect(verification.interleavedQueryItems === (verification.interleavedQueriedEntries > 0 ? 1 : 0), `${label} interleaved query item count is inconsistent`);
        expect(verification.calls?.applyEntryCommands === feedCount
          && verification.calls?.flush === 1
          && verification.calls?.queryEntries === 2, `${label} worker call breakdown is inconsistent`);
      }
    }
  } else if (run.name.startsWith('refresh-soak-')) {
    const warmupIterations = Array.isArray(report?.warmup?.iterations) ? report.warmup.iterations : [];
    const measuredIterations = Array.isArray(report?.iterations) ? report.iterations : [];
    const memory = report?.memory || {};
    const warmupRss = memoryValues(warmupIterations, 'rssBytes');
    const measuredRss = memoryValues(measuredIterations, 'rssBytes');
    expect(report?.passed === true, 'refresh-soak report did not pass');
    expect(report?.warmup?.passed === true, 'refresh-soak warmup did not pass');
    expect(configuration.adaptiveWarmup === true, 'refresh-soak adaptive warmup must be enabled');
    expect(configuration.minWarmupIterations === 5, 'refresh-soak minimum warmup iterations must be 5');
    expect(configuration.maxWarmupIterations === 50, 'refresh-soak maximum warmup iterations must be 50');
    expect(configuration.measuredIterations === 5, 'refresh-soak measured iterations must be 5');
    expect(configuration.maxTotalIterations === 55, 'refresh-soak total iteration limit must be 55');
    expect(configuration.plateauWindow === 4, 'refresh-soak plateau window must be 4');
    atMost(configuration.plateauMaxPositiveJumpMiB, 1, 'refresh-soak plateau positive-jump threshold exceeded 1MiB');
    atMost(configuration.plateauMaxEndpointGrowthMiB, 1, 'refresh-soak plateau endpoint threshold exceeded 1MiB');
    atMost(configuration.plateauMaxTheilSenSlopeMiBPerIteration, 0.25, 'refresh-soak plateau slope threshold exceeded 0.25MiB per iteration');
    atMost(configuration.candidateRssMaxPositiveJumpMiB, 1, 'refresh-soak candidate RSS jump threshold exceeded 1MiB');
    expect(warmupIterations.length >= 5 && warmupIterations.length <= 50
      && warmupIterations.every((iteration) => iteration?.passed === true), 'refresh-soak warmup must contain 5 to 50 passing iterations');
    expect(report?.warmup?.plateau?.stable === true
      && report.warmup.plateau.detectedAtIteration === warmupIterations.length, 'refresh-soak report is missing a valid terminal RSS plateau');
    expect(report?.warmup?.plateau?.sampleCount === 4, 'refresh-soak RSS plateau must contain four samples');
    atMost(Number(report?.warmup?.plateau?.maxPositiveJumpBytes) / MIB, 1, 'refresh-soak observed plateau positive jump exceeded 1MiB');
    atMost(Number(report?.warmup?.plateau?.endpointGrowthBytes) / MIB, 1, 'refresh-soak observed plateau endpoint growth exceeded 1MiB');
    atMost(Number(report?.warmup?.plateau?.theilSenSlopeBytesPerIteration) / MIB, 0.25, 'refresh-soak observed plateau slope exceeded 0.25MiB per iteration');
    expect(measuredIterations.length === 5
      && measuredIterations.every((iteration) => iteration?.passed === true), 'refresh-soak report must contain exactly five passing measured iterations');
    expect(measuredIterations.every((iteration, index) => (
      iteration.measuredIteration === index + 1
      && iteration.iteration === warmupIterations.length + index + 1
    )), 'refresh-soak measured iterations must be consecutive and start after the final warmup');
    expect(warmupIterations.length + measuredIterations.length <= 55, 'refresh-soak report exceeded 55 total iterations');
    expect(Array.isArray(memory.warmupSamples) && memory.warmupSamples.length === warmupIterations.length, 'refresh-soak warmup memory samples do not match warmup iterations');
    expect(Array.isArray(memory.samples) && memory.samples.length === measuredIterations.length, 'refresh-soak measured memory samples do not match measured iterations');
    atLeast(configuration.feedCount, 300, 'refresh-soak feed count fell below 300');
    atLeast(configuration.entriesPerFeed, 4, 'refresh-soak entries per feed fell below 4');
    atLeast(configuration.concurrency, 24, 'refresh-soak concurrency fell below 24');
    atMost(configuration.maxHeapGrowthMiB, 32, 'refresh-soak heap threshold exceeded 32MiB');
    atMost(configuration.maxRssPeakGrowthMiB, 96, 'refresh-soak RSS peak threshold exceeded 96MiB');
    atMost(configuration.measuredRssMaxEndpointGrowthMiB, 4, 'refresh-soak measured RSS endpoint threshold exceeded 4MiB');
    atMost(configuration.measuredRssMaxTheilSenSlopeMiBPerIteration, 0.5, 'refresh-soak measured RSS slope threshold exceeded 0.5MiB per iteration');
    atMost(configuration.measuredRssMaxPeakGrowthMiB, 6, 'refresh-soak measured RSS peak-growth threshold exceeded 6MiB');
    atMost(configuration.measuredRssMaxPositiveJumpMiB, 4, 'refresh-soak measured RSS positive-jump threshold exceeded 4MiB');
    atMost(memory.rssPeakGrowthMiB, 96, 'refresh-soak RSS peak growth exceeded 96MiB');
    atMost(memory.rssMeasuredEndpointGrowthMiB, 4, 'refresh-soak measured RSS endpoint growth exceeded 4MiB');
    atMost(memory.rssMeasuredTheilSenSlopeMiBPerIteration, 0.5, 'refresh-soak measured RSS slope exceeded 0.5MiB per iteration');
    atMost(memory.rssMeasuredPeakGrowthMiB, 6, 'refresh-soak measured RSS peak growth exceeded 6MiB');
    atMost(memory.rssMeasuredMaxPositiveJumpMiB, 4, 'refresh-soak measured RSS positive jump exceeded 4MiB');
    atMost(configuration.monotonicNoiseMiB, 1, 'refresh-soak monotonic noise threshold exceeded 1MiB');

    expect(warmupRss !== null, 'refresh-soak warmup iterations contain invalid RSS samples');
    expect(measuredRss !== null, 'refresh-soak measured iterations contain invalid RSS samples');
    if (warmupRss && warmupRss.length >= 4) {
      const plateauValues = warmupRss.slice(-4);
      const plateauPositiveJumps = plateauValues.slice(1).map((value, index) => Math.max(0, value - plateauValues[index]));
      atMost(Math.max(...plateauPositiveJumps) / MIB, 1, 'refresh-soak recomputed plateau positive jump exceeded 1MiB');
      atMost((plateauValues.at(-1) - plateauValues[0]) / MIB, 1, 'refresh-soak recomputed plateau endpoint growth exceeded 1MiB');
      atMost(theilSenSlope(plateauValues) / MIB, 0.25, 'refresh-soak recomputed plateau slope exceeded 0.25MiB per iteration');
    }
    if (measuredRss && measuredRss.length === 5) {
      const positiveJumps = measuredRss.slice(1).map((value, index) => Math.max(0, value - measuredRss[index]));
      atMost((measuredRss.at(-1) - measuredRss[0]) / MIB, 4, 'refresh-soak recomputed measured RSS endpoint exceeded 4MiB');
      atMost(theilSenSlope(measuredRss) / MIB, 0.5, 'refresh-soak recomputed measured RSS slope exceeded 0.5MiB per iteration');
      atMost((Math.max(...measuredRss) - measuredRss[0]) / MIB, 6, 'refresh-soak recomputed measured RSS peak growth exceeded 6MiB');
      atMost(Math.max(...positiveJumps) / MIB, 4, 'refresh-soak recomputed measured RSS positive jump exceeded 4MiB');
    }
    if (warmupRss && measuredRss && warmupRss.length) {
      const allRss = [...warmupRss, ...measuredRss];
      atMost((Math.max(...allRss) - warmupRss[0]) / MIB, 96, 'refresh-soak recomputed RSS peak growth exceeded 96MiB');
    }
  } else {
    validateOverlapReport(run, report, expect, atLeast, atMost);
  }
  expect(Array.isArray(report?.failures) && report.failures.length === 0, `${run.name} report contains failures`);
  return errors;
}

function readAndValidateReport(run) {
  if (!fs.existsSync(run.reportPath)) return { errors: ['child did not write its report'] };
  try {
    const report = JSON.parse(fs.readFileSync(run.reportPath, 'utf8'));
    return { report, errors: validateRunReport(run, report) };
  } catch (error) {
    return { errors: [`report is not valid JSON: ${error.message}`] };
  }
}

function runRefreshGate({
  reportDirectory,
  baseEnv = process.env,
  spawnSyncImpl = spawnSync,
  output = process.stdout,
  onFailure = () => {}
} = {}) {
  const resolvedDirectory = assertTemporaryReportDirectory(reportDirectory);
  fs.mkdirSync(resolvedDirectory, { recursive: true });
  const { runs, removed } = buildGateRuns(resolvedDirectory, baseEnv);
  const summaryPath = path.join(resolvedDirectory, 'refresh-gate-summary.json');
  fs.rmSync(summaryPath, { force: true });
  output.write('[refresh-gate] deterministic product performance gate; synthetic overlap is not release evidence.\n');
  if (removed.length) output.write(`[refresh-gate] ignored child-gate overrides: ${removed.join(', ')}\n`);
  output.write(`[refresh-gate] report directory: ${resolvedDirectory}\n`);

  const results = [];
  for (const run of runs) {
    fs.rmSync(run.reportPath, { force: true });
    output.write(`[refresh-gate] START ${run.name} -> ${run.reportPath}\n`);
    let child;
    try {
      child = spawnSyncImpl(process.execPath, run.args, {
        cwd: REPO_ROOT,
        env: run.env,
        stdio: 'inherit',
        timeout: run.timeoutMs,
        killSignal: 'SIGTERM'
      });
    } catch (error) {
      child = { status: null, signal: null, error };
    }
    const reportResult = readAndValidateReport(run);
    const exitCode = Number.isInteger(child.status) ? child.status : null;
    const timedOut = child.error?.code === 'ETIMEDOUT';
    const executionError = timedOut
      ? `timed out after ${run.timeoutMs}ms`
      : (child.error?.message || (child.signal ? `terminated by ${child.signal}` : ''));
    const passed = exitCode === 0 && !executionError && reportResult.errors.length === 0;
    const result = {
      name: run.name,
      reportPath: run.reportPath,
      exitCode,
      signal: child.signal || null,
      timeoutMs: run.timeoutMs,
      timedOut,
      executionError,
      validationErrors: reportResult.errors,
      passed
    };
    results.push(result);
    if (!passed) onFailure(result);
    output.write(`[refresh-gate] ${passed ? 'PASS' : 'FAIL'} ${run.name}${exitCode === null ? '' : ` (exit ${exitCode})`}\n`);
    if (executionError) output.write(`[refresh-gate]   ${executionError}\n`);
    for (const error of reportResult.errors) output.write(`[refresh-gate]   ${error}\n`);
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    gate: 'deterministic-product-performance',
    releaseEvidenceEligible: false,
    reportDirectory: resolvedDirectory,
    summaryPath,
    ignoredEnvironmentOverrides: removed,
    reports: runs.map((run) => run.reportPath),
    results,
    passed: results.every((result) => result.passed)
  };
  fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  output.write('[refresh-gate] reports:\n');
  for (const reportPath of summary.reports) output.write(`  ${reportPath}\n`);
  output.write(`  ${summaryPath}\n`);
  output.write(`[refresh-gate] ${summary.passed ? 'PASSED' : 'FAILED'} (${results.filter((result) => result.passed).length}/${results.length} child gates passed)\n`);
  return summary;
}

function main() {
  const reportDirectory = resolveReportDirectory({ argv: process.argv.slice(2) });
  const summary = runRefreshGate({
    reportDirectory,
    onFailure: () => {
      process.exitCode = 1;
    }
  });
  if (!summary.passed) process.exitCode = 1;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[refresh-gate] ${error.stack || error}`);
    process.exitCode = 1;
  }
}

module.exports = {
  assertTemporaryReportDirectory,
  buildGateRuns,
  mainEventLoopMeasurementSequenceErrors,
  parseReportDirectoryArgument,
  resolveReportDirectory,
  runRefreshGate,
  sanitizeChildEnvironment,
  validateRunReport
};
