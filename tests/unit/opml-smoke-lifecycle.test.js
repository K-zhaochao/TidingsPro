const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  cleanupSmokeResources,
  createSmokeAudit,
  finalSmokeError,
  fixtureCoverageFailure,
  hasCleanupTimeout,
  localFixtureFeeds,
  renderSmokeMarkdown,
  smokeConfig
} = require('../smoke/opml-smoke');

const smokePath = path.resolve(__dirname, '..', 'smoke', 'opml-smoke.js');
const smokeSource = fs.readFileSync(smokePath, 'utf8');
const controlledOpmlPath = path.resolve(__dirname, '..', 'fixtures', 'opml-smoke.xml');

test('OPML smoke awaits initialization and owns a complete bounded shutdown path', () => {
  assert.match(smokeSource, /const \{ closeFeedParserPool \} = require\('\.\.\/\.\.\/src\/main\/feed-parser-pool'\)/);
  assert.match(smokeSource, /await service\.init\(\)/);
  assert.match(smokeSource, /finally \{/);
  assert.match(smokeSource, /service\?\.beginShutdown\?\.\(\)/);
  assert.match(smokeSource, /service\?\.waitForStorageProducers\?\.\(\)/);
  assert.match(smokeSource, /service\?\.store\?\.flushEntryPersistence\?\.\(\)/);
  assert.match(smokeSource, /service\?\.entryQueryWorker\?\.close\?\.\(\)/);
  assert.match(smokeSource, /service\?\.store\?\.entryStateDb\?\.close\?\.\(\)/);
  assert.match(smokeSource, /service\?\.articleExtractor\?\.close\?\.\(\)/);
  assert.match(smokeSource, /if \(hasCleanupTimeout\(error\)\)/);
  assert.doesNotMatch(smokeSource, /process\.exit\(0\)/);
});

test('OPML smoke removes only a data directory that it created', () => {
  assert.match(smokeSource, /ownsDataDir/);
  assert.match(smokeSource, /if \(ownsDataDir\)/);
  assert.doesNotMatch(smokeSource, /rmSync\(process\.env\.TIDINGS_DATA_DIR/);
});

test('smokeConfig marks an explicit data directory as caller-owned', () => {
  const config = smokeConfig({
    TIDINGS_DATA_DIR: '/tmp/tidings-explicit-data',
    TIDINGS_OPML: '/tmp/tidings-controlled.opml',
    TIDINGS_QA_REPORT: '/tmp/tidings-controlled-report.md'
  });

  assert.deepEqual(config, {
    dataDir: '/tmp/tidings-explicit-data',
    ownsDataDir: false,
    opmlPath: '/tmp/tidings-controlled.opml',
    reportPath: '/tmp/tidings-controlled-report.md'
  });
});

test('smokeConfig writes the default report to the OS temp directory instead of repository docs', () => {
  const config = smokeConfig({});

  try {
    assert.equal(path.dirname(config.reportPath), os.tmpdir());
    assert.match(path.basename(config.reportPath), /^tidings-qa-report-\d+\.md$/);
    assert.notEqual(config.reportPath, path.resolve('docs/QA_REPORT.md'));
  } finally {
    if (config.ownsDataDir) fs.rmSync(config.dataDir, { recursive: true, force: true });
  }
});

test('cleanup is bounded, attempts every later phase, and removes its own data directory', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-smoke-cleanup-test-'));
  const calls = [];
  const pending = new Promise(() => {});
  const service = {
    beginShutdown() { calls.push('begin'); },
    store: {
      flushCacheEnforcement() { calls.push('cache'); },
      async flushEntryPersistence() { calls.push('persistence'); }
    },
    waitForStorageProducers() {
      calls.push('producers');
      return pending;
    },
    entryQueryWorker: {
      async close() { calls.push('entry-worker'); }
    },
    articleExtractor: {
      async close() { calls.push('article-extractor'); }
    }
  };
  service.store.entryStateDb = { close() { calls.push('entry-state-db'); } };
  const fixture = {
    server: {
      closeAllConnections() { calls.push('fixture-connections'); },
      close(callback) {
        calls.push('fixture');
        callback();
      }
    }
  };

  const errors = await cleanupSmokeResources({
    fixture,
    service,
    dataDir,
    ownsDataDir: true,
    closeParserPool: async () => { calls.push('parser'); },
    drainTimeoutMs: 5,
    stepTimeoutMs: 50,
    fixtureTimeoutMs: 50
  });

  assert.deepEqual(calls, [
    'begin',
    'cache',
    'parser',
    'producers',
    'cache',
    'persistence',
    'entry-worker',
    'entry-state-db',
    'article-extractor',
    'fixture-connections',
    'fixture'
  ]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'TIDINGS_SMOKE_CLEANUP_TIMEOUT');
  assert.equal(errors[0].cleanupPhase, 'shutdown:producers');
  assert.equal(fs.existsSync(dataDir), false);
});

test('cleanup never removes a caller-owned data directory', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-smoke-explicit-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const errors = await cleanupSmokeResources({
    fixture: null,
    service: null,
    dataDir,
    ownsDataDir: false,
    closeParserPool: async () => {},
    drainTimeoutMs: 50,
    stepTimeoutMs: 50,
    fixtureTimeoutMs: 50
  });

  assert.deepEqual(errors, []);
  assert.equal(fs.existsSync(dataDir), true);
});

