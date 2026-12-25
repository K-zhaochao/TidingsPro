const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { TidingsService } = require('../../src/main/app-service');
const { closeFeedParserPool } = require('../../src/main/feed-parser-pool');

const DEFAULT_OPML_PATH = path.resolve(__dirname, '../fixtures/opml-smoke.xml');
const CLEANUP_DRAIN_TIMEOUT_MS = 10_000;
const CLEANUP_STEP_TIMEOUT_MS = 5_000;
const FIXTURE_CLOSE_TIMEOUT_MS = 2_000;
const CLEANUP_TIMEOUT_EXIT_DELAY_MS = 250;
const MAX_ENTRIES_PER_FEED = 6;
const LOCAL_FIXTURE_CATEGORY = 'Smoke fixtures';

function startFixtureServer() {
  let port = 0;
  const server = http.createServer((req, res) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (req.url === '/article.xml') {
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>Local Article Smoke</title><link>${baseUrl}/articles</link>
          <item><title>Local OPML article</title><link>${baseUrl}/article</link><guid>local-article</guid><description>Local article body</description></item>
        </channel></rss>`);
      return;
    }
    if (req.url === '/picture.xml') {
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Local Picture Smoke</title><link>${baseUrl}/pictures</link>
          <item><title>Local OPML picture</title><link>${baseUrl}/picture-entry</link><guid>local-picture</guid>
            <description><![CDATA[<img src="${baseUrl}/image.svg">]]></description>
            <media:thumbnail url="${baseUrl}/image.svg" />
          </item>
        </channel></rss>`);
      return;
    }
    if (req.url === '/video.xml') {
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Local Video Smoke</title><link>${baseUrl}/videos</link>
          <item><title>Local OPML video</title><link>https://www.bilibili.com/video/BV1xx411c7mD</link><guid>local-video</guid>
            <description>Local video entry</description>
            <media:thumbnail url="${baseUrl}/image.svg" />
          </item>
        </channel></rss>`);
      return;
    }
    res.setHeader('content-type', 'image/svg+xml');
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"><rect width="480" height="320" fill="#ff5c00"/><text x="40" y="170" fill="white" font-size="42">Tidings</text></svg>');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      port = server.address().port;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function smokeConfig(env = process.env) {
  const configuredDataDir = env.TIDINGS_DATA_DIR || '';
  return {
    opmlPath: env.TIDINGS_OPML || DEFAULT_OPML_PATH,
    dataDir: configuredDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-smoke-')),
    ownsDataDir: !configuredDataDir,
    reportPath: env.TIDINGS_QA_REPORT || path.join(os.tmpdir(), `tidings-qa-report-${process.pid}.md`)
  };
}

function localFixtureFeeds(baseUrl) {
  return [
    { category: LOCAL_FIXTURE_CATEGORY, title: 'Local Article Smoke', xmlUrl: baseUrl + '/article.xml', type: 'articles' },
    { category: LOCAL_FIXTURE_CATEGORY, title: 'Local Picture Smoke', xmlUrl: baseUrl + '/picture.xml', type: 'pictures' },
    { category: LOCAL_FIXTURE_CATEGORY, title: 'Local Video Smoke', xmlUrl: baseUrl + '/video.xml', type: 'videos' }
  ];
}

function resultIdentifiers(result = {}) {
  return [result.sourceFeedId, result.feedId, result.feed?.id]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
}

function resultUrls(result = {}) {
  return [result.xmlUrl, result.input, result.feed?.xmlUrl]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
}

function matchesResult(result, identifiers, urls) {
  return resultIdentifiers(result).some((value) => identifiers.has(value))
    || resultUrls(result).some((value) => urls.has(value));
}

function resultStats(results) {
  const succeeded = results.filter((result) => result.ok).length;
  return {
    actualRefreshes: results.length,
    succeeded,
    failed: results.length - succeeded,
    successRatePercent: results.length ? Math.round((succeeded / results.length) * 10_000) / 100 : null
  };
}

function entryStats(entries) {
  return {
    total: entries.length,
    articleEntries: entries.filter((entry) => entry.type === 'articles' || entry.type === 'x').length,
    pictureEntries: entries.filter((entry) => entry.type === 'pictures').length,
    pictureImageEntries: entries.filter((entry) => entry.type === 'pictures' && entry.imageUrl).length,
    imageEntries: entries.filter((entry) => entry.imageUrl).length,
    videoEntries: entries.filter((entry) => entry.type === 'videos').length,
    playableVideos: entries.filter((entry) => entry.type === 'videos' && (entry.embedUrl || entry.videoUrl || entry.link)).length,
    subtitleEntries: entries.filter((entry) => entry.subtitles?.length).length
  };
}

function createSmokeAudit(report, { entries = [], fixtures = [], maxEntriesPerFeed = MAX_ENTRIES_PER_FEED } = {}) {
  const fixtureUrls = new Set(fixtures.map((fixture) => fixture.xmlUrl));
  const opmlImportResults = report.imported?.results || [];
  const opmlIdentifiers = new Set(opmlImportResults.flatMap(resultIdentifiers));
  const opmlUrls = new Set(opmlImportResults.flatMap(resultUrls));
  const groupedResults = { opml: [], fixtures: [], other: [] };

  for (const result of report.results || []) {
    if (resultUrls(result).some((url) => fixtureUrls.has(url))) groupedResults.fixtures.push(result);
    else if (matchesResult(result, opmlIdentifiers, opmlUrls)) groupedResults.opml.push(result);
    else groupedResults.other.push(result);
  }

  const feedIds = Object.fromEntries(Object.entries(groupedResults).map(([group, results]) => [
    group,
    new Set(results.flatMap(resultIdentifiers))
  ]));
  const groupedEntries = { opml: [], fixtures: [], other: [] };
  for (const entry of entries) {
    const feedId = String(entry.feedId || '');
    if (feedIds.fixtures.has(feedId)) groupedEntries.fixtures.push(entry);
    else if (feedIds.opml.has(feedId)) groupedEntries.opml.push(entry);
    else groupedEntries.other.push(entry);
  }

  const opml = {
    inputRecords: opmlImportResults.length,
    imported: Number(report.imported?.imported) || 0,
    invalid: Number(report.imported?.invalid) || 0,
    duplicates: Number(report.imported?.duplicates) || 0,
    ...resultStats(groupedResults.opml)
  };
  const fixtureStats = { expected: fixtures.length, ...resultStats(groupedResults.fixtures) };
  const other = resultStats(groupedResults.other);

  return {
    refreshScope: {
      mode: 'all-eligible-feeds',
      sourceLimit: null,
      maxEntriesPerFeed,
      storedFeeds: Number(report.totalFeeds) || 0,
      actualRefreshes: (report.results || []).length,
      opmlRefreshes: opml.actualRefreshes,
      fixtureRefreshes: fixtureStats.actualRefreshes,
      otherRefreshes: other.actualRefreshes
    },
    opml,
    fixtures: fixtureStats,
    other,
    results: groupedResults,
    entries: {
      opml: entryStats(groupedEntries.opml),
      fixtures: entryStats(groupedEntries.fixtures),
      other: entryStats(groupedEntries.other),
      total: entryStats(entries)
    }
  };
}

function fixtureCoverageFailure(audit) {
  const missing = [];
  if (audit.fixtures.actualRefreshes !== audit.fixtures.expected) {
    missing.push('expected ' + audit.fixtures.expected + ' fixture refreshes, got ' + audit.fixtures.actualRefreshes);
  }
  if (audit.fixtures.failed) missing.push(audit.fixtures.failed + ' fixture refreshes failed');
  if (!audit.entries.fixtures.articleEntries) missing.push('article fixture entry');
  if (!audit.entries.fixtures.pictureEntries) missing.push('picture fixture entry');
  if (!audit.entries.fixtures.pictureImageEntries) missing.push('picture fixture image');
  if (!audit.entries.fixtures.videoEntries) missing.push('video fixture entry');
  if (!audit.entries.fixtures.playableVideos) missing.push('playable video fixture entry');
  return missing.length ? 'Smoke coverage missing local fixture evidence: ' + missing.join(', ') : '';
}

function markdownCell(value = '') {
  return String(value || '').replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function resultTable(results, displayUrl) {
  if (!results.length) return ['| 无 | - | 没有实际刷新结果 |'];
  return results.map((item) => (
    '| ' + (item.ok ? '成功' : '失败') + ' | ' + markdownCell(item.title || item.feedId)
      + '<br><code>' + markdownCell(displayUrl(item.xmlUrl || item.feedId)) + '</code> | '
      + (item.ok ? (item.count || 0) + ' 个条目' : markdownCell(item.error || item.errorCode || '未知错误')) + ' |'
  ));
}

function percent(value) {
  return value === null ? '不适用（没有实际刷新结果）' : value + '%';
}

function renderSmokeMarkdown(audit, { generatedAt, opmlPath, fixtureBaseUrl }) {
  const displayUrl = (value = '') => String(value || '').replace(fixtureBaseUrl, 'local-smoke://fixture');
  const fixtureEntries = audit.entries.fixtures;
  return [
    '# Tidings OPML Smoke 报告',
    '',
    '生成时间：' + generatedAt,
    'OPML：' + opmlPath,
    '',
    '## 实际刷新范围',
    '',
    '- 模式：刷新全部符合条件的订阅源（未设置订阅源数量上限）',
    '- Store 中订阅源：' + audit.refreshScope.storedFeeds,
    '- 实际刷新结果：' + audit.refreshScope.actualRefreshes,
    '- 每个订阅源最多解析条目：' + audit.refreshScope.maxEntriesPerFeed + '（不是订阅源数量上限）',
    '- 真实 OPML 源 / Local fixture / 其他已存在源：' + audit.refreshScope.opmlRefreshes + ' / ' + audit.refreshScope.fixtureRefreshes + ' / ' + audit.refreshScope.otherRefreshes,
    '',
    '## 真实 OPML 源统计',
    '',
    '- OPML 输入记录：' + audit.opml.inputRecords,
    '- 新导入 / 无效 / 重复：' + audit.opml.imported + ' / ' + audit.opml.invalid + ' / ' + audit.opml.duplicates,
    '- 实际刷新 / 成功 / 失败：' + audit.opml.actualRefreshes + ' / ' + audit.opml.succeeded + ' / ' + audit.opml.failed,
    '- 真实 OPML 源成功率：' + percent(audit.opml.successRatePercent),
    '- 外部源失败只进入本报告，不会因为部分外部源不可达而让功能 smoke 失败。',
    '',
    '## 真实 OPML 源连通性',
    '',
    '| 状态 | 订阅源 | 详情 |',
    '| --- | --- | --- |',
    ...resultTable(audit.results.opml, displayUrl),
    '',
    '## Local fixture 功能验证',
    '',
    '- 预期 / 实际刷新 / 成功 / 失败：' + audit.fixtures.expected + ' / ' + audit.fixtures.actualRefreshes + ' / ' + audit.fixtures.succeeded + ' / ' + audit.fixtures.failed,
    '- Fixture 成功率：' + percent(audit.fixtures.successRatePercent),
    '- Fixture 条目：文章/论坛 ' + fixtureEntries.articleEntries + '，图片 ' + fixtureEntries.imageEntries + '，视频 ' + fixtureEntries.videoEntries + '，可播放视频 ' + fixtureEntries.playableVideos + '，字幕 ' + fixtureEntries.subtitleEntries,
    '',
    '| 状态 | Fixture | 详情 |',
    '| --- | --- | --- |',
    ...resultTable(audit.results.fixtures, displayUrl),
    '',
    '## 其他已存在源',
    '',
    '- 实际刷新 / 成功 / 失败：' + audit.other.actualRefreshes + ' / ' + audit.other.succeeded + ' / ' + audit.other.failed,
    '- 成功率：' + percent(audit.other.successRatePercent),
    '',
    '| 状态 | 订阅源 | 详情 |',
    '| --- | --- | --- |',
    ...resultTable(audit.results.other, displayUrl),
    '',
    '## 验收说明',
    '',
    '- 三个 Local fixture 独立验证文章、图片、视频与播放路径，真实 OPML 条目不能替代 fixture 证据。',
    '- App 支持字幕显示；fixture 或真实源没有可发现的字幕轨道时，报告必须如实显示为 0。',
    '- 外部订阅源返回 403、404、429 或非 Feed 内容时，应作为失败订阅源出现在报告中，并且必须在订阅设置列表中可见。',
    ''
  ].join('\n');
}

function cleanupError(error, phase) {
  const failure = error instanceof Error ? error : new Error(String(error));
  failure.cleanupPhase ||= phase;
  return failure;
}

async function settleCleanup(operation, phase, timeoutMs, errors) {
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Smoke cleanup phase timed out: ${phase}`);
          error.code = 'TIDINGS_SMOKE_CLEANUP_TIMEOUT';
          reject(error);
        }, timeoutMs);
      })
    ]);
  } catch (error) {
    errors.push(cleanupError(error, phase));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function closeFixtureServer(server) {
  if (!server) return Promise.resolve();
  server.closeAllConnections?.();
  return new Promise((resolve, reject) => {
    try {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function cleanupSmokeResources({
  fixture,
  service,
  dataDir,
  ownsDataDir,
  closeParserPool = closeFeedParserPool,
  drainTimeoutMs = CLEANUP_DRAIN_TIMEOUT_MS,
  stepTimeoutMs = CLEANUP_STEP_TIMEOUT_MS,
  fixtureTimeoutMs = FIXTURE_CLOSE_TIMEOUT_MS
}) {
  const errors = [];
  await settleCleanup(() => service?.beginShutdown?.(), 'shutdown:begin', stepTimeoutMs, errors);
  await settleCleanup(() => service?.store?.flushCacheEnforcement?.(), 'shutdown:cache', stepTimeoutMs, errors);
  await settleCleanup(() => closeParserPool(), 'shutdown:feed-parser', stepTimeoutMs, errors);
  await settleCleanup(() => service?.waitForStorageProducers?.(), 'shutdown:producers', drainTimeoutMs, errors);
  await settleCleanup(() => service?.store?.flushCacheEnforcement?.(), 'shutdown:cache-final', stepTimeoutMs, errors);
  await settleCleanup(() => service?.store?.flushEntryPersistence?.(), 'shutdown:persistence', stepTimeoutMs, errors);
  await settleCleanup(() => service?.entryQueryWorker?.close?.(), 'shutdown:entry-storage', stepTimeoutMs, errors);
  await settleCleanup(() => service?.store?.entryStateDb?.close?.(), 'shutdown:entry-state-db', stepTimeoutMs, errors);
  await settleCleanup(() => service?.articleExtractor?.close?.(), 'shutdown:article-extractor', stepTimeoutMs, errors);
  await settleCleanup(() => closeFixtureServer(fixture?.server), 'shutdown:fixture-server', fixtureTimeoutMs, errors);
  if (ownsDataDir) {
    await settleCleanup(
      () => fs.promises.rm(dataDir, { recursive: true, force: true }),
      'shutdown:temp-data',
      stepTimeoutMs,
      errors
    );
  }
  return errors;
}

function finalSmokeError(primaryError, cleanupErrors) {
  if (primaryError) {
    if (cleanupErrors.length) primaryError.cleanupErrors = cleanupErrors;
    return primaryError;
  }
  if (cleanupErrors.length === 1) return cleanupErrors[0];
  if (cleanupErrors.length > 1) return new AggregateError(cleanupErrors, 'OPML smoke cleanup failed');
  return null;
}

function formatFailure(error) {
  const details = [error?.stack || String(error)];
  const cleanupFailures = [
    ...(error instanceof AggregateError ? error.errors : []),
    ...(error?.cleanupErrors || [])
  ];
  for (const cleanupFailure of cleanupFailures) {
    details.push(`Cleanup ${cleanupFailure.cleanupPhase || 'unknown'}: ${cleanupFailure.stack || cleanupFailure}`);
  }
  return details.join('\n');
}

function hasCleanupTimeout(error) {
  const failures = [
    error,
    ...(error instanceof AggregateError ? error.errors : []),
    ...(error?.cleanupErrors || [])
  ];
  return failures.some((failure) => failure?.code === 'TIDINGS_SMOKE_CLEANUP_TIMEOUT');
}

async function main() {
  const { opmlPath, dataDir, ownsDataDir, reportPath } = smokeConfig();
  let fixture = null;
  let service = null;
  let primaryError = null;
  let cleanupErrors = [];
  let summary = null;
  try {
    if (!fs.existsSync(opmlPath)) throw new Error(`OPML file not found: ${opmlPath}`);
    fixture = await startFixtureServer();
    service = new TidingsService(dataDir);
    await service.init();
    const fixtures = localFixtureFeeds(fixture.baseUrl);
    const report = await service.smokeOpml(opmlPath, {
      limit: MAX_ENTRIES_PER_FEED,
      timeoutMs: 20000,
      extraFeeds: fixtures
    });
    const audit = createSmokeAudit(report, {
      entries: service.data.entries,
      fixtures,
      maxEntriesPerFeed: MAX_ENTRIES_PER_FEED
    });
    const markdown = renderSmokeMarkdown(audit, {
      generatedAt: new Date().toISOString(),
      opmlPath,
      fixtureBaseUrl: fixture.baseUrl
    });
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, markdown);

    summary = {
      refreshScope: audit.refreshScope,
      opml: audit.opml,
      fixtures: audit.fixtures,
      other: audit.other,
      fixtureEntries: audit.entries.fixtures,
      reportPath
    };

    const coverageFailure = fixtureCoverageFailure(audit);
    if (coverageFailure) throw new Error(coverageFailure);
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  } finally {
    cleanupErrors = await cleanupSmokeResources({ fixture, service, dataDir, ownsDataDir });
  }

  const failure = finalSmokeError(primaryError, cleanupErrors);
  if (failure) throw failure;
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${formatFailure(error)}\n`);
    process.exitCode = 1;
    if (hasCleanupTimeout(error)) {
      setTimeout(() => process.exit(1), CLEANUP_TIMEOUT_EXIT_DELAY_MS);
    }
  });
}

module.exports = {
  cleanupSmokeResources,
  createSmokeAudit,
  finalSmokeError,
  fixtureCoverageFailure,
  hasCleanupTimeout,
  localFixtureFeeds,
  renderSmokeMarkdown,
  smokeConfig
};