test('cleanup failures remain attached without replacing the smoke error', () => {
  const primaryError = new Error('original smoke failure');
  const cleanupFailure = new Error('cleanup failure');

  assert.equal(finalSmokeError(primaryError, [cleanupFailure]), primaryError);
  assert.deepEqual(primaryError.cleanupErrors, [cleanupFailure]);
  assert.equal(hasCleanupTimeout(primaryError), false);

  cleanupFailure.code = 'TIDINGS_SMOKE_CLEANUP_TIMEOUT';
  assert.equal(hasCleanupTimeout(primaryError), true);
});

function auditFixture(overrides = {}) {
  const fixtureBaseUrl = 'http://127.0.0.1:43210';
  const fixtures = localFixtureFeeds(fixtureBaseUrl);
  const report = {
    totalFeeds: 6,
    imported: {
      imported: 2,
      invalid: 0,
      duplicates: 0,
      results: [
        { feedId: 'real-good', input: 'https://example.com/good.xml', xmlUrl: 'https://example.com/good.xml' },
        { feedId: 'real-bad', input: 'https://example.com/bad.xml', xmlUrl: 'https://example.com/bad.xml' }
      ]
    },
    results: [
      { ok: true, sourceFeedId: 'real-good', feedId: 'real-good', title: 'Real good', xmlUrl: 'https://example.com/good.xml', count: 2 },
      { ok: false, sourceFeedId: 'real-bad', feedId: 'real-bad', title: 'Real bad', xmlUrl: 'https://example.com/bad.xml', error: 'HTTP 503' },
      ...fixtures.map((fixture, index) => ({
        ok: true,
        sourceFeedId: `fixture-${index + 1}`,
        feedId: `fixture-${index + 1}`,
        title: fixture.title,
        xmlUrl: fixture.xmlUrl,
        count: 1
      })),
      { ok: true, sourceFeedId: 'existing', feedId: 'existing', title: 'Existing source', xmlUrl: 'https://example.net/existing.xml', count: 1 }
    ]
  };
  const entries = [
    { feedId: 'fixture-1', type: 'articles' },
    { feedId: 'fixture-2', type: 'pictures', imageUrl: `${fixtureBaseUrl}/image.svg` },
    { feedId: 'fixture-3', type: 'videos', imageUrl: `${fixtureBaseUrl}/image.svg`, embedUrl: 'https://video.example/embed' },
    { feedId: 'real-good', type: 'videos', imageUrl: 'https://example.com/real.jpg', videoUrl: 'https://example.com/real.mp4' }
  ];
  return {
    fixtureBaseUrl,
    fixtures,
    report: { ...report, ...overrides.report },
    entries: overrides.entries || entries
  };
}

test('audit reports real OPML, local fixtures, and pre-existing sources separately', () => {
  const input = auditFixture();
  const audit = createSmokeAudit(input.report, {
    entries: input.entries,
    fixtures: input.fixtures,
    maxEntriesPerFeed: 6
  });

  assert.deepEqual(audit.refreshScope, {
    mode: 'all-eligible-feeds',
    sourceLimit: null,
    maxEntriesPerFeed: 6,
    storedFeeds: 6,
    actualRefreshes: 6,
    opmlRefreshes: 2,
    fixtureRefreshes: 3,
    otherRefreshes: 1
  });
  assert.deepEqual(audit.opml, {
    inputRecords: 2,
    imported: 2,
    invalid: 0,
    duplicates: 0,
    actualRefreshes: 2,
    succeeded: 1,
    failed: 1,
    successRatePercent: 50
  });
  assert.deepEqual(audit.fixtures, {
    expected: 3,
    actualRefreshes: 3,
    succeeded: 3,
    failed: 0,
    successRatePercent: 100
  });
  assert.deepEqual(audit.other, {
    actualRefreshes: 1,
    succeeded: 1,
    failed: 0,
    successRatePercent: 100
  });

  const markdown = renderSmokeMarkdown(audit, {
    generatedAt: '2026-08-25T00:00:00.000Z',
    opmlPath: '/tmp/real.opml',
    fixtureBaseUrl: input.fixtureBaseUrl
  });
  assert.match(markdown, /真实 OPML 源成功率：50%/);
  assert.match(markdown, /每个订阅源最多解析条目：6（不是订阅源数量上限）/);
  assert.match(markdown, /## 真实 OPML 源连通性/);
  assert.match(markdown, /## Local fixture 功能验证/);
  assert.match(markdown, /## 其他已存在源/);
});

test('external feed failures remain report data when all local fixtures pass', () => {
  const input = auditFixture({
    report: {
      ...auditFixture().report,
      results: auditFixture().report.results.map((result) => (
        result.sourceFeedId.startsWith('real-')
          ? { ...result, ok: false, count: undefined, error: 'external source unavailable' }
          : result
      ))
    }
  });
  const audit = createSmokeAudit(input.report, { entries: input.entries, fixtures: input.fixtures, maxEntriesPerFeed: 6 });

  assert.equal(audit.opml.succeeded, 0);
  assert.equal(audit.opml.failed, 2);
  assert.equal(audit.opml.successRatePercent, 0);
  assert.equal(fixtureCoverageFailure(audit), '');
});

test('real feed media cannot mask missing local fixture evidence', () => {
  const base = auditFixture();
  const entries = base.entries.map((entry) => (
    entry.feedId === 'fixture-2' ? { ...entry, imageUrl: '' } : entry
  ));
  const audit = createSmokeAudit(base.report, { entries, fixtures: base.fixtures, maxEntriesPerFeed: 6 });

  assert.match(fixtureCoverageFailure(audit), /picture fixture image/);
  assert.equal(audit.entries.opml.imageEntries, 1);
  assert.equal(audit.entries.fixtures.imageEntries, 1);
  assert.equal(audit.fixtures.failed, 0);
});

test('controlled OPML smoke exits naturally and preserves an explicit data directory', { timeout: 15_000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-smoke-child-data-'));
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-smoke-child-report-'));
  const reportPath = path.join(reportDir, 'report.md');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(reportDir, { recursive: true, force: true });
  });

  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [smokePath], {
      cwd: path.resolve(__dirname, '..', '..'),
      env: {
        ...process.env,
        TIDINGS_OPML: controlledOpmlPath,
        TIDINGS_DATA_DIR: dataDir,
        TIDINGS_QA_REPORT: reportPath
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`controlled smoke did not exit naturally; stderr: ${stderr}`));
    }, 10_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null);
  assert.equal(fs.existsSync(dataDir), true);
  assert.equal(fs.existsSync(reportPath), true);
  assert.deepEqual(JSON.parse(result.stdout), {
    refreshScope: {
      mode: 'all-eligible-feeds',
      sourceLimit: null,
      maxEntriesPerFeed: 6,
      storedFeeds: 3,
      actualRefreshes: 3,
      opmlRefreshes: 0,
      fixtureRefreshes: 3,
      otherRefreshes: 0
    },
    opml: {
      inputRecords: 0,
      imported: 0,
      invalid: 0,
      duplicates: 0,
      actualRefreshes: 0,
      succeeded: 0,
      failed: 0,
      successRatePercent: null
    },
    fixtures: {
      expected: 3,
      actualRefreshes: 3,
      succeeded: 3,
      failed: 0,
      successRatePercent: 100
    },
    other: {
      actualRefreshes: 0,
      succeeded: 0,
      failed: 0,
      successRatePercent: null
    },
    fixtureEntries: {
      total: 3,
      articleEntries: 1,
      pictureEntries: 1,
      pictureImageEntries: 1,
      imageEntries: 2,
      videoEntries: 1,
      playableVideos: 1,
      subtitleEntries: 0
    },
    reportPath
  });
  const markdown = fs.readFileSync(reportPath, 'utf8');
  assert.match(markdown, /## 真实 OPML 源统计/);
  assert.match(markdown, /真实 OPML 源成功率：不适用（没有实际刷新结果）/);
  assert.match(markdown, /预期 \/ 实际刷新 \/ 成功 \/ 失败：3 \/ 3 \/ 3 \/ 0/);
  assert.match(markdown, /每个订阅源最多解析条目：6（不是订阅源数量上限）/);
});
