const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const iconv = require('iconv-lite');
const os = require('node:os');
const path = require('node:path');
const {
  TidingsService,
  ARTICLE_EXTRACT_VERSION,
  FORUM_COMMENT_VERSION,
  INITIAL_UNREAD_WINDOW_DAYS,
  dedupeTimelineEntries,
  dockBadgeState,
  normalizeRadarQuickScan,
  radarQualityGate,
  radarCleanupPreservesBaseline,
  radarSupplementFragment,
  radarSupplementMeetsContract,
  radarClaimRecords,
  radarEditorialClaimRecords,
  parseRadarEditorialVerdicts,
  condenseRadarTitle,
  addBoundedRadarWorthActions,
  addBoundedRadarCoreActions,
  removeEmptyRadarListItems,
  removeRadarLines,
  appendSafeRadarWorthLines,
  radarConcreteObjectLabel,
  radarReferenceDerivedFactSubject,
  safeFileName,
  replaceSingleSourceRadarTheme,
  appendCoherentRadarTheme,
  radarInvalidWorthReadingLines,
  genericRadarThemeHeadings,
  radarIncoherentThemeHeadings,
  stripGenericRadarActionTails,
  radarCoreSignalContractIssues,
  rebuildRadarKeySignalsFromThemes,
  recoverRadarAfterFactualIssues,
  repairOrphanRadarThemePrefix,
  safeRadarOriginalTitle,
  replaceRadarEvidenceMismatchesWithTitles,
  prepareRadarDeliveryMarkdown,
  shouldUseEntryStorageWorker
} = require('../../src/main/app-service');
const { buildConfigPackage } = require('../../src/main/config-package');
const { buildDailyBriefInput } = require('../../src/main/brief-service');
const { rssHubFallbackCandidates, RSSHUB_INSTANCES_DOCS_URL } = require('../../src/main/rsshub-fallback');
const { contentBlocks } = require('../../src/main/feed-service');

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);

function mockBoundedNetworkResponse(body, { url, contentType = 'text/html; charset=utf-8' } = {}) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''));
  return {
    ok: true,
    status: 200,
    url: url || 'https://example.com/',
    headers: { 'content-type': contentType },
    body: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
    parserAdmission: null
  };
}


function authorizeAi(service, scene) {
  const disclosure = service.getAiProviderDisclosure(scene);
  service.grantAiProviderConsent({ scene, fingerprint: disclosure.fingerprint });
}

test('passes the shared network client through the default feed parser', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-network-client-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requests = [];
  const xml = Buffer.from('<?xml version="1.0"?><rss version="2.0"><channel><title>Shared network</title></channel></rss>');
  const feedNetworkClient = {
    fetchBounded: async (request) => {
      requests.push(request);
      return {
        ok: true,
        status: 200,
        url: request.url,
        headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
        body: xml.buffer.slice(xml.byteOffset, xml.byteOffset + xml.byteLength),
        parserAdmission: null
      };
    }
  };
  const service = new TidingsService(dir, { feedNetworkClient });

  const parsed = await service.parseFeed('https://example.com/feed.xml', { fetchIcon: false, timeoutMs: 1000 });

  assert.equal(parsed.title, 'Shared network');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://example.com/feed.xml');
});

test('uses the shared network client for single input resolution without replacing parseFeed overrides', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-single-resolver-client-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const originalFetch = global.fetch;
  global.fetch = async () => assert.fail('single input resolution bypassed the shared network client');
  t.after(() => { global.fetch = originalFetch; });
  const requests = [];
  const parseCalls = [];
  const feedNetworkClient = {
    async fetchBounded(request) {
      requests.push(request);
      return mockBoundedNetworkResponse(
        '{"ownerProfileUrl":"/@samplechannel","channelId":"UC0000000000000000000001"}',
        { url: request.url }
      );
    }
  };
  const service = new TidingsService(dir, {
    feedNetworkClient,
    parseFeed: async (url, options) => {
      parseCalls.push({ url, options });
      return { title: 'Resolved feed', feedUrl: url, htmlUrl: '', entries: [] };
    }
  });
  await service.init();

  const result = await service.addAndRefreshFeed({
    category: 'Video',
    title: 'YouTube video',
    xmlUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  });

  assert.equal(service.feedNetworkClient, feedNetworkClient);
  assert.equal(result.result.ok, true);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^https:\/\/www\.youtube\.com\/watch/);
  assert.equal(requests[0].timeoutMs, 15000);
  assert.equal(requests[0].signal instanceof AbortSignal, true);
  assert.equal(parseCalls.length, 1);
  assert.equal(parseCalls[0].url, 'https://www.youtube.com/feeds/videos.xml?channel_id=UC0000000000000000000001');
  assert.equal(parseCalls[0].options.signal, service.shutdownController.signal);
});

test('uses the shared network client for every batch input resolution', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-batch-resolver-client-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const originalFetch = global.fetch;
  global.fetch = async () => assert.fail('batch input resolution bypassed the shared network client');
  t.after(() => { global.fetch = originalFetch; });
  const requests = [];
  const feedNetworkClient = {
    async fetchBounded(request) {
      requests.push(request);
      if (request.url.includes('api.bilibili.com/x/web-interface/view')) {
        return mockBoundedNetworkResponse(JSON.stringify({ data: { owner: { mid: 123456789 } } }), {
          url: request.url,
          contentType: 'application/json; charset=utf-8'
        });
      }
      return mockBoundedNetworkResponse('<a href="https://www.zhihu.com/people/demoreader">作者</a>', { url: request.url });
    }
  };
  const service = new TidingsService(dir, { feedNetworkClient });
  await service.init();
  service.refreshFeed = async (feedId) => ({ ok: true, feedId, count: 0, inserted: 0 });

  const result = await service.addFeeds({
    category: 'Batch',
    text: 'https://www.bilibili.com/video/BV1xx411c7mD\nhttps://zhuanlan.zhihu.com/p/123456'
  });

  assert.equal(result.added, 2);
  assert.deepEqual(
    requests.map((request) => request.url).sort(),
    [
      'https://api.bilibili.com/x/web-interface/view?bvid=BV1xx411c7mD',
      'https://zhuanlan.zhihu.com/p/123456'
    ]
  );
  assert.equal(requests.every((request) => request.timeoutMs === 15000), true);
  assert.equal(requests.every((request) => request.signal instanceof AbortSignal), true);
});

test('uses the shared network client for standalone feed icon refreshes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-client-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const originalFetch = global.fetch;
  global.fetch = async () => assert.fail('standalone icon refresh bypassed the shared network client');
  t.after(() => { global.fetch = originalFetch; });
  const requests = [];
  const feedNetworkClient = {
    async fetchBounded(request) {
      requests.push(request);
      return mockBoundedNetworkResponse(ONE_PIXEL_PNG, { url: request.url, contentType: 'image/png' });
    }
  };
  const service = new TidingsService(dir, { feedNetworkClient });
  await service.init();
  const feed = service.store.upsertFeed({
    category: 'Icon',
    title: 'Standalone icon',
    xmlUrl: 'http://127.0.0.1:43123/feed.xml',
    type: 'articles'
  });

  const result = await service.refreshFeedIconNow(feed, { iconTimeoutMs: 1234 });

  assert.equal(result.ok, true);
  assert.match(feed.iconUrl, /^data:image\/png;base64,/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:43123/favicon.ico');
  assert.equal(requests[0].timeoutMs, 1234);
  assert.equal(requests[0].signal instanceof AbortSignal, true);
});

function installVirtualBackgroundClock(t, service, startAt = 10000) {
  const originalNow = Date.now;
  const waits = [];
  let now = startAt;
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  service.waitForBackgroundDelay = (delayMs) => new Promise((resolve) => {
    waits.push({ delayMs, resolve });
  });
  const settle = async () => {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.resolve();
  };
  return {
    now: () => now,
    advanceBy: (delayMs) => { now += delayMs; },
    advanceNext: async () => {
      for (let attempt = 0; !waits.length && attempt < 10; attempt += 1) await settle();
      assert.ok(waits.length, 'expected a pending virtual background delay');
      const wait = waits.shift();
      now += wait.delayMs;
      wait.resolve();
      await settle();
      return wait.delayMs;
    }
  };
}

test('entry storage worker defaults on in Electron and remains opt-out for tests', () => {
  assert.equal(shouldUseEntryStorageWorker({}, { isPackaged: true }), true);
  assert.equal(shouldUseEntryStorageWorker({ useEntryStorageWorker: false }, { isPackaged: true }), false);
  assert.equal(shouldUseEntryStorageWorker({}, null), false);
});

function mockFetchResponse(body, options = {}) {
  return {
    ok: options.ok ?? true,
    status: options.status || 200,
    url: options.url || 'https://example.com/',
    headers: { get: () => options.contentType || 'text/html; charset=utf-8' },
    text: async () => body
  };
}

function emptyRadarVerificationContent(request) {
  try {
    const body = JSON.parse(request?.body || '{}');
    const payload = JSON.parse(body.messages?.[1]?.content || 'null');
    if (payload?.kind !== 'tidings-ai-radar-claim-verification-input') return '';
    return payload.mode === 'editorial'
      ? JSON.stringify({
        verdicts: payload.lines.map((line) => ({ index: line.index, code: 'KEEP', reason: '' }))
      })
      : '{"issues":[]}';
  } catch {
    return '';
  }
}

function emptyRadarEditorialVerdicts(payload) {
  return JSON.stringify({
    verdicts: (payload?.lines || []).map((line) => ({
      index: line.index,
      code: 'KEEP',
      reason: ''
    }))
  });
}

function denseRadarFixture(options = {}) {
  const title = options.title || '访问边界、交付验证与风险治理信息雷达';
  const quick = options.includeQuick
    ? ['## 快速扫过', '- **生态更新**仅记录发布事实，当前无需优先跟进 [12]。']
    : [];
  return [
    `# ${title}`,
    '## 核心动向',
    '1. **访问授权核验**：授权策略与审计记录给出不同证据，安全团队按公开差异安排核验顺序 [1] [2]。',
    '2. **交付产物核验**：构建记录与签名检查覆盖不同环节，发布团队按公开差异安排核验顺序 [3] [4]。',
    '3. **用户控制核验**：权限说明与失败路径覆盖不同状态，用户按公开差异安排核验顺序 [5] [6]。',
    '## 重点主题',
    '### 访问授权需要运行时核验',
    '> **核心判断：授权策略与审计记录覆盖不同核验面，适合分开核验。** [1] [2]',
    '- **授权策略**公开了访问边界 [1]。',
    '- **审计记录**补充了运行时证据 [2]。',
    '### 交付产物需要一致性证明',
    '> **核心判断：构建记录与签名检查覆盖交付的不同环节，适合分开复核。** [3] [4]',
    '- **构建记录**说明了产物生成过程 [3]。',
    '- **签名检查**提供了可复核结果 [4]。',
    '### 风险治理需要保留用户控制',
    '> **核心判断：权限说明与失败路径对应不同产品状态，适合分开核验。** [5] [6]',
    '- **权限说明**列出了默认行为 [5]。',
    '- **失败路径**记录了明确降级方式 [6]。',
    '## 值得细看',
    '- **网络边界说明**适合核实请求范围 [7]。',
    '- **存储一致性记录**适合检查回滚能力 [8]。',
    '- **性能验证结果**适合确认交互预算 [9]。',
    '- **许可证清单**记录分发义务，发布团队应优先复核合规范围 [10]。',
    '- **安装包签名验收记录**适合确认剩余门槛 [11]。',
    ...quick
  ].join('\n');
}

function denseRadarEvidence(index) {
  const evidence = [
    '访问授权策略记录访问边界',
    '访问审计记录操作拦截边界',
    '安装包构建产物记录生成过程',
    '安装包签名检查记录产物一致性',
    '默认权限说明记录用户控制项',
    '失败降级说明记录用户控制边界',
    '网络访问边界说明',
    '存储回滚一致性记录',
    '交互性能延迟验证结果',
    '许可证合规义务清单',
    '安装包签名验收记录'
  ];
  return `${evidence[index % evidence.length]}；同一发布门禁涵盖访问授权、安装包签名与默认权限`;
}

test('normalizes standalone Radar theme citations and enforces multi-source evidence', () => {
  const raw = [
    '### 低配置硬件运行大语言模型',
    '> 核心判断：个人开发者应优先核实低配置硬件运行大模型。',
    '> 引用：[2] M1；[161] Xeon。',
    '- M1 运行 Qwen。[2]',
    '- Xeon 运行 Gemma。[161]',
    '- 磁盘提示。[65]'
  ].join('\n');
  const fragment = radarSupplementFragment(raw, '简体中文');

  assert.match(fragment, /> \*\*核心判断：个人开发者应优先核实低配置硬件运行大模型。\*\* \[2\] \[161\]/);
  assert.equal(radarSupplementMeetsContract(fragment, 'themes'), true);

  const singleCoreSource = fragment.replace(' [161]', '');
  assert.equal(radarSupplementMeetsContract(singleCoreSource, 'themes'), false);

  const splitSingleSource = [
    '### 同源拆分',
    '> **核心判断：单一来源不能伪装成多源主题。** [2] [161]',
    '- 同一事实的第一种表述。[2]',
    '- 同一事实的第二种表述。[2]'
  ].join('\n');
  assert.equal(radarSupplementMeetsContract(splitSingleSource, 'themes'), false);

  const disjointEvidence = [
    '### 引用错位',
    '> **核心判断：核心来源必须覆盖主题证据。** [2] [161]',
    '- 另一组来源的事实。[65]',
    '- 另一组来源的补充。[66]'
  ].join('\n');
  assert.equal(radarSupplementMeetsContract(disjointEvidence, 'themes'), false);
});

test('condenses verbose Radar titles from concrete theme headings', () => {
  const report = [
    '# AI Agent安全与工具发布、Apple生态第三方工具与大模型部署、开源大模型与跨平台开发工具进展信息雷达',
    '## 重点主题',
    '### AI Agent安全与工具发布',
    '> **核心判断：需要核实安全边界。** [1] [2]',
    '- 事实一 [1]',
    '- 事实二 [2]',
    '### Apple设备大模型部署',
    '> **核心判断：需要核实设备限制。** [3] [4]',
    '- 事实三 [3]',
    '- 事实四 [4]'
  ].join('\n');

  const condensed = condenseRadarTitle(report);
  assert.match(condensed, /^# 安全风险、模型部署、开发工具$/m);
  assert.doesNotMatch(condensed, /信息雷达$/m);
  assert.match(condenseRadarTitle(report.replace(/^# .+\n/, '')), /^# 安全风险、模型部署、开发工具$/m);
});

test('binds Radar H1 and H3 headings to representative evidence for factual verification', () => {
  const report = [
    '# 安全风险与模型部署',
    '## 重点主题',
    '### Agent安全边界',
    '> **核心判断：安全团队应核实边界。** [1] [2]',
    '- **安全工具** [1]',
    '- **Agent漏洞** [2]',
    '### 本地模型运行',
    '> **核心判断：部署团队应核实配置。** [3] [4]',
    '- **手机推理** [3]',
    '- **硬件限制** [4]'
  ].join('\n');
  const headings = radarClaimRecords(report).filter((record) => record.heading);

  assert.deepEqual(headings.map((record) => record.verificationText), [
    '# 安全风险与模型部署 [1] [3]',
    '### Agent安全边界 [1] [2]',
    '### 本地模型运行 [3] [4]'
  ]);
});

test('routes navigation through entailment and role-aware editorial while rejecting pure task templates', () => {
  const report = [
    '# 安全工具、漏洞修复与本地模型',
    '## 核心动向',
    '1. **AI安全工具评估**：核实两类工具的适用边界 [1] [32]',
    '2. **漏洞修复优先级**：核实影响范围并安排修复 [110] [133]',
    '3. **开源多模态模型评估**：核实两款模型的能力与适用边界 [148] [164]',
    '## 重点主题',
    '### AI安全工具评估',
    '> **核心判断：安全团队应分别核实各工具适用边界，再决定评估优先级。** [1] [32]',
    '- **安全工具公开检测记录** [1]',
    '- **另一工具公开验证结果** [32]',
    '### 漏洞修复优先级',
    '> **核心判断：维护团队应分别核实漏洞影响范围，再确定修复优先级。** [110] [133]',
    '- **漏洞公告披露影响范围** [110]',
    '- **补丁公告披露修复版本** [133]',
    '### 开源多模态模型评估',
    '> **核心判断：模型用户应分别核实能力边界，再决定测试优先级。** [148] [164]',
    '- **模型一公开能力说明** [148]',
    '- **模型二公开能力说明** [164]',
    '## 值得细看',
    '- **Qwen3.6-35B-A3B通过SSD流式MoE技术**，在16GB M1 Pro上稳定运行 [2]',
    '## 快速扫过',
    '- **运行时发布兼容性修复** [7]'
  ].join('\n');
  const entailmentRecords = radarClaimRecords(report);
  const editorialRecords = radarEditorialClaimRecords(entailmentRecords);

  assert.equal(entailmentRecords.filter((record) => ['key-signal', 'core-judgment'].includes(record.role)).length, 6);
  assert.equal(editorialRecords.filter((record) => ['key-signal', 'core-judgment'].includes(record.role)).length, 6);
  assert.deepEqual(new Set(editorialRecords.map((record) => record.role)), new Set(['key-signal', 'core-judgment', 'theme-evidence', 'worth', 'quick']));
  assert.equal(editorialRecords.some((record) => record.text.includes('稳定运行')), true);
  assert.equal(entailmentRecords.some((record) => record.text.includes('稳定运行')), true);
  const gate = radarQualityGate({
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references: Array.from({ length: 164 }, (_, index) => ({ ref: index + 1, title: `来源 ${index + 1}`, excerpt: '原文摘录' }))
  }, report);
  assert.equal(gate.coreDecisionIssues.length, 3);
  assert.equal(gate.lowValueCoreSignalLines.length, 3);
});

test('requires complete structured editorial verdict coverage', () => {
  const lines = [
    { id: '1:worth:', text: '- 真实的服务退役 [1]', section: '值得细看' },
    { id: '2:worth:', text: '- 宠物屏保生成器 [2]', section: '值得细看' }
  ];
  const valid = parseRadarEditorialVerdicts(JSON.stringify({
    verdicts: [
      { index: 0, code: 'KEEP', reason: '' },
      { index: 1, code: 'NOVELTY_DECORATION', reason: '装饰性器玩内容' }
    ]
  }), lines);
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.issues.map((issue) => [issue.id, issue.code]), [['2:worth:', 'NOVELTY_DECORATION']]);

  assert.equal(parseRadarEditorialVerdicts('{"verdicts":[{"index":0,"code":"KEEP","reason":""}]}', lines).error, 'incomplete-verdict-coverage');
  assert.equal(parseRadarEditorialVerdicts('{"verdicts":[{"index":0,"code":"KEEP","reason":""},{"index":0,"code":"KEEP","reason":""}]}', lines).error, 'duplicate-verdict-index');
  assert.equal(parseRadarEditorialVerdicts('{"verdicts":[{"index":0,"code":"UNKNOWN","reason":"x"},{"index":1,"code":"KEEP","reason":""}]}', lines).error, 'invalid-verdict-code');
  assert.equal(parseRadarEditorialVerdicts('{"verdicts":[{"index":0,"code":"KEEP","reason":""},{"index":2,"code":"KEEP","reason":""}]}', lines).error, 'verdict-index-out-of-range');
  assert.equal(parseRadarEditorialVerdicts('{"verdicts":[{"index":0,"code":"KEEP","reason":""},{"index":1,"code":"UI_ONLY","reason":""}]}', lines).error, 'missing-verdict-reason');
  for (const invalidIndex of ['null', 'true', '"0"']) {
    assert.equal(parseRadarEditorialVerdicts(`{"verdicts":[{"index":${invalidIndex},"code":"KEEP","reason":""},{"index":1,"code":"KEEP","reason":""}]}`, lines).valid, false);
  }
  assert.equal(parseRadarEditorialVerdicts('{"verdicts":[{"index":0,"code":"KEEP","reason":123},{"index":1,"code":"KEEP","reason":""}]}', lines).error, 'invalid-verdict-reason-type');
  assert.equal(parseRadarEditorialVerdicts('{"verdicts":[{"index":0,"code":true,"reason":""},{"index":1,"code":"KEEP","reason":""}]}', lines).error, 'invalid-verdict-code-type');
});

test('rejects mixed-decision Radar themes and removes generic reading filler', () => {
  const mixed = [
    '## 重点主题',
    '### 安全漏洞与旧硬件模型',
    '> **核心判断：安全团队与模型开发者应分别核实风险和部署边界。** [1] [2]',
    '- **FortiSandbox 漏洞被列入清单** [1]',
    '- **旧 Xeon 服务器运行大模型** [2]'
  ].join('\n');
  const references = [
    { ref: 1, title: 'FortiSandbox vulnerability added to CISA list', excerpt: 'A command injection vulnerability is exploited.' },
    { ref: 2, title: 'Running a large model on an old Xeon server', excerpt: 'A model runs without a GPU.' }
  ];
  assert.deepEqual(radarIncoherentThemeHeadings(mixed, references), ['安全漏洞与旧硬件模型']);
  assert.equal(
    stripGenericRadarActionTails('- **模型发布**，相关从业者可优先核实原文的适用边界 [2]'),
    '- **模型发布** [2]'
  );
});

test('adds bounded reader actions to weak Worth Reading lines without changing citations', () => {
  const weak = '- **旧Xeon服务器运行大模型的实践** [160]';
  const report = `## 值得细看\n${weak}`;
  const enriched = addBoundedRadarWorthActions(report, [weak]);

  assert.match(enriched, /计划复用旧硬件的开发者可优先核实配置与性能边界 \[160\]/);
  assert.equal((enriched.match(/\[160\]/g) || []).length, 1);

  const englishLine = '- **Legacy Xeon server model deployment** [161]';
  const english = addBoundedRadarWorthActions(`## Worth Reading\n${englishLine}`, [englishLine], 'English');
  assert.match(english, /verify configuration and performance boundaries first \[161\]/);
  assert.doesNotMatch(english, /[\u3400-\u9fff]/);

  const scenarios = [
    ['- **Qwen在16 GB设备上运行SSD流式MoE推理** [1]', /内存、存储与吞吐要求/],
    ['- **Bionic支持本地模型与云端模型切换** [3]', /隐私与使用成本/],
    ['- **Freya 0.4发布Rust GUI库** [16]', /组件模型与迁移边界/],
    ['- **Static search trees基准比二分搜索快40倍** [29]', /数据规模、缓存布局与基准边界/],
    ['- **Mojibake提供C语言Unicode库** [39]', /Unicode版本覆盖与依赖成本/]
  ];
  scenarios.forEach(([line, pattern]) => {
    const result = addBoundedRadarWorthActions(`## 值得细看\n${line}`, [line]);
    assert.match(result, pattern);
    assert.equal((result.match(/\[\d+\]/g) || []).length, 1);
    assert.doesNotMatch(result, /相关从业者可优先核实原文/);
  });

  const englishScenarios = [
    ['- **Qwen runs SSD-streamed MoE inference on 16 GB hardware** [1]', /memory, storage, and throughput requirements/],
    ['- **Bionic supports switching between local models and cloud models** [3]', /compare privacy and usage cost/],
    ['- **Freya 0.4 releases a Rust GUI library** [16]', /component-model and migration boundaries/],
    ['- **Static search trees benchmark 40x faster than binary search** [29]', /dataset, cache-layout, and benchmark boundaries/],
    ['- **Mojibake provides a Unicode library for C** [39]', /Unicode-version coverage and dependency cost/]
  ];
  englishScenarios.forEach(([line, pattern]) => {
    const result = addBoundedRadarWorthActions(`## Worth Reading\n${line}`, [line], 'English');
    assert.match(result, pattern);
    assert.doesNotMatch(result, /practitioners should verify the source scope/);
    assert.doesNotMatch(result, /[\u3400-\u9fff]/);
  });
});

test('adds bounded user decisions to factual Radar core judgments', () => {
  const core = '> **核心判断：两个模型分别记录了低资源部署结果 [2] [58]**';
  const enriched = addBoundedRadarCoreActions(core, [core], '简体中文');

  assert.match(enriched, /计划部署模型的开发者应分别核实这些来源的配置与性能边界\*\* \[2\] \[58\]/);
  assert.doesNotMatch(enriched, /两个模型分别记录了/);
  assert.equal((enriched.match(/\[\d+\]/g) || []).length, 2);
});

test('rejects brand-bucket themes and key signals that only restate one theme', () => {
  const report = [
    '# 工具与安全',
    '## 核心动向',
    '1. **Reynard浏览器**支持旧版iOS [4]',
    '## 重点主题',
    '### Apple生态工具更新与游戏支持',
    '> **核心判断：两个工具分别涉及浏览器兼容和游戏移植。** [4] [5]',
    '- **Reynard浏览器**支持旧版iOS [4]',
    '- **游戏移植工具**发布测试版 [5]'
  ].join('\n');

  assert.deepEqual(genericRadarThemeHeadings(report), ['Apple生态工具更新与游戏支持']);
  assert.equal(radarCoreSignalContractIssues(report).duplicateLines.length, 1);
});

test('fails closed when fewer than three themes exist and safely fills a short Worth list', () => {
  const report = [
    '# 工具与安全',
    '## 核心动向',
    '1. 主题复述 [1] [2]',
    '## 重点主题',
    '### 安全边界',
    '> **核心判断：安全团队应核实边界。** [1] [2]',
    '- **事实一** [1]',
    '- **事实二** [2]',
    '## 值得细看',
    '- **高价值研究一**，研究团队可优先核实方法边界 [7]',
    '- **高价值研究二**，开发者可优先核实适用范围 [8]',
    '- **高价值研究三**，安全团队可优先核实风险范围 [9]',
    '- **高价值研究四**，运维团队可优先核实部署边界 [10]'
  ].join('\n');
  const rebuilt = rebuildRadarKeySignalsFromThemes(report);
  assert.equal(rebuilt, report);

  const prunedWorth = report.replace(/- \*\*高价值研究四\*\*[^\n]+\n?/, '');
  const filled = appendSafeRadarWorthLines(prunedWorth, [{
    ref: 11,
    title: '新的部署边界研究发布',
    excerpt: '研究团队发布新的部署边界实测。',
    evidenceLevel: 'excerpt',
    lowValueReasons: []
  }], 5);
  assert.match(filled, /\*\*新的部署边界研究发布\*\*，选型用户可优先核实适用范围、版本兼容与维护状态 \[11\]/);

  const englishReport = [
    '## Worth Reading',
    '- **Existing security note** [1]',
    '- **Existing deployment note** [2]'
  ].join('\n');
  const englishFilled = appendSafeRadarWorthLines(
    englishReport,
    [{ ref: 12, title: 'New deployment boundary research released', excerpt: 'The team released deployment-boundary measurements.', evidenceLevel: 'excerpt', lowValueReasons: [] }],
    3,
    'English'
  );
  assert.match(englishFilled, /adopters should verify applicability, version compatibility, and maintenance status first \[12\]/);
  assert.doesNotMatch(englishFilled, /[\u3400-\u9fff]/);
});

test('short-corpus gate accepts one strong singleton theme but rejects title-only singleton evidence', () => {
  const references = Array.from({ length: 20 }, (_, index) => ({
    ref: index + 1,
    title: `工程记录 ${index + 1}`,
    excerpt: `第 ${index + 1} 条记录说明了具体版本、权限范围和部署验证结果。`,
    evidenceLevel: 'excerpt'
  }));
  const markdown = [
    '# 运行时隔离与部署核验',
    '## 核心动向',
    '1. **运行时隔离进入部署核验**：SafeAgent记录网络隔离边界，安全团队可先核实版本范围 [1]。',
    '## 重点主题',
    '### 运行时隔离进入部署核验',
    '> **核心判断：SafeAgent记录了运行时网络隔离边界，安全团队应先核实版本与权限范围。** [1]',
    '- **SafeAgent网络隔离**记录了适用版本和权限边界 [1]。',
    '## 值得细看',
    '- **部署记录二**适合核实兼容版本与迁移范围 [2]。',
    '- **部署记录三**适合复核权限配置与依赖边界 [3]。',
    '- **部署记录四**适合比较性能基线与维护成本 [4]。'
  ].join('\n');
  const input = {
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'editorial' },
    references
  };

  const strongGate = radarQualityGate(input, markdown);
  assert.equal(strongGate?.failedReasons.some((reason) => /核心动向数量错误|重点主题数量错误|数量不一致|重点主题结构不完整|核心判断引用覆盖不足/.test(reason)) || false, false);

  const titleOnlyGate = radarQualityGate({
    ...input,
    references: references.map((reference, index) => index === 0 ? { ...reference, evidenceLevel: 'title_only', excerpt: '' } : reference)
  }, markdown);
  assert.ok(titleOnlyGate?.failedReasons.some((reason) => /重点主题结构不完整|核心判断引用覆盖不足/.test(reason)));
});

test('large-corpus gate accepts strong singleton themes without allowing title-only evidence', () => {
  const references = Array.from({ length: 200 }, (_, index) => ({
    ref: index + 1,
    title: `工程记录 ${index + 1}`,
    excerpt: `第 ${index + 1} 条记录说明具体版本、权限范围和部署验证结果。`,
    evidenceLevel: 'excerpt'
  }));
  const markdown = [
    '# 隔离边界、部署验证与权限审计',
    '## 核心动向',
    '1. SafeAgent记录运行时网络隔离边界 [1]',
    '2. DeployKit记录回滚版本验证结果 [2]',
    '3. AuthScope记录权限审计范围 [3]',
    '## 重点主题',
    '### SafeAgent运行时网络隔离边界',
    '> **核心判断：SafeAgent是否值得接入，关键看工具权限与模型兼容性 [1]**',
    '- SafeAgent记录运行时网络隔离边界 [1]',
    '### DeployKit部署回滚边界',
    '> **核心判断：运维团队应先核实DeployKit的部署与回滚边界 [2]**',
    '- DeployKit记录回滚版本验证结果 [2]',
    '### AuthScope权限审计边界',
    '> **核心判断：安全团队应先核实AuthScope的授权范围与权限配置 [3]**',
    '- AuthScope记录权限审计范围 [3]',
    '## 值得细看',
    '- 工程记录四说明兼容版本与迁移范围 [4]',
    '- 工程记录五说明权限配置与依赖边界 [5]',
    '- 工程记录六说明性能基线与维护成本 [6]',
    '- 工程记录七说明回滚条件与验证步骤 [7]',
    '- 工程记录八说明部署范围与审计结果 [8]'
  ].join('\n');
  const input = {
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'editorial' },
    references
  };
  const strongGate = radarQualityGate(input, markdown);
  assert.equal(strongGate?.failedReasons.some((reason) => /重点主题结构不完整|核心判断引用覆盖不足/.test(reason)) || false, false);
  const titleOnlyGate = radarQualityGate({
    ...input,
    references: references.map((reference, index) => index === 0 ? { ...reference, evidenceLevel: 'title_only', excerpt: '' } : reference)
  }, markdown);
  assert.ok(titleOnlyGate?.failedReasons.some((reason) => /重点主题结构不完整|核心判断引用覆盖不足/.test(reason)));
});

test('release gate understands translated evidence while rejecting recommendation-to-ban upgrades', () => {
  const references = Array.from({ length: 20 }, (_, index) => ({
    ref: index + 1,
    title: `Evidence ${index + 1}`,
    excerpt: `Concrete evidence ${index + 1}`,
    evidenceLevel: 'excerpt'
  }));
  references[0].excerpt = 'The Z80 was officially launched 50 years ago, in July of 1976.';
  references[1].excerpt = 'A step-by-step guide turns a spare Mac into an always-on machine Claude Code can fully control.';
  references[2].excerpt = 'The mayor announced recommendations including disclosure requirements for AI in real estate listings.';
  const report = [
    '# Z80周年、Mac配置与房产披露',
    '## 核心动向',
    '1. Z80于1976年7月推出 [1]',
    '2. 闲置Mac可配置为Claude Code始终在线、完全控制的设备 [2]',
    '3. 纽约发布房产AI图像禁令 [3]',
    '## 重点主题',
    '### Z80发布周年',
    '> **核心判断：Z80于1976年7月推出 [1]**',
    '- Z80在1976年7月推出 [1]',
    '### 闲置Mac配置指南',
    '> **核心判断：指南把闲置Mac配置为Claude Code可完全控制的始终在线设备 [2]**',
    '- 指南描述always-on设备并由Claude Code fully control [2]',
    '### 房产AI披露建议',
    '> **核心判断：纽约发布房产AI图像禁令 [3]**',
    '- 市长发布包含AI披露要求的建议 [3]',
    '## 值得细看',
    '- Evidence 4 records a concrete change [4]',
    '- Evidence 5 records a concrete change [5]',
    '- Evidence 6 records a concrete change [6]'
  ].join('\n');
  const input = { view: 'articles', outputLanguage: '简体中文', settings: { style: 'deep' }, references };
  const gate = radarQualityGate(input, report);
  assert.equal(gate?.failedReasons.some((reason) => /数字事实缺少原文依据|效果推断过度确定|核心判断引用覆盖不足/.test(reason)) || false, false);
  assert.ok(gate?.failedReasons.some((reason) => /政策状态被升级/.test(reason)));
  assert.ok(gate?.failedReasons.some((reason) => /重点主题由低价值新奇条目构成/.test(reason)));

  const safeGate = radarQualityGate(input, report.replaceAll('房产AI图像禁令', '房产AI图像披露建议'));
  assert.equal(safeGate?.failedReasons.some((reason) => /政策状态被升级/.test(reason)) || false, false);
});

test('release gate rejects invented release verbs and de-attributed personal comparisons', () => {
  const input = {
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'minimal' },
    references: [
      { ref: 1, title: "Ryan's engineering anthology", excerpt: 'A collection of engineering notes and essays.', editorialFlags: ['no_release_event_in_evidence'] },
      { ref: 2, title: 'Notes on Kimi K3', excerpt: "I've been running Kimi K3 for a week and I can't tell it apart from Claude Opus." },
      { ref: 8, title: 'Announcing a new model', excerpt: 'The vendor announced a preview.', editorialFlags: ['announcement_only_not_launched'] }
    ]
  };
  const gate = radarQualityGate(input, [
    '- Harness Engineering 发布工程文集 [1]',
    '- Kimi K3 表现与 Claude 相近 [2]'
  ].join('\n'));

  assert.ok(gate?.failedReasons.some((reason) => /来源不存在的发布事件/.test(reason)));
  assert.ok(gate?.failedReasons.some((reason) => /作者体验或来源声明被改写为客观事实/.test(reason)));

  const announcementGate = radarQualityGate(input, '- 厂商推出新模型 [8]');
  assert.ok(announcementGate?.failedReasons.some((reason) => /来源不存在的发布事件/.test(reason)));

  const unfixedGate = radarQualityGate(input, '- TP-Link 漏洞已持续 6 年未修复 [1]');
  assert.ok(unfixedGate?.failedReasons.some((reason) => /未修复状态/.test(reason)));
});

test('release gate distinguishes accelerator hardware nouns from unsupported acceleration trends', () => {
  const input = {
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'minimal' },
    references: [
      {
        ref: 1,
        title: "AMD's Instinct MI455X: Aiming for the Sun",
        excerpt: 'The article adds information about L2 behavior and die-to-die bandwidth.'
      },
      {
        ref: 2,
        title: 'Deployment adoption update',
        excerpt: 'Deployment is accelerating compared with last quarter.'
      }
    ]
  };

  const hardwareNounGate = radarQualityGate(
    input,
    '- **AMD Instinct MI455X加速卡技术细节披露**：AMD补充披露L2缓存行为与芯片间互联带宽细节 [1]'
  );
  assert.deepEqual(hardwareNounGate?.unsupportedTrendClaims || [], []);

  const unsupportedTrendGate = radarQualityGate(input, '- **行业部署正在加速**：团队应调整部署计划 [1]');
  assert.deepEqual(unsupportedTrendGate?.unsupportedTrendClaims, ['- **行业部署正在加速**：团队应调整部署计划 [1]']);

  const supportedTrendGate = radarQualityGate(input, '- **行业部署正在加速**：团队应调整部署计划 [2]');
  assert.deepEqual(supportedTrendGate?.unsupportedTrendClaims || [], []);
});

test('delivery removes unsupported single-source upgrade language before persistence', () => {
  const references = [{
    ref: 280,
    title: 'Bringing MCP 2026-07-28 to Claude',
    excerpt: 'The MCP 2026-07-28 spec is live, moving the Model Context Protocol to a stateless core with standardized extensions and hardened auth.',
    evidenceLevel: 'excerpt',
    editorialFlags: ['no_release_event_in_evidence']
  }];
  const delivered = prepareRadarDeliveryMarkdown([
    '# MCP 协议边界',
    '## 值得细看',
    '- **MCP 2026-07-28协议升级**：模型上下文协议升级为无状态核心 [280]'
  ].join('\n'), references, '简体中文');
  const gate = radarQualityGate({
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'minimal' },
    references
  }, delivered);

  assert.doesNotMatch(delivered, /升级/);
  assert.deepEqual(gate?.unsupportedTrendClaims || [], []);
});

test('delivery caps short-corpus Worth lines and removes unsupported guarantee claims', () => {
  const references = Array.from({ length: 12 }, (_, index) => ({
    ref: index + 1,
    title: index === 2 ? 'Cloudflare documents an RFC review workflow' : `Engineering control ${index + 1}`,
    excerpt: index === 2
      ? 'The workflow combines structured RFCs with AI-assisted review for code and technical documents.'
      : `The source documents concrete operating boundary ${index + 1} for engineering teams.`,
    evidenceLevel: 'excerpt'
  }));
  const delivered = prepareRadarDeliveryMarkdown([
    '# 工程控制信息雷达',
    '## 核心动向',
    '1. Cloudflare记录结构化RFC评审流程 [3]',
    '## 重点主题',
    '### Cloudflare工程评审流程',
    '> **核心判断：团队应先核实流程适用边界 [3]**',
    '- **结构化RFC结合AI代理评审**：可自动保障代码、技术文档、事故报告的团队一致性 [3]',
    '## 值得细看',
    ...Array.from({ length: 9 }, (_, index) => `- **工程控制 ${index + 1}**：原文列出具体操作边界，发布团队应优先核实适用范围 [${index + 4}]`)
  ].join('\n'), references, '简体中文');
  const worthBody = delivered.match(/## 值得细看\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
  const worthLines = worthBody.split('\n').filter((line) => /^[-*]\s+/.test(line.trim()));
  const gate = radarQualityGate({
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references
  }, delivered);

  assert.equal(worthLines.length, 6);
  assert.doesNotMatch(delivered, /自动保障/);
  assert.deepEqual(gate?.overconfidentEffectClaims || [], []);
  assert.equal(gate?.worthReadingCountIssue || false, false);
});

test('delivery removes low-value Quick Scan items without leaving a singleton section', () => {
  const references = [
    { ref: 23, title: 'Flowise stops development', excerpt: 'The project stopped development and users can fork the code for migration.', evidenceLevel: 'excerpt' },
    { ref: 32, title: 'Warp Agent ships a standalone CLI', excerpt: 'The CLI runs in any terminal for terminal-heavy developer workflows.', evidenceLevel: 'excerpt' },
    { ref: 49, title: 'Munich funds libexpat maintenance', excerpt: 'The city funds a maintainer for up to six months.', evidenceLevel: 'excerpt' },
    ...Array.from({ length: 17 }, (_, index) => ({
      ref: 100 + index,
      title: `Supporting source ${index + 1}`,
      excerpt: `Concrete engineering boundary ${index + 1}.`,
      evidenceLevel: 'excerpt'
    }))
  ];
  const delivered = prepareRadarDeliveryMarkdown([
    '# 工程动态',
    '## 快速扫过',
    '- **Warp Agent提供独立CLI版本**：可在任意终端中使用，面向重度终端工作流开发者 [32]',
    '- **Flowise停止项目运营**：项目方认为低代码工作流无法适配AI编码Agent带来的复杂度变化，已停止开发，用户可fork代码迁移 [23]',
    '- **开源libexpat获慕尼黑市6个月全职维护资助**：慕尼黑市资助维护者全职维护libexpat，为期最长6个月 [49]'
  ].join('\n'), references, '简体中文');
  const quickBody = delivered.match(/## 快速扫过\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
  const quickLines = quickBody.split('\n').filter((line) => /^[-*]\s+/.test(line.trim()));

  assert.equal(quickLines.length, 2);
  assert.doesNotMatch(delivered, /libexpat/);
  assert.deepEqual(radarQualityGate({
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references
  }, delivered)?.lowValueQuickLines || [], []);

  const singleton = prepareRadarDeliveryMarkdown([
    '# 工程动态',
    '## 快速扫过',
    '- **Flowise停止项目运营**：用户可fork代码迁移 [23]',
    '- **开源libexpat获维护资助**：维护者获得最长6个月资助 [49]'
  ].join('\n'), references, '简体中文');
  assert.doesNotMatch(singleton, /## 快速扫过/);
});

test('delivery grounds relative-year facts and collapses duplicate-source themes', () => {
  const references = [
    {
      ref: 165,
      title: 'Bending Spoons to buy Airtable for $1.28B',
      excerpt: 'At its peak in 2021, Airtable was valued at over $11 billion, but earlier this year its shares traded at a valuation of $4 billion.',
      evidenceLevel: 'excerpt',
      publishedAt: '2026-08-05T00:34:16.000Z'
    },
    {
      ref: 179,
      title: 'Bending Spoons Is Buying Airtable for $1.3B. It Was Valued at $11B in 2021',
      excerpt: '',
      evidenceLevel: 'title_only'
    },
    ...Array.from({ length: 18 }, (_, index) => ({
      ref: 300 + index,
      title: `Supporting engineering source ${index + 1}`,
      excerpt: `A bounded engineering record ${index + 1}.`,
      evidenceLevel: 'excerpt'
    }))
  ];
  const delivered = prepareRadarDeliveryMarkdown([
    '# Airtable收购',
    '## 核心动向',
    '1. Airtable被收购估值大幅回落 [165] [179]',
    '## 重点主题',
    '### Airtable被收购估值大幅回落',
    '> **核心判断：Bending Spoons将以12.8亿美元收购Airtable，Airtable估值较2021年峰值大幅下降 [165] [179]**',
    '- Bending Spoons的收购交易金额为12.8亿美元 [165]',
    '- Airtable在2021年峰值估值超过110亿美元，2026年初二级市场估值约为40亿美元，估值降幅明显 [165]'
  ].join('\n'), references, '简体中文');
  const gate = radarQualityGate({
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references
  }, delivered);

  assert.deepEqual(gate?.unsupportedNumericClaims || [], []);
  assert.deepEqual(gate?.overconfidentEffectClaims || [], []);
  assert.deepEqual(gate?.coreCitationCoverageIssues || [], []);
  assert.doesNotMatch(delivered, /\[179\]/);
});

test('release gate rejects generic existence-only Worth lines', () => {
  const input = {
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references: Array.from({ length: 20 }, (_, index) => ({ ref: index + 1, title: `Evidence ${index + 1}`, excerpt: `Concrete capability ${index + 1}` }))
  };
  const gate = radarQualityGate(input, [
    '## 值得细看',
    '- AMD提交被分析 [1]',
    '- Gemini有延迟情况 [2]',
    '- P2P工具被开发 [3]',
    '- IceCream工具被收录 [4]'
  ].join('\n'));
  assert.equal(gate?.genericWorthExistenceLines.length, 4);
  assert.ok(gate?.failedReasons.some((reason) => /无区分度的空泛存在句/.test(reason)));

  const concreteGate = radarQualityGate(input, [
    '## 值得细看',
    '- Kaggle竞赛评估流程存在不一致性 [5]',
    '- 经期追踪应用存在用户健康数据泄露风险 [6]'
  ].join('\n'));
  assert.deepEqual(concreteGate?.genericWorthExistenceLines, ['- **Kaggle竞赛评估流程存在不一致性** [5]']);

  const delivered = prepareRadarDeliveryMarkdown([
    '# 数据风险',
    '## 核心动向',
    '1. 数据风险 [6]',
    '## 重点主题',
    '### 数据风险',
    '> **核心判断：先核实数据处理边界 [6]**',
    '- 经期追踪应用存在用户健康数据泄露风险 [6]',
    '## 值得细看',
    '- Kaggle竞赛评估流程存在不一致性 [5]',
    '- 经期追踪应用存在用户健康数据泄露风险 [6]'
  ].join('\n'), input.references, '简体中文');
  assert.doesNotMatch(delivered, /Kaggle/);
  assert.match(delivered, /健康数据泄露风险/);
});

test('release gate accepts equivalent billion-dollar translations and grounded singleton navigation', () => {
  const references = [
    { ref: 1, title: 'AWS forecast of 3 billion dollars', excerpt: 'The forecast is 3 billion dollars.', evidenceLevel: 'excerpt' },
    { ref: 2, title: 'AWS estimated bill of $1.7 billion', excerpt: 'Normal usage is below $5.', evidenceLevel: 'excerpt' },
    { ref: 3, title: 'AWS investigating inaccurate billing data', excerpt: 'AWS is investigating inaccurate estimated billing data.', evidenceLevel: 'excerpt' }
  ];
  const delivered = prepareRadarDeliveryMarkdown([
    '# AWS计费数据异常',
    '## 核心动向',
    '1. 用户收到AWS预算警报，预估月成本达30亿美元 [1]',
    '## 重点主题',
    '### AWS计费数据异常',
    '**核心判断：多个用户报告AWS估算账单异常，AWS正在调查 [1] [2] [3]**',
    '- 用户收到AWS预算警报，预估月成本达30亿美元 [1]',
    '- 用户收到AWS账单预估17亿美元，正常使用金额低于5美元 [2]'
  ].join('\n'), references, '简体中文');
  const gate = radarQualityGate({
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references
  }, delivered);

  assert.match(delivered, /^> \*\*核心判断：/m);
  assert.match(delivered, /^1\. AWS 关键边界 \[1\]$/m);
  assert.equal(gate?.unsupportedNumericClaims.length || 0, 0);
  assert.equal(gate?.semanticDuplicateLines.length || 0, 0);
  const converted = radarQualityGate({
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'minimal' },
    references
  }, '- 用户收到AWS账单预估17亿美元，正常使用金额低于5美元 [2]');
  assert.equal(converted?.unsupportedNumericClaims.length || 0, 0);
});

test('release gate accepts localized technical product names in Chinese signal navigation', () => {
  const input = {
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references: Array.from({ length: 20 }, (_, index) => ({
      ref: index + 1,
      title: `LM Studio engineering evidence ${index + 1}`,
      excerpt: `LM Studio Bionic engineering boundary ${index + 1}`,
      evidenceLevel: 'excerpt'
    }))
  };
  const gate = radarQualityGate(input, [
    '# LM Studio Bionic AI代理',
    '## 核心动向',
    '1. LM Studio Bionic AI代理 [1]',
    '## 重点主题',
    '### LM Studio Bionic AI代理',
    '> **核心判断：使用者应先核实LM Studio Bionic的数据范围与隐私边界 [1]**',
    '- 支持编码与文档处理任务 [1]',
    '## 值得细看',
    '- 工程团队记录了部署边界 [2]'
  ].join('\n'));
  assert.equal(gate?.bodyLanguageMismatch || false, false);
});

test('delivery normalizer rebuilds an English partial core for a coherent Chinese multi-source theme', () => {
  const references = [
    {
      ref: 8,
      title: 'SafeAI - Open-Source Static AI Risk Analyzer for AI Agents',
      excerpt: 'SafeAI is an open-source static AI risk analyzer for AI agents.',
      evidenceLevel: 'excerpt'
    },
    {
      ref: 96,
      title: 'Capital One open sources VulnHunter code security tool',
      excerpt: 'VulnHunter uses an agentic reasoning workflow for code vulnerability detection.',
      evidenceLevel: 'excerpt'
    }
  ];
  const delivered = prepareRadarDeliveryMarkdown([
    '# AI Agent安全工具',
    '## 核心动向',
    '1. AI Agent安全与代码安全工具的开源进展 [8] [96]',
    '## 重点主题',
    '### AI Agent安全与代码安全工具的开源进展',
    '> **核心判断：SafeAI - Open-Source Static AI Risk Analyzer for AI Agents [8]**',
    '- SafeAI是开源静态AI风险分析工具，针对AI Agent [8]',
    '- Capital One宣布开源AI代码安全工具VulnHunter，采用代理推理工作流 [96]',
    '## 值得细看',
    '- 安全团队可进一步核实两项工具的集成范围 [8]'
  ].join('\n'), references, '简体中文');

  assert.match(delivered, /^### SafeAI与VulnHunter 安全检测对比$/m);
  assert.match(delivered, /^> \*\*核心判断：[^\n]+\[8\] \[96\]\*\*$/m);
  assert.doesNotMatch(delivered, /核心判断：SafeAI - Open-Source/);
  assert.equal(radarQualityGate({
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references
  }, delivered)?.bodyLanguageMismatch || false, false);
});

test('bootstraps one localized Worth section only from eligible reference-derived facts', () => {
  const references = [
    { ref: 1, title: 'Launch HN: Sentinel (Batch A) – AI security monitoring', excerpt: 'Provides visibility and runtime security monitoring for AI apps.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 2, title: 'CodeGuard agentic code security tool', excerpt: 'Agentic code security and vulnerability detection workflow.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 3, title: 'Pre-Authentication RCE in CMS Core', excerpt: 'A pre-authentication remote code execution vulnerability.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 4, title: 'ModelSwitch supports local and cloud models', excerpt: 'Supports local model and cloud model switching.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 5, title: 'Vector benchmark reduces inference latency', excerpt: 'A performance benchmark records inference latency and memory usage.', evidenceLevel: 'excerpt', lowValueReasons: [] }
  ];
  const scenarios = [
    ['简体中文', '# 工程更新\n\n## 核心动向\n1. **已核验信号**记录边界 [9]', '值得细看'],
    ['简体中文', '# 工程更新\n\n## 核心动向\n1. **已核验信号**记录边界 [9]\n\n## 快速扫过\n- **补充信号**记录边界 [10]', '值得细看'],
    ['简体中文', '# 工程更新\n\n## 核心动向\n1. **已核验信号**记录边界 [9]\n\n## 值得细看\n\n## 快速扫过\n- **补充信号**记录边界 [10]', '值得细看'],
    ['English', '# Engineering Updates\n\n## Key Signals\n1. **Verified signal** records a boundary [9]', 'Worth Reading'],
    ['English', '# Engineering Updates\n\n## Key Signals\n1. **Verified signal** records a boundary [9]\n\n## Worth Reading\n\n## Quick Scan\n- **Additional signal** records a boundary [10]', 'Worth Reading']
  ];

  scenarios.forEach(([language, source, heading]) => {
    const filled = appendSafeRadarWorthLines(source, references, 5, language);
    const worth = filled.match(/##\s+(?:值得细看|Worth Reading)\s*\n([\s\S]*?)(?=\n##\s+|$)/i)?.[1] || '';
    assert.equal((filled.match(new RegExp(`^## ${heading}$`, 'gm')) || []).length, 1);
    assert.equal((worth.match(/^[-*]\s+/gm) || []).length, 5);
    assert.equal(new Set([...worth.matchAll(/\[(\d+)\]/g)].map((item) => item[1])).size, 5);
    assert.doesNotMatch(worth, /原文条目|公开记录|original item|published record/i);
    if (/快速扫过|Quick Scan/.test(source)) {
      assert.ok(filled.indexOf(`## ${heading}`) < Math.max(filled.indexOf('## 快速扫过'), filled.indexOf('## Quick Scan')));
    }
  });

  const ineligible = [
    { ...references[0], evidenceLevel: 'title_only' },
    { ...references[1], lowValueReasons: ['low-value'] }
  ];
  const unchanged = '# 工程更新\n\n## 核心动向\n1. **已核验信号**记录边界 [9]';
  assert.equal(appendSafeRadarWorthLines(unchanged, ineligible, 5, '简体中文'), unchanged);

  const ordinaryDetector = appendSafeRadarWorthLines(unchanged, [{
    ref: 6,
    title: 'SafeScan code vulnerability detector',
    excerpt: 'A code vulnerability detection tool for source repositories.',
    evidenceLevel: 'excerpt',
    lowValueReasons: []
  }], 1, '简体中文');
  assert.match(ordinaryDetector, /SafeScan提供代码漏洞检测工具/);
  assert.doesNotMatch(ordinaryDetector, /SafeScan AI代码漏洞检测工具/);
});

test('keeps adjacent Radar sections isolated for Chinese and English LF or CRLF input', () => {
  const references = [
    { ref: 1, title: 'Traceforce AI application security monitor', excerpt: 'Provides runtime security monitoring for AI apps.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 2, title: 'VulnHunter code vulnerability detector', excerpt: 'Provides code vulnerability detection for repositories.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 3, title: 'WordPress Core pre-authentication RCE', excerpt: 'A pre-authentication remote code execution vulnerability.', evidenceLevel: 'excerpt', lowValueReasons: [] }
  ];

  for (const language of ['简体中文', 'English']) {
    for (const eol of ['\n', '\r\n']) {
      const headings = language === 'English'
        ? { title: 'Release Radar', signals: 'Key Signals', themes: 'Key Themes', worth: 'Worth Reading', quick: 'Quick Scan' }
        : { title: '发布雷达', signals: '核心动向', themes: '重点主题', worth: '值得细看', quick: '快速扫过' };
      const emptyThemes = [
        `# ${headings.title}`,
        `## ${headings.signals}`,
        '',
        `## ${headings.themes}`,
        '',
        `## ${headings.worth}`,
        '- **Existing source note** [8]',
        `## ${headings.quick}`,
        '- **Quick source note** [9]'
      ].join(eol);
      assert.equal(
        repairOrphanRadarThemePrefix(emptyThemes, references, language),
        emptyThemes,
        `${language} ${JSON.stringify(eol)} orphan repair crossed an H2 boundary`
      );
      assert.equal(
        rebuildRadarKeySignalsFromThemes(emptyThemes, language, references),
        emptyThemes,
        `${language} ${JSON.stringify(eol)} signal rebuild consumed Worth Reading as a theme`
      );
      const emptyThemeGate = radarQualityGate({
        references: Array.from({ length: 20 }, (_, index) => ({ ref: index + 1 })),
        view: 'articles',
        settings: { style: 'detailed' },
        outputLanguage: language
      }, emptyThemes);
      assert.equal(emptyThemeGate?.themeCount, 0);

      const emptyWorth = [
        `# ${headings.title}`,
        `## ${headings.worth}`,
        '',
        `## ${headings.quick}`,
        '- **Quick source note** [9]',
        '- **Second quick source note** [10]'
      ].join(eol);
      const filled = appendSafeRadarWorthLines(emptyWorth, references, 3, language);
      const normalized = filled.replace(/\r\n/g, '\n');
      const quickBody = normalized.match(/##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\n([\s\S]*)$/i)?.[1] || '';
      const worthBody = normalized.match(/##[ \t]+(?:值得细看|Worth Reading)[ \t]*\n([\s\S]*?)(?=\n##[ \t]+|$)/i)?.[1] || '';
      assert.equal(quickBody, '- **Quick source note** [9]\n- **Second quick source note** [10]');
      assert.equal((worthBody.match(/^[-*]\s+/gm) || []).length, 3);
      assert.equal(new Set([...worthBody.matchAll(/\[(\d+)\]/g)].map((match) => match[1])).size, 3);
    }
  }
});

test('rebuilds three key signals as non-duplicative navigation to three themes', () => {
  const report = [
    '# 安全、模型与数据库',
    '## 核心动向',
    '1. WordPress漏洞需要立即修复 [1]',
    '2. 旧服务器可以运行模型 [3]',
    '3. 数据库发布迁移工具 [5]',
    '## 重点主题',
    '### 高危安全漏洞披露',
    '> **核心判断：安全团队应核实影响范围。** [1] [2]',
    '- **WordPress插件存在命令注入漏洞**，可实时发现一个没有标点且远远超过限制的中文事实说明用于验证不会裸截断 [1]',
    '- **CISA目录新增已利用漏洞**，unauthenticated command injection affects the vulnerable service without authentication [2]',
    '### 低资源模型部署',
    '> **核心判断：部署团队应核实配置边界。** [3] [4]',
    '- **旧Xeon服务器完成模型推理** [3]',
    '- **小型MoE模型发布部署说明** [4]',
    '### 数据库迁移兼容',
    '> **核心判断：运维团队应核实迁移边界。** [5] [6]',
    '- **数据库发布迁移检查工具** [5]',
    '- **缓存服务更新兼容说明** [6]'
  ].join('\n');

  const rebuilt = rebuildRadarKeySignalsFromThemes(report);
  const contract = radarCoreSignalContractIssues(rebuilt);
  const rebuiltSignals = rebuilt.match(/## 核心动向\n([\s\S]*?)(?=\n## 重点主题)/)?.[1] || '';
  assert.match(rebuilt, /^# 漏洞修复、模型部署、数据迁移$/m);
  assert.match(rebuilt, /^1\. \*\*高危安全漏洞披露\*\*：.*WordPress.*CISA.*维护团队可据此对照两项漏洞的公开事实，再决定修复顺序 \[1\] \[2\]$/m);
  assert.match(rebuilt, /^2\. \*\*低资源模型部署\*\*：.*Xeon.*MoE.*模型团队可据此对照两项公开事实，再决定测试顺序 \[3\] \[4\]$/m);
  assert.match(rebuilt, /^3\. \*\*数据库迁移兼容\*\*：.*数据库.*缓存.*数据团队可据此对照两项公开事实，再决定核验顺序 \[5\] \[6\]$/m);
  assert.deepEqual(contract, { duplicateLines: [], navigationIssues: [] });
  rebuiltSignals.split(/\r?\n/).filter(Boolean).forEach((line) => assert.ok(line.length <= 120));
  const databaseCore = rebuilt.match(/^> \*\*核心判断：[^\n]+\[5\] \[6\]$/m)?.[0] || '';
  assert.ok(databaseCore.length <= 110);
  assert.doesNotMatch(databaseCore, /发布迁移检查工具.*更新兼容说明/);
  assert.match(rebuiltSignals, /可实时发现一个没有标点且远远超过限制的中文事实说明用于验证不会裸截断/);
  assert.match(rebuiltSignals, /CISA目录新增已利用漏洞/);
  assert.doesNotMatch(rebuiltSignals, /unauthenticated command inject(?!ion)/);
  assert.doesNotMatch(rebuilt.match(/^> \*\*核心判断：[^\n]+\[1\] \[2\]$/m)?.[0] || '', /unauthenticated command inject(?!ion)/);
});

test('localizes unfamiliar model evidence without conflating open models and open weights', () => {
  const report = [
    '# 模型评估、安全工具与漏洞修复',
    '## 核心动向',
    '1. **旧模型动向** [1] [2]',
    '2. **旧安全动向** [3] [4]',
    '3. **旧漏洞动向** [5] [6]',
    '## 重点主题',
    '### 开源多模态模型评估',
    '> **核心判断：需要核实模型能力。** [1] [2]',
    '- **Nebula-X open multimodal model** [1]',
    '- **Orchid open-weights multimodal model** [2]',
    '### AI安全工具评估',
    '> **核心判断：需要核实工具边界。** [3] [4]',
    '- **Capital One开源SentinelNova** [3]',
    '- **ArcLight发布代码安全检测工具** [4]',
    '### 漏洞修复优先级',
    '> **核心判断：需要核实漏洞范围。** [5] [6]',
    '- **供应链预认证远程代码执行漏洞** [5]',
    '- **依赖未认证命令注入漏洞已列入CISA KEV** [6]'
  ].join('\n');
  const rebuilt = rebuildRadarKeySignalsFromThemes(report, '简体中文', [
    { ref: 1, title: 'Nebula-X: Open 4T-class model', excerpt: 'An open model with native multimodality.' },
    { ref: 2, title: 'Orchid: Our Open-Weights Model', excerpt: 'An open-weights multimodal model available to fine-tune.' },
    { ref: 3, title: 'SentinelNova security monitor', excerpt: 'AI security monitoring.' },
    { ref: 4, title: 'ArcLight code security detector', excerpt: 'Code vulnerability detection.' },
    { ref: 5, title: 'Supply-chain pre-authentication RCE', excerpt: 'Pre-authentication remote code execution.' },
    { ref: 6, title: 'Dependency command injection in CISA KEV', excerpt: 'Unauthenticated command injection added to CISA KEV.' }
  ]);
  const roleText = [
    rebuilt.match(/## 核心动向\n([\s\S]*?)(?=\n## 重点主题)/)?.[1] || '',
    ...rebuilt.match(/^> \*\*核心判断：[^\n]+$/gm) || []
  ].join('\n');
  const firstSignal = rebuilt.match(/^1\. [^\n]+$/m)?.[0] || '';
  const firstCore = rebuilt.match(/^> \*\*核心判断：[^\n]+\[1\] \[2\]$/m)?.[0] || '';

  assert.match(rebuilt, /Nebula-X提供开放原生多模态模型/);
  assert.doesNotMatch(rebuilt, /Nebula-X提供开放4T级原生多模态模型/);
  assert.doesNotMatch(rebuilt, /Nebula-X开源权重/);
  assert.match(rebuilt, /Orchid提供开源权重多模态模型/);
  assert.match(rebuilt, /Capital One开源SentinelNova/);
  assert.doesNotMatch(roleText, /\b(?:[A-Za-z][A-Za-z0-9'’+.-]*\s+){5,}[A-Za-z][A-Za-z0-9'’+.-]*\b/);
  assert.match(firstSignal, /Nebula-X.*Orchid/);
  assert.match(firstCore, /Nebula-X.*Orchid/);
  assert.ok(firstCore.length < firstSignal.length);
  assert.deepEqual(radarCoreSignalContractIssues(rebuilt), { duplicateLines: [], navigationIssues: [] });
});

test('atomically recovers Radar themes after factual cleanup would leave an incomplete report', () => {
  const report = [
    '# AI Agent安全与工具动态',
    '## 核心动向',
    '1. Traceforce发布AI应用安全监控工具 [1]',
    '2. Reynard浏览器采用Gecko引擎 [4]',
    '3. Qwen3.6-35B聚焦本地部署 [2]',
    '## 重点主题',
    '### AI Agent安全与企业级工具',
    '> **核心判断：安全团队应分别核实这些来源的影响范围与防护边界** [1] [3] [30]',
    '- **Traceforce发布企业级AI安全监控工具** [1]',
    '- **LM Studio推出AI代理工具Bionic** [3]',
    '- **Capital One发布AI代码安全工具VulnHunter** [30]',
    '- **Reynard浏览器采用Gecko引擎** [4]',
    '- **Qwen3.6-35B聚焦本地部署** [2]',
    '- **Apple Game Porting Toolkit 4 beta发布** [5]',
    '### 模块化Rust框架与编解码工具',
    '> **核心判断：Topcoat、Mojibake与misa77分别发布开源工具** [23] [35] [89]',
    '- **Topcoat是模块化Rust全栈框架** [23]',
    '- **Mojibake是C语言Unicode库** [35]',
    '- **misa77是解压codec** [89]',
    '## 值得细看',
    '- **微软发布安全补丁** [60]'
  ].join('\n');
  const references = [
    { ref: 1, title: 'Launch HN: Traceforce – Security monitoring for AI apps', excerpt: 'Traceforce provides runtime security monitoring for AI apps.', lowValueReasons: [] },
    { ref: 2, title: 'Show HN: Qwen3.6-35B on a 16 GB M1 Pro with SSD-streamed MoE', excerpt: 'A measured inference experiment on Apple Silicon with adaptive SSD streaming.', lowValueReasons: [] },
    { ref: 3, title: 'LM Studio Bionic: the AI agent for open models', excerpt: 'Users can use local models or switch to open-source models in the cloud.', lowValueReasons: [] },
    { ref: 4, title: 'Reynard Gecko browser', excerpt: 'browser compatibility', lowValueReasons: [] },
    { ref: 5, title: 'Game Porting Toolkit 4 beta', excerpt: 'Game Porting Toolkit 4 beta for Mac game porting', lowValueReasons: [] },
    { ref: 6, title: 'Small model runs on M1 hardware', excerpt: 'The model runs inference on M1 hardware.', lowValueReasons: [] },
    { ref: 7, title: 'Open-weights MoE multimodal model', excerpt: 'An open-weights multimodal MoE model is available for fine-tuning.', lowValueReasons: [] },
    { ref: 8, title: 'AI Agent rejects unauthorized tools', excerpt: 'agentic tool execution permission boundary', lowValueReasons: [] },
    { ref: 9, title: 'MCP Agent adds approval allowlist', excerpt: 'AI Agent tool call approval', lowValueReasons: [] },
    { ref: 23, title: 'Topcoat Rust framework release', excerpt: 'The project released a Rust developer framework.', lowValueReasons: [] },
    { ref: 30, title: 'VulnHunter agentic security tool', excerpt: 'VulnHunter released an AI code security and vulnerability detection tool.', lowValueReasons: [] },
    { ref: 35, title: 'Mojibake Unicode library release', excerpt: 'The project released a Unicode library.', lowValueReasons: [] },
    { ref: 60, title: 'Microsoft security patches', excerpt: 'security fixes', lowValueReasons: [] },
    { ref: 89, title: 'misa77 codec', excerpt: 'compression codec', lowValueReasons: [] },
    ...Array.from({ length: 16 }, (_, index) => ({
      ref: 100 + index,
      title: `Reference ${index}`,
      excerpt: 'general release note',
      lowValueReasons: []
    }))
  ];
  const input = {
    view: 'all',
    outputLanguage: '简体中文',
    settings: { style: 'detailed' },
    references
  };
  const issues = [
    { id: '5:重点主题:AI Agent安全与企业级工具', text: '### AI Agent安全与企业级工具', code: 'EVIDENCE_MISMATCH' },
    { id: '10:重点主题:AI Agent安全与企业级工具', text: '- **Reynard浏览器采用Gecko引擎** [4]', code: 'THEME_DECISION_MISMATCH' },
    { id: '11:重点主题:AI Agent安全与企业级工具', text: '- **Qwen3.6-35B聚焦本地部署** [2]', code: 'THEME_DECISION_MISMATCH' },
    { id: '12:重点主题:AI Agent安全与企业级工具', text: '- **Apple Game Porting Toolkit 4 beta发布** [5]', code: 'THEME_DECISION_MISMATCH' }
  ];

  const recovered = recoverRadarAfterFactualIssues(input, report, issues, '简体中文');
  const keyThemes = recovered.match(/## 重点主题\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
  assert.equal((keyThemes.match(/^### /gm) || []).length, 3, recovered);
  assert.doesNotMatch(recovered, /\[0\]|待替换主题|Replacement theme|Placeholder/i);
  assert.doesNotMatch(keyThemes, /模块化Rust框架与编解码工具/);
  assert.doesNotMatch(keyThemes, /Reynard浏览器|Game Porting Toolkit/);
  assert.match(keyThemes, /### 本地模型部署/);
  assert.match(keyThemes, /Qwen3\.6-35B.*\[2\]/);
  assert.match(recovered, /Traceforce.*\[1\]/);
  assert.doesNotMatch(recovered, /核心判断：SSD与Small/);
  assert.doesNotMatch(recovered, /核心判断：Agent与Agent/);
  assert.deepEqual(radarCoreSignalContractIssues(recovered), { duplicateLines: [], navigationIssues: [] });
  assert.equal(radarQualityGate(input, recovered), null);

  const orphaned = report.replace(/^### AI Agent安全与企业级工具\n/m, '');
  const orphanRecovered = recoverRadarAfterFactualIssues(input, orphaned, [], '简体中文');
  assert.doesNotMatch(orphanRecovered, /待替换主题|Replacement theme/);
  assert.equal((orphanRecovered.match(/^### /gm) || []).length, 3);
  assert.equal(radarQualityGate(input, orphanRecovered), null);
});

test('keeps rejected atomic Radar claims sticky until their text or evidence changes', async () => {
  const originalFetch = global.fetch;
  const evidence = [
    ['traceforce', 'Traceforce releases enterprise AI Agent security monitor', 'Traceforce发布企业级AI应用安全监控与MCP渗透检测工具'],
    ['qwen', 'Qwen3.6-35B model on M1 hardware', 'Qwen在受限M1硬件上的本地模型推理'],
    ['bionic', 'LM Studio releases Bionic AI Agent', 'LM Studio推出AI Agent工具运行时Bionic'],
    ['reynard', 'Reynard Gecko browser', '浏览器兼容边界'],
    ['gptk', 'Apple releases Game Porting Toolkit 4 beta', 'Apple发布Mac游戏移植开发工具Game Porting Toolkit 4 beta'],
    ['small-model', 'Small model runs on M1 hardware', '小模型本地硬件推理兼容'],
    ['moe', 'MoE model for constrained hardware', 'MoE模型部署性能边界'],
    ['agent-deny', 'AI Agent rejects unauthorized tools', 'Agent拒绝未授权工具调用'],
    ['agent-allow', 'MCP Agent adds approval allowlist', 'Agent工具调用审批白名单'],
    ['topcoat', 'Topcoat Rust framework', 'Rust编程语言Web框架'],
    ['vulnhunter', 'Capital One releases VulnHunter agentic security tool', 'Capital One发布AI代码安全与漏洞检测工具VulnHunter'],
    ['mojibake', 'Mojibake Unicode library written in C', 'C programming language Unicode library'],
    ['patches', 'Microsoft releases security patches', '微软发布安全漏洞修复补丁'],
    ['codec', 'misa77 compression codec', '压缩编解码实现']
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-r38-atomic-recheck-'));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({
    ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model', outputLanguage: '简体中文' },
    brief: { style: 'deep', maxUnread: 200, focusTopics: [], mutedTopics: [], forumCommentEnhancement: false }
  });
  authorizeAi(service, 'brief');
  const feed = service.store.upsertFeed({
    category: '工程',
    title: 'R38 Recovery Feed',
    xmlUrl: 'https://example.com/r38-recovery.xml',
    type: 'articles'
  });
  const records = [
    ...evidence.map(([id, title, text], index) => ({ id, title, text, index })),
    ...Array.from({ length: 181 }, (_, index) => ({
      id: `filler-${index}`,
      title: `发布权限边界记录 ${index + 1}`,
      text: `发布权限边界记录 ${index + 1} 说明具体授权与交付范围`,
      index: evidence.length + index
    })),
    ...[
      ['signing', '安装包签名验收记录', '安装包签名验收记录说明证书链与entitlement边界'],
      ['migration', '数据迁移回滚演练', '数据迁移回滚演练说明恢复时间与数据一致性'],
      ['offline', '离线缓存容量测试', '离线缓存容量测试说明磁盘预算与淘汰阈值'],
      ['a11y', '键盘导航无障碍审计', '键盘导航无障碍审计说明焦点顺序与读屏结果'],
      ['crash', '崩溃恢复观测记录', '崩溃恢复观测记录说明重启恢复路径与丢失边界']
    ].map(([id, title, text], offset) => ({
      id: `worth-${id}`,
      title,
      text,
      index: evidence.length + 181 + offset
    }))
  ];
  service.store.upsertEntries(feed.id, records.map((record) => ({
    id: `r38-${record.id}`,
    title: record.title,
    type: 'articles',
    sourceTitle: 'R38 Recovery Feed',
    publishedAt: new Date(Date.UTC(2026, 6, 18) - record.index * 1000).toISOString(),
    link: `https://example.com/r38/${record.id}`,
    summary: record.text,
    text: record.text,
    body: []
  })));
  const input = buildDailyBriefInput({
    entries: service.data.entries,
    feeds: service.data.feeds,
    categories: service.data.categories,
    settings: service.data.settings,
    view: 'articles',
    limit: 200
  });
  const refFor = (id) => input.references.find((reference) => reference.id === `r38-${id}`)?.ref;
  const refs = Object.fromEntries(evidence.map(([id]) => [id, refFor(id)]));
  assert.equal(Object.values(refs).every(Number.isInteger), true);
  const report = [
    '# AI Agent安全与工具动态',
    '## 核心动向',
    `1. Traceforce发布AI应用安全监控工具 [${refs.traceforce}]`,
    `2. Reynard浏览器采用Gecko引擎 [${refs.reynard}]`,
    `3. Qwen3.6-35B聚焦本地部署 [${refs.qwen}]`,
    '## 重点主题',
    '### AI Agent安全与企业级工具',
    `> **核心判断：安全团队应分别核实这些来源的影响范围与防护边界** [${refs.traceforce}] [${refs.bionic}] [${refs.vulnhunter}]`,
    `- **Traceforce发布企业级AI安全监控工具** [${refs.traceforce}]`,
    `- **LM Studio推出AI代理工具Bionic** [${refs.bionic}]`,
    `- **Capital One发布AI代码安全工具VulnHunter** [${refs.vulnhunter}]`,
    `- **Reynard浏览器采用Gecko引擎** [${refs.reynard}]`,
    `- **Qwen3.6-35B聚焦本地部署** [${refs.qwen}]`,
    `- **Apple Game Porting Toolkit 4 beta发布** [${refs.gptk}]`,
    '### 模块化Rust框架与编解码工具',
    `> **核心判断：Topcoat、Mojibake与misa77分别发布开源工具** [${refs.topcoat}] [${refs.mojibake}] [${refs.codec}]`,
    `- **Topcoat是模块化Rust全栈框架** [${refs.topcoat}]`,
    `- **Mojibake是C语言Unicode库** [${refs.mojibake}]`,
    `- **misa77是解压codec** [${refs.codec}]`,
    '### 开源模型与安全补丁',
    `> **核心判断：模型团队与安全团队应共同核实开源部署和修复范围** [${refs['small-model']}] [${refs.moe}] [${refs.patches}]`,
    `- **小模型支持M1硬件部署** [${refs['small-model']}]`,
    `- **MoE模型支持受限硬件推理** [${refs.moe}]`,
    `- **微软发布安全补丁** [${refs.patches}]`,
    '## 值得细看',
    '- **崩溃恢复观测记录**适合核对重启恢复路径与数据丢失边界 [1]',
    '- **键盘导航无障碍审计**适合复核焦点顺序与读屏结果 [2]',
    '- **离线缓存容量测试**适合评估磁盘预算与淘汰阈值 [3]',
    '- **数据迁移回滚演练**适合验证恢复时间与数据一致性 [4]',
    '- **安装包签名验收记录**适合检查证书链与entitlement边界 [5]'
  ].join('\n');
  assert.doesNotMatch(report, /Release note/);
  const expectedAtomic = recoverRadarAfterFactualIssues(input, report, [], '简体中文');
  assert.equal(radarQualityGate(input, expectedAtomic), null);
  const atomicPhase = 'final-atomic-factual-structure-recovery';
  const recheckPhase = 'final-atomic-factual-structure-recovery-recheck-1';
  const disputePhase = 'final-atomic-factual-structure-recovery-dispute-recheck';
  const cleanupPhase = 'final-atomic-factual-structure-recovery-cleanup-recheck';
  const runScenario = async (issuePhases, options = {}) => {
    const verificationPhases = [];
    const verificationPayloads = [];
    const emittedIssues = new Set();
    let factualRepairCalls = 0;
    global.fetch = async (_url, request) => {
      const body = JSON.parse(request.body);
      const payload = JSON.parse(body.messages[1].content);
      let content = options.generatedContent || report;
      if (payload.kind === 'tidings-ai-radar-batch-input') content = `- 批次候选 [${payload.references[0]?.ref || 1}]`;
      if (payload.kind === 'tidings-ai-radar-claim-verification-input') {
        verificationPhases.push(payload.phase);
        verificationPayloads.push(payload);
        if (payload.mode === 'editorial') {
          content = emptyRadarEditorialVerdicts(payload);
        } else {
          let issues = [];
          const shouldReject = payload.phase === 'final-single-source-theme-replacement'
            || issuePhases.has(payload.phase);
          if (shouldReject && (options.allowMultipleIssuePayloads || !emittedIssues.has(payload.phase))) {
            const selectedIndexes = typeof options.issueIndexes === 'function'
              ? options.issueIndexes(payload)
              : null;
            const worthIndex = payload.lines.findIndex((line) => line.section === '值得细看' && /^[-*]\s+/.test(line.text));
            const fallbackIndex = worthIndex >= 0
              ? worthIndex
              : payload.lines.findIndex((line) => !line.heading && /^[-*]\s+/.test(line.text));
            const indexes = Array.isArray(selectedIndexes) ? selectedIndexes : [fallbackIndex];
            indexes.filter((index) => index >= 0).forEach((index) => {
              const code = options.issueCodeForIndex?.(payload, index) || 'EVIDENCE_MISMATCH';
              issues.push({ index, code, reason: `模拟 ${payload.phase} 核验争议` });
            });
            if (issues.length) {
              emittedIssues.add(payload.phase);
            }
          }
          content = JSON.stringify({ issues });
        }
      } else if (payload.kind === 'tidings-ai-radar-factual-line-repair-input'
        && typeof options.repairLines === 'function') {
        factualRepairCalls += 1;
        content = JSON.stringify({ lines: options.repairLines(payload, factualRepairCalls) });
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 1 } })
      };
    };
    try {
      const result = await service.generateUnreadBrief({ view: 'articles', limit: 200 });
      return { result, verificationPhases, verificationPayloads, emittedIssues, factualRepairCalls };
    } catch (error) {
      return { error, verificationPhases, verificationPayloads, emittedIssues, factualRepairCalls };
    }
  };
  try {
    const positive = await runScenario(new Set([atomicPhase]));
    assert.equal(positive.error, undefined);
    const atomicAttempt = positive.result.brief.promptInput.qualityAttempts
      .find((attempt) => attempt.phase === 'final-atomic-factual-structure-recovery');
    const recheckAttempt = positive.result.brief.promptInput.qualityAttempts
      .find((attempt) => attempt.phase === recheckPhase);
    const disputeAttempt = positive.result.brief.promptInput.qualityAttempts
      .find((attempt) => attempt.phase === disputePhase);
    assert.equal(positive.emittedIssues.has('final-single-source-theme-replacement'), true);
    assert.equal(positive.emittedIssues.has(atomicPhase), true);
    assert.equal(atomicAttempt?.accepted, false);
    assert.equal(atomicAttempt?.factualIssuesAfter, 1);
    assert.equal(atomicAttempt?.issueSamples?.length, 1);
    assert.equal(recheckAttempt?.accepted, false);
    assert.equal(recheckAttempt?.factualIssuesAfter, 1);
    assert.equal(disputeAttempt, undefined);
    assert.equal(positive.verificationPhases.includes(cleanupPhase), true);
    const cleanupAttempt = positive.result.brief.promptInput.qualityAttempts
      .find((attempt) => attempt.phase === cleanupPhase);
    assert.equal(cleanupAttempt?.accepted, true);
    assert.equal(cleanupAttempt?.factualIssuesAfter, 0);
    assert.equal(radarQualityGate(input, positive.result.brief.markdown), null);
    assert.equal((positive.result.brief.markdown.match(/^###\s+/gm) || []).length, 3);
    assert.equal(positive.result.brief.promptInput.qualityPassed, true);
    const positivePersistedAttempt = positive.result.brief.promptInput.qualityAttempts
      .filter((attempt) => attempt.phase === 'final-persisted-candidate-verification').at(-1);
    assert.equal(positivePersistedAttempt?.phase, 'final-persisted-candidate-verification');
    assert.ok(positivePersistedAttempt?.stickyRejectionsObserved >= 1);
    assert.equal(positivePersistedAttempt?.activeStickyRejections, 0);
    assert.deepEqual(positivePersistedAttempt?.stickyIssueSamples, []);

    const originalTarget = `- **Traceforce发布企业级AI安全监控工具** [${refs.traceforce}]`;
    const changedCore = `> **核心判断：安全团队应分别核实这些工具的防护边界！** [${refs.vulnhunter}] [${refs.bionic}] [${refs.traceforce}]`;
    const formatVariant = `9. __Traceforce发布企业级AI安全监控工具__， [${refs.traceforce}]`;
    const changedTarget = `- **Traceforce发布AI应用安全监控与MCP渗透检测工具** [${refs.traceforce}]`;
    const orderedCore = `> **核心判断：模型团队与安全团队应共同核实开源部署和修复范围** [${refs['small-model']}] [${refs.moe}] [${refs.patches}]`;
    const reorderedCoreVariant = `> **核心判断：模型团队与安全团队应共同核实开源部署和修复范围！** [${refs.patches}] [${refs['small-model']}] [${refs.moe}]`;
    const changedCoreRefs = `> **核心判断：模型团队与安全团队应共同核实开源部署和修复范围！** [${refs.patches}] [${refs['small-model']}]`;
    let targetRepairRound = 0;
    let orderedCoreRepairRound = 0;
    let stickyIssuesEmitted = false;
    const variantScenario = await runScenario(new Set(['repair-1']), {
      allowMultipleIssuePayloads: true,
      issueIndexes: (payload) => {
        if (payload.phase !== 'repair-1') return [];
        stickyIssuesEmitted = true;
        return payload.lines.flatMap((line, index) => (
          line.text === originalTarget
            || line.text === orderedCore
            || /^>\s*\*\*核心判断：安全团队应分别核实这些来源/.test(line.text)
            ? [index]
            : []
        ));
      },
      issueCodeForIndex: (payload, index) => (
        payload.lines[index]?.text === originalTarget || payload.lines[index]?.text === orderedCore
          ? 'EVIDENCE_MISMATCH'
          : 'THEME_DECISION_MISMATCH'
      ),
      repairLines: (payload) => payload.lines.flatMap((line) => {
        if (line.text.includes('Traceforce发布企业级AI安全监控工具')) {
          targetRepairRound += 1;
          return [{ index: line.index, text: targetRepairRound >= 2 ? changedTarget : formatVariant }];
        }
        if (stickyIssuesEmitted
          && (line.text === orderedCore || line.text.includes('模型团队与安全团队应共同核实开源部署和修复范围'))) {
          orderedCoreRepairRound += 1;
          return [{ index: line.index, text: orderedCoreRepairRound >= 2 ? changedCoreRefs : reorderedCoreVariant }];
        }
        if (/^>\s*\*\*核心判断：安全团队应分别核实这些来源/.test(line.text)) {
          return [{ index: line.index, text: changedCore }];
        }
        return [];
      })
    });
    assert.equal(variantScenario.error, undefined);
    const variantAttempts = variantScenario.result.brief.promptInput.qualityAttempts;
    assert.equal(variantAttempts.find((attempt) => attempt.phase === 'claim-verification-1')?.factualIssues, 3);
    assert.equal(variantAttempts.find((attempt) => attempt.phase === 'claim-verification-2')?.factualIssues, 2);
    assert.equal(variantAttempts.find((attempt) => attempt.phase === 'claim-verification-3')?.factualIssues, 0);
    const firstTargetPayload = variantScenario.verificationPayloads.find((payload) => (
      payload.phase === 'repair-1' && payload.lines.some((line) => line.text === originalTarget)
    ));
    const stickyVariantPayload = variantScenario.verificationPayloads.find((payload) => (
      payload.phase === 'repair-2' && payload.lines.some((line) => line.text.includes('Traceforce发布企业级AI安全监控工具'))
    ));
    assert.ok(firstTargetPayload);
    assert.ok(stickyVariantPayload);
    const firstTargetRecord = firstTargetPayload.lines.find((line) => line.text === originalTarget);
    const stickyVariantRecord = stickyVariantPayload.lines.find((line) => line.text.includes('Traceforce发布企业级AI安全监控工具'));
    assert.notEqual(firstTargetRecord.coreJudgment, stickyVariantRecord.coreJudgment);
    assert.equal(stickyVariantRecord.coreJudgment, changedCore);
    const stickyCorePayload = variantScenario.verificationPayloads.find((payload) => (
      payload.phase === 'repair-2' && payload.lines.some((line) => line.text === reorderedCoreVariant)
    ));
    const releasedCorePayload = variantScenario.verificationPayloads.find((payload) => (
      payload.phase === 'repair-3' && payload.lines.some((line) => line.text === changedCoreRefs)
    ));
    assert.ok(stickyCorePayload);
    assert.ok(releasedCorePayload);
    assert.match(variantScenario.result.brief.markdown, /Traceforce发布AI应用安全监控与MCP渗透检测工具/);
    assert.doesNotMatch(variantScenario.result.brief.markdown, /Traceforce发布企业级AI安全监控工具/);
    const variantPersistedAttempt = variantAttempts
      .filter((attempt) => attempt.phase === 'final-persisted-candidate-verification').at(-1);
    assert.equal(variantPersistedAttempt?.phase, 'final-persisted-candidate-verification');
    assert.ok(variantPersistedAttempt?.stickyRejectionsObserved >= 1);
    assert.equal(variantPersistedAttempt?.activeStickyRejections, 0);
    assert.deepEqual(variantPersistedAttempt?.stickyIssueSamples, []);

    const briefCountBeforeReintroduction = service.data.briefs.length;
    const deleteReport = report.replace(`\n- **微软发布安全补丁** [${refs.patches}]`, '');
    const deletedThenReintroduced = await runScenario(new Set(['repair-1']), {
      generatedContent: deleteReport,
      allowMultipleIssuePayloads: true,
      issueIndexes: (payload) => payload.phase === 'repair-1'
        ? payload.lines.flatMap((line, index) => line.text === `- **小模型支持M1硬件部署** [${refs['small-model']}]` ? [index] : [])
        : [],
      repairLines: () => []
    });
    assert.equal(deletedThenReintroduced.error?.code, 'RADAR_QUALITY_FAILED');
    const deletedAttempts = deletedThenReintroduced.error.qualityAttempts;
    assert.equal(deletedAttempts.find((attempt) => attempt.phase === 'claim-verification-1')?.factualIssues, 1);
    assert.equal(deletedAttempts.some((attempt) => attempt.phase === 'claim-verification-2'), false);
    const targetOccurrences = deletedThenReintroduced.verificationPayloads.flatMap((payload) => (
      payload.lines
        .filter((line) => line.text === `- **小模型支持M1硬件部署** [${refs['small-model']}]`)
        .map(() => payload.phase)
    ));
    assert.ok(targetOccurrences.filter((phase) => phase === 'repair-1').length >= 1);
    assert.equal(targetOccurrences.some((phase) => /^repair-[2-6]$/.test(phase)), false);
    assert.ok(targetOccurrences.some((phase) => /^final-structural-repair-/.test(phase)));
    const reintroductionAttempts = deletedAttempts.filter((attempt) => /^final-structural-repair-/.test(attempt.phase));
    assert.ok(reintroductionAttempts.length >= 1);
    assert.ok(reintroductionAttempts.every((attempt) => attempt.factualIssues >= 1 && attempt.accepted === false));
    const deletedPersistedAttempt = deletedAttempts
      .filter((attempt) => attempt.phase === 'final-persisted-candidate-verification').at(-1);
    assert.ok(deletedPersistedAttempt?.stickyRejectionsObserved >= 1);
    assert.equal(deletedPersistedAttempt?.activeStickyRejections, 0);
    assert.equal(service.data.briefs.length, briefCountBeforeReintroduction);

    const briefCountBeforeFailure = service.data.briefs.length;
    const stableFailure = await runScenario(new Set([atomicPhase, recheckPhase, cleanupPhase]));
    assert.equal(stableFailure.error?.code, 'RADAR_QUALITY_FAILED');
    const stableAttempts = stableFailure.error?.qualityAttempts || [];
    assert.equal(stableAttempts.find((attempt) => attempt.phase === recheckPhase)?.factualIssuesAfter, 1);
    assert.equal(stableAttempts.find((attempt) => attempt.phase === cleanupPhase)?.accepted, false);
    assert.equal(stableAttempts.find((attempt) => attempt.phase === cleanupPhase)?.issueSamples?.length, 1);
    assert.equal(stableFailure.verificationPhases.includes(disputePhase), false);
    const failedPersistedAttempt = stableAttempts
      .filter((attempt) => attempt.phase === 'final-persisted-candidate-verification').at(-1);
    assert.equal(failedPersistedAttempt?.phase, 'final-persisted-candidate-verification');
    assert.equal(failedPersistedAttempt?.activeStickyRejections, 0);
    assert.equal(service.data.briefs.length, briefCountBeforeFailure);
  } finally {
    global.fetch = originalFetch;
  }
});

test('rebuilds an orphan Radar prefix only from coherent evidence and displaces unrelated bullets', () => {
  const report = [
    '# 安全、模型与工具',
    '## 核心动向',
    '1. **软件安全**需要核实监控与检测范围 [1] [30]',
    '2. **本地模型**需要核实部署边界 [3] [60]',
    '3. **开发工具**需要核实适用范围 [23] [35]',
    '## 重点主题',
    '> **核心判断：Traceforce、VulnHunter与Reynard需要合并判断。** [1] [30] [4]',
    '- **Traceforce提供企业AI应用安全监控** [1]',
    '- **Capital One发布AI代码安全工具VulnHunter** [30]',
    '- **Reynard浏览器采用Gecko引擎** [4]',
    '### 本地模型部署',
    '> **核心判断：部署团队应核实配置与性能边界。** [3] [60]',
    '- **LM Studio Bionic支持本地模型** [3]',
    '- **Bonsai 27B提供轻量化权重** [60]',
    '### 编程语言与编译工具',
    '> **核心判断：开发者应核实适用范围。** [23] [35]',
    '- **Topcoat提供Rust全栈框架** [23]',
    '- **Mojibake提供C语言Unicode库** [35]',
    '## 值得细看',
    '- **软件供应链说明**适合核实完整性边界 [117]'
  ].join('\n');
  const references = [
    { ref: 1, title: 'Traceforce AI application security monitor', excerpt: 'security monitoring and MCP pentest tool' },
    { ref: 30, title: 'VulnHunter AI code security tool', excerpt: 'agentic security vulnerability detection' },
    { ref: 4, title: 'Reynard Gecko browser', excerpt: 'browser compatibility' },
    { ref: 3, title: 'LM Studio Bionic local model', excerpt: 'model inference runtime' },
    { ref: 60, title: 'Bonsai 27B lightweight model', excerpt: 'model weights and local inference' },
    { ref: 23, title: 'Topcoat Rust framework', excerpt: 'Rust programming language framework' },
    { ref: 35, title: 'Mojibake C Unicode library', excerpt: 'C language library' },
    { ref: 117, title: 'Software supply chain integrity', excerpt: 'supply chain artifact integrity' }
  ];

  const repaired = repairOrphanRadarThemePrefix(report, references, '简体中文');
  const firstTheme = repaired.match(/## 重点主题\n([\s\S]*?)(?=\n###\s+本地模型部署)/)?.[1] || '';
  assert.match(firstTheme, /^### 软件安全监控与漏洞检测$/m);
  assert.match(firstTheme, /核心判断：安全团队应分别核实/);
  assert.match(firstTheme, /Traceforce.*\[1\]/);
  assert.match(firstTheme, /VulnHunter.*\[30\]/);
  assert.doesNotMatch(firstTheme, /Reynard|\[4\]/);
  assert.match(repaired.match(/## 值得细看\n([\s\S]*)$/)?.[1] || '', /Reynard.*\[4\]/);
  assert.deepEqual(radarIncoherentThemeHeadings(repaired, references), []);
  assert.doesNotMatch(repaired, /待替换主题|Replacement theme|Placeholder|\[0\]/i);
});

test('accepts a verified orphan-theme reconstruction on the final persisted-candidate path', async () => {
  const originalFetch = global.fetch;
  const orphanedReport = denseRadarFixture({ title: '访问边界、交付验证与风险治理' })
    .replace(/^### 访问授权需要运行时核验\n/m, '');
  global.fetch = async (_url, request) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      choices: [{ message: { content: emptyRadarVerificationContent(request) || orphanedReport } }],
      usage: { total_tokens: 1 }
    })
  });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-final-orphan-recovery-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model' },
      brief: { style: 'editorial', maxUnread: 25, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({
      category: '工程',
      title: 'Orphan Recovery Feed',
      xmlUrl: 'https://example.com/orphan-recovery.xml',
      type: 'articles'
    });
    service.store.upsertEntries(feed.id, Array.from({ length: 25 }, (_, index) => ({
      id: `orphan-recovery-${index}`,
      title: denseRadarEvidence(index),
      type: 'articles',
      sourceTitle: 'Orphan Recovery Feed',
      publishedAt: new Date(Date.UTC(2026, 6, 18) - index * 1000).toISOString(),
      link: `https://example.com/orphan-recovery/${index}`,
      summary: `${denseRadarEvidence(index)}的公开实施说明`,
      text: `${denseRadarEvidence(index)}的公开实施说明`,
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    const orphanAttempt = result.brief.promptInput.qualityAttempts
      .find((attempt) => attempt.phase === 'final-orphan-theme-recovery');
    assert.equal(orphanAttempt?.accepted, true);
    assert.equal(orphanAttempt.completeKeyThemesAfter > orphanAttempt.completeKeyThemesBefore, true);
    assert.equal(result.brief.promptInput.qualityPassed, true);
    assert.match(result.brief.markdown, /^### 访问认证与权限边界$/m);
    assert.doesNotMatch(result.brief.markdown, /## 重点主题\n(?:>|[-*]|\d+[.)])/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('replaces a single-source Radar theme with unused coherent evidence', () => {
  const core = '> **核心判断：单一来源不足以形成重点主题。** [1]';
  const report = [
    '# 安全边界',
    '## 重点主题',
    '### 单一来源主题',
    core,
    '- **同一来源事实一** [1]',
    '- **同一来源事实二** [1]',
    '### 保留主题',
    '> **核心判断：开发者应核实两条来源。** [2] [3]',
    '- **保留事实一** [2]',
    '- **保留事实二** [3]',
    '## 值得细看',
    '- **已有条目**，开发者可优先核实边界 [4]',
    '- **开源代码安全监控工具覆盖设备可见性** [5]',
    '- **代码安全检测工具采用漏洞检测工作流** [6]'
  ].join('\n');
  const replaced = replaceSingleSourceRadarTheme(report, core, [
    { ref: 5, title: '开源代码安全监控工具', excerpt: '安全监控与漏洞检测', lowValueReasons: [] },
    { ref: 6, title: '代码安全检测工具', excerpt: '漏洞检测与代码安全', lowValueReasons: [] }
  ], '简体中文');

  assert.doesNotMatch(replaced, /单一来源主题/);
  assert.match(replaced, /### AI安全工具评估/);
  assert.match(replaced, /> \*\*核心判断：安全团队可据此对照两项工具的公开事实，再决定评估顺序\*\* \[5\] \[6\]/);
  assert.match(replaced, /开源代码安全监控工具覆盖设备可见性.*\[5\]/);
  assert.match(replaced, /代码安全检测工具采用漏洞检测工作流.*\[6\]/);
  assert.equal((replaced.match(/开源代码安全监控工具覆盖设备可见性/g) || []).length, 1);
  assert.equal((replaced.match(/代码安全检测工具采用漏洞检测工作流/g) || []).length, 1);
});

test('prioritizes a strict open multimodal model pair over broad developer-tool fallback', () => {
  const mixedCore = '> **核心判断：研究与模型发布需要分别核实。** [85] [148]';
  const report = [
    '# 安全工具、漏洞修复、模型评估',
    '## 核心动向',
    '1. **安全工具**比较监控范围 [1] [32]',
    '2. **漏洞修复**核实影响范围 [112] [134]',
    '3. **模型评估**对照能力边界 [148] [165]',
    '## 重点主题',
    '### AI安全工具评估',
    '> **核心判断：安全团队应分别核实监控与检测范围，再决定工具评估优先级** [1] [32]',
    '- **Traceforce发布AI安全监控工具** [1]',
    '- **VulnHunter发布代码安全检测工具** [32]',
    '### 漏洞修复优先级',
    '> **核心判断：维护团队应分别核实漏洞影响范围，再确定修复优先级** [112] [134]',
    '- **WordPress核心存在预认证RCE漏洞** [112]',
    '- **FortiSandbox命令注入进入CISA KEV** [134]',
    '### 开源大模型与研究进展',
    mixedCore,
    '- **GPT模型用于凸优化研究** [85]',
    '- **Kimi发布3T级开源多模态模型K3** [148]',
    '## 值得细看',
    '- **Thinking Machines发布开源权重多模态MoE模型Inkling，可在Tinker平台微调** [165]',
    '- **Topcoat发布Rust全栈框架** [25]',
    '- **Mojibake发布C语言Unicode库** [37]'
  ].join('\n');
  const references = [
    { ref: 1, title: 'Traceforce AI security monitoring tool', excerpt: 'Security monitoring and vulnerability detection.' },
    { ref: 32, title: 'VulnHunter AI code security tool', excerpt: 'Code security and vulnerability detection.' },
    { ref: 112, title: 'Pre-Authentication RCE in WordPress Core', excerpt: 'A pre-authentication remote code execution vulnerability.' },
    { ref: 134, title: 'CVE FortiSandbox command injection added to CISA KEV', excerpt: 'An unauthenticated command injection vulnerability.' },
    { ref: 85, title: 'GPT model for convex optimization', excerpt: 'A research result.' },
    { ref: 148, title: 'Kimi K3: Open Frontier Intelligence', excerpt: 'An open 3T-class model with native multimodality and 1M context.' },
    { ref: 165, title: 'Inkling: Our Open-Weights Model', excerpt: 'An open-weights multimodal Mixture-of-Experts model.' },
    { ref: 25, title: 'Topcoat: The full full-stack framework for Rust', excerpt: 'A Rust full-stack framework.' },
    { ref: 37, title: 'Mojibake: A low-level Unicode library written in C', excerpt: 'A C Unicode library.' }
  ];

  const replaced = replaceSingleSourceRadarTheme(report, mixedCore, references, '简体中文');
  assert.match(replaced, /^### 开源多模态模型评估$/m);
  assert.match(replaced, /模型团队可据此分别验证开放模型规模与多模态\/微调能力/);
  assert.match(replaced, /Kimi发布3T级开源多模态模型K3.*\[148\]/);
  assert.match(replaced, /Thinking Machines发布开源权重多模态MoE模型Inkling，可在Tinker平台微调.*\[165\]/);
  assert.equal((replaced.match(/Thinking Machines发布开源权重多模态MoE模型Inkling，可在Tinker平台微调/g) || []).length, 1);
  assert.doesNotMatch(replaced, /### 开发框架与语言工具/);
  assert.deepEqual(radarIncoherentThemeHeadings(replaced, references), []);

  const rebuilt = rebuildRadarKeySignalsFromThemes(replaced, '简体中文', references);
  assert.match(rebuilt, /^# 安全工具、漏洞修复、模型评估$/m);
  assert.match(rebuilt, /^3\. \*\*开源多模态模型评估\*\*：.*Kimi.*Inkling.*模型团队可据此分别验证开放模型规模与多模态\/微调能力 \[148\] \[165\]$/m);
  const modelSignal = rebuilt.match(/^3\. \*\*开源多模态模型评估\*\*[^\n]+$/m)?.[0] || '';
  const modelCore = rebuilt.match(/^> \*\*核心判断：[^\n]+\[148\] \[165\]$/m)?.[0] || '';
  assert.match(modelSignal, /Kimi K3.*Inkling/);
  assert.doesNotMatch(modelSignal, /Tinker|(?:^|[：；])T(?:与|侧重)/);
  assert.match(modelCore, /Kimi K3.*Inkling/);
  assert.doesNotMatch(modelCore, /Tinker|(?:^|[：；])T(?:与|侧重)/);
  assert.match(rebuilt, /\[148\] \[165\]\n\n- \*\*Kimi/);
  assert.match(rebuilt, /\[165\]\n\n## 值得细看/);
  assert.match(rebuilt, /\[148\] \[165\]\n\n## 重点主题/);
  assert.doesNotMatch(rebuilt, /open 3T-class model with native multimodality and 1M context/);

  const negativeCore = '> **核心判断：两个宽泛AI话题需要合并。** [8] [9]';
  const negative = [
    '# AI',
    '## 重点主题',
    '### 宽泛AI主题',
    negativeCore,
    '- **开源AI行业综述** [8]',
    '- **闭源多模态产品发布** [9]'
  ].join('\n');
  assert.equal(replaceSingleSourceRadarTheme(negative, negativeCore, [
    { ref: 8, title: 'The state of open source AI', excerpt: 'A broad survey of open AI projects.' },
    { ref: 9, title: 'Closed multimodal assistant', excerpt: 'A proprietary multimodal product.' }
  ], '简体中文'), negative);
});

test('accepts only coherent developer-integration facets while rejecting shared-language pairing', () => {
  const theme = (heading, left, right) => [
    '## 重点主题',
    `### ${heading}`,
    '> **核心判断：开发者应比较组件模型与迁移边界后再选型。** [1] [2]',
    `- **${left.title}** [1]`,
    `- **${right.title}** [2]`
  ].join('\n');
  const freya = { ref: 1, title: 'Freya 0.4 Rust GUI library', excerpt: 'A Rust GUI library with its own component model.' };
  const dioxus = { ref: 2, title: 'Dioxus Rust GUI library', excerpt: 'A desktop UI GUI component model for Rust.' };
  const topcoat = { ref: 2, title: 'Topcoat Rust full-stack framework', excerpt: 'A server-rendered full-stack web framework for Rust.' };
  assert.deepEqual(radarIncoherentThemeHeadings(theme('GUI组件模型', freya, dioxus), [freya, dioxus]), []);
  assert.deepEqual(radarIncoherentThemeHeadings(theme('开发框架与语言工具', freya, topcoat), [freya, topcoat]), ['开发框架与语言工具']);

  const serverkit = { ref: 1, title: 'ServerKit Rust full-stack framework', excerpt: 'A server-rendered full-stack web framework.' };
  assert.deepEqual(radarIncoherentThemeHeadings(theme('全栈Web框架', serverkit, topcoat), [serverkit, topcoat]), []);
});

test('renumbers ordered Quick Scan and rejects singleton or title-only event extrapolation', () => {
  const normalized = normalizeRadarQuickScan('## Quick Scan\n3. Runtime fixes a memory leak [1]\n9) Proxy records a failure mode [2]');
  assert.match(normalized, /^1\. Runtime fixes a memory leak \[1\]$/m);
  assert.match(normalized, /^2\. Proxy records a failure mode \[2\]$/m);
  assert.doesNotMatch(normalized, /^(?:3|9)[.)]/m);

  const titleOnlyInput = {
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references: [
      { ref: 11, title: 'Vendor halts regional operations', excerpt: '', evidenceLevel: 'title_only' },
      ...Array.from({ length: 19 }, (_, index) => ({
        ref: 100 + index,
        title: `Filler reference ${index + 1}`,
        excerpt: 'A bounded engineering record.',
        evidenceLevel: 'excerpt'
      }))
    ]
  };
  const titleOnlyGate = radarQualityGate(titleOnlyInput, '## 快速扫过\n3. Vendor宣布暂停区域运营 [11]');
  assert.deepEqual(titleOnlyGate.titleOnlyExtrapolations, ['1. Vendor宣布暂停区域运营 [11]']);
  assert.deepEqual(titleOnlyGate.lowValueQuickLines, ['1. Vendor宣布暂停区域运营 [11]']);

  const releaseNounGate = radarQualityGate({
    ...titleOnlyInput,
    references: [
      { ref: 11, title: '许可证合规义务清单；同一发布门禁涵盖签名与权限', excerpt: '', evidenceLevel: 'title_only' },
      ...titleOnlyInput.references.slice(1)
    ]
  }, '## 值得细看\n- **许可证清单**记录分发义务，发布团队应优先复核合规范围 [11]');
  assert.deepEqual(releaseNounGate.titleOnlyExtrapolations, []);

  const supportedReleaseGate = radarQualityGate({
    ...titleOnlyInput,
    references: [
      { ref: 12, title: 'Vendor releases tool', excerpt: '', evidenceLevel: 'title_only' },
      ...titleOnlyInput.references.slice(1)
    ]
  }, '## 快速扫过\n1. Vendor发布工具 [12]');
  assert.deepEqual(supportedReleaseGate.titleOnlyExtrapolations, []);

  const highValueInput = {
    ...titleOnlyInput,
    references: [
      { ref: 1, title: 'Runtime fixes memory leak', excerpt: 'The runtime fixes a memory leak in version 4.', evidenceLevel: 'excerpt' },
      { ref: 2, title: 'Proxy failure analysis', excerpt: 'The analysis records a proxy failure mode.', evidenceLevel: 'excerpt' },
      ...titleOnlyInput.references.slice(2)
    ]
  };
  const twoItemGate = radarQualityGate(highValueInput, '## 快速扫过\n3. **模型运行时修复内存泄漏**，部署团队应核实版本范围 [1]\n9. **网络代理记录故障模式**，运维团队应排查网络暴露面与代理配置 [2]');
  assert.deepEqual(twoItemGate.lowValueQuickLines, []);
});

test('removes citation-only list items and flags low-value themes', () => {
  const report = [
    '# 工具',
    '## 重点主题',
    '### 开源实用工具与技术',
    '> **核心判断：开发者可关注工具。** [1] [2]',
    '- **Stenchill焊锡模板转换器** [1]',
    '- **Moonstone跨平台Lua运行时** [2]',
    '## 值得细看',
    '- [96]',
    '- **混合条目** [5] [6]',
    '- **有效条目**，开发者可优先核实边界 [7]'
  ].join('\n');

  assert.deepEqual(genericRadarThemeHeadings(report), ['开源实用工具与技术']);
  const cleaned = removeEmptyRadarListItems(report);
  assert.doesNotMatch(cleaned, /^- \[96\]$/m);
  assert.match(cleaned, /有效条目/);
  assert.deepEqual(radarInvalidWorthReadingLines(cleaned), ['- **混合条目** [5] [6]']);
  assert.doesNotMatch(removeRadarLines(cleaned, radarInvalidWorthReadingLines(cleaned)), /混合条目/);

  const expanded = appendCoherentRadarTheme(cleaned, [
    { ref: 8, title: '供应链远程代码执行漏洞', excerpt: '安全漏洞需要修复', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 9, title: 'CVE依赖命令注入漏洞', excerpt: 'CISA列出的漏洞需要修复', evidenceLevel: 'excerpt', lowValueReasons: [] }
  ], '简体中文');
  assert.match(expanded, /### 漏洞修复优先级/);
  assert.match(expanded, /维护团队可据此对照两项漏洞的公开事实，再决定修复顺序/);
  assert.doesNotMatch(expanded, /两条来源分别报告/);
});

test('creates one localized Key Themes section when coherent recovery starts without an H2', () => {
  const references = [
    { ref: 1, title: 'Traceforce AI security monitoring tool', excerpt: 'AI application runtime security monitoring.', lowValueReasons: [] },
    { ref: 2, title: 'VulnHunter AI code security tool', excerpt: 'Code vulnerability detection workflow.', lowValueReasons: [] }
  ];
  const scenarios = [
    {
      language: '简体中文',
      heading: '重点主题',
      source: '# 安全工具\n\n## 核心动向\n1. **Traceforce安全监控**覆盖AI应用运行风险 [1]\n2. **VulnHunter代码检测**覆盖代码漏洞 [2]\n\n## 值得细看\n- **补充记录**适合核实工具边界 [1]'
    },
    {
      language: 'English',
      heading: 'Key Themes',
      source: '# Security Tools\n\n## Key Signals\n1. **Traceforce monitoring** covers AI application runtime risk [1]\n2. **VulnHunter detection** covers code vulnerabilities [2]\n\n## Worth Reading\n- **Additional record** helps verify tool boundaries [1]'
    },
    {
      language: 'English',
      heading: 'Key Themes',
      source: '# Security Tools\n\n## Key Signals\n1. **Traceforce monitoring** covers AI application runtime risk [1]\n2. **VulnHunter detection** covers code vulnerabilities [2]\n\n## Key Themes\n\n## Worth Reading\n- **Additional record** helps verify tool boundaries [1]'
    }
  ];

  scenarios.forEach(({ language, heading, source }) => {
    const recovered = appendCoherentRadarTheme(source, references, language);
    assert.equal((recovered.match(new RegExp(`^## ${heading}$`, 'gm')) || []).length, 1);
    assert.equal((recovered.match(/^### /gm) || []).length, 1);
    assert.doesNotMatch(recovered, /\[0\]|待替换主题|Replacement theme|Placeholder/i);
  });
});

test('atomically rebuilds an r41-like zero-theme report from three coherent evidence pairs', () => {
  const report = [
    '# AI安全工具、漏洞修复与开源模型',
    '## 核心动向',
    '1. **Traceforce（YC S26）发布AI应用运行安全监控工具** [1]',
    '2. **VulnHunter发布AI代码漏洞检测工具** [33]',
    '3. **WordPress核心披露预认证远程代码执行漏洞** [116]',
    '4. **FortiSandbox未认证命令注入漏洞进入CISA KEV** [137]',
    '5. **Kimi K3发布开放3T级原生多模态模型** [72]',
    '## 值得细看',
    '- **Inkling发布可微调的开源权重多模态MoE模型**，模型团队应核实微调边界 [165]',
    '- **访问认证说明**记录授权范围，安全团队应优先核实 [7]',
    '- **发布产物指南**给出签名步骤，发布团队可用于复核 [8]',
    '- **隐私隔离审计**记录控制项，用户应优先查看 [9]',
    '- **浏览器沙箱设计**记录隔离边界，安全团队需核实 [10]',
    '- **网络代理分析**记录故障模式，运维团队可用于排查 [11]'
  ].join('\n');
  const references = [
    { ref: 1, title: 'Traceforce AI security monitoring tool', excerpt: 'AI application runtime security monitoring.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 33, title: 'VulnHunter AI code security tool', excerpt: 'Code security and vulnerability detection workflow.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 116, title: 'Pre-Authentication RCE in WordPress Core', excerpt: 'A pre-authentication remote code execution vulnerability.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 137, title: 'FortiSandbox command injection added to CISA KEV', excerpt: 'An unauthenticated command injection vulnerability entered CISA KEV.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 72, title: 'Kimi K3: Open Frontier Intelligence', excerpt: 'An open 3T-class model with native multimodality.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 165, title: 'Inkling: Our Open-Weights Model', excerpt: 'An open-weights multimodal Mixture-of-Experts model available for fine-tuning.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    ...[7, 8, 9, 10, 11].map((ref) => ({ ref, title: `工程核验记录 ${ref}`, excerpt: '原文记录具体工程边界。', evidenceLevel: 'excerpt', lowValueReasons: [] })),
    ...Array.from({ length: 9 }, (_, index) => ({
      ref: 170 + index,
      title: `补充工程证据 ${index + 1}`,
      excerpt: '原文记录具体工程边界。',
      evidenceLevel: 'excerpt',
      lowValueReasons: []
    }))
  ];
  const input = {
    view: 'all',
    outputLanguage: '简体中文',
    settings: { style: 'detailed' },
    references
  };

  const recovered = recoverRadarAfterFactualIssues(input, report, [], '简体中文');
  const themes = recovered.match(/## 重点主题\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
  const signals = recovered.match(/## 核心动向\n([\s\S]*?)(?=\n## 重点主题)/)?.[1] || '';
  assert.equal((recovered.match(/^## 重点主题$/gm) || []).length, 1);
  assert.equal((themes.match(/^### /gm) || []).length, 3);
  assert.equal((signals.match(/^\d+\. /gm) || []).length, 3);
  assert.match(themes, /Traceforce（YC S26）发布AI应用运行安全监控工具/);
  assert.match(themes, /VulnHunter发布AI代码漏洞检测工具/);
  assert.match(themes, /Inkling发布可微调的开源权重多模态MoE模型/);
  assert.match(recovered, /> \*\*核心判断：Traceforce与VulnHunter：运行时可见性与代码漏洞检测覆盖不同环节，适合分流评估而非互相替代。\*\*/);
  assert.match(recovered, /> \*\*核心判断：Kimi K3与Inkling：模型规模\/原生多模态与开放权重\/可微调对应不同评估目标。\*\*/);
  assert.doesNotMatch(recovered, /核心判断：YC S26与/);
  assert.doesNotMatch(recovered, /\[0\]|待替换主题|Replacement theme|Placeholder|公开记录/i);
  assert.deepEqual(radarCoreSignalContractIssues(recovered), { duplicateLines: [], navigationIssues: [] });
  assert.equal(radarQualityGate(input, recovered), null);
});

test('grounds r43 reference-derived facts in one title or sentence without cross-article keyword joins', () => {
  const fact = (title, excerpt) => radarReferenceDerivedFactSubject({ title, excerpt }, '简体中文');

  assert.match(fact(
    'Launch HN: Traceforce (YC S26) – Company-wide security monitoring for AI apps',
    'Traceforce provides visibility and runtime security monitoring for AI apps across company devices.'
  ), /^Traceforce发布AI应用运行监控工具$/);
  assert.match(fact(
    "VulnHunter: Capital One's agentic AI code security tool",
    'Announcing the release of VulnHunter, an open-source AI code security tool with an agentic reasoning workflow.'
  ), /^VulnHunter发布AI代码漏洞检测工具$/);
  assert.equal(fact(
    'SafeScan open-source code security tool',
    'An open-source code vulnerability detection tool for repositories.'
  ), 'SafeScan提供代码漏洞检测工具');
  for (const excerpt of [
    '仓库说明其代码安全检测架构，但没有发布公告。',
    '该工具尚未发布，当前仅公开设计说明。',
    '这不代表已经发布代码安全工具。',
    '团队计划发布代码安全工具。',
    '该工具预计将于下月推出。'
  ]) {
    assert.equal(fact('SafeScan代码安全工具', excerpt), 'SafeScan提供代码漏洞检测工具');
  }
  for (const excerpt of [
    'The code security tool has not been released.',
    'The code security tool is not yet launched.',
    'This does not mean the code security tool is available.',
    'The team will launch the code security tool next month.',
    'The project plans to release the code security tool.'
  ]) {
    assert.equal(
      radarReferenceDerivedFactSubject({ title: 'SafeScan code security tool', excerpt }, 'English'),
      'SafeScan provides a code-vulnerability detection tool'
    );
  }
  assert.match(fact(
    'Show HN: Qwen3.6-35B-A3B on a 16 GB M1 Pro with SSD-streamed MoE',
    'A measured inference experiment focused on Metal, adaptive SSD streaming, and Apple Silicon.'
  ), /^Qwen3\.6-35B-A3B在16 GB M1 Pro上运行SSD流式MoE推理$/);
  assert.equal(
    radarConcreteObjectLabel('Qwen3.6-35B-A3B在16 GB M1 Pro上运行SSD流式MoE推理'),
    'Qwen3.6-35B-A3B'
  );
  assert.match(fact(
    'LM Studio Bionic: the AI agent for open models',
    'You can use local models or switch to open-source models in the cloud for heavier tasks.'
  ), /^Bionic支持本地模型与云端模型切换$/);
  assert.equal(fact(
    'Freya 0.4 – Rust GUI library',
    'This is the announcement of Freya v0.4, the latest release of the Rust GUI library with its own component model.'
  ), 'Freya 0.4发布Rust GUI库');
  assert.equal(fact(
    'Widget 1.2 – Rust GUI library',
    'Another GUI library was released today. Widget 1.2 remains an experimental component-model prototype.'
  ), '');
  assert.equal(fact(
    'Static search trees: 40x faster than binary search (2024)',
    'The benchmark compares static search trees with binary search across cache layouts.'
  ), 'Static search trees基准比二分搜索快40倍');
  assert.equal(fact(
    'Show HN: Mojibake – A low-level Unicode library written in C',
    'Mojibake is a self-contained Unicode library for C11 and C++17.'
  ), 'Mojibake提供C语言Unicode库');
  assert.equal(fact(
    'Show HN: GlyphKit – Unicode library implemented in C',
    'A separate parser discusses a vulnerability fix.'
  ), 'GlyphKit提供C语言Unicode库');
  assert.equal(fact(
    'GlyphKit: Unicode library built in C',
    'Another product documents a security flaw.'
  ), 'GlyphKit提供C语言Unicode库');
  assert.equal(
    radarReferenceDerivedFactSubject({
      title: 'Freya 0.4 – Rust GUI library',
      excerpt: 'This is the announcement of Freya v0.4, the latest release of the Rust GUI library.'
    }, 'English'),
    'Freya 0.4 releases a Rust GUI library'
  );
  assert.equal(
    radarReferenceDerivedFactSubject({
      title: 'Static search trees: 40x faster than binary search (2024)',
      excerpt: 'The benchmark compares static search trees with binary search across cache layouts.'
    }, 'English'),
    'Static search trees benchmark 40x faster than binary search'
  );
  for (const title of [
    'Show HN: GlyphKit – Unicode library implemented in C',
    'GlyphKit: Unicode library built in C'
  ]) {
    const english = radarReferenceDerivedFactSubject({ title, excerpt: 'Another product documents a security flaw.' }, 'English');
    assert.equal(english, 'GlyphKit provides a Unicode library for C');
    assert.doesNotMatch(english, /[\u3400-\u9fff]/);
  }

  assert.equal(fact(
    'Overtraining as the path to human-like AI',
    'The essay discusses training theories. A later paragraph predicts billion-dollar GPU clusters and model scaling.'
  ), '');
  assert.equal(fact(
    'How early SunOS did diskless workstations before NFS',
    'Your User-Agent appears in ai.robots.txt. This page is no longer available to AI agents.'
  ), '');
});

test('rebuilds r42 generic labels from six cited references and bootstraps concrete Worth items', () => {
  const report = [
    '# AI安全工具与开源模型及开发者工具动态',
    '## 核心动向',
    '1. **公开记录** [1]',
    '2. **原文条目** [32]',
    '3. **相关项目** [113]',
    '4. **Original item** [135]',
    '5. **published record** [71]',
    '## 重点主题',
    '### AI安全工具评估',
    '> **核心判断：相关团队需关注安全工具。** [1] [32]',
    '- **公开记录** [1]',
    '- **原文条目** [32]',
    '### 漏洞修复优先级',
    '> **核心判断：相关团队需关注漏洞修复。** [113] [135]',
    '- **相关项目** [113]',
    '- **Original item** [135]',
    '### 开源多模态模型评估',
    '> **核心判断：相关团队需关注模型动态。** [71] [164]',
    '- **published record** [71]',
    '- **原文条目** [164]'
  ].join('\n');
  const references = [
    { ref: 1, title: 'Launch HN: Traceforce (YC S26) – Company-wide security monitoring for AI apps', excerpt: 'Provides visibility and runtime security monitoring for AI apps across company devices.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 32, title: "VulnHunter: Capital One's agentic AI code security tool", excerpt: 'An open-source AI code security tool with an agentic reasoning workflow and vulnerability detection.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 71, title: 'Kimi K3: Open Frontier Intelligence', excerpt: 'The first open 3T-class model with native multimodality and 1M context.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 113, title: 'Pre-Authentication RCE in WordPress Core', excerpt: 'A pre-authentication remote code execution vulnerability in WordPress Core.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 135, title: 'CVE-2026-25089: FortiSandbox unauthenticated command injection added to CISA KEV', excerpt: 'An unauthenticated command injection vulnerability listed in CISA KEV.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 164, title: 'Inkling: Our Open-Weights Model', excerpt: 'An open-weights multimodal Mixture-of-Experts model available to fine-tune.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 7, title: 'ModelSwitch supports local and cloud models', excerpt: 'Supports local model and cloud model switching.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 8, title: 'Nimbus runtime release', excerpt: 'Announcing a developer runtime release.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 9, title: 'Orchid database migration tool', excerpt: 'A database migration and compatibility upgrade tool.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 10, title: 'Atlas browser launch', excerpt: 'A browser launch with a new compatibility boundary.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 11, title: 'Vector benchmark reduces inference latency', excerpt: 'A performance benchmark records inference latency and memory usage.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    ...Array.from({ length: 189 }, (_, index) => ({
      ref: 300 + index,
      title: `Low-value filler ${index + 1}`,
      excerpt: 'General discussion without an actionable change.',
      evidenceLevel: 'excerpt',
      lowValueReasons: ['low-value']
    }))
  ];
  const input = {
    view: 'all',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references
  };

  const recovered = recoverRadarAfterFactualIssues(input, report, [], '简体中文');
  const signals = recovered.match(/## 核心动向\n([\s\S]*?)(?=\n## 重点主题)/)?.[1] || '';
  const worth = recovered.match(/## 值得细看\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
  assert.equal((recovered.match(/^### /gm) || []).length, 3);
  assert.equal((signals.match(/^\d+\. /gm) || []).length, 3);
  assert.equal(signals.split(/\r?\n/).filter(Boolean).every((line) => (line.match(/\[\d+\]/g) || []).length === 2), true);
  assert.equal((worth.match(/^[-*]\s+/gm) || []).length, 5);
  assert.match(recovered, /Traceforce发布AI应用运行监控工具/);
  assert.match(recovered, /VulnHunter提供AI代码漏洞检测工具/);
  assert.match(recovered, /WordPress Core存在预认证远程代码执行漏洞/);
  assert.match(recovered, /CVE-2026-25089/);
  assert.match(recovered, /Kimi K3提供开放3T级原生多模态模型/);
  assert.match(recovered, /Inkling提供开源权重MoE多模态模型/);
  assert.match(recovered, /> \*\*核心判断：Traceforce与VulnHunter：运行时可见性与代码漏洞检测覆盖不同环节，适合分流评估而非互相替代。\*\*/);
  assert.match(recovered, /> \*\*核心判断：WordPress Core与CVE-2026-25089：两者都应优先处理，但预认证攻击面与已列 KEV 的利用信号不同。\*\*/);
  assert.match(recovered, /> \*\*核心判断：Kimi K3与Inkling：模型规模\/原生多模态与开放权重\/可微调对应不同评估目标。\*\*/);
  assert.doesNotMatch(recovered, /原文条目|公开记录|相关项目|original item|published record/i);
  assert.deepEqual(radarCoreSignalContractIssues(recovered), { duplicateLines: [], navigationIssues: [] });
  assert.equal(radarQualityGate(input, recovered), null);

  const englishReport = [
    '# Security, Vulnerabilities, and Models',
    '## Key Themes',
    '### AI Security Tool Evaluation',
    '> **Core judgment: Compare the two tools.** [1] [32]',
    '- **中文安全监控记录** [1]',
    '- **中文代码检测记录** [32]',
    '### Vulnerability Remediation Priority',
    '> **Core judgment: Compare the two vulnerabilities.** [113] [135]',
    '- **中文远程执行记录** [113]',
    '- **中文命令注入记录** [135]',
    '### Open Multimodal Model Evaluation',
    '> **Core judgment: Compare the two models.** [71] [164]',
    '- **中文开放模型记录** [71]',
    '- **中文权重模型记录** [164]'
  ].join('\n');
  const englishRebuilt = rebuildRadarKeySignalsFromThemes(englishReport, 'English', references);
  assert.match(englishRebuilt, /Traceforce launches a runtime-security monitoring tool/);
  assert.match(englishRebuilt, /VulnHunter provides an AI code-vulnerability detection tool/);
  assert.match(englishRebuilt, /Kimi K3 provides an open 3T-class native-multimodal model/);
  assert.doesNotMatch(englishRebuilt, /[\u3400-\u9fff]/);
});

test('tops up Worth after final signal rebuild releases an eligible reference', () => {
  const report = [
    '# AI安全工具、漏洞修复与开源模型',
    '## 核心动向',
    '1. **AI安全工具评估** [1] [32]',
    '2. **漏洞修复优先级** [113] [135]',
    '3. **开源多模态模型评估** [71] [164]',
    '4. **ModelSwitch支持本地模型与云端模型切换** [7]',
    '## 重点主题',
    '### AI安全工具评估',
    '> **核心判断：Traceforce与VulnHunter覆盖不同安全环节。** [1] [32]',
    '- **Traceforce发布AI应用运行监控工具** [1]',
    '- **VulnHunter提供AI代码漏洞检测工具** [32]',
    '### 漏洞修复优先级',
    '> **核心判断：安全团队应分别核实攻击面与KEV信号。** [113] [135]',
    '- **WordPress Core存在预认证远程代码执行漏洞** [113]',
    '- **CVE-2026-25089未认证命令注入漏洞进入CISA KEV** [135]',
    '### 开源多模态模型评估',
    '> **核心判断：模型团队应分别验证规模、多模态与微调边界。** [71] [164]',
    '- **Kimi K3提供开放3T级原生多模态模型** [71]',
    '- **Inkling提供开源权重MoE多模态模型** [164]',
    '## 值得细看',
    '- **Nimbus发布开发者运行时**，开发者应核实适用范围 [8]',
    '- **Orchid提供数据库迁移与兼容升级工具**，运维团队应核实回滚边界 [9]',
    '- **Atlas发布新浏览器并调整兼容边界**，前端团队应核实兼容范围 [10]',
    '- **Vector基准记录推理延迟与内存使用**，模型团队应核实性能边界 [11]'
  ].join('\n');
  const references = [
    { ref: 1, title: 'Traceforce AI security monitoring tool', excerpt: 'AI application runtime security monitoring.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 32, title: 'VulnHunter AI code security tool', excerpt: 'Code security and vulnerability detection workflow.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 113, title: 'Pre-Authentication RCE in WordPress Core', excerpt: 'A pre-authentication remote code execution vulnerability.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 135, title: 'CVE-2026-25089 command injection added to CISA KEV', excerpt: 'An unauthenticated command injection vulnerability listed in CISA KEV.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 71, title: 'Kimi K3: Open Frontier Intelligence', excerpt: 'An open 3T-class model with native multimodality.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 164, title: 'Inkling: Our Open-Weights Model', excerpt: 'An open-weights multimodal Mixture-of-Experts model available for fine-tuning.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 7, title: 'ModelSwitch supports local and cloud models', excerpt: 'Supports local model and cloud model switching.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    ...[8, 9, 10, 11].map((ref) => ({ ref, title: `Already used Worth evidence ${ref}`, excerpt: 'A concrete developer change is available.', evidenceLevel: 'excerpt', lowValueReasons: [] })),
    ...Array.from({ length: 189 }, (_, index) => ({
      ref: 300 + index,
      title: `Low-value filler ${index + 1}`,
      excerpt: 'General discussion without an actionable change.',
      evidenceLevel: 'excerpt',
      lowValueReasons: ['low-value']
    }))
  ];
  const input = { view: 'all', outputLanguage: '简体中文', settings: { style: 'deep' }, references };

  const recovered = recoverRadarAfterFactualIssues(input, report, [], '简体中文');
  const worth = recovered.match(/## 值得细看\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
  const worthRefs = [...worth.matchAll(/\[(\d+)\]/g)].map((item) => item[1]);

  assert.equal((worth.match(/^[-*]\s+/gm) || []).length, 5, recovered);
  assert.equal(worthRefs.filter((ref) => ref === '7').length, 1, recovered);
  assert.equal(new Set(worthRefs).size, 5, recovered);
  assert.equal(radarQualityGate(input, recovered), null);
});

test('rebuilds localized themes after every single-source key signal is rejected', () => {
  const coreLines = [
    '1. **Bionic支持本地与云端模型切换** [3]',
    '2. **Traceforce提供AI应用安全监控** [4]',
    '3. **Kimi K3提供开放多模态模型** [72]',
    '4. **Freya 0.4发布Rust GUI库** [16]',
    '5. **VulnHunter提供AI代码漏洞检测** [34]'
  ];
  const report = [
    '# 近期AI工具与开源项目动态',
    '## 核心动向',
    ...coreLines,
    '## 值得细看',
    '- **Nimbus发布开发者运行时**，开发者应核实适用范围 [7]',
    '- **Orchid提供数据库迁移工具**，运维团队应核实回滚边界 [8]',
    '- **Atlas发布新浏览器**，前端团队应核实兼容范围 [9]',
    '- **Vector基准记录推理延迟与内存使用**，模型团队应核实性能边界 [10]'
  ].join('\n');
  const references = [
    { ref: 1, title: 'Qwen model on a 16 GB M1 Pro with SSD-streamed MoE', excerpt: 'The model runs measured SSD-streamed MoE inference.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 3, title: 'LM Studio Bionic: the AI agent for open models', excerpt: 'Users can use local models or switch to open-source cloud models.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 4, title: 'Launch HN: Traceforce (YC S26) – Company-wide security monitoring for AI apps', excerpt: 'Traceforce provides runtime security monitoring for AI apps.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 16, title: 'Freya 0.4 – Rust GUI library', excerpt: 'Freya v0.4 is the latest release of the Rust GUI library.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 34, title: 'VulnHunter agentic AI code security tool', excerpt: 'VulnHunter released an AI code vulnerability detection tool.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 72, title: 'Kimi K3: Open Frontier Intelligence', excerpt: 'An open 3T-class model with native multimodality.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 119, title: 'Pre-Authentication RCE in WordPress Core', excerpt: 'A pre-authentication remote code execution vulnerability.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 141, title: 'CVE-2026-25089: FortiSandbox unauthenticated command injection added to CISA KEV', excerpt: 'An unauthenticated command injection vulnerability listed in CISA KEV.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    { ref: 166, title: 'Inkling: Our Open-Weights Model', excerpt: 'An open-weights multimodal Mixture-of-Experts model available for fine-tuning.', evidenceLevel: 'excerpt', lowValueReasons: [] },
    ...[7, 8, 9, 10].map((ref) => ({ ref, title: `Existing Worth evidence ${ref}`, excerpt: 'A concrete engineering change is documented.', evidenceLevel: 'excerpt', lowValueReasons: [] })),
    ...Array.from({ length: 187 }, (_, index) => ({
      ref: 300 + index,
      title: `Low-value filler ${index + 1}`,
      excerpt: 'General discussion without an actionable change.',
      evidenceLevel: 'excerpt',
      lowValueReasons: ['low-value']
    }))
  ];
  const input = { view: 'all', outputLanguage: '简体中文', settings: { style: 'deep' }, references };
  const issues = coreLines.map((text, index) => ({
    id: `${index}:核心动向`,
    section: '核心动向',
    text,
    code: 'NO_CONCRETE_CHANGE'
  }));

  const recovered = recoverRadarAfterFactualIssues(input, report, issues, '简体中文');
  const themes = recovered.match(/## 重点主题\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
  const worth = recovered.match(/## 值得细看\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';

  assert.equal((themes.match(/^### /gm) || []).length, 3, recovered);
  assert.match(themes, /Traceforce发布AI应用运行监控工具/);
  assert.match(themes, /VulnHunter发布AI代码漏洞检测工具/);
  assert.match(themes, /WordPress Core存在预认证远程代码执行漏洞/);
  assert.match(themes, /Inkling提供开源权重MoE多模态模型/);
  assert.doesNotMatch(themes, /Launch HN|Open Frontier Intelligence|Our Open-Weights Model/);
  assert.equal((worth.match(/^[-*]\s+/gm) || []).length, 5, recovered);
  assert.equal(radarQualityGate(input, recovered), null);
});

test('saves only a fully reverified atomic rebuild after editorial cleanup preserves theme sections', async () => {
  const originalFetch = global.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-r41-zero-theme-atomic-'));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({
    ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model', outputLanguage: '简体中文' },
    brief: { style: 'deep', maxUnread: 200, forumCommentEnhancement: false }
  });
  authorizeAi(service, 'brief');
  const feed = service.store.upsertFeed({
    category: '工程',
    title: 'R41 Atomic Recovery Feed',
    xmlUrl: 'https://example.com/r41-atomic.xml',
    type: 'articles'
  });
  const evidence = [
    ['traceforce', 'Launch HN: Traceforce (YC S26) – Company-wide security monitoring for AI apps', 'Provides visibility and runtime security monitoring for AI apps across company devices.'],
    ['vulnhunter', 'VulnHunter AI code security tool', 'Code security and vulnerability detection workflow.'],
    ['wordpress', 'Pre-Authentication RCE in WordPress Core', 'A pre-authentication remote code execution vulnerability.'],
    ['forti', 'FortiSandbox command injection added to CISA KEV', 'An unauthenticated command injection vulnerability entered CISA KEV.'],
    ['kimi', 'Kimi K3: Open Frontier Intelligence', 'An open 3T-class model with native multimodality.'],
    ['inkling', 'Inkling: Our Open-Weights Model', 'An open-weights multimodal Mixture-of-Experts model available for fine-tuning.']
  ];
  const worthEvidence = [
    ['model-switch', 'ModelSwitch supports local and cloud models', 'Supports local model and cloud model switching.'],
    ['agent-deny', 'AgentGate rejects unauthorized tools', 'The agent runtime rejects unauthorized tools and records the permission boundary.'],
    ['migration', 'Orchid database migration tool', 'A database migration and compatibility upgrade tool.'],
    ['browser', 'Atlas browser launch', 'A browser launch with a new compatibility boundary.'],
    ['performance', 'Vector benchmark reduces inference latency', 'A performance benchmark records inference latency and memory usage.'],
    ['runtime', 'Nimbus runtime release', 'Announcing a developer runtime release.'],
    ['safe-scan', 'SafeScan code vulnerability detector release', 'SafeScan released a code vulnerability detection tool.'],
    ['sqlite', 'Lobsters migration to SQLite reduces CPU and memory use', 'The SQLite migration reduced CPU and memory usage.'],
    ['kev', 'CVE-2026-99999 unauthenticated command injection added to CISA KEV', 'The unauthenticated command injection vulnerability is listed in CISA KEV.']
  ];
  const records = [
    ...evidence.map(([id, title, text], index) => ({ id, title, text, index })),
    ...worthEvidence.map(([id, title, text], offset) => ({ id, title, text, index: evidence.length + offset })),
    ...Array.from({ length: 185 }, (_, index) => ({
      id: `filler-${index}`,
      title: `工程核验记录 ${index + 1}`,
      text: `工程核验记录 ${index + 1} 说明具体访问、发布或运行边界`,
      index: evidence.length + worthEvidence.length + index
    }))
  ];
  service.store.upsertEntries(feed.id, records.map((record) => ({
    id: `r41-${record.id}`,
    title: record.title,
    type: 'articles',
    sourceTitle: 'R41 Atomic Recovery Feed',
    publishedAt: new Date(Date.UTC(2026, 6, 18) - record.index * 1000).toISOString(),
    link: `https://example.com/r41/${record.id}`,
    summary: record.text,
    text: record.text,
    body: []
  })));
  const input = buildDailyBriefInput({
    entries: service.data.entries,
    feeds: service.data.feeds,
    categories: service.data.categories,
    settings: service.data.settings,
    view: 'articles',
    limit: 200
  });
  const refFor = (id) => input.references.find((reference) => reference.id === `r41-${id}`)?.ref;
  assert.equal(input.references.length, 200);
  const refs = Object.fromEntries(evidence.map(([id]) => [id, refFor(id)]));
  const initialReport = [
    '# 安全工具、漏洞修复、模型评估',
    '## 核心动向',
    `1. **Traceforce（YC S26）发布AI应用运行安全监控工具** [${refs.traceforce}]`,
    `2. **VulnHunter发布AI代码漏洞检测工具** [${refs.vulnhunter}]`,
    `3. **WordPress核心披露预认证远程代码执行漏洞** [${refs.wordpress}]`,
    `4. **FortiSandbox未认证命令注入漏洞进入CISA KEV** [${refs.forti}]`,
    `5. **Kimi K3发布开源3T级原生多模态模型** [${refs.kimi}]`,
    '## 重点主题',
    '### AI安全工具评估',
    `> **核心判断：相关团队需关注安全工具。** [${refs.traceforce}] [${refs.vulnhunter}]`,
    `- **公开记录** [${refs.traceforce}]`,
    `- **原文条目** [${refs.vulnhunter}]`,
    '### 漏洞修复优先级',
    `> **核心判断：相关团队需关注漏洞修复。** [${refs.wordpress}] [${refs.forti}]`,
    `- **相关项目** [${refs.wordpress}]`,
    `- **Original item** [${refs.forti}]`,
    '### 开源多模态模型评估',
    `> **核心判断：相关团队需关注模型动态。** [${refs.kimi}] [${refs.inkling}]`,
    `- **published record** [${refs.kimi}]`,
    `- **原文条目** [${refs.inkling}]`
  ].join('\n');
  const verificationModesByPhase = new Map();
  const atomicRejectPhases = new Set([
    'final-key-signals-rebuild',
    'final-atomic-factual-structure-recovery',
    'final-atomic-factual-structure-recovery-recheck-1',
    'final-atomic-factual-structure-recovery-dispute-recheck'
  ]);
  let rejectedWorthRef = '';
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const payload = JSON.parse(body.messages[1].content);
    let content = initialReport;
    if (payload.kind === 'tidings-ai-radar-factual-line-repair-input') content = '{"lines":[]}';
    if (payload.kind === 'tidings-ai-radar-claim-verification-input') {
      verificationModesByPhase.set(payload.phase, new Set([
        ...(verificationModesByPhase.get(payload.phase) || []),
        payload.mode
      ]));
      if (payload.mode === 'entailment') {
        const worthIndex = payload.lines.findIndex((line) => (
          /^(?:值得细看|Worth Reading|Worth a Closer Look)$/i.test(line.section)
          && /^[-*]\s+/.test(line.text)
        ));
        if (atomicRejectPhases.has(payload.phase) && worthIndex >= 0) {
          rejectedWorthRef = payload.lines[worthIndex].text.match(/\[(\d+)\]/)?.[1] || rejectedWorthRef;
          content = JSON.stringify({
            issues: [{ index: worthIndex, code: 'NO_CONCRETE_CHANGE', reason: '模拟同一Worth来源未形成可核实变化' }]
          });
        } else {
          content = '{"issues":[]}';
        }
      } else {
        content = JSON.stringify({
          verdicts: payload.lines.map((line) => {
            const firstPassProgress = payload.phase === 'repair-1'
              && /^(?:核心动向|Key Signals)$/i.test(line.section)
              && line.text === payload.lines.find((item) => /^(?:核心动向|Key Signals)$/i.test(item.section))?.text;
            const secondPassReset = payload.phase === 'repair-2'
              && (/^(?:核心动向|Key Signals)$/i.test(line.section)
                || /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line.text));
            const partialThemeFallback = payload.phase === 'final-theme-count-fallback'
              && new Set(payload.lines.map((item) => item.theme).filter(Boolean)).size < 3
              && /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line.text);
            return firstPassProgress || secondPassReset || partialThemeFallback
              ? { index: line.index, code: 'NO_CONCRETE_CHANGE', reason: '模拟r41编辑清理：该角色未形成可保留的具体变化' }
              : { index: line.index, code: 'KEEP', reason: '' };
          })
        });
      }
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 1 } })
    };
  };
  try {
    const result = await service.generateUnreadBrief({ view: 'articles', limit: 200 });
    const attempts = result.brief.promptInput.qualityAttempts;
    const editorialDrop = attempts.find((attempt) => attempt.phase === 'editorial-drop-2');
    const atomic = attempts.find((attempt) => attempt.phase === 'final-atomic-factual-structure-recovery');
    const cleanup = attempts.find((attempt) => attempt.phase === 'final-atomic-factual-structure-recovery-cleanup-recheck');
    const themes = result.brief.markdown.match(/## 重点主题\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
    const signals = result.brief.markdown.match(/## 核心动向\n([\s\S]*?)(?=\n## 重点主题)/)?.[1] || '';
    const worth = result.brief.markdown.match(/## 值得细看\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
    assert.equal(editorialDrop?.accepted, true);
    assert.equal(editorialDrop?.themeCount, 3);
    assert.equal(editorialDrop?.completeKeyThemes, 0);
    assert.equal(editorialDrop?.issues.some((issue) => /重点主题数量错误：0/.test(issue)), false);
    assert.ok(atomic, JSON.stringify(attempts));
    assert.equal(atomic.accepted, false);
    assert.equal(atomic?.factualIssuesAfter, 1);
    assert.equal(cleanup?.accepted, true, JSON.stringify(cleanup));
    assert.deepEqual([...verificationModesByPhase.get('final-atomic-factual-structure-recovery') || []].sort(), ['editorial', 'entailment']);
    assert.equal((themes.match(/^### /gm) || []).length, 3);
    assert.equal((signals.match(/^\d+\. /gm) || []).length, 3);
    assert.equal((worth.match(/^[-*]\s+/gm) || []).length, 5, result.brief.markdown);
    assert.ok(rejectedWorthRef);
    assert.doesNotMatch(worth, new RegExp(`\\[${rejectedWorthRef}\\]`));
    assert.equal(signals.split(/\r?\n/).filter(Boolean).every((line) => (line.match(/\[\d+\]/g) || []).length >= 2), true);
    assert.doesNotMatch(result.brief.markdown, /\[0\]|待替换主题|Replacement theme|Placeholder|原文条目|公开记录|相关项目|original item|published record/i);
    assert.equal(radarQualityGate(input, result.brief.markdown), null);
    assert.equal(result.brief.promptInput.qualityPassed, true);
    assert.equal(service.data.briefs.length, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('fails closed without saving when three recovered themes have no eligible Worth evidence', async () => {
  const originalFetch = global.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-zero-theme-insufficient-pairs-'));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({
    ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model', outputLanguage: '简体中文' },
    brief: { style: 'deep', maxUnread: 20, forumCommentEnhancement: false }
  });
  authorizeAi(service, 'brief');
  const feed = service.store.upsertFeed({
    category: '工程',
    title: 'Insufficient Pair Feed',
    xmlUrl: 'https://example.com/insufficient-pairs.xml',
    type: 'articles'
  });
  const evidence = [
    ['Traceforce AI security monitoring tool', 'AI application runtime security monitoring.'],
    ['VulnHunter AI code security tool', 'Code security and vulnerability detection workflow.'],
    ['Pre-Authentication RCE in WordPress Core', 'A pre-authentication remote code execution vulnerability.'],
    ['FortiSandbox command injection added to CISA KEV', 'An unauthenticated command injection vulnerability entered CISA KEV.'],
    ['Kimi K3: Open Frontier Intelligence', 'An open 3T-class model with native multimodality.'],
    ['Inkling: Our Open-Weights Model', 'An open-weights multimodal Mixture-of-Experts model available for fine-tuning.']
  ];
  service.store.upsertEntries(feed.id, [
    ...evidence.map(([title, text], index) => ({ title, text, index })),
    ...Array.from({ length: 14 }, (_, index) => ({
      title: `普通发布记录 ${index + 1}`,
      text: '',
      index: evidence.length + index
    }))
  ].map((record) => ({
    id: `insufficient-${record.index}`,
    title: record.title,
    type: 'articles',
    sourceTitle: 'Insufficient Pair Feed',
    publishedAt: new Date(Date.UTC(2026, 6, 18) - record.index * 1000).toISOString(),
    link: `https://example.com/insufficient/${record.index}`,
    summary: record.text,
    text: record.text,
    body: []
  })));
  const input = buildDailyBriefInput({
    entries: service.data.entries,
    feeds: service.data.feeds,
    categories: service.data.categories,
    settings: service.data.settings,
    view: 'articles',
    limit: 20
  });
  const evidenceRefs = evidence.map((_item, index) => input.references.find((reference) => reference.id === `insufficient-${index}`));
  assert.equal(evidenceRefs.every(Boolean), true);
  const [securityOne, securityTwo, vulnerabilityOne, vulnerabilityTwo, modelOne, modelTwo] = evidenceRefs;
  const zeroThemeReport = [
    '# 安全工具与漏洞修复',
    '## 核心动向',
    `1. **Traceforce安全监控工具发布** [${securityOne.ref}]`,
    `2. **VulnHunter代码安全工具发布** [${securityTwo.ref}]`,
    `3. **WordPress披露预认证RCE** [${vulnerabilityOne.ref}]`,
    `4. **FortiSandbox未认证注入进入KEV** [${vulnerabilityTwo.ref}]`,
    `5. **Kimi K3发布开放3T级多模态模型** [${modelOne.ref}]`,
    `6. **Inkling发布开源权重多模态模型** [${modelTwo.ref}]`
  ].join('\n');
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const payload = JSON.parse(body.messages[1].content);
    let content = zeroThemeReport;
    if (payload.kind === 'tidings-ai-radar-factual-line-repair-input') content = '{"lines":[]}';
    if (payload.kind === 'tidings-ai-radar-claim-verification-input') {
      content = payload.mode === 'editorial' ? emptyRadarEditorialVerdicts(payload) : '{"issues":[]}';
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 1 } })
    };
  };
  try {
    await assert.rejects(
      () => service.generateUnreadBrief({ view: 'articles', limit: 20 }),
      (error) => {
        assert.equal(error.code, 'RADAR_QUALITY_FAILED');
        assert.equal(error.qualityIssues.some((issue) => /值得细看数量错误/.test(issue)), true, JSON.stringify(error.qualityIssues));
        const atomic = error.qualityAttempts.find((attempt) => attempt.phase === 'final-atomic-factual-structure-recovery');
        assert.equal(atomic?.completeKeyThemes, 3, JSON.stringify({ qualityIssues: error.qualityIssues, atomic }));
        assert.equal(atomic?.accepted, false);
        return true;
      }
    );
    assert.equal(service.data.briefs.length, 0);
  } finally {
    global.fetch = originalFetch;
  }
});


test('sorts snapshot articles by updated time before published time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-updated-sort-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({
    category: '测试',
    title: 'Timeline Feed',
    xmlUrl: 'https://example.com/timeline.xml',
    type: 'articles'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'published-newer',
    title: 'Published newer',
    type: 'articles',
    sourceTitle: 'Timeline Feed',
    publishedAt: '2026-07-04T08:00:00.000Z',
    updatedAt: '2026-07-04T08:00:00.000Z',
    text: 'published newer',
    body: []
  }, {
    id: 'updated-newer',
    title: 'Updated newer',
    type: 'articles',
    sourceTitle: 'Timeline Feed',
    publishedAt: '2026-07-01T08:00:00.000Z',
    updatedAt: '2026-07-05T08:00:00.000Z',
    text: 'updated newer',
    body: []
  }]);

  const snapshot = service.buildSnapshot();
  assert.deepEqual(snapshot.articles.articles.items.map((item) => item.id), ['updated-newer', 'published-newer']);
  assert.match(snapshot.articles.articles.items[0].date, /7月5日/);
  assert.equal(snapshot.feedsRaw.find((item) => item.id === feed.id).latestAt, '2026-07-05T08:00:00.000Z');
});

test('builds a representative 7k-entry snapshot without per-feed full-table work', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-snapshot-performance-'));
  const service = new TidingsService(dir);
  service.init();
  const data = service.data;
  data.categories = Array.from({ length: 20 }, (_, index) => ({
    id: `snapshot-category-${index}`,
    name: `Snapshot Category ${index}`,
    order: index
  }));
  data.feeds = Array.from({ length: 183 }, (_, index) => ({
    id: `snapshot-feed-${index}`,
    categoryId: `snapshot-category-${index % 20}`,
    title: `Snapshot Feed ${index}`,
    text: `Snapshot Feed ${index}`,
    xmlUrl: `https://snapshot-${index % 24}.example/feed/${index}`,
    status: 'ok',
    type: ['articles', 'articles', 'x', 'pictures', 'videos'][index % 5],
    unreadCount: 20,
    itemCount: 40,
    tags: []
  }));
  data.entries = data.feeds.flatMap((feed, feedIndex) => Array.from({ length: 40 }, (_, entryIndex) => ({
    id: `snapshot-entry-${feedIndex}-${entryIndex}`,
    feedId: feed.id,
    title: `Snapshot Entry ${feedIndex}-${entryIndex}`,
    link: `https://snapshot-content.example/${feedIndex}/${entryIndex}`,
    publishedAt: new Date(Date.UTC(2026, 6, 10) - (feedIndex * 40 + entryIndex) * 60000).toISOString(),
    type: feed.type,
    read: entryIndex % 2 === 0,
    starred: false,
    text: 'summary',
    contentHtml: '<p>summary</p>',
    body: [{ t: 'p', zh: 'summary' }]
  })));

  service.buildSnapshot();
  const samples = Array.from({ length: 3 }, () => {
    const startedAt = process.hrtime.bigint();
    const snapshot = service.buildSnapshot();
    assert.equal(snapshot.feedsRaw.length, 183);
    assert.equal(Object.keys(snapshot.content).length, 7320);
    return Number(process.hrtime.bigint() - startedAt) / 1e6;
  }).sort((a, b) => a - b);

  assert.ok(samples[1] < 150, `expected 7k-entry snapshot under 150ms, median was ${samples[1].toFixed(1)}ms`);
});

test('queries bounded entry metadata and fetches one detail body separately', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-entry-query-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({ category: 'Query', title: 'Query Feed', xmlUrl: 'https://example.com/query.xml', type: 'articles' });
  service.store.upsertEntries(feed.id, Array.from({ length: 25 }, (_, index) => ({
    id: `query-${index}`,
    title: `Query ${index}`,
    link: `https://example.com/query-${index}`,
    publishedAt: new Date(Date.UTC(2026, 6, 14) - index * 1000).toISOString(),
    type: 'articles',
    text: `Body ${index}`,
    body: [{ t: 'p', zh: `Body ${index}` }],
    read: index % 2 === 0
  })));

  const first = service.queryEntries({ view: 'articles', limit: 10 });
  const second = service.queryEntries({ view: 'articles', limit: 10, cursor: first.nextCursor });
  assert.equal(first.items.length, 10);
  assert.equal(first.items.some((item) => Object.hasOwn(item, 'body')), false);
  assert.equal(second.items.length, 10);
  assert.equal(second.items[0].id, 'query-10');
  assert.equal(first.total, 25);
  assert.equal(service.getEntryDetail('query-0').body[0].zh, 'Body 0');
  assert.equal(Object.keys(service.buildShellSnapshot().content).length, 0);
});

test('builds a worker-backed shell without touching Main entry projection paths', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-shell-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
  const worker = new EntryQueryWorker(dir);
  t.after(() => worker.close());
  const service = new TidingsService(dir, { entryQueryWorker: worker, useEntryStorageWorker: true });
  await service.init();
  const category = service.store.upsertCategory('Shell');
  const feed = service.store.upsertFeed({
    categoryId: category.id, title: 'Shell Feed', xmlUrl: 'https://example.com/shell.xml', type: 'articles'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'shell-entry', title: 'Shell entry', link: 'https://example.com/shell-entry',
    publishedAt: '2026-08-24T12:00:00.000Z', type: 'articles', read: false, contentHtml: '<p>cached</p>', body: []
  }]);
  await service.store.flushEntryPersistence();
  const expected = service.buildShellSnapshot();
  service.timelineEntries = () => assert.fail('worker-backed shell must not build the Main timeline');
  service.data.entries = new Proxy(service.data.entries, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) assert.fail('worker-backed shell must not scan Main entries');
      return Reflect.get(target, property, receiver);
    }
  });

  const shell = await service.buildShellSnapshotAsync();
  assert.deepEqual({ ...shell, dataStats: { ...shell.dataStats, cacheBytes: expected.dataStats.cacheBytes } }, expected);
  assert.equal(shell.views.find((view) => view.key === 'all').unreadCount, 1);
  assert.equal(shell.feeds.articles.find((row) => row.id === feed.id).num, 1);
  assert.equal(shell.feedsRaw.find((row) => row.id === feed.id).latestAt, '2026-08-24T12:00:00.000Z');
  assert.equal(shell.dataStats.cacheBytes > 0, true);
  await worker.close();
});

test('keeps a 20k-entry worker-backed shell off the Main event loop', { timeout: 60_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-shell-scale-'));
  const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
  const worker = new EntryQueryWorker(dir);
  t.after(async () => {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const service = new TidingsService(dir, { entryQueryWorker: worker, useEntryStorageWorker: true });
  await service.init();
  service.data.categories = Array.from({ length: 20 }, (_, index) => ({
    id: `shell-category-${index}`, name: `Category ${index}`, order: index
  }));
  service.data.feeds = Array.from({ length: 300 }, (_, index) => ({
    id: `shell-feed-${index}`, categoryId: `shell-category-${index % 20}`,
    title: `Feed ${index}`, xmlUrl: `https://example.com/feed-${index}.xml`,
    type: ['articles', 'x', 'pictures', 'videos'][index % 4], status: 'ok'
  }));
  const entries = Array.from({ length: 20_000 }, (_, index) => ({
    id: `shell-scale-${index}`, feedId: `shell-feed-${index % 300}`,
    title: `Entry ${index}`, link: `https://example.com/entry-${index}`,
    publishedAt: new Date(Date.UTC(2026, 7, 24) - index * 1000).toISOString(),
    type: ['articles', 'x', 'pictures', 'videos'][index % 4], read: index % 2 === 0,
    contentHtml: '<p>cached</p>', body: []
  }));
  await worker.applyEntryCommands([{ method: 'replaceEntries', args: [entries] }]);
  await worker.flush();
  service.timelineEntries = () => assert.fail('scaled shell must not build the Main timeline');
  service.data.entries = new Proxy(entries, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) assert.fail('scaled shell must not scan Main entries');
      return Reflect.get(target, property, receiver);
    }
  });
  await service.buildShellSnapshotAsync();
  await new Promise((resolve) => setImmediate(resolve));
  let maxTurnDelayMs = 0;
  let monitoring = true;
  let previous = performance.now();
  const monitor = new Promise((resolve) => {
    const tick = () => {
      const now = performance.now();
      maxTurnDelayMs = Math.max(maxTurnDelayMs, now - previous);
      previous = now;
      if (monitoring) setImmediate(tick);
      else resolve();
    };
    setImmediate(tick);
  });
  const shell = await service.buildShellSnapshotAsync();
  monitoring = false;
  await monitor;
  assert.equal(shell.views.find((view) => view.key === 'all').unreadCount, 10_000);
  assert.equal(shell.feedsRaw.length, 300);
  assert.ok(maxTurnDelayMs < 50, JSON.stringify({ maxTurnDelayMs }));
});

test('queryEntriesAsync projects worker-backed domain entries into the existing UI shape', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-entry-query-worker-async-'));
  const calls = [];
  const workerResult = {
    items: [{
      id: 'worker-entry',
      feedId: 'feed-worker',
      feedIds: ['feed-worker'],
      duplicateIds: ['worker-entry'],
      copies: [{ id: 'worker-entry', feedId: 'feed-worker', accountId: '' }],
      totalCopyCount: 5,
      hasMoreCopies: true,
      type: 'articles',
      title: 'Worker title',
      sourceTitle: 'Worker Feed',
      link: 'https://example.com/worker-entry',
      publishedAt: '2026-08-24T10:00:00.000Z',
      updatedAt: '2026-08-24T10:00:00.000Z',
      read: false,
      starred: true,
      imageUrl: 'https://example.com/thumb.png',
      text: 'Worker body excerpt',
      body: [{ t: 'p', zh: 'Worker body excerpt' }]
    }],
    nextCursor: 'opaque-worker-cursor',
    total: 1
  };
  const service = new TidingsService(dir, {
    entryQueryWorker: {
      queryEntries: async (options) => {
        calls.push(options);
        return workerResult;
      }
    }
  });
  service.init();

  const result = await service.queryEntriesAsync({ view: 'articles', cursor: 0, limit: 20 });
  assert.deepEqual(calls, [{ view: 'articles', limit: 20 }]);
  assert.equal(result.cursor, 0);
  assert.equal(result.nextCursor, 'opaque-worker-cursor');
  assert.equal(result.total, 1);
  assert.deepEqual(result.items[0], {
    id: 'worker-entry',
    feedId: 'feed-worker',
    feedIds: ['feed-worker'],
    duplicateIds: ['worker-entry'],
    copies: [{ id: 'worker-entry', feedId: 'feed-worker', accountId: '' }],
    totalCopyCount: 5,
    hasMoreCopies: true,
    source: 'Worker Feed',
    date: result.items[0].date,
    title: 'Worker title',
    excerpt: 'Worker body excerpt',
    thumb: 'https://example.com/thumb.png',
    active: false,
    unread: true,
    starred: true,
    isSocial: false,
    viewType: 'articles',
    bodyExpected: true,
    needsFullTextFetch: true
  });
});

test('queryEntriesAsync compact projections match the synchronous article, picture and video paths', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-entry-query-equivalence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const feed = service.store.upsertFeed({ title: 'Projection Feed', xmlUrl: 'https://example.com/projection.xml' });
  service.store.upsertEntries(feed.id, [{
    id: 'projection-article',
    type: 'articles',
    title: 'Article',
    sourceTitle: 'Projection Feed',
    link: 'https://example.com/article',
    publishedAt: '2026-08-24T10:00:00.000Z',
    summary: '<p>Article summary</p>',
    text: 'Short body',
    contentHtml: '<p>Short body</p>',
    body: [{ t: 'p', zh: 'Short body' }],
    read: false,
    starred: true
  }, {
    id: 'projection-picture',
    type: 'pictures',
    title: 'Picture',
    sourceTitle: 'Projection Feed',
    link: 'https://example.com/picture',
    imageUrl: 'https://example.com/picture.png',
    publishedAt: '2026-08-24T09:00:00.000Z',
    body: [],
    read: true,
    starred: true
  }, {
    id: 'projection-video',
    type: 'videos',
    title: 'Video',
    sourceTitle: 'Projection Feed',
    link: 'https://example.com/video',
    videoUrl: 'https://example.com/watch',
    embedUrl: 'https://example.com/embed',
    imageUrl: 'https://example.com/video.png',
    duration: '12:34',
    subtitles: [{ language: 'en', text: 'Caption' }],
    subtitleStatus: 'available',
    publishedAt: '2026-08-24T08:00:00.000Z',
    body: [],
    read: false
  }, ...['<tag', '</tag', '<img'].map((suffix, index) => ({
    id: `projection-malformed-${index}`,
    type: 'articles',
    title: `Malformed ${index}`,
    sourceTitle: 'Projection Feed',
    link: `https://example.com/malformed-${index}`,
    publishedAt: new Date(Date.UTC(2026, 7, 24, 7, 0, index)).toISOString(),
    fullTextStatus: 'feed',
    text: '',
    contentHtml: '',
    body: [{ t: 'html', html: `<p>${'甲'.repeat(600)}...</p>${suffix}` }],
    read: false
  })), {
    id: 'projection-z-id',
    type: 'articles',
    title: 'A',
    link: 'https://example.com/order-a',
    publishedAt: '2026-08-24T06:00:00.000Z',
    updatedAt: '2026-08-24T06:00:00.000Z',
    body: []
  }, {
    id: 'projection-a-id',
    type: 'articles',
    title: 'Z',
    link: 'https://example.com/order-z',
    publishedAt: '2026-08-24T06:00:00.000Z',
    updatedAt: '2026-08-24T06:00:00.000Z',
    body: []
  }]);
  const detailBefore = service.getEntryDetail('projection-article');
  service.store.entryStateDb?.close();
  const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
  service.entryQueryWorker = new EntryQueryWorker(dir);
  t.after(() => service.entryQueryWorker.close());

  const projections = {};
  const withoutWorkerCopyMetadata = (items) => items.map(({ totalCopyCount, hasMoreCopies, ...item }) => item);
  for (const view of ['articles', 'pictures', 'videos']) {
    const expected = service.queryEntries({ view, limit: 20 });
    const actual = await service.queryEntriesAsync({ view, limit: 20 });
    assert.deepEqual(withoutWorkerCopyMetadata(actual.items), withoutWorkerCopyMetadata(expected.items));
    assert.equal(actual.total, expected.total);
    assert.equal(actual.items.every((item) => Object.hasOwn(item, 'totalCopyCount')
      && Object.hasOwn(item, 'hasMoreCopies')), true);
    projections[view] = actual;
  }
  assert.deepEqual(
    projections.articles.items
      .filter((item) => item.id === 'projection-a-id' || item.id === 'projection-z-id')
      .map((item) => item.id),
    ['projection-a-id', 'projection-z-id']
  );
  for (let index = 0; index < 3; index += 1) {
    const item = projections.articles.items.find((entry) => entry.id === `projection-malformed-${index}`);
    assert.equal(item.needsFullTextFetch, true);
  }
  assert.deepEqual(service.getEntryDetail('projection-article'), detailBefore);
  assert.equal(detailBefore.body[0].zh, 'Short body');
});

test('queryEntriesAsync propagates a superseded stale query without displacing newer work', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-entry-query-superseded-'));
  let calls = 0;
  const service = new TidingsService(dir, {
    entryQueryWorker: {
      async queryEntries() {
        calls += 1;
        const error = new Error('superseded');
        error.code = 'ENTRY_QUERY_SUPERSEDED';
        throw error;
      }
    }
  });
  service.init();

  await assert.rejects(
    service.queryEntriesAsync({ view: 'articles', cursor: 0, limit: 20 }),
    (error) => error?.code === 'ENTRY_QUERY_SUPERSEDED'
  );
  assert.equal(calls, 1);
});

test('production storage mode loads entries in the worker without opening a Main database', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-storage-owner-'));
  const calls = [];
  const worker = {
    loadEntries: async (legacyEntries) => { calls.push(legacyEntries); return { entries: [], migratedLegacyEntries: false }; },
    queryEntries: async () => ({ items: [], nextCursor: null, total: 0 }),
    applyEntryCommands: async () => null,
    flush: async () => null
  };
  const service = new TidingsService(dir, {
    entryQueryWorker: worker,
    useEntryStorageWorker: true
  });

  await service.init();

  assert.equal(service.store.entryStateDb, null);
  assert.equal(service.store.entryPersistence.worker, worker);
  assert.deepEqual(calls, [[]]);
  assert.throws(() => service.store.entryStateDb.db, TypeError);
});

test('storage startup clears excess Smoke reports before its worker cache quota pass', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-startup-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const order = [];
  const phases = [];
  const worker = {
    queryShellAggregate: async ({ smokeReportBytes }) => {
      order.push(['aggregate', smokeReportBytes]);
      return { cacheBytes: 801 * 1024 * 1024 };
    },
    enforceCacheLimit: async (limitBytes, options) => {
      order.push(['quota', limitBytes, options.reservedBytes]);
      return { entries: 0 };
    },
    loadEntries: async () => {
      order.push(['load']);
      return { entries: [], migratedLegacyEntries: false };
    },
    applyEntryCommands: async () => null,
    flush: async () => null
  };
  const service = new TidingsService(dir, {
    useEntryStorageWorker: true, entryQueryWorker: worker,
    onStartupPhase: (phase) => phases.push(phase)
  });
  const loadMetadata = service.store.loadMetadata.bind(service.store);
  service.store.loadMetadata = () => {
    loadMetadata();
    service.store.data.smokeReports = [{ result: 'prior report' }];
  };

  await service.init();

  assert.equal(order[0][0], 'aggregate');
  assert.ok(order[0][1] > 0);
  assert.deepEqual(order.slice(1), [['quota', 800 * 1024 * 1024, 0], ['load']]);
  assert.deepEqual(phases.slice(0, 2), ['cache-cleanup', 'entry-load']);
  assert.deepEqual(service.data.smokeReports, []);
});

test('storage startup continues lightweight loading when cache quota cleanup fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-startup-cache-fail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const failure = new Error('quota pass failed');
  const order = [];
  const service = new TidingsService(dir, {
    useEntryStorageWorker: true,
    entryQueryWorker: {
      enforceCacheLimit: async () => { order.push('quota'); throw failure; },
      loadEntries: async () => { order.push('load'); return { entries: [] }; },
      applyEntryCommands: async () => null,
      flush: async () => null
    }
  });
  const diagnostics = [];
  service.reportBackgroundError = (error, context) => diagnostics.push({ error, context });

  await service.init();

  assert.deepEqual(order, ['quota', 'load']);
  assert.deepEqual(diagnostics, [{ error: failure, context: { phase: 'cache-cleanup' } }]);
});

test('storage startup reports only the count of oversized entries it skipped', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-oversized-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const counts = [];
  const service = new TidingsService(dir, {
    useEntryStorageWorker: true,
    entryQueryWorker: {
      loadEntries: async () => ({ entries: [], skippedOversizedEntries: 2 }),
      applyEntryCommands: async () => null,
      flush: async () => null
    },
    onEntryLoadRecovery: (count) => counts.push(count)
  });

  await service.init();

  assert.deepEqual(counts, [2]);
  assert.equal(service.store.lastLoadRecovery.skippedOversizedEntries, 2);
});

test('storage init flushes recovered migrations before enabling account work', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-storage-recovery-barrier-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let releaseFlush;
  const flushReady = new Promise((resolve) => { releaseFlush = resolve; });
  const order = [];
  const service = new TidingsService(dir, {
    useEntryStorageWorker: true,
    entryQueryWorker: {
      loadEntries: async () => ({ entries: [], migratedLegacyEntries: false }),
      applyEntryCommands: async () => null,
      flush: async () => { order.push('flush:start'); await flushReady; order.push('flush:end'); }
    },
    syncAccountService: {
      recoverIncompleteMigrations: () => {
        order.push('recover');
        service.store.entryPersistenceTarget().upsertEntries([{
          id: 'recovered-entry', feedId: '', title: 'Recovered', body: []
        }]);
        return { recovered: 1 };
      },
      setNetworkEnabled: () => { order.push('network'); },
      resumePendingMutations: () => { order.push('resume'); },
      syncPromises: new Map(),
      flushPromises: new Map()
    }
  });

  let settled = false;
  const init = service.init().finally(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.deepEqual(order, ['recover', 'flush:start']);

  releaseFlush();
  await init;
  assert.deepEqual(order, ['recover', 'flush:start', 'flush:end', 'network', 'resume']);
});

test('storage init fails closed when recovered migrations cannot be persisted', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-storage-recovery-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const flushError = Object.assign(new Error('storage unavailable'), { code: 'ENTRY_STORAGE_UNAVAILABLE' });
  let networkCalls = 0;
  let resumeCalls = 0;
  const service = new TidingsService(dir, {
    useEntryStorageWorker: true,
    entryQueryWorker: {
      loadEntries: async () => ({ entries: [], migratedLegacyEntries: false }),
      applyEntryCommands: async () => { throw flushError; },
      flush: async () => { throw flushError; }
    },
    syncAccountService: {
      recoverIncompleteMigrations: () => {
        service.store.entryPersistenceTarget().upsertEntries([{
          id: 'recovered-entry', feedId: '', title: 'Recovered', body: []
        }]);
        return { recovered: 1 };
      },
      setNetworkEnabled: () => { networkCalls += 1; },
      resumePendingMutations: () => { resumeCalls += 1; },
      syncPromises: new Map(),
      flushPromises: new Map()
    }
  });

  await assert.rejects(service.init(), (error) => error === flushError);
  assert.equal(networkCalls, 0);
  assert.equal(resumeCalls, 0);
});

test('storage init does not flush or yield when no migration is recovered', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-storage-no-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const order = [];
  const service = new TidingsService(dir, {
    syncAccountService: {
      recoverIncompleteMigrations: () => { order.push('recover'); return { recovered: 0 }; },
      setNetworkEnabled: () => { order.push('network'); },
      resumePendingMutations: () => { order.push('resume'); },
      syncPromises: new Map(),
      flushPromises: new Map()
    }
  });
  service.store.flushEntryPersistence = async () => { order.push('flush'); };

  const init = service.init();
  assert.deepEqual(order, ['recover', 'network', 'resume']);
  await init;
  assert.deepEqual(order, ['recover', 'network', 'resume']);
});

test('storage init closes its factory-owned worker exactly once when the initial JSON write fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-storage-init-cleanup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const writeError = new Error('disk full');
  writeError.code = 'ENOSPC';
  let closeCalls = 0;
  let closeFinished = false;
  const worker = {
    loadEntries: async () => ({ entries: [], migratedLegacyEntries: false }),
    applyEntryCommands: async () => null,
    flush: async () => null,
    close: async () => {
      closeCalls += 1;
      await new Promise((resolve) => setImmediate(resolve));
      closeFinished = true;
    }
  };
  const service = new TidingsService(dir, {
    entryQueryWorkerFactory: () => worker,
    useEntryStorageWorker: true
  });
  service.store.writeNow = () => { throw writeError; };

  await assert.rejects(service.init(), (error) => error === writeError);

  assert.equal(closeCalls, 1);
  assert.equal(closeFinished, true);
  assert.equal(service.entryQueryWorker, null);
  assert.equal(service.store.entryPersistence, null);
});

test('storage init does not close a caller-owned injected worker when initialization fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-storage-init-injected-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const writeError = new Error('disk full');
  writeError.code = 'ENOSPC';
  let closeCalls = 0;
  const worker = {
    loadEntries: async () => ({ entries: [], migratedLegacyEntries: false }),
    applyEntryCommands: async () => null,
    flush: async () => null,
    close: async () => { closeCalls += 1; }
  };
  const service = new TidingsService(dir, {
    entryQueryWorker: worker,
    useEntryStorageWorker: true
  });
  service.store.writeNow = () => { throw writeError; };

  await assert.rejects(service.init(), (error) => error === writeError);

  assert.equal(closeCalls, 0);
  assert.equal(service.entryQueryWorker, worker);
  assert.equal(service.store.entryPersistence, null);
});

test('production storage mode seeds legacy JSON in the worker before clearing it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-storage-migration-'));
  const file = path.join(dir, 'tidings-data.json');
  const seed = new TidingsService(dir);
  seed.init();
  const feed = seed.store.upsertFeed({ title: 'Legacy', xmlUrl: 'https://example.com/legacy.xml' });
  seed.store.entryStateDb.replaceEntries([]);
  const legacy = { id: 'legacy-worker-entry', feedId: feed.id, title: 'Legacy entry', body: [] };
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  disk.entries = [legacy];
  fs.writeFileSync(file, JSON.stringify(disk));
  seed.store.entryStateDb.close();

  const service = new TidingsService(dir, { useEntryStorageWorker: true });
  const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
  service.entryQueryWorkerFactory = (dataDir) => new EntryQueryWorker(dataDir);
  await service.init();
  try {
    assert.equal(service.store.entryStateDb, null);
    assert.deepEqual(service.data.entries.map((entry) => entry.id), ['legacy-worker-entry']);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries, []);
    assert.deepEqual(
      (await service.entryQueryWorker.queryEntries({ view: 'all', limit: 10 })).items.map((entry) => entry.id),
      ['legacy-worker-entry']
    );
  } finally {
    await service.entryQueryWorker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshFeed awaits worker persistence before resolving', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-persistence-'));
  let releaseWrite;
  let markWriteStarted;
  const writeStarted = new Promise((resolve) => { markWriteStarted = resolve; });
  let flushCalls = 0;
  const worker = {
    loadEntries: async () => ({ entries: [], migratedLegacyEntries: false }),
    queryEntries: async () => ({ items: [], nextCursor: null, total: 0 }),
    applyEntryCommands: async () => new Promise((resolve) => { releaseWrite = resolve; markWriteStarted(); }),
    flush: async () => { flushCalls += 1; }
  };
  const service = new TidingsService(dir, { entryQueryWorker: worker, useEntryStorageWorker: true });
  await service.init();
  const feed = service.store.upsertFeed({ category: 'Test', title: 'Feed', xmlUrl: 'https://example.com/feed.xml' });
  const refresh = service.refreshFeed(feed.id, {
    parsedFeed: {
      title: 'Feed', feedUrl: feed.xmlUrl, htmlUrl: '', entries: [{
        id: 'refresh-visible', title: 'Visible after write', link: 'https://example.com/item',
        publishedAt: '2026-08-24T10:00:00.000Z', type: 'articles', body: []
      }]
    },
    fetchIcon: false
  });
  let settled = false;
  refresh.finally(() => { settled = true; });
  await writeStarted;
  assert.equal(settled, false);
  releaseWrite();
  const result = await refresh;
  assert.equal(result.inserted, 1);
  assert.equal(settled, true);
  assert.equal(flushCalls, 1);
});

test('does not persist new feed validators when entry persistence cannot be made durable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-validator-durability-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const failure = Object.assign(new Error('entry write failed'), { code: 'SQLITE_IOERR' });
  const worker = {
    loadEntries: async () => ({ entries: [], migratedLegacyEntries: false }),
    queryEntries: async () => ({ items: [], nextCursor: null, total: 0 }),
    applyEntryCommands: async () => { throw failure; },
    flush: async () => null
  };
  const service = new TidingsService(dir, {
    entryQueryWorker: worker,
    useEntryStorageWorker: true,
    parseFeed: async () => ({
      title: 'Durable feed',
      feedUrl: 'https://example.com/feed.xml',
      htmlUrl: 'https://example.com/',
      status: 200,
      etag: '"new"',
      lastModified: 'Tue, 25 Aug 2026 08:00:00 GMT',
      entries: [{
        id: 'durability-entry', title: 'Must be durable before validator advances',
        link: 'https://example.com/item', publishedAt: '2026-08-25T08:00:00.000Z',
        type: 'articles', body: []
      }]
    })
  });
  await service.init();
  const feed = service.store.upsertFeed({
    category: 'Durability', title: 'Durable feed', xmlUrl: 'https://example.com/feed.xml',
    httpEtag: '"old"', httpLastModified: 'Mon, 24 Aug 2026 08:00:00 GMT'
  });

  await assert.rejects(
    service.refreshFeedNow(feed.id, { fetchIcon: false }),
    (error) => error === failure
  );

  assert.equal(feed.httpEtag, '"old"');
  assert.equal(feed.httpLastModified, 'Mon, 24 Aug 2026 08:00:00 GMT');
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8'));
  const persistedFeed = persisted.feeds.find((item) => item.id === feed.id);
  assert.equal(persistedFeed.httpEtag, '"old"');
  assert.equal(persistedFeed.httpLastModified, 'Mon, 24 Aug 2026 08:00:00 GMT');
});

test('persists a parser-declared media type during feed refresh', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-declared-feed-type-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir, {
    parseFeed: async (url) => ({
      title: 'Declared podcast',
      declaredType: 'audio',
      feedUrl: url,
      htmlUrl: 'https://example.com/podcast',
      entries: [{
        id: 'declared-episode', title: 'Episode', link: 'https://example.com/episode',
        publishedAt: '2026-08-30T00:00:00.000Z', type: 'articles', body: []
      }]
    })
  });
  await service.init();
  const feed = service.store.upsertFeed({ title: 'Pending', xmlUrl: 'https://example.com/podcast.xml' });

  await service.refreshFeedNow(feed.id, { fetchIcon: false });

  assert.equal(feed.declaredType, 'audio');
  assert.equal(feed.type, 'audio');
  const reloaded = new TidingsService(dir);
  await reloaded.init();
  assert.equal(reloaded.data.feeds.find((item) => item.id === feed.id).type, 'audio');
});

test('does not commit batched feed validators before the shared entry barrier succeeds', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-validator-batch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const failure = Object.assign(new Error('entry batch failed'), { code: 'SQLITE_IOERR' });
  const worker = {
    loadEntries: async () => ({ entries: [], migratedLegacyEntries: false }),
    queryEntries: async () => ({ items: [], nextCursor: null, total: 0 }),
    applyEntryCommands: async () => { throw failure; },
    flush: async () => null
  };
  const service = new TidingsService(dir, {
    entryQueryWorker: worker,
    useEntryStorageWorker: true,
    parseFeed: async (url) => ({
      title: url, feedUrl: url, htmlUrl: url, status: 200,
      etag: '"new-batch"', lastModified: 'Tue, 25 Aug 2026 09:00:00 GMT',
      entries: [{
        id: 'entry:' + url, title: url, link: url + '#item',
        publishedAt: '2026-08-25T09:00:00.000Z', type: 'articles', body: []
      }]
    })
  });
  await service.init();
  service.data.categories = [];
  service.data.feeds = Array.from({ length: 2 }, (_, index) => ({
    id: 'validator-feed-' + index,
    title: 'Validator ' + index,
    xmlUrl: 'https://example.com/feed-' + index + '.xml',
    categoryId: '',
    httpEtag: '"old-' + index + '"',
    httpLastModified: 'Mon, 24 Aug 2026 09:00:00 GMT'
  }));
  service.data.entries = [];

  await assert.rejects(
    service.refreshAll({ fetchIcon: false, concurrency: 2 }),
    (error) => error === failure
  );

  assert.deepEqual(service.data.feeds.map((feed) => feed.httpEtag), ['"old-0"', '"old-1"']);
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8'));
  assert.deepEqual(persisted.feeds.map((feed) => feed.httpEtag), ['"old-0"', '"old-1"']);
});

test('commits feed validators only after entry persistence succeeds', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-validator-success-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let releaseWrite;
  let markWriteStarted;
  const writeStarted = new Promise((resolve) => { markWriteStarted = resolve; });
  const worker = {
    loadEntries: async () => ({ entries: [], migratedLegacyEntries: false }),
    queryEntries: async () => ({ items: [], nextCursor: null, total: 0 }),
    applyEntryCommands: async () => new Promise((resolve) => { releaseWrite = resolve; markWriteStarted(); }),
    flush: async () => null
  };
  const service = new TidingsService(dir, {
    entryQueryWorker: worker,
    useEntryStorageWorker: true,
    parseFeed: async () => ({
      title: 'Durable feed', feedUrl: 'https://example.com/feed.xml', htmlUrl: '',
      status: 200, etag: '"new"', lastModified: '',
      entries: [{ id: 'durable-entry', title: 'Durable', link: 'https://example.com/item', body: [] }]
    })
  });
  await service.init();
  const feed = service.store.upsertFeed({
    category: 'Durability', title: 'Durable feed', xmlUrl: 'https://example.com/feed.xml', httpEtag: '"old"'
  });

  const refresh = service.refreshFeedNow(feed.id, { fetchIcon: false });
  await writeStarted;
  assert.equal(feed.httpEtag, '"old"');
  releaseWrite();
  await refresh;
  assert.equal(feed.httpEtag, '"new"');
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8'));
  assert.equal(persisted.feeds.find((item) => item.id === feed.id).httpEtag, '"new"');
});

test('refreshAll awaits one persistence barrier after full and scoped batches', async (t) => {
  for (const scope of ['full', 'scoped']) {
    await t.test(scope, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-service-refresh-${scope}-persistence-`));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const service = new TidingsService(dir);
      await service.init();
      service.data.categories = [];
      service.data.feeds = Array.from({ length: 3 }, (_, index) => ({
        id: `${scope}-feed-${index}`,
        title: `${scope} feed ${index}`,
        xmlUrl: `https://host-${index}.example/feed.xml`,
        categoryId: ''
      }));
      service.data.entries = [];
      service.refreshFeedNowUncommitted = async (feedId) => ({ ok: true, feedId });
      let releaseFlush;
      let markFlushStarted;
      const flushGate = new Promise((resolve) => { releaseFlush = resolve; });
      const flushStarted = new Promise((resolve) => { markFlushStarted = resolve; });
      let flushCalls = 0;
      service.store.flushEntryPersistence = async () => {
        flushCalls += 1;
        markFlushStarted();
        await flushGate;
      };
      const feedIds = scope === 'scoped'
        ? service.data.feeds.slice(0, 2).map((feed) => feed.id)
        : undefined;
      let settled = false;
      const refresh = service.refreshAll({ feedIds, fetchIcon: false, concurrency: 3 })
        .finally(() => { settled = true; });

      try {
        await flushStarted;
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(flushCalls, 1);
        assert.equal(settled, false);
        releaseFlush();
        const results = await refresh;
        assert.equal(results.length, feedIds?.length || service.data.feeds.length);
        assert.equal(flushCalls, 1);
      } finally {
        releaseFlush();
        await refresh.catch(() => null);
      }
    });
  }
});

test('refreshAll preserves persistence repair and failure propagation at its final barrier', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-repair-'));
  t.after(() => {
    clearTimeout(service.store.cacheEnforcementTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const failure = Object.assign(new Error('refresh write failed'), { code: 'SQLITE_IOERR' });
  const batches = [];
  let failed = false;
  let flushCalls = 0;
  const worker = {
    loadEntries: async () => ({ entries: [], migratedLegacyEntries: false }),
    queryEntries: async () => ({ items: [], nextCursor: null, total: 0 }),
    applyEntryCommands: async (commands) => {
      batches.push(commands);
      if (!failed) {
        failed = true;
        throw failure;
      }
    },
    flush: async () => { flushCalls += 1; }
  };
  const service = new TidingsService(dir, { entryQueryWorker: worker, useEntryStorageWorker: true });
  await service.init();
  service.data.categories = [];
  service.data.feeds = Array.from({ length: 3 }, (_, index) => ({
    id: `repair-feed-${index}`,
    title: `Repair feed ${index}`,
    xmlUrl: `https://host-${index}.example/feed.xml`,
    categoryId: ''
  }));
  service.data.entries = [];
  service.refreshFeedNowUncommitted = async (feedId, options = {}) => {
    service.store.upsertEntries(feedId, [{
      id: `${feedId}-entry`,
      title: feedId,
      type: 'articles',
      body: []
    }], { existingById: new Map(), persistenceEntryIds: options.persistenceEntryIds });
    return { ok: true, feedId };
  };

  await assert.rejects(
    service.refreshAll({ fetchIcon: false, concurrency: 1 }),
    (error) => error === failure
  );

  const upsertBatches = batches.filter((commands) => commands[0]?.method === 'upsertEntries');
  const repairBatches = batches.filter((commands) => commands[0]?.method === 'replaceEntries');
  assert.equal(upsertBatches.length, 1);
  assert.equal(upsertBatches[0][0].args[0].length, 3);
  assert.equal(repairBatches.length, 1);
  assert.equal(repairBatches[0][0].args[0].length, 3);
  assert.equal(flushCalls, 1);
});

test('searches the complete local feed and article-title corpus with bounded projections', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-library-search-'));
  const service = new TidingsService(dir);
  service.init();
  const alpha = service.store.upsertFeed({
    category: '技术',
    title: 'Alpha Engineering',
    xmlUrl: 'https://example.com/alpha.xml',
    type: 'articles'
  });
  const beta = service.store.upsertFeed({
    category: '设计',
    title: 'Beta Design',
    xmlUrl: 'https://example.com/beta.xml',
    type: 'articles'
  });
  service.store.upsertEntries(alpha.id, [{
    id: 'search-alpha-new',
    title: 'A complete Spotlight search',
    sourceTitle: 'Alpha Engineering',
    link: 'https://example.com/alpha/new',
    publishedAt: '2026-08-18T08:00:00.000Z',
    type: 'articles',
    text: 'The body must not be returned from search.',
    body: [{ t: 'p', zh: '正文不应进入搜索结果。' }]
  }, {
    id: 'search-alpha-old',
    title: 'Older searchable title',
    sourceTitle: 'Alpha Engineering',
    link: 'https://example.com/alpha/old',
    publishedAt: '2026-08-17T08:00:00.000Z',
    type: 'articles',
    body: []
  }]);
  service.store.upsertEntries(beta.id, [{
    id: 'search-beta',
    title: 'Unrelated article',
    sourceTitle: 'Beta Design',
    link: 'https://example.com/beta/item',
    publishedAt: '2026-08-16T08:00:00.000Z',
    type: 'articles',
    body: []
  }]);

  const feeds = service.searchLibrary({ type: 'feeds', query: 'alpha', limit: 20 });
  assert.equal(feeds.total, 1);
  assert.deepEqual(feeds.items.map((item) => item.id), [alpha.id]);
  assert.equal(feeds.items[0].kind, 'feed');
  assert.equal(feeds.items[0].category, '技术');

  const articles = service.searchLibrary({ type: 'articles', query: 'search', limit: 1 });
  assert.equal(articles.total, 2);
  assert.equal(articles.items.length, 1);
  assert.equal(articles.items[0].id, 'search-alpha-new');
  assert.equal(articles.items[0].kind, 'article');
  assert.equal(articles.items[0].source, 'Alpha Engineering');
  assert.equal(Object.hasOwn(articles.items[0], 'body'), false);

  const sourceOnly = service.searchLibrary({ type: 'articles', query: 'Beta Design', limit: 20 });
  assert.equal(sourceOnly.total, 0);
});

test('hides cached Wechat2RSS launch links from entry detail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-wechat-launch-link-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({ title: 'WeChat Feed', xmlUrl: 'https://rss.example.com/feed.xml' });
  const articleUrl = 'https://mp.weixin.qq.com/s?__biz=example&mid=1&idx=1&sn=abc';
  const proxyUrl = `https://rss.example.com/link-proxy?k=12345678&r=1&u=${encodeURIComponent(articleUrl)}`;
  service.store.upsertEntries(feed.id, [{
    id: 'cached-wechat-launch-link',
    title: 'Cached article',
    link: articleUrl,
    body: [
      { t: 'p', zh: '正文' },
      { t: 'p', zh: '跳转微信打开', html: `<a href="${proxyUrl}">跳转微信打开</a>` }
    ]
  }]);

  assert.deepEqual(service.getEntryDetail('cached-wechat-launch-link').body.map((block) => block.zh), ['正文']);
});

test('computes dock badges for compact, exact, dot, and disabled unread modes', () => {
  const empty = dockBadgeState({
    settings: { appearance: { dockUnread: true } },
    entries: [{ read: true }, { read: true }]
  });
  assert.equal(empty.unread, 0);
  assert.equal(empty.label, '');
  assert.equal(empty.badgeCount, 0);
  assert.equal(empty.icon, 'default');

  const entries = Array.from({ length: 125 }, (_, index) => ({ id: `dock-${index}`, read: false }));
  const compact = dockBadgeState({
    settings: { appearance: { dockUnread: true, unreadDisplayMode: 'compact' } },
    entries
  });
  assert.equal(compact.label, '99+');
  assert.equal(compact.badgeCount, 99);
  assert.equal(compact.icon, 'default');

  const exact = dockBadgeState({
    settings: { appearance: { dockUnread: true, unreadDisplayMode: 'exact' } },
    entries
  });
  assert.equal(exact.label, '125');
  assert.equal(exact.badgeCount, 125);
  assert.equal(exact.icon, 'default');

  const dot = dockBadgeState({
    settings: { appearance: { dockUnread: true, unreadDisplayMode: 'dot' } },
    entries
  });
  assert.equal(dot.label, '');
  assert.equal(dot.badgeCount, 0);
  assert.equal(dot.icon, 'dot');

  const disabled = dockBadgeState({
    settings: { appearance: { dockUnread: false, unreadDisplayMode: 'dot' } },
    entries: [{ read: false }]
  });
  assert.equal(disabled.label, '');
  assert.equal(disabled.badgeCount, 0);
  assert.equal(disabled.icon, 'default');
});

test('sanitizes Windows reserved export names without changing macOS names', () => {
  assert.equal(safeFileName('CON', 'win32'), '_CON');
  assert.equal(safeFileName('LPT1.notes', 'win32'), '_LPT1.notes');
  assert.equal(safeFileName('Quarterly report. ', 'win32'), 'Quarterly report');
  assert.equal(safeFileName('CON', 'darwin'), 'CON');
});

test('deduplicates overlapping feed entries in aggregated timelines and read state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-dedupe-'));
  const service = new TidingsService(dir);
  service.init();
  const feeds = [
    service.store.upsertFeed({ category: '资讯', title: '36氪快讯', xmlUrl: 'https://36kr.com/feed-newsflash' }),
    service.store.upsertFeed({ category: '资讯', title: '36氪', xmlUrl: 'https://36kr.com/feed' }),
    service.store.upsertFeed({ category: '资讯', title: '36氪 HTTP', xmlUrl: 'http://www.36kr.com/feed' })
  ];
  feeds.forEach((feed, index) => service.store.upsertEntries(feed.id, [{
    id: `overlap-${index}`,
    title: index === 1 ? '高盛称套利交易当前处境为2000年以来最佳-36氪' : '高盛称套利交易当前处境为2000年以来最佳',
    sourceTitle: '36氪',
    link: 'https://36kr.com/newsflashes/9000000000000001?f=rss',
    publishedAt: '2026-07-10T07:55:50.000Z',
    type: 'articles',
    body: [],
    read: index === 1
  }]));
  service.store.updateEntry('overlap-1', { read: true });

  const snapshot = service.buildSnapshot();
  const matches = snapshot.articles.all.items.filter((item) => /高盛称套利交易/.test(item.title));
  assert.equal(matches.length, 1);
  assert.deepEqual(new Set(matches[0].feedIds), new Set(feeds.map((feed) => feed.id)));
  assert.equal(matches[0].unread, true);
  assert.equal(dockBadgeState(service.data).unread, 1);

  const result = service.markEntriesRead([matches[0].id], true);
  assert.equal(result.updated, 2);
  assert.equal(service.data.entries.filter((entry) => /高盛称套利交易/.test(entry.title)).every((entry) => entry.read), true);
  assert.equal(dockBadgeState(service.data).unread, 0);

  const distinct = dedupeTimelineEntries([{
    id: 'same-url-a', feedId: feeds[0].id, title: '第一篇', sourceTitle: '示例', link: 'https://example.com/rolling', read: false
  }, {
    id: 'same-url-b', feedId: feeds[0].id, title: '第二篇', sourceTitle: '示例', link: 'https://example.com/rolling', read: false
  }]);
  assert.equal(distinct.length, 2);
  const crossAccount = dedupeTimelineEntries([{
    id: 'copy-remote', feedId: 'feed-remote', accountId: 'sync:freshrss:test', title: '同一篇', link: 'https://example.com/copy', read: false
  }, {
    id: 'copy-local', feedId: 'feed-local', title: '同一篇', link: 'https://example.com/copy', read: false
  }]);
  assert.deepEqual(crossAccount[0].duplicateIds, ['copy-local', 'copy-remote']);
  assert.deepEqual(crossAccount[0].feedIds, ['feed-local', 'feed-remote']);
  assert.deepEqual(crossAccount[0].copies, [
    { id: 'copy-local', feedId: 'feed-local', accountId: '' },
    { id: 'copy-remote', feedId: 'feed-remote', accountId: 'sync:freshrss:test' }
  ]);
  const deferredCopies = dedupeTimelineEntries([{
    id: 'copy-short', feedId: 'feed-short', title: '同一篇', link: 'https://example.com/deferred',
    __tidingsDeferredPayload: true, __tidingsRichnessScore: 40
  }, {
    id: 'copy-rich', feedId: 'feed-rich', title: '同一篇', link: 'https://example.com/deferred',
    __tidingsDeferredPayload: true, __tidingsRichnessScore: 400
  }]);
  assert.equal(deferredCopies[0].id, 'copy-rich');
  assert.equal(INITIAL_UNREAD_WINDOW_DAYS, 7);
});

test('invalidates the canonical entry index when an existing entry identity changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-dedupe-index-'));
  const service = new TidingsService(dir);
  service.init();
  const feedA = service.store.upsertFeed({ category: '索引', title: 'A', xmlUrl: 'https://example.com/a.xml' });
  const feedB = service.store.upsertFeed({ category: '索引', title: 'B', xmlUrl: 'https://example.com/b.xml' });
  service.store.upsertEntries(feedA.id, [{ id: 'index-a', title: 'Same', link: 'https://example.com/same', body: [] }]);
  service.store.upsertEntries(feedB.id, [{ id: 'index-b', title: 'Same', link: 'https://example.com/same', body: [] }]);
  assert.deepEqual(new Set(service.getEntryDetail('index-a').duplicateIds), new Set(['index-a', 'index-b']));

  service.store.updateEntry('index-b', { link: 'https://example.com/different' });

  assert.deepEqual(service.getEntryDetail('index-a').duplicateIds, ['index-a']);
  assert.deepEqual(service.getEntryDetail('index-b').duplicateIds, ['index-b']);
});

test('does not resurrect entries when a feed is deleted during an in-flight refresh', async () => {
  let releaseResponse;
  const responseGate = new Promise((resolve) => { releaseResponse = resolve; });
  let requestStarted;
  const requestGate = new Promise((resolve) => { requestStarted = resolve; });
  const server = http.createServer(async (_req, res) => {
    requestStarted();
    await responseGate;
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>Deleted Feed</title><item><title>Late item</title><link>https://example.com/late</link><guid>late</guid></item></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-delete-race-'));
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({
      category: '竞态', title: 'Deleted Feed', xmlUrl: `http://127.0.0.1:${server.address().port}/feed.xml`
    });
    const refresh = service.refreshFeed(feed.id, { fetchIcon: false, source: 'test' });
    await requestGate;
    service.store.removeFeed(feed.id);
    releaseResponse();
    const result = await refresh;

    assert.equal(result.removed, true);
    assert.equal(result.skipped, true);
    assert.equal(service.data.feeds.some((item) => item.id === feed.id), false);
    assert.equal(service.data.entries.some((entry) => entry.feedId === feed.id), false);
    assert.equal(service.store.entryStateDb.db.prepare('SELECT COUNT(*) AS count FROM entries WHERE feed_id = ?').get(feed.id).count, 0);
  } finally {
    releaseResponse?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('allows read-state writes while a feed refresh is active', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-read-lock-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({ category: '刷新锁', title: 'Lock Feed', xmlUrl: 'https://example.com/lock.xml' });
  service.store.upsertEntries(feed.id, [{ id: 'refresh-lock-entry', title: 'Locked read', body: [] }]);
  const operationId = service.beginRefreshOperation({ scope: 'all', source: 'test', total: 1 });
  service.startRefreshOperationItem(operationId, feed.id);
  assert.equal(service.getRefreshState().inFlight, 1);
  assert.equal(service.markRead('refresh-lock-entry', true).read, true);
  assert.equal(service.markFeedRead(feed.id, false).updated, 1);
  assert.equal(service.markRead('refresh-lock-entry', true).read, true);
  service.updateRefreshOperation(operationId, { ok: true, feedId: feed.id });
  assert.equal(service.getRefreshState().inFlight, 0);
  service.finishRefreshOperation(operationId);
  assert.equal(service.getEntryDetail('refresh-lock-entry').read, true);
});

test('repairs cached prose pre blocks and restores their source links in snapshots', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-prose-pre-repair-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({ category: '正文修复', title: '36氪', xmlUrl: 'https://36kr.com/feed-newsflash' });
  const prose = '高盛集团称，作为外汇市场中最常用的策略之一，套利交易当前享有二十多年来最佳环境。高盛表示，目前青睐在未来数月以日元、瑞郎或欧元作为融资货币开展此类交易。该行策略师在报告中写道，现在几乎比二十年以来的任何其他时候都更有意义。（财联社）原文链接';
  service.store.upsertEntries(feed.id, [{
    id: '9b944890b5519f0c',
    title: '高盛称套利交易当前处境为2000年以来最佳-36氪',
    link: 'https://36kr.com/newsflashes/9000000000000001?f=rss',
    type: 'articles',
    fullTextStatus: 'full',
    fullTextVersion: ARTICLE_EXTRACT_VERSION,
    text: prose,
    contentHtml: `<pre>${prose.replace(/原文链接$/, '')}<a href="https://www.cls.cn/detail/2422809">原文链接</a></pre>`,
    body: [{ t: 'pre', zh: prose }]
  }]);

  const content = service.buildSnapshot().content['9b944890b5519f0c'];
  assert.equal(content.body[0].t, 'p');
  assert.match(content.body[0].html, /href="https:\/\/www\.cls\.cn\/detail\/2422809"/);
  assert.match(content.body[0].html, />原文链接<\/a>/);
});

test('does not treat a long feed excerpt ending in an ellipsis as complete article text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-truncated-feed-'));
  try {
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({ title: 'Paper feed', xmlUrl: 'https://example.com/feed.xml' });
    const excerpt = `${'这是一段只有摘要而非完整论文正文的内容。'.repeat(30)}…`;
    service.store.upsertEntries(feed.id, [{
      id: 'truncated-paper',
      title: 'Truncated paper',
      link: 'https://example.com/paper',
      fullTextStatus: 'feed',
      text: excerpt,
      body: [{ t: 'p', zh: excerpt }]
    }]);

    const content = service.buildSnapshot().content['truncated-paper'];
    assert.ok(excerpt.replace(/\s+/g, '').length > 500);
    assert.equal(content.needsFullTextFetch, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repairs cached escaped feed HTML and schedules automatic full-text enrichment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-escaped-feed-'));
  try {
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({ title: 'Escaped Paper Feed', xmlUrl: 'https://example.com/feed.xml' });
    const abstract = '晶圆缺陷检测摘要包含研究方法、实验数据和明确结论。'.repeat(30);
    service.store.upsertEntries(feed.id, [{
      id: 'escaped-paper',
      title: 'Escaped paper',
      link: 'https://example.com/paper',
      fullTextStatus: 'feed',
      summary: `Authors <br/><p>${abstract}</p>`,
      text: `Authors &lt;br/&gt;&lt;p&gt;${abstract}&lt;/p&gt;`,
      contentHtml: `Authors &lt;br/&gt;&lt;p&gt;${abstract}&lt;/p&gt;`,
      body: [{ t: 'p', zh: `Authors\n<br/><p>${abstract}</p>` }]
    }]);

    const snapshot = service.buildSnapshot();
    const content = snapshot.content['escaped-paper'];
    const listItem = snapshot.articles.articles.items.find((item) => item.id === 'escaped-paper');
    assert.equal(content.needsFullTextFetch, true);
    assert.doesNotMatch(content.body.map((block) => block.zh || '').join('\n'), /<\/?(?:p|br)\b/i);
    assert.match(content.body.map((block) => block.zh || '').join('\n'), /晶圆缺陷检测摘要/);
    assert.doesNotMatch(listItem.excerpt, /<\/?(?:p|br)\b/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('uses the configured initial unread window on a feed first fetch', async () => {
  const recentAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toUTCString();
  const oldAt = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toUTCString();
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Window Feed</title>
      <item><title>Recent</title><link>http://example.test/recent</link><guid>recent</guid><pubDate>${recentAt}</pubDate></item>
      <item><title>Old</title><link>http://example.test/old</link><guid>old</guid><pubDate>${oldAt}</pubDate></item>
    </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-initial-window-setting-'));
    const service = new TidingsService(dir);
    service.init();
    service.updateSettings({ general: { initialUnreadWindowDays: 3 } });
    const feed = service.store.upsertFeed({
      category: '首次抓取',
      title: 'Window Feed',
      xmlUrl: `http://127.0.0.1:${server.address().port}/feed.xml`
    });
    const result = await service.refreshFeed(feed.id, { fetchIcon: false, source: 'test' });
    assert.equal(result.autoRead, 1);
    assert.equal(service.data.entries.find((entry) => entry.title === 'Recent').read, false);
    assert.equal(service.data.entries.find((entry) => entry.title === 'Old').read, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('re-enriches stale full-text cache created by an older extractor', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><body><article>
      <h1>新版全文</h1>
      <p>第一段新版全文，长度足够让 Readability 稳定识别这个测试页面。</p>
      <figure><img src="/image.png"></figure>
      <p>第二段新版全文，位于图片之后，用于证明旧的半截缓存会被刷新。</p>
      <p>最后一段新版全文尾部。</p>
    </article></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));

  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-fulltext-'));
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({
      category: '测试',
      title: 'Example',
      xmlUrl: `http://127.0.0.1:${server.address().port}/rss.xml`
    });
    service.store.upsertEntries(feed.id, [{
      id: 'entry-1',
      title: '旧缓存',
      type: 'articles',
      link: `http://127.0.0.1:${server.address().port}/post`,
      publishedAt: '2026-06-30T00:00:00.000Z',
      fullTextStatus: 'full',
      text: '旧的半截正文',
      body: [{ t: 'p', zh: '旧的半截正文' }]
    }]);

    const entry = await service.enrichEntry('entry-1');
    assert.equal(entry.fullTextStatus, 'full');
    assert.equal(entry.fullTextVersion, ARTICLE_EXTRACT_VERSION);
    assert.match(entry.text, /最后一段新版全文尾部/);
    assert.ok(entry.body.findIndex((block) => block.t === 'img') > 0);
    assert.ok(entry.body.findIndex((block) => /第二段新版全文/.test(block.zh || '')) > entry.body.findIndex((block) => block.t === 'img'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('rebuilds stale v8 full-text blocks from cached HTML without network access', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-cached-fulltext-'));
  let networkRuns = 0;
  let cachedRebuilds = 0;
  try {
    const service = new TidingsService(dir, {
      articleExtractor: {
        run: async () => {
          networkRuns += 1;
          throw new Error('cached rebuild must not fetch');
        },
        rebuildCachedBlocks: async (source) => {
          cachedRebuilds += 1;
          assert.deepEqual(source.actionLinks, [{ role: 'pdf', url: 'https://example.com/paper.pdf' }]);
          return {
            body: contentBlocks(source.contentHtml, source.text, source.images, null, source.actionLinks)
          };
        }
      }
    });
    service.init();
    const feed = service.store.upsertFeed({ title: 'Cached Full Text', xmlUrl: 'https://example.com/feed.xml' });
    const contentHtml = Array.from({ length: 130 }, (_, index) => `<p>完整正文 ${index + 1}</p>`).join('');
    service.store.upsertEntries(feed.id, [{
      id: 'stale-v8-entry',
      title: '旧版截断缓存',
      type: 'articles',
      link: 'https://example.com/post',
      publishedAt: '2026-08-07T00:00:00.000Z',
      fullTextStatus: 'full',
      fullTextVersion: 8,
      text: '已缓存的完整长文文本',
      contentHtml,
      body: [
        ...Array.from({ length: 119 }, (_, index) => ({ t: 'p', zh: `完整正文 ${index + 1}` })),
        { t: 'actions', items: [{ role: 'pdf', url: 'https://example.com/paper.pdf' }] }
      ]
    }]);

    const entry = await service.enrichEntry('stale-v8-entry', { attachments: false });
    assert.equal(cachedRebuilds, 1);
    assert.equal(networkRuns, 0);
    assert.equal(entry.fullTextStatus, 'full');
    assert.equal(entry.fullTextVersion, ARTICLE_EXTRACT_VERSION);
    assert.equal(entry.body.length, 131);
    assert.match(entry.body[129].zh, /完整正文 130/);
    assert.deepEqual(entry.body.at(-1), {
      t: 'actions',
      items: [{ role: 'pdf', url: 'https://example.com/paper.pdf' }]
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('low-usage mode keeps foreground article extraction priority while demoting background prefetch', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-low-foreground-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const priorities = [];
  const service = new TidingsService(dir, {
    articleExtractor: {
      async run() { throw new Error('cached rebuild must not fetch'); },
      async rebuildCachedBlocks(source, priority) {
        priorities.push({ text: source.text, priority });
        return { body: [{ t: 'p', zh: source.text }] };
      }
    }
  });
  service.init();
  service.store.updateSettings({ general: { performanceMode: 'low' } });
  const feed = service.store.upsertFeed({ title: 'Priority', xmlUrl: 'https://example.com/feed.xml' });
  service.store.upsertEntries(feed.id, ['foreground', 'background'].map((id) => ({
    id,
    title: id,
    type: 'articles',
    link: `https://example.com/${id}`,
    fullTextStatus: 'full',
    fullTextVersion: 8,
    text: id,
    contentHtml: `<p>${id}</p>`,
    body: [{ t: 'p', zh: id }]
  })));

  await service.enrichEntry('foreground', { attachments: false });
  await service.enrichEntry('background', { attachments: false, background: true });

  assert.deepEqual(priorities, [
    { text: 'foreground', priority: 10 },
    { text: 'background', priority: 0 }
  ]);
});

test('keeps short readable feed content quietly when full-text extraction fails', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<html><body><main>too short</main></body></html>');
  });
  await new Promise((resolve) => server.listen(0, resolve));

  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-rich-fallback-'));
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({
      category: '测试',
      title: 'Rich Feed',
      xmlUrl: `http://127.0.0.1:${server.address().port}/rich.xml`
    });
    service.store.upsertEntries(feed.id, [{
      id: 'rich-entry',
      title: '带样式摘要',
      type: 'articles',
      link: `http://127.0.0.1:${server.address().port}/post`,
      publishedAt: '2026-07-03T00:00:00.000Z',
      fullTextStatus: 'feed',
      text: '摘要文本',
      contentHtml: `
        <section style="background-color:#f7f7f7;padding:12px;position:fixed">
          <p><strong>重点观点</strong> 会保留加粗和安全排版。</p>
        </section>
        <ul><li><strong>第一点</strong> 继续保留列表结构。</li></ul>
      `,
      body: [{ t: 'p', zh: '摘要文本' }]
    }]);

    const entry = await service.enrichEntry('rich-entry');
    assert.equal(entry.fullTextStatus, 'feed');
    assert.equal(entry.fullTextError, '');
    assert.equal(entry.fullTextVersion, ARTICLE_EXTRACT_VERSION);
    assert.ok(entry.fullTextFetchedAt);
    assert.equal(entry.body[0].t, 'html');
    assert.match(entry.body[0].html, /background-color:#f7f7f7/);
    assert.doesNotMatch(entry.body[0].html, /position/);
    assert.equal(entry.body[1].t, 'list');
    assert.match(entry.body[1].html, /<strong>第一点<\/strong>/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('silences a cached extraction error when a short feed body remains readable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-short-feed-error-'));
  try {
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({ title: 'Readhub Feed', xmlUrl: 'https://example.com/feed.xml' });
    const text = '美国太空探索技术公司计划于7月23日再次尝试发射星舰火箭，此前试飞在点火阶段自动中止。';
    service.store.upsertEntries(feed.id, [{
      id: 'short-feed-error',
      title: 'SpaceX 将星舰试飞推迟至7月23日',
      type: 'articles',
      link: 'https://example.com/post',
      fullTextStatus: 'error',
      fullTextError: 'ARTICLE_FULL_TEXT_FAILED',
      text,
      body: [{ t: 'p', zh: text }]
    }]);

    const content = service.getEntryDetail('short-feed-error');
    assert.equal(content.fullTextStatus, 'feed');
    assert.equal(content.fullTextError, '');
    assert.equal(content.needsFullTextFetch, false);
    assert.equal(content.canRetryFullTextFetch, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('records a bounded original-view failure without persisting the article URL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-original-view-log-'));
  const records = [];
  try {
    const service = new TidingsService(dir, {
      logService: { info: (message, context) => records.push({ message, context }) }
    });
    service.init();
    const feed = service.store.upsertFeed({ title: 'SSPAI', xmlUrl: 'https://sspai.com/feed' });
    service.store.upsertEntries(feed.id, [{
      id: 'original-view-log-entry',
      title: 'Original view logging',
      type: 'articles',
      link: 'https://sspai.com/post/113263?token=secret',
      text: 'Body',
      body: [{ t: 'p', zh: 'Body' }]
    }]);

    assert.deepEqual(service.recordOriginalViewFailure('original-view-log-entry', {
      reason: 'timeout',
      detail: 'document-2xx'
    }), { recorded: true });
    assert.deepEqual(records, [{
      message: 'Original view unavailable',
      context: {
        phase: 'original-view',
        entryId: 'original-view-log-entry',
        host: 'sspai.com',
        reason: 'timeout',
        detail: 'document-2xx'
      }
    }]);
    assert.doesNotMatch(JSON.stringify(records), /token=secret/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps a real extraction error when the feed only repeats the title', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-title-only-fallback-'));
  try {
    const service = new TidingsService(dir, {
      articleExtractor: { run: async () => { throw new Error('no readable page'); } }
    });
    service.init();
    const feed = service.store.upsertFeed({ title: 'Title-only Feed', xmlUrl: 'https://example.com/feed.xml' });
    service.store.upsertEntries(feed.id, [{
      id: 'title-only-entry',
      title: '只有标题，没有正文',
      type: 'articles',
      link: 'https://example.com/post',
      fullTextStatus: 'feed',
      text: '只有标题，没有正文',
      body: [{ t: 'p', zh: '只有标题，没有正文' }]
    }]);

    const entry = await service.enrichEntry('title-only-entry');
    assert.equal(entry.fullTextStatus, 'error');
    assert.equal(entry.fullTextError, 'ARTICLE_FULL_TEXT_FAILED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('treats a historical title-only search entry as a normal bodyless item', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-bodyless-search-'));
  let extractionCalls = 0;
  try {
    const service = new TidingsService(dir, {
      articleExtractor: { run: async () => { extractionCalls += 1; throw new Error('must not fetch'); } }
    });
    service.init();
    const feed = service.store.upsertFeed({ title: '微博热搜榜', xmlUrl: 'https://rsshub.example/weibo/search/hot' });
    const title = '前男友杀害女医学生二审维持死刑';
    service.store.upsertEntries(feed.id, [{
      id: 'cdaaccaf68f51cb8',
      title,
      sourceTitle: '微博热搜榜',
      type: 'articles',
      link: 'https://m.weibo.cn/search?containerid=100103type%3D1%26q%3Dhot',
      fullTextStatus: 'error',
      fullTextError: 'ARTICLE_FULL_TEXT_FAILED',
      summary: title,
      text: title,
      contentHtml: `<p>${title}</p>`,
      body: [{ t: 'p', zh: title }]
    }]);

    const content = service.getEntryDetail('cdaaccaf68f51cb8');
    assert.equal(content.bodyExpected, false);
    assert.equal(content.canFetchFullText, false);
    assert.equal(content.canAi, false);
    assert.equal(content.fullTextStatus, 'feed');
    assert.equal(content.fullTextError, '');
    assert.equal(content.needsFullTextFetch, false);
    assert.deepEqual(content.body, []);

    const prefetch = await service.prefetchEntries(['cdaaccaf68f51cb8']);
    assert.equal(prefetch.skipped, 1);
    assert.equal(extractionCalls, 0);

    const repaired = await service.enrichEntry('cdaaccaf68f51cb8', { force: true });
    assert.equal(repaired.bodyExpected, false);
    assert.equal(repaired.fullTextStatus, 'feed');
    assert.equal(repaired.fullTextError, '');
    assert.equal(extractionCalls, 0);

    assert.deepEqual(await service.summarize('cdaaccaf68f51cb8'), { content: '', usage: 0, skipped: true });
    assert.deepEqual(await service.chat('cdaaccaf68f51cb8', '发生了什么？'), { answer: '', usage: 0, skipped: true });
    assert.equal(extractionCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps a manually categorized social trending search entry bodyless', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-bodyless-social-search-'));
  try {
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({
      title: 'Twitter Trending Searches',
      xmlUrl: 'https://example.com/trending.xml',
      type: 'x',
      manualType: true
    });
    const title = 'Open source AI';
    service.store.upsertEntries(feed.id, [{
      id: 'social-search-entry',
      title,
      sourceTitle: 'Twitter Trending Searches',
      type: 'x',
      link: 'https://x.com/search?q=open-source-ai',
      fullTextStatus: 'error',
      fullTextError: 'ARTICLE_FULL_TEXT_FAILED',
      summary: title,
      text: title,
      body: [{ t: 'p', zh: title }]
    }]);

    const content = service.getEntryDetail('social-search-entry');
    assert.equal(content.bodyExpected, false);
    assert.equal(content.needsFullTextFetch, false);
    assert.equal(content.fullTextStatus, 'feed');
    assert.equal(content.canAi, false);
    assert.deepEqual(content.body, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps substantial feed content when page extraction is shorter or fails', async () => {
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests += 1;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<html><body><main>too short</main></body></html>');
  });
  await new Promise((resolve) => server.listen(0, resolve));

  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-feed-body-fallback-'));
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({
      category: '正文',
      title: 'Feed Body',
      xmlUrl: `http://127.0.0.1:${server.address().port}/feed-body.xml`
    });
    const paragraph = '7月9日，港股AI大模型公司迎来上市以来首轮限售股解禁，市场交易活跃。文章继续分析公司估值、行业竞争、收入结构和未来风险。';
    const feedText = paragraph.repeat(10);
    service.store.upsertEntries(feed.id, [{
      id: 'substantial-feed-body',
      title: '两天暴跌27%，MiniMax为何被抛售？',
      type: 'articles',
      link: `http://127.0.0.1:${server.address().port}/post`,
      fullTextStatus: 'error',
      fullTextError: '全文提取结果过短',
      text: feedText,
      contentHtml: `<p>${feedText}</p>`,
      body: [{ t: 'p', zh: feedText }]
    }]);

    const content = service.buildSnapshot().content['substantial-feed-body'];
    assert.equal(content.fullTextStatus, 'feed');
    assert.equal(content.fullTextError, '');
    assert.equal(content.needsFullTextFetch, false);

    const automatic = await service.enrichEntry('substantial-feed-body');
    assert.equal(automatic.fullTextStatus, 'error');
    assert.equal(requests, 0);

    const forced = await service.enrichEntry('substantial-feed-body', { force: true });
    assert.equal(requests, 1);
    assert.equal(forced.fullTextStatus, 'feed');
    assert.equal(forced.fullTextError, '');
    assert.equal(forced.text, feedText);
    assert.match(forced.body[0].zh, /市场交易活跃/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('prefetch queue drops pending stale work and shares an in-flight foreground fetch', async () => {
  const requests = [];
  let active = 0;
  let maxActive = 0;
  let oldStartedCount = 0;
  let resolveOldStarted;
  const oldStarted = new Promise((resolve) => { resolveOldStarted = resolve; });
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (/^\/old-[12]$/.test(req.url)) {
      oldStartedCount += 1;
      if (oldStartedCount === 2) resolveOldStarted();
    }
    setTimeout(() => {
      active -= 1;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><body><article><h1>${req.url}</h1>
        <p>第一段用于验证后台全文预读任务能够稳定提取并写入缓存，而不是只保留订阅源摘要。</p>
        <p>第二段补充足够的正文长度，确保 Readability 将页面识别为一篇完整文章。</p>
        <p>第三段用于验证前台点击会复用同一个后台请求，不会再次访问原始网页。</p>
      </article></body></html>`);
    }, req.url === '/old-1' ? 120 : 30);
  });
  await new Promise((resolve) => server.listen(0, resolve));

  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-prefetch-'));
    const service = new TidingsService(dir);
    service.init();
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const feed = service.store.upsertFeed({ category: '预读', title: 'Prefetch Feed', xmlUrl: `${baseUrl}/prefetch.xml` });
    service.store.upsertEntries(feed.id, ['old-1', 'old-2', 'old-3', 'new-1', 'new-2'].map((id) => ({
      id,
      title: id,
      type: 'articles',
      link: `${baseUrl}/${id}`,
      fullTextStatus: 'feed',
      text: '短摘要',
      body: [{ t: 'p', zh: '短摘要' }]
    })));

    const staleQueue = service.prefetchEntries(['old-1', 'old-2', 'old-3'], { concurrency: 2 });
    await oldStarted;
    const foreground = service.enrichEntry('old-1', { attachments: false });
    const latestQueue = service.prefetchEntries(['new-1', 'new-2'], { concurrency: 2 });
    const [staleResult, foregroundEntry, latestResult] = await Promise.all([staleQueue, foreground, latestQueue]);

    assert.equal(staleResult.canceled, true);
    assert.equal(latestResult.canceled, false);
    assert.equal(latestResult.warmed, 2);
    assert.equal(foregroundEntry.fullTextStatus, 'full');
    assert.equal(maxActive, 2);
    assert.equal(requests.filter((url) => url === '/old-1').length, 1);
    assert.equal(requests.filter((url) => url === '/old-2').length, 1);
    assert.equal(requests.includes('/old-3'), false);
    assert.equal(requests.filter((url) => url === '/new-1').length, 1);
    assert.equal(requests.filter((url) => url === '/new-2').length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('adds feed batches with per-item status and keeps failed feeds visible', async () => {
  let port = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/ok.xml') {
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>Batch OK</title>
          <item><title>Batch item</title><link>http://127.0.0.1:${port}/item</link><guid>batch-item</guid></item>
        </channel></rss>`);
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<html>not a feed</html>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-add-batch-'));
    const service = new TidingsService(dir);
    service.init();
    const okUrl = `http://127.0.0.1:${port}/ok.xml`;
    const badUrl = `http://127.0.0.1:${port}/bad.html`;
    const progress = [];
    const result = await service.addFeeds({ text: `${okUrl}\n${badUrl}`, category: '测试批量' }, {
      concurrency: 2,
      onProgress: (event) => progress.push(event)
    });

    assert.equal(result.total, 2);
    assert.equal(result.ok, 1);
    assert.equal(result.failed, 1);
    assert.equal(progress[0].phase, 'start');
    assert.equal(progress.at(-1).phase, 'done');
    const okFeed = service.data.feeds.find((feed) => feed.xmlUrl === okUrl);
    const badFeed = service.data.feeds.find((feed) => feed.xmlUrl === badUrl);
    assert.equal(okFeed.status, 'ok');
    assert.equal(okFeed.title, 'Batch OK');
    assert.equal(badFeed.status, 'error');
    assert.match(badFeed.error, /响应不是可解析/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('persists an autodiscovered Feed URL and deduplicates homepage and direct adds', async () => {
  let port = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/blog/' || req.url === '/another-page') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<head><link rel="alternate" type="application/rss+xml" href="/blog/feed.xml"></head>');
      return;
    }
    if (req.url === '/broken-page' || req.url.startsWith('/broken-feed-')) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(req.url === '/broken-page'
        ? '<head><link rel="alternate" type="application/rss+xml" href="/broken-feed-1"><link rel="alternate" type="application/atom+xml" href="/broken-feed-2"></head>'
        : '<html>not a feed</html>');
      return;
    }
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Discovered Service Feed</title>
      <item><title>Discovered service entry</title><link>http://127.0.0.1:${port}/entry</link><guid>discovered-entry</guid></item>
    </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-feed-discovery-'));
    const service = new TidingsService(dir);
    service.init();
    const homepageUrl = `http://127.0.0.1:${port}/blog/`;
    const feedUrl = `http://127.0.0.1:${port}/blog/feed.xml`;

    const added = await service.addAndRefreshFeed({ category: '发现', title: homepageUrl, xmlUrl: homepageUrl });
    assert.equal(added.disposition, 'added');
    assert.equal(added.feed.xmlUrl, feedUrl);
    assert.equal(added.feed.status, 'ok');
    assert.equal(service.data.feeds.length, 1);
    assert.equal(service.data.entries.some((entry) => entry.title === 'Discovered service entry'), true);

    const reloaded = new TidingsService(dir);
    reloaded.init();
    let durableDeletes = 0;
    const withDurableEntryDelete = reloaded.store.withDurableEntryDelete.bind(reloaded.store);
    reloaded.store.withDurableEntryDelete = async (remove) => {
      durableDeletes += 1;
      return withDurableEntryDelete(remove);
    };
    assert.equal(reloaded.data.feeds[0].xmlUrl, feedUrl);
    const directDuplicate = await reloaded.addAndRefreshFeed({ category: '重复', title: feedUrl, xmlUrl: feedUrl });
    assert.equal(directDuplicate.disposition, 'duplicate');
    const homepageDuplicate = await reloaded.addAndRefreshFeed({
      category: '重复',
      title: `http://127.0.0.1:${port}/another-page`,
      xmlUrl: `http://127.0.0.1:${port}/another-page`
    });
    assert.equal(homepageDuplicate.disposition, 'duplicate');
    assert.equal(homepageDuplicate.feed.id, reloaded.data.feeds[0].id);
    assert.equal(reloaded.data.feeds.length, 1);
    assert.equal(durableDeletes, 1);

    const brokenPageUrl = `http://127.0.0.1:${port}/broken-page`;
    const abnormal = await reloaded.addAndRefreshFeed({ category: '异常', title: brokenPageUrl, xmlUrl: brokenPageUrl });
    assert.equal(abnormal.disposition, 'abnormal');
    assert.equal(abnormal.feed.xmlUrl, brokenPageUrl);
    assert.equal(abnormal.feed.status, 'error');
    assert.equal(reloaded.data.feeds.some((feed) => feed.id === abnormal.feed.id), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('recovers an abnormal homepage through Feed autodiscovery without changing its id', async () => {
  let discoverable = false;
  let port = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/site') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(discoverable
        ? '<head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head>'
        : '<html>no feed yet</html>');
      return;
    }
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Recovered Feed</title>
      <item><title>Recovered entry</title><link>http://127.0.0.1:${port}/entry</link><guid>recovered-entry</guid></item>
    </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-feed-discovery-recovery-'));
    const service = new TidingsService(dir);
    service.init();
    const homepageUrl = `http://127.0.0.1:${port}/site`;
    const failed = await service.addAndRefreshFeed({ category: '恢复', title: homepageUrl, xmlUrl: homepageUrl });
    assert.equal(failed.disposition, 'abnormal');
    const original = failed.feed;
    assert.equal(original.status, 'error');

    discoverable = true;
    const recovered = await service.refreshFeed(original.id, { fetchIcon: false });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.feedId, original.id);
    assert.equal(service.data.feeds[0].id, original.id);
    assert.equal(service.data.feeds[0].xmlUrl, `http://127.0.0.1:${port}/feed.xml`);
    assert.equal(service.data.feeds[0].status, 'ok');
    assert.equal(service.data.feeds[0].error, '');
    assert.equal(service.data.feeds[0].errorDiagnostic, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('refreshes an existing GB2312 Feed and repairs its persisted mojibake entry', async () => {
  const xml = `<?xml version="1.0" encoding="GB2312"?><rss version="2.0"><channel><title>金融投资</title>
    <item><title>快捷支付发力</title><link>http://example.com/article/1</link><description>经济观察网记者报道</description></item>
  </channel></rss>`;
  const server = http.createServer((_req, res) => {
    const body = iconv.encode(xml, 'gb2312');
    res.writeHead(200, { 'content-type': 'text/xml', 'content-length': body.length });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-gb2312-repair-'));
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({
      category: '财经',
      title: '����Ͷ��',
      xmlUrl: `http://127.0.0.1:${server.address().port}/finance/rss.xml`
    });
    service.store.upsertEntries(feed.id, [{
      id: 'persisted-mojibake-entry',
      title: '���֧������',
      link: 'http://example.com/article/1',
      text: '�������',
      publishedAt: '2026-08-12T00:00:00.000Z',
      type: 'articles',
      body: [{ t: 'p', zh: '�������' }]
    }]);
    service.store.updateEntry('persisted-mojibake-entry', { read: true, starred: true });

    const result = await service.refreshFeed(feed.id, { fetchIcon: false });

    assert.equal(result.ok, true);
    assert.equal(feed.title, '金融投资');
    assert.equal(service.data.entries.length, 1);
    assert.equal(service.data.entries[0].id, 'persisted-mojibake-entry');
    assert.equal(service.data.entries[0].title, '快捷支付发力');
    assert.equal(service.data.entries[0].text, '经济观察网记者报道');
    assert.equal(service.data.entries[0].read, true);
    assert.equal(service.data.entries[0].starred, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('adds RSSHub failures visibly and reports available or unavailable fallback probes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-rsshub-probe-'));
  const service = new TidingsService(dir);
  service.init();
  service.refreshFeed = async (feedId) => ({ ok: false, feedId, error: 'HTTP 403', errorCode: 'HTTP_ERROR' });
  const source = 'https://rsshub.app/weibo/search/hot?q=AI';
  const candidateUrl = rssHubFallbackCandidates(source)[0];
  service.detectRssHubFallback = async () => ({
    status: 'available', candidateUrl, candidateHost: new URL(candidateUrl).host,
    docsUrl: RSSHUB_INSTANCES_DOCS_URL, checked: 1
  });

  const available = await service.addFeeds({ text: source, category: '社区' });
  assert.equal(available.results[0].disposition, 'abnormal');
  assert.equal(available.results[0].rssHubFallback.status, 'available');
  assert.equal(available.results[0].rssHubFallback.candidateUrl, candidateUrl);
  assert.equal(service.data.feeds.some((feed) => feed.xmlUrl === source), true);

  const secondSource = 'https://rsshub.app/bilibili/popular';
  service.detectRssHubFallback = async () => ({
    status: 'unavailable', docsUrl: RSSHUB_INSTANCES_DOCS_URL, checked: 18
  });
  const unavailable = await service.addFeeds({ text: secondSource, category: '视频' });
  assert.equal(unavailable.results[0].rssHubFallback.status, 'unavailable');
  assert.equal(service.data.feeds.some((feed) => feed.xmlUrl === secondSource), true);
});

test('uses the parseFeed override for RSSHub fallback probes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-rsshub-probe-override-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = 'https://rsshub.app/weibo/search/hot?q=AI';
  const candidates = rssHubFallbackCandidates(source);
  const calls = [];
  const service = new TidingsService(dir, {
    parseFeed: async (url, options) => {
      calls.push({ url, options });
      return { title: 'Available', feedUrl: url, entries: [] };
    }
  });

  const result = await service.detectRssHubFallback(source);

  assert.equal(result.status, 'available');
  assert.equal(result.candidateUrl, candidates[0]);
  assert.ok(calls.length >= 1 && calls.length <= 3);
  assert.equal(calls.every(({ url }) => candidates.includes(url)), true);
  assert.equal(calls.every(({ options }) => options.fetchIcon === false
    && options.limit === 25
    && options.timeoutMs === 12000
    && options.signal instanceof AbortSignal), true);
});

test('replaces a failed rsshub.app feed with the exact public candidate URL as its title', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-rsshub-replace-'));
  const service = new TidingsService(dir);
  service.init();
  const source = 'https://rsshub.app/weibo/search/hot?q=AI';
  const candidateUrl = rssHubFallbackCandidates(source)[0];
  const original = service.store.upsertFeed({
    category: '热点', title: '保留标题', text: '保留文本', xmlUrl: source,
    type: 'x', manualType: true, tags: ['微博', '热点'], status: 'error', error: 'HTTP 403'
  });
  service.refreshFeed = async (feedId) => {
    const feed = service.data.feeds.find((item) => item.id === feedId);
    feed.status = 'ok';
    return { ok: true, feedId, xmlUrl: feed.xmlUrl, count: 1 };
  };
  let durableDeletes = 0;
  const withDurableEntryDelete = service.store.withDurableEntryDelete.bind(service.store);
  service.store.withDurableEntryDelete = async (remove) => {
    durableDeletes += 1;
    return withDurableEntryDelete(remove);
  };

  const result = await service.replaceRssHubFeed(original.id, candidateUrl);
  assert.equal(durableDeletes, 1);
  assert.equal(result.ok, true);
  assert.equal(result.replaced, true);
  assert.equal(service.data.feeds.some((feed) => feed.id === original.id), false);
  const replacement = service.data.feeds.find((feed) => feed.xmlUrl === candidateUrl);
  assert.equal(replacement.title, candidateUrl);
  assert.equal(replacement.text, candidateUrl);
  assert.equal(replacement.type, 'x');
  assert.equal(replacement.manualType, true);
  assert.deepEqual(replacement.tags, ['微博', '热点']);
  assert.equal(service.data.categories.find((category) => category.id === replacement.categoryId).name, '热点');
});

test('repairs legacy RSSHub fallback URL titles without overwriting custom titles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-rsshub-title-repair-'));
  const seeded = new TidingsService(dir);
  seeded.init();
  const legacySource = 'https://rsshub.app/weibo/search/hot';
  const legacyCandidate = rssHubFallbackCandidates(legacySource)[0];
  const customSource = 'https://rsshub.app/bilibili/popular';
  const customCandidate = rssHubFallbackCandidates(customSource)[0];
  seeded.store.upsertFeed({
    category: '备用源', title: legacySource, text: legacySource, xmlUrl: legacyCandidate, status: 'ok'
  });
  seeded.store.upsertFeed({
    category: '备用源', title: '我的 B 站热门', text: customSource, xmlUrl: customCandidate, status: 'ok'
  });

  const reloaded = new TidingsService(dir);
  reloaded.init();
  const repaired = reloaded.data.feeds.find((feed) => feed.xmlUrl === legacyCandidate);
  const custom = reloaded.data.feeds.find((feed) => feed.xmlUrl === customCandidate);
  assert.equal(repaired.title, legacyCandidate);
  assert.equal(repaired.text, legacyCandidate);
  assert.equal(custom.title, '我的 B 站热门');
  assert.equal(custom.text, customCandidate);
});

test('keeps the original RSSHub feed and removes a newly failed replacement candidate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-rsshub-replace-fail-'));
  const service = new TidingsService(dir);
  service.init();
  const source = 'https://rsshub.app/weibo/search/hot';
  const candidateUrl = rssHubFallbackCandidates(source)[0];
  const original = service.store.upsertFeed({
    category: '异常源', title: 'Original', xmlUrl: source, status: 'error', error: 'HTTP 403'
  });
  service.refreshFeed = async (feedId) => ({ ok: false, feedId, error: 'HTTP 503', errorCode: 'HTTP_ERROR' });
  let durableDeletes = 0;
  const withDurableEntryDelete = service.store.withDurableEntryDelete.bind(service.store);
  service.store.withDurableEntryDelete = async (remove) => {
    durableDeletes += 1;
    return withDurableEntryDelete(remove);
  };

  const result = await service.replaceRssHubFeed(original.id, candidateUrl);
  assert.equal(durableDeletes, 1);
  assert.equal(result.ok, false);
  assert.equal(result.replaced, false);
  assert.equal(service.data.feeds.some((feed) => feed.id === original.id), true);
  assert.equal(service.data.feeds.some((feed) => feed.xmlUrl === candidateUrl), false);
  await assert.rejects(
    service.replaceRssHubFeed(original.id, `${candidateUrl}?tampered=1`),
    (error) => error.code === 'RSSHUB_FALLBACK_CANDIDATE_INVALID'
  );
});

test('reuses an already usable exact RSSHub fallback duplicate without refreshing it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-rsshub-replace-duplicate-'));
  const service = new TidingsService(dir);
  service.init();
  const source = 'https://rsshub.app/weibo/search/hot';
  const candidateUrl = rssHubFallbackCandidates(source)[0];
  const original = service.store.upsertFeed({ category: '异常源', title: 'Original', xmlUrl: source, status: 'error' });
  const duplicate = service.store.upsertFeed({ category: '已有源', title: 'Existing', xmlUrl: candidateUrl, status: 'ok' });
  service.refreshFeed = async () => {
    throw new Error('an already usable duplicate must not be refreshed');
  };
  let durableDeletes = 0;
  const withDurableEntryDelete = service.store.withDurableEntryDelete.bind(service.store);
  service.store.withDurableEntryDelete = async (remove) => {
    durableDeletes += 1;
    return withDurableEntryDelete(remove);
  };

  const result = await service.replaceRssHubFeed(original.id, candidateUrl);
  assert.equal(durableDeletes, 1);
  assert.equal(result.ok, true);
  assert.equal(result.duplicate, true);
  assert.equal(result.feed.id, duplicate.id);
  assert.equal(result.feed.title, 'Existing');
  assert.equal(service.data.feeds.some((feed) => feed.id === original.id), false);
  assert.equal(service.data.feeds.some((feed) => feed.id === duplicate.id), true);
});

test('refuses to rewrite a healthy rsshub.app feed through the fallback IPC service method', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-rsshub-replace-healthy-'));
  const service = new TidingsService(dir);
  service.init();
  const source = 'https://rsshub.app/weibo/search/hot';
  const original = service.store.upsertFeed({ category: '健康源', title: 'Healthy', xmlUrl: source, status: 'ok' });

  await assert.rejects(
    service.replaceRssHubFeed(original.id, rssHubFallbackCandidates(source)[0]),
    (error) => error.code === 'RSSHUB_FALLBACK_SOURCE_HEALTHY'
  );
  assert.equal(service.data.feeds.length, 1);
  assert.equal(service.data.feeds[0].id, original.id);
});

test('allows a confirmed RSSHub swap at the 150-feed boundary without growing inventory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-rsshub-replace-limit-'));
  const service = new TidingsService(dir);
  service.init();
  for (let index = 0; index < 149; index += 1) {
    service.store.upsertFeed({ category: '容量', title: `Feed ${index}`, xmlUrl: `https://feeds.example.com/${index}.xml` });
  }
  const source = 'https://rsshub.app/weibo/search/hot';
  const candidateUrl = rssHubFallbackCandidates(source)[0];
  const original = service.store.upsertFeed({ category: '容量', title: 'RSSHub', xmlUrl: source, status: 'error' });
  service.refreshFeed = async (feedId) => ({ ok: true, feedId, count: 1 });

  const result = await service.replaceRssHubFeed(original.id, candidateUrl);
  assert.equal(result.ok, true);
  assert.equal(service.data.feeds.length, 150);
  const replacement = service.data.feeds.find((feed) => feed.xmlUrl === candidateUrl);
  assert.equal(replacement.title, candidateUrl);
  assert.equal(replacement.text, candidateUrl);
  assert.equal(service.data.feeds.some((feed) => feed.id === original.id), false);
});

test('skips existing and same-batch canonical feed duplicates without network or category changes', async () => {
  const requests = [];
  let port = 0;
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/new.xml') {
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>New feed</title></channel></rss>');
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<html>not a feed</html>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-feed-dedupe-'));
    const service = new TidingsService(dir);
    service.init();
    const existingUrl = `http://127.0.0.1:${port}/existing.xml`;
    const newUrl = `http://127.0.0.1:${port}/new.xml`;
    const badUrl = `http://127.0.0.1:${port}/bad.html`;
    const existing = service.store.upsertFeed({ category: 'Existing folder', title: 'Existing', xmlUrl: existingUrl });

    const result = await service.addFeeds({
      text: `${existingUrl}#fragment\n${newUrl}#first\n${newUrl}#second\n${badUrl}\n${badUrl}#again`,
      category: 'Incoming folder'
    });

    assert.deepEqual(
      { total: result.total, added: result.added, duplicates: result.duplicates, abnormal: result.abnormal, ok: result.ok, failed: result.failed },
      { total: 5, added: 1, duplicates: 3, abnormal: 1, ok: 1, failed: 1 }
    );
    assert.deepEqual(result.results.map((item) => item.disposition), ['duplicate', 'added', 'duplicate', 'abnormal', 'duplicate']);
    assert.equal(requests.filter((value) => value === '/existing.xml').length, 0);
    assert.equal(requests.filter((value) => value === '/new.xml').length, 1);
    assert.equal(requests.filter((value) => value === '/bad.html').length, 1);
    assert.equal(service.data.feeds.find((feed) => feed.id === existing.id).categoryId, existing.categoryId);
    assert.equal(service.data.feeds.length, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('skips a duplicate single-feed add without refreshing or moving it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-single-feed-dedupe-'));
  const service = new TidingsService(dir);
  service.init();
  const existing = service.store.upsertFeed({
    category: 'Keep folder',
    title: 'Existing',
    xmlUrl: 'https://Example.com:443/feed/'
  });
  service.refreshFeed = async () => {
    throw new Error('duplicate feed must not refresh');
  };

  const result = await service.addAndRefreshFeed({
    category: 'Do not move',
    title: 'Duplicate',
    xmlUrl: 'https://example.com/feed#fragment'
  });

  assert.equal(result.disposition, 'duplicate');
  assert.equal(result.result.skipped, true);
  assert.equal(result.feed.id, existing.id);
  assert.equal(result.feed.categoryId, existing.categoryId);
  assert.equal(service.data.feeds.length, 1);
});

test('recognizes a homepage alias of an existing Feed with existing subscriptions', async () => {
  let port = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/page') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head>');
      return;
    }
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>Existing</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-discovery-limit-'));
    const service = new TidingsService(dir);
    service.init();
    for (let index = 0; index < 149; index += 1) {
      service.store.upsertFeed({ category: '容量', title: `Feed ${index}`, xmlUrl: `https://feeds.example.com/${index}.xml` });
    }
    const existing = service.store.upsertFeed({
      category: '容量',
      title: 'Existing discovered Feed',
      xmlUrl: `http://127.0.0.1:${port}/feed.xml`
    });

    const result = await service.addAndRefreshFeed({
      category: '容量',
      title: 'Homepage alias',
      xmlUrl: `http://127.0.0.1:${port}/page`
    });

    assert.equal(result.disposition, 'duplicate');
    assert.equal(result.feed.id, existing.id);
    assert.equal(service.data.feeds.length, 150);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});


test('deduplicates OPML against inventory and within the file while preserving the first category', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-opml-dedupe-'));
  const service = new TidingsService(dir);
  service.init();
  const existing = service.store.upsertFeed({
    category: 'Existing folder',
    title: 'Existing',
    xmlUrl: 'https://Example.com:443/existing/'
  });
  const opmlPath = path.join(dir, 'dedupe.opml');
  fs.writeFileSync(opmlPath, `<?xml version="1.0" encoding="UTF-8"?>
    <opml version="2.0"><body>
      <outline text="First folder">
        <outline text="Existing duplicate" type="rss" xmlUrl="https://example.com/existing#fragment" />
        <outline text="New first" type="rss" xmlUrl="https://EXAMPLE.com:443/new/#one" />
        <outline text="Invalid first" type="rss" xmlUrl="invalid-feed" />
      </outline>
      <outline text="Second folder">
        <outline text="New duplicate" type="rss" xmlUrl="https://example.com/new#two" />
        <outline text="Invalid duplicate" type="rss" xmlUrl="invalid-feed" />
      </outline>
    </body></opml>`);

  const result = service.importOpml(opmlPath);

  assert.deepEqual(
    { imported: result.imported, invalid: result.invalid, added: result.added, duplicates: result.duplicates, abnormal: result.abnormal },
    { imported: 1, invalid: 1, added: 1, duplicates: 3, abnormal: 1 }
  );
  assert.deepEqual(result.results.map((item) => item.disposition), ['duplicate', 'added', 'abnormal', 'duplicate', 'duplicate']);
  assert.equal(service.data.feeds.find((feed) => feed.id === existing.id).categoryId, existing.categoryId);
  const newFeed = service.data.feeds.find((feed) => feed.title === 'New first');
  const invalidFeed = service.data.feeds.find((feed) => feed.title === 'Invalid first');
  const firstCategory = service.data.categories.find((category) => category.name === 'First folder');
  assert.equal(newFeed.categoryId, firstCategory.id);
  assert.equal(invalidFeed.categoryId, firstCategory.id);
  assert.equal(service.data.feeds.length, 3);
});

test('imports the 627-feed catalog with one batched JSON persistence write', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-opml-627-'));
  const service = new TidingsService(dir);
  service.init();
  const opmlPath = path.join(dir, 'tidings-all.opml');
  const outlines = Array.from({ length: 627 }, (_, index) => (
    `<outline text="Feed ${index}" type="rss" xmlUrl="https://feeds.example.com/${index}.xml" />`
  )).join('\n');
  fs.writeFileSync(opmlPath, `<?xml version="1.0" encoding="UTF-8"?>
    <opml version="2.0"><head><title>Tidings All</title></head><body>
      <outline text="All">${outlines}</outline>
    </body></opml>`);
  let writeCount = 0;
  const originalWriteNow = service.store.writeNow.bind(service.store);
  service.store.writeNow = () => {
    writeCount += 1;
    return originalWriteNow();
  };

  const result = service.importOpml(opmlPath);

  assert.equal(result.imported, 627);
  assert.equal(result.feedIds.length, 627);
  assert.equal(service.data.feeds.length, 627);
  assert.equal(writeCount, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('exports private OPML feed URLs with owner-only file permissions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-opml-export-'));
  const filePath = path.join(dir, 'private-subscriptions.opml');
  fs.writeFileSync(filePath, 'old broad export', { encoding: 'utf8', mode: 0o644 });
  fs.chmodSync(filePath, 0o644);
  const writeOptions = [];
  const exportFileSystem = Object.create(fs);
  exportFileSystem.writeFileSync = (...args) => {
    writeOptions.push(args[2]);
    return fs.writeFileSync(...args);
  };
  const service = new TidingsService(dir, {
    fileSystem: exportFileSystem,
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath })
    }
  });
  service.init();
  service.store.upsertFeed({
    category: 'Private',
    title: 'Private feed',
    xmlUrl: 'https://feeds.example.com/private.xml?token=rss-migration-token',
    type: 'articles'
  });

  const result = await service.exportOpmlDialog(null);
  const exported = fs.readFileSync(filePath, 'utf8');

  assert.equal(result.filePath, filePath);
  assert.match(exported, /xmlUrl="https:\/\/feeds\.example\.com\/private\.xml\?token=rss-migration-token"/);
  assert.deepEqual(writeOptions, [{ encoding: 'utf8', mode: 0o600, flag: 'wx' }]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
});

test('atomically exports secret config with owner-only creation permissions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-config-private-export-'));
  const filePath = path.join(dir, 'private-config.json');
  fs.writeFileSync(filePath, 'old broad export', { encoding: 'utf8', mode: 0o644 });
  fs.chmodSync(filePath, 0o644);
  const writeOptions = [];
  const exportFileSystem = Object.create(fs);
  exportFileSystem.writeFileSync = (...args) => {
    writeOptions.push(args[2]);
    return fs.writeFileSync(...args);
  };
  const service = new TidingsService(dir, { fileSystem: exportFileSystem });
  service.init();
  service.data.settings.ai.apiKey = 'private-config-export-secret';

  const result = service.exportConfigToPath(filePath, { includeSecrets: true });
  const exported = fs.readFileSync(filePath, 'utf8');

  assert.equal(result.filePath, filePath);
  assert.equal(result.includeSecrets, true);
  assert.match(exported, /private-config-export-secret/);
  assert.deepEqual(writeOptions, [{ encoding: 'utf8', mode: 0o600, flag: 'wx' }]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
});

test('removes private export temporary files when writing or chmod fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-private-export-failure-'));
  const opmlPath = path.join(dir, 'failed.opml');
  const partialWriteFileSystem = Object.create(fs);
  partialWriteFileSystem.writeFileSync = (temporaryPath, content, options) => {
    fs.writeFileSync(temporaryPath, String(content).slice(0, 32), options);
    throw new Error('simulated private export write failure');
  };
  const opmlService = new TidingsService(path.join(dir, 'opml-data'), {
    fileSystem: partialWriteFileSystem,
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: opmlPath }) }
  });
  opmlService.init();
  opmlService.store.upsertFeed({
    category: 'Private',
    title: 'Private feed',
    xmlUrl: 'https://feeds.example.com/private.xml?token=must-not-leak',
    type: 'articles'
  });

  await assert.rejects(() => opmlService.exportOpmlDialog(null), /simulated private export write failure/);
  assert.equal(fs.existsSync(opmlPath), false);
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith('.failed.opml.') && name.endsWith('.tmp')), false);

  const configPath = path.join(dir, 'failed-config.json');
  const chmodFailureFileSystem = Object.create(fs);
  chmodFailureFileSystem.chmodSync = () => {
    throw new Error('simulated private export chmod failure');
  };
  const configService = new TidingsService(path.join(dir, 'config-data'), { fileSystem: chmodFailureFileSystem });
  configService.init();
  configService.data.settings.ai.apiKey = 'must-not-leak-config-secret';

  assert.throws(
    () => configService.exportConfigToPath(configPath, { includeSecrets: true }),
    /simulated private export chmod failure/
  );
  assert.equal(fs.existsSync(configPath), false);
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith('.failed-config.json.') && name.endsWith('.tmp')), false);
});

test('rejects non-regular or over-16-MiB OPML and config imports before parsing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-import-file-boundary-'));
  const opmlPath = path.join(dir, 'boundary.opml');
  const configPath = path.join(dir, 'boundary.json');
  fs.writeFileSync(opmlPath, '<?xml version="1.0"?><opml version="2.0"><body><outline text="Empty" /></body></opml>');
  const seedService = new TidingsService(path.join(dir, 'seed'));
  seedService.init();
  fs.writeFileSync(configPath, JSON.stringify(buildConfigPackage(seedService.data)));

  const exactBoundaryFileSystem = Object.create(fs);
  exactBoundaryFileSystem.statSync = () => ({ isFile: () => true, size: 16 * 1024 * 1024 });
  const boundaryService = new TidingsService(path.join(dir, 'boundary-data'), { fileSystem: exactBoundaryFileSystem });
  boundaryService.init();
  assert.doesNotThrow(() => boundaryService.importOpml(opmlPath));
  assert.doesNotThrow(() => boundaryService.importConfig(configPath));

  const oversizedFileSystem = Object.create(fs);
  oversizedFileSystem.statSync = () => ({ isFile: () => true, size: (16 * 1024 * 1024) + 1 });
  const oversizedService = new TidingsService(path.join(dir, 'oversized-data'), { fileSystem: oversizedFileSystem });
  oversizedService.init();
  assert.throws(
    () => oversizedService.importOpml(opmlPath),
    (error) => error.code === 'IMPORT_FILE_TOO_LARGE' && /16 MiB/.test(error.message)
  );
  oversizedService.store.updateSettings({ general: { language: 'en-US' } });
  assert.throws(
    () => oversizedService.importConfig(configPath),
    (error) => error.code === 'IMPORT_FILE_TOO_LARGE' && error.message === 'Import files must not exceed 16 MiB'
  );

  const regularFileService = new TidingsService(path.join(dir, 'regular-file-data'));
  regularFileService.init();
  assert.throws(
    () => regularFileService.importConfig(dir),
    (error) => error.code === 'IMPORT_FILE_INVALID' && /普通/.test(error.message)
  );
});

test('keeps cached unread items visible without labeling a temporarily failing feed abnormal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-feed-stale-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({
    category: '状态测试',
    title: 'Cached Feed',
    xmlUrl: 'https://example.com/cached.xml',
    type: 'articles'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'cached-unread-entry',
    title: 'Cached unread entry',
    type: 'articles',
    publishedAt: '2026-07-15T00:00:00.000Z',
    body: [{ t: 'p', zh: 'cached' }],
    read: false
  }]);
  service.store.setFeedError(feed.id, 'HTTP 503');

  const stored = service.data.feeds.find((item) => item.id === feed.id);
  assert.equal(stored.status, 'stale');
  assert.equal(stored.unreadCount, 1);
  const row = service.buildSnapshot().feeds.articles.find((item) => item.type === 'feed' && item.id === feed.id);
  assert.equal(row.status, 'stale');
  assert.equal(row.num, 1);

  service.store.updateEntry('cached-unread-entry', { read: true });
  service.store.setFeedError(feed.id, 'HTTP 404');
  assert.equal(service.data.feeds.find((item) => item.id === feed.id).status, 'error');
});

test('keeps the full feed diagnostic out of snapshots and clears it after a successful upsert', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-feed-diagnostic-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({
    category: '诊断',
    title: 'Diagnostic Feed',
    xmlUrl: 'https://example.com/feed.xml'
  });
  const diagnostic = {
    at: '2026-08-11T10:00:00.000Z',
    phase: 'feed-refresh',
    code: 'EHOSTUNREACH',
    message: 'network unavailable',
    stack: 'Error: network unavailable\n    at lookup (network-policy.js:210:14)'
  };
  service.store.setFeedError(feed.id, diagnostic.message, diagnostic);

  const row = service.buildShellSnapshot().feedsRaw.find((item) => item.id === feed.id);
  assert.equal(row.hasDiagnostic, true);
  assert.equal(row.errorCode, 'EHOSTUNREACH');
  assert.equal(row.errorAt, diagnostic.at);
  assert.equal(Object.hasOwn(row, 'errorDiagnostic'), false);
  assert.match(service.getFeedDiagnostic(feed.id), /network-policy\.js/);

  service.store.upsertEntries(feed.id, [{ id: 'diagnostic-ok', title: 'Recovered', body: [] }]);
  const recovered = service.buildShellSnapshot().feedsRaw.find((item) => item.id === feed.id);
  assert.equal(recovered.hasDiagnostic, false);
  assert.equal(service.getFeedDiagnostic(feed.id), '');
});

test('places abnormal feeds after usable feeds within each snapshot category', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-feed-priority-'));
  const service = new TidingsService(dir);
  service.init();
  const add = (title, status) => {
    const feed = service.store.upsertFeed({
      category: '导入分类',
      title,
      xmlUrl: `https://example.com/${title}.xml`,
      type: 'articles'
    });
    service.store.updateFeed(feed.id, { status, error: status === 'error' ? 'HTTP 404' : '' });
    return feed.id;
  };
  const abnormalFirst = add('异常一', 'error');
  const healthy = add('正常', 'ok');
  const abnormalSecond = add('异常二', 'error');
  const healthySecond = add('正常二', 'ok');

  const ids = service.buildSnapshot().feeds.articles
    .filter((item) => item.type === 'feed')
    .map((item) => item.id);
  assert.deepEqual(ids, [healthy, healthySecond, abnormalFirst, abnormalSecond]);
});

test('refreshes only valid feeds from the current OPML import', async () => {
  const requests = [];
  let port = 0;
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Imported Feed</title>
        <item><title>Imported article</title><link>http://127.0.0.1:${port}/article</link><guid>imported-article</guid></item>
      </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-opml-refresh-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.upsertFeed({
      category: 'Existing',
      title: 'Existing feed',
      xmlUrl: `http://127.0.0.1:${port}/existing.xml`,
      type: 'articles'
    });
    const opmlPath = path.join(dir, 'import.opml');
    fs.writeFileSync(opmlPath, `<?xml version="1.0" encoding="UTF-8"?>
      <opml version="2.0"><head><title>Import test</title></head><body>
        <outline text="Imported">
          <outline text="Imported Feed" title="Imported Feed" type="rss" xmlUrl="http://127.0.0.1:${port}/imported.xml" />
          <outline text="Invalid Feed" title="Invalid Feed" type="rss" xmlUrl="invalid-url" />
        </outline>
      </body></opml>`);

    const accepted = [];
    const result = await service.importOpmlAndRefresh(opmlPath, {
      fetchIcon: false,
      onAccepted: (progress) => accepted.push(progress)
    });

    assert.deepEqual(accepted, [{
      phase: 'accepted',
      added: 1,
      duplicates: 0,
      abnormal: 1,

      refreshTotal: 1
    }]);
    assert.equal(result.imported, 1);
    assert.equal(result.invalid, 1);
    assert.equal(result.results.length, 2);
    assert.deepEqual(result.results.map((item) => item.disposition), ['added', 'abnormal']);
    assert.equal(result.results[0].ok, true);
    assert.deepEqual(requests, ['/imported.xml']);
    assert.equal(service.data.entries.some((entry) => entry.title === 'Imported article'), true);
    assert.equal(service.data.feeds.find((feed) => feed.title === 'Invalid Feed').status, 'error');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('keeps resolver failures as abnormal feeds instead of dropping them', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => mockFetchResponse('<html><article>普通公众号文章</article></html>', { url: String(url) });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-resolve-error-'));
    const service = new TidingsService(dir);
    service.init();
    const inputUrl = 'https://mp.weixin.qq.com/s/no-route';
    const result = await service.addAndRefreshFeed({ xmlUrl: inputUrl, title: 'WeChat unsupported', text: inputUrl });
    assert.equal(result.result.ok, false);
    assert.match(result.result.error, /未包含可订阅/);
    const feed = service.data.feeds.find((item) => item.xmlUrl === inputUrl);
    assert.equal(feed.status, 'error');
    assert.match(feed.error, /未包含可订阅/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('enriches supported forum entries with ordered thread comments', async () => {
  const originalFetch = global.fetch;
  const html = `<!doctype html><html><head>
    <title>签名工具分享 - V2EX</title>
    <meta property="og:site_name" content="V2EX">
  </head><body>
    <div id="Main">
      <div class="topic_content">最近做了个小工具<br><br>功能很简单：<br>输入名字生成签名</div>
      <div class="cell" id="r_2">
        <strong><a href="/member/bob">bob</a></strong>
        <span class="ago">2 分钟前</span>
        <span class="no">2</span>
        <div class="reply_content">第二条回复<br>第二行</div>
      </div>
      <div class="cell" id="r_1">
        <strong><a href="/member/alice">alice</a></strong>
        <span class="ago">1 分钟前</span>
        <span class="no">1</span>
        <div class="reply_content">第一条回复</div>
      </div>
    </div>
  </body></html>`;
  global.fetch = async (url) => ({
    ok: true,
    url: String(url),
    headers: { get: () => 'text/html; charset=utf-8' },
    text: async () => html
  });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-forum-comments-'));
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({
      category: '论坛 / 社区',
      title: 'V2EX',
      xmlUrl: 'https://www.v2ex.com/feed/tab/tech.xml',
      type: 'x'
    });
    service.store.upsertEntries(feed.id, [{
      id: 'forum-entry',
      title: '签名工具分享',
      type: 'x',
      link: 'https://www.v2ex.com/t/1224519',
      publishedAt: '2026-07-02T07:30:00.000Z',
      fullTextStatus: 'feed',
      body: [{ t: 'p', zh: 'RSS 摘要' }]
    }]);

    const entry = await service.enrichEntry('forum-entry');
    assert.equal(entry.fullTextStatus, 'full');
    assert.equal(entry.fullTextVersion, ARTICLE_EXTRACT_VERSION);
    assert.match(entry.body[0].zh, /最近做了个小工具\n\n功能很简单：/);
    const attachment = entry.attachments.forumComments;
    assert.equal(attachment.status, 'ok');
    assert.equal(attachment.version, FORUM_COMMENT_VERSION);
    assert.deepEqual(attachment.comments.map((comment) => comment.author), ['alice', 'bob']);
    assert.match(attachment.comments[1].body[0].zh, /第二条回复\n第二行/);

    const content = service.buildSnapshot().content['forum-entry'];
    assert.equal(content.attachments.forumComments.comments.length, 2);
    assert.equal(content.attachments.forumComments.status, 'ok');
  } finally {
    global.fetch = originalFetch;
  }
});

test('can enrich forum comments independently from full text extraction', async () => {
  const originalFetch = global.fetch;
  const html = `<!doctype html><html><head>
    <title>独立回帖 - V2EX</title>
    <meta property="og:site_name" content="V2EX">
  </head><body>
    <div id="Main">
      <div class="topic_content">主题正文足够长，避免全文提取回退到摘要。这里继续补充一些文字，让测试稳定通过全文长度判断。</div>
      <div class="cell" id="r_1">
        <strong><a href="/member/alice">alice</a></strong>
        <span class="no">1</span>
        <div class="reply_content">先独立抓取这条回帖</div>
      </div>
    </div>
  </body></html>`;
  global.fetch = async (url) => ({
    ok: true,
    url: String(url),
    headers: { get: () => 'text/html; charset=utf-8' },
    text: async () => html
  });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-forum-comments-only-'));
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({
      category: '论坛 / 社区',
      title: 'V2EX',
      xmlUrl: 'https://www.v2ex.com/feed/tab/tech.xml',
      type: 'x'
    });
    service.store.upsertEntries(feed.id, [{
      id: 'forum-comments-only',
      title: '独立回帖',
      type: 'x',
      link: 'https://www.v2ex.com/t/1224520',
      publishedAt: '2026-07-02T07:30:00.000Z',
      fullTextStatus: 'feed',
      body: [{ t: 'p', zh: 'RSS 摘要' }]
    }]);

    const fullOnly = await service.enrichEntry('forum-comments-only', { attachments: false });
    assert.equal(fullOnly.fullTextStatus, 'full');
    assert.equal(fullOnly.attachments?.forumComments, undefined);
    assert.equal(service.getEntryDetail('forum-comments-only').needsForumCommentsRefresh, true);

    const withComments = await service.enrichEntryComments('forum-comments-only');
    assert.equal(withComments.attachments.forumComments.status, 'ok');
    assert.equal(withComments.attachments.forumComments.comments[0].text, '先独立抓取这条回帖');
    assert.equal(service.getEntryDetail('forum-comments-only').needsForumCommentsRefresh, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('updates and removes feeds from the service layer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-feed-edit-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({
    category: '旧分类',
    title: 'Editable',
    xmlUrl: 'https://example.com/edit.xml',
    tags: ['old'],
    type: 'articles'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'editable-entry',
    title: 'Editable entry',
    type: 'articles',
    publishedAt: '2026-07-01T08:30:00.000Z',
    body: []
  }]);
  service.store.upsertEntries(feed.id, [{
    id: 'editable-entry-newer',
    title: 'Editable newer entry',
    type: 'articles',
    publishedAt: '2026-07-02T09:45:00.000Z',
    body: []
  }]);

  const feedSettings = service.toFeedSettings(feed);
  assert.equal(feedSettings.latestAt, '2026-07-02T09:45:00.000Z');
  assert.equal(feedSettings.latestLabel.includes('2026'), false);

  service.updateFeed(feed.id, { category: '新分类', type: 'x', tags: 'vue, forum' });
  const updated = service.data.feeds.find((item) => item.id === feed.id);
  const category = service.data.categories.find((item) => item.id === updated.categoryId);
  assert.equal(category.name, '新分类');
  assert.equal(updated.type, 'x');
  assert.equal(updated.manualType, true);
  assert.deepEqual(updated.tags, ['vue', 'forum']);
  assert.equal(service.data.entries.find((item) => item.id === 'editable-entry').type, 'x');

  const marked = service.markFeedRead(feed.id, true);
  assert.equal(marked.updated, 2);
  assert.equal(service.data.entries.filter((item) => item.feedId === feed.id).every((item) => item.read), true);

  service.store.upsertEntries(feed.id, [{
    id: 'editable-entry-2',
    title: 'Video-like entry',
    type: 'videos',
    body: []
  }]);
  assert.equal(service.data.feeds.find((item) => item.id === feed.id).type, 'x');
  assert.equal(service.data.entries.find((item) => item.id === 'editable-entry-2').type, 'x');

  let durableDeletes = 0;
  const withDurableEntryDelete = service.store.withDurableEntryDelete.bind(service.store);
  service.store.withDurableEntryDelete = async (remove) => {
    durableDeletes += 1;
    return withDurableEntryDelete(remove);
  };
  await service.removeFeed(feed.id);
  assert.equal(service.data.feeds.some((item) => item.id === feed.id), false);

  const feedA = service.store.upsertFeed({ category: '批量', title: 'A', xmlUrl: 'https://example.com/a.xml' });
  const feedB = service.store.upsertFeed({ category: '批量', title: 'B', xmlUrl: 'https://example.com/b.xml' });
  service.store.upsertEntries(feedA.id, [{ id: 'bulk-a', title: 'A', body: [] }]);
  service.store.upsertEntries(feedB.id, [{ id: 'bulk-b', title: 'B', body: [] }]);
  const result = await service.removeFeeds([feedA.id, feedB.id]);
  assert.equal(result.removed, 2);
  assert.equal(durableDeletes, 2);
  assert.equal(service.data.feeds.some((item) => item.id === feedA.id || item.id === feedB.id), false);
  assert.equal(service.data.entries.some((item) => item.id === 'bulk-a' || item.id === 'bulk-b'), false);
});

test('manages categories atomically without losing feeds or stale entry view assignments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-category-edit-'));
  const service = new TidingsService(dir);
  service.init();
  const feedA = service.store.upsertFeed({ category: 'Imported blogs', title: 'A', xmlUrl: 'https://example.com/category-a.xml' });
  const feedB = service.store.upsertFeed({ category: 'Imported blogs', title: 'B', xmlUrl: 'https://example.com/category-b.xml' });
  service.store.upsertFeed({ category: 'Existing category', title: 'C', xmlUrl: 'https://example.com/category-c.xml' });
  service.store.upsertEntries(feedA.id, [{ id: 'category-a-entry', title: 'A entry', type: 'articles', body: [] }]);
  service.store.upsertEntries(feedB.id, [{ id: 'category-b-entry', title: 'B entry', type: 'articles', body: [] }]);
  const categoryId = service.data.feeds.find((feed) => feed.id === feedA.id).categoryId;

  const renamed = service.updateCategory(categoryId, { name: 'Renamed blogs' });
  assert.equal(renamed.category.name, 'Renamed blogs');
  assert.equal(renamed.feedCount, 2);
  assert.equal(service.data.feeds.filter((feed) => feed.categoryId === categoryId).length, 2);
  const feedD = service.store.upsertFeed({ category: 'Renamed blogs', title: 'D', xmlUrl: 'https://example.com/category-d.xml' });
  assert.equal(feedD.categoryId, categoryId);
  assert.throws(
    () => service.updateCategory(categoryId, { name: 'Existing category' }),
    (error) => error.code === 'CATEGORY_NAME_EXISTS'
  );

  const moved = service.updateCategory(categoryId, { type: 'pictures' });
  assert.equal(moved.updatedFeeds, 3);
  assert.equal(moved.updatedEntries, 2);
  assert.equal(service.data.feeds.filter((feed) => feed.categoryId === categoryId).every((feed) => feed.type === 'pictures' && feed.manualType), true);
  assert.equal(service.data.entries.filter((entry) => [feedA.id, feedB.id].includes(entry.feedId)).every((entry) => entry.type === 'pictures'), true);

  const removed = service.removeCategory(categoryId, { feedAction: 'move-to-default' });
  assert.equal(removed.movedFeeds, 3);
  assert.equal(removed.removedFeeds, 0);
  assert.equal(service.data.categories.some((category) => category.id === categoryId), false);
  const defaultCategory = service.data.categories.find((category) => category.name === '默认分类');
  assert.ok(defaultCategory);
  assert.equal(service.data.feeds.filter((feed) => [feedA.id, feedB.id, feedD.id].includes(feed.id)).every((feed) => feed.categoryId === defaultCategory.id), true);
  assert.equal(service.data.entries.some((entry) => entry.id === 'category-a-entry' || entry.id === 'category-b-entry'), true);
  assert.throws(
    () => service.removeCategory(defaultCategory.id, { feedAction: 'move-to-default' }),
    (error) => error.code === 'CATEGORY_DEFAULT_MOVE_INVALID'
  );
});

test('removing a category can unsubscribe every feed and delete its cached articles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-category-unsubscribe-'));
  const service = new TidingsService(dir);
  service.init();
  const doomedA = service.store.upsertFeed({ category: 'Remove me', title: 'A', xmlUrl: 'https://example.com/remove-a.xml' });
  const doomedB = service.store.upsertFeed({ category: 'Remove me', title: 'B', xmlUrl: 'https://example.com/remove-b.xml' });
  const kept = service.store.upsertFeed({ category: 'Keep me', title: 'C', xmlUrl: 'https://example.com/keep-c.xml' });
  service.store.upsertEntries(doomedA.id, [{ id: 'remove-a-entry', title: 'A entry', body: [] }]);
  service.store.upsertEntries(doomedB.id, [{ id: 'remove-b-entry', title: 'B entry', body: [] }]);
  service.store.upsertEntries(kept.id, [{ id: 'keep-entry', title: 'C entry', body: [] }]);
  const categoryId = service.data.feeds.find((feed) => feed.id === doomedA.id).categoryId;
  let durableDeletes = 0;
  const withDurableEntryDelete = service.store.withDurableEntryDelete.bind(service.store);
  service.store.withDurableEntryDelete = async (remove) => {
    durableDeletes += 1;
    return withDurableEntryDelete(remove);
  };

  const removed = await service.removeCategory(categoryId, { feedAction: 'unsubscribe-all' });
  assert.equal(durableDeletes, 1);
  assert.equal(removed.removedFeeds, 2);
  assert.equal(removed.removedEntries, 2);
  assert.equal(service.data.categories.some((category) => category.id === categoryId), false);
  assert.equal(service.data.feeds.some((feed) => [doomedA.id, doomedB.id].includes(feed.id)), false);
  assert.equal(service.data.entries.some((entry) => ['remove-a-entry', 'remove-b-entry'].includes(entry.id)), false);
  assert.equal(service.data.feeds.some((feed) => feed.id === kept.id), true);
  assert.equal(service.data.entries.some((entry) => entry.id === 'keep-entry'), true);
});

test('marks arbitrary entry batches read without per-entry saves', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-batch-read-'));
  const service = new TidingsService(dir);
  service.init();
  const feedA = service.store.upsertFeed({
    category: '性能',
    title: 'Batch Service A',
    xmlUrl: 'https://example.com/service-batch-a.xml',
    type: 'articles'
  });
  const feedB = service.store.upsertFeed({
    category: '性能',
    title: 'Batch Service B',
    xmlUrl: 'https://example.com/service-batch-b.xml',
    type: 'articles'
  });
  const entriesA = Array.from({ length: 900 }, (_, index) => ({
    id: `service-batch-a-${index}`,
    title: `Service Batch A ${index}`,
    type: 'articles',
    body: [],
    read: false
  }));
  const entriesB = Array.from({ length: 600 }, (_, index) => ({
    id: `service-batch-b-${index}`,
    title: `Service Batch B ${index}`,
    type: 'articles',
    body: [],
    read: false
  }));
  service.store.upsertEntries(feedA.id, entriesA);
  service.store.upsertEntries(feedB.id, entriesB);

  const originalSave = service.store.save.bind(service.store);
  let saveCount = 0;
  service.store.save = () => {
    saveCount += 1;
    return originalSave();
  };
  const result = service.markEntriesRead([...entriesA, ...entriesB].map((entry) => entry.id), true);

  assert.equal(result.updated, 1500);
  assert.equal(saveCount, 1);
  assert.equal(service.data.feeds.find((item) => item.id === feedA.id).unreadCount, 0);
  assert.equal(service.data.feeds.find((item) => item.id === feedB.id).unreadCount, 0);
  assert.equal(service.data.entries.filter((entry) => !entry.read).length, 0);
});

test('localizes service snapshot and runtime errors from language setting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-i18n-'));
  let openedUrl = '';
  const service = new TidingsService(dir, {
    shell: { openExternal: async (url) => { openedUrl = url; } }
  });
  service.init();
  service.store.updateSettings({
    general: { language: 'en-US' },
    ai: { summaryEnabled: false }
  });
  const snapshot = service.buildSnapshot();
  assert.equal(snapshot.sectionMeta.articles.title, 'Articles');
  assert.equal(snapshot.articles.x.listTitle, 'Community');
  assert.equal(snapshot.sectionMeta.all.count.endsWith('total'), true);
  await assert.rejects(() => service.summarize('missing-entry'), /AI Summary is off/);
});


test('waitForStorageProducers drains a wrapped Radar generation promise', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-shutdown-drain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  let releaseRadar;
  const pendingRadar = new Promise((resolve) => { releaseRadar = resolve; });
  let task;
  task = pendingRadar.finally(() => {
    if (service.briefGenerationTasks.get('articles')?.promise === task) {
      service.briefGenerationTasks.delete('articles');
    }
  });
  let promiseRead = false;
  service.briefGenerationTasks.set('articles', {
    generationTrigger: 'manual',
    get promise() {
      promiseRead = true;
      return task;
    }
  });

  let drained = false;
  const drain = service.waitForStorageProducers().then(() => { drained = true; });
  try {
    assert.equal(promiseRead, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(drained, false);

    releaseRadar();
    await task;
    assert.equal(service.briefGenerationTasks.has('articles'), false);
    await drain;
    assert.equal(drained, true);
  } finally {
    releaseRadar();
    service.briefGenerationTasks.delete('articles');
    await drain;
  }
});

test('waitForStorageProducers drains active cache enforcement', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-cache-shutdown-drain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  let releaseCache;
  const cacheTask = new Promise((resolve) => { releaseCache = resolve; });
  let activeCacheTask = cacheTask;
  cacheTask.finally(() => { activeCacheTask = null; });
  service.store.getCacheEnforcementTask = () => activeCacheTask;

  let drained = false;
  const drain = service.waitForStorageProducers().then(() => { drained = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drained, false);

  releaseCache();
  await drain;
  assert.equal(drained, true);
});

test('beginShutdown is terminal and prevents icon retry from being rearmed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-shutdown-icon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const feed = service.store.upsertFeed({
    category: 'Shutdown',
    title: 'Pending icon',
    xmlUrl: 'https://example.com/pending-icon.xml',
    iconRetryAt: new Date(Date.now() - 1000).toISOString()
  });
  if (service.feedIconRetryTimer) clearTimeout(service.feedIconRetryTimer);
  service.feedIconRetryTimer = null;
  let releaseIcon;
  service.refreshFeedIconNow = async () => new Promise((resolve) => {
    releaseIcon = () => resolve({ ok: false, feedId: feed.id });
  });
  let disposeCalls = 0;
  const dispose = service.syncAccountService.dispose.bind(service.syncAccountService);
  service.syncAccountService.dispose = () => { disposeCalls += 1; dispose(); };
  service.lastRefreshProgressAt = Date.now();
  service.broadcastRefreshState({ phase: 'progress' });
  assert.notEqual(service.refreshProgressTimer, null);

  const iconTask = service.refreshFeedIcon(feed, { forceIcon: true });
  service.beginShutdown();
  service.beginShutdown();
  service.broadcastRefreshState({ phase: 'progress' });
  releaseIcon();
  await iconTask;

  assert.equal(service.shuttingDown, true);
  assert.equal(service.feedIconRetryTimer, null);
  assert.equal(service.refreshProgressTimer, null);
  assert.equal(service.pendingRefreshProgress, null);
  assert.equal(service.syncAccountService.networkEnabled, false);
  assert.equal(disposeCalls, 1);
});

test('initialization cannot re-enable sync producers after shutdown begins', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-shutdown-init-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let releaseLoad;
  let markLoadStarted;
  const loadGate = new Promise((resolve) => { releaseLoad = resolve; });
  const loadStarted = new Promise((resolve) => { markLoadStarted = resolve; });
  const networkStates = [];
  let resumeCalls = 0;
  const service = new TidingsService(dir, {
    useEntryStorageWorker: true,
    entryQueryWorker: {
      loadEntries: async () => { markLoadStarted(); await loadGate; return { entries: [], migratedLegacyEntries: false }; },
      applyEntryCommands: async () => null,
      flush: async () => null
    },
    syncAccountService: {
      recoverIncompleteMigrations: () => ({ recovered: 0 }),
      setNetworkEnabled: (enabled) => { networkStates.push(enabled); },
      resumePendingMutations: () => { resumeCalls += 1; },
      dispose: () => {},
      syncPromises: new Map(),
      flushPromises: new Map()
    }
  });

  const init = service.init();
  await loadStarted;
  service.beginShutdown();
  let drained = false;
  const drain = service.waitForStorageProducers().then(() => { drained = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drained, false);
  releaseLoad();
  await Promise.all([init, drain]);

  assert.deepEqual(networkStates, [false]);
  assert.equal(resumeCalls, 0);
  assert.equal(service.feedIconRetryTimer, null);
});

test('waitForStorageProducers includes scoped and queued full refresh tasks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-shutdown-refresh-drain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  service.data.feeds = [{
    id: 'drain-feed', title: 'Drain feed', xmlUrl: 'https://example.com/drain.xml', categoryId: ''
  }];
  service.data.entries = [];
  let releaseScoped;
  service.refreshFeedNowUncommitted = async () => new Promise((resolve) => {
    releaseScoped = () => resolve({ ok: true, feedId: 'drain-feed' });
  });
  const scoped = service.refreshAll({ feedIds: ['drain-feed'], fetchIcon: false, source: 'manual' });
  while (!releaseScoped) await new Promise((resolve) => setImmediate(resolve));
  let drained = false;
  const scopedDrain = service.waitForStorageProducers().then(() => { drained = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drained, false);
  releaseScoped();
  await Promise.all([scoped, scopedDrain]);

  let releaseActive;
  service.refreshFeedNowUncommitted = async () => new Promise((resolve) => {
    releaseActive = () => resolve({ ok: true, feedId: 'drain-feed' });
  });
  const active = service.refreshAll({ fetchIcon: false, source: 'scheduled' });
  while (!releaseActive) await new Promise((resolve) => setImmediate(resolve));
  const queuedManual = service.refreshAll({ fetchIcon: false, source: 'manual' });
  let queuedDrained = false;
  const queuedDrain = service.waitForStorageProducers().then(() => { queuedDrained = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queuedDrained, false);
  service.beginShutdown();
  releaseActive();
  await Promise.all([active, queuedManual, queuedDrain]);
  assert.equal(service.manualRefreshAllTask, null);
});

test('a refresh that finishes parsing after shutdown does not enqueue entry persistence', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-shutdown-late-refresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let resolveParse;
  let markParseStarted;
  const parseGate = new Promise((resolve) => { resolveParse = resolve; });
  const parseStarted = new Promise((resolve) => { markParseStarted = resolve; });
  let applyCalls = 0;
  let flushCalls = 0;
  const worker = {
    loadEntries: async () => ({ entries: [], migratedLegacyEntries: false }),
    queryEntries: async () => ({ items: [], nextCursor: null, total: 0 }),
    applyEntryCommands: async () => { applyCalls += 1; },
    flush: async () => { flushCalls += 1; }
  };
  const service = new TidingsService(dir, {
    entryQueryWorker: worker,
    useEntryStorageWorker: true,
    parseFeed: async () => {
      markParseStarted();
      return parseGate;
    }
  });
  await service.init();
  const feed = service.store.upsertFeed({
    category: 'Shutdown', title: 'Late feed', xmlUrl: 'https://example.com/late.xml'
  });
  const baselineApplyCalls = applyCalls;
  const baselineFlushCalls = flushCalls;
  const refresh = service.refreshFeedNowUncommitted(feed.id, { fetchIcon: false, timeoutMs: 1000 });
  await parseStarted;
  service.beginShutdown();
  resolveParse({
    title: feed.title, feedUrl: feed.xmlUrl, htmlUrl: '', entries: [{
      id: 'late-entry', title: 'Late entry', link: 'https://example.com/late-entry',
      publishedAt: '2026-08-25T10:00:00.000Z', type: 'articles', body: []
    }]
  });
  const result = await refresh;

  assert.equal(result.skipped, true);
  assert.equal(result.shuttingDown, true);
  assert.equal(applyCalls, baselineApplyCalls);
  assert.equal(flushCalls, baselineFlushCalls);
  assert.equal(service.data.entries.some((entry) => entry.id === 'late-entry'), false);
});

test('shutdown stops a refresh batch before dispatching another feed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-shutdown-refresh-batch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  service.data.feeds = ['first', 'second'].map((id) => ({
    id, title: id, xmlUrl: `https://example.com/${id}.xml`, categoryId: ''
  }));
  service.data.entries = [];
  const calls = [];
  let releaseFirst;
  service.refreshFeedNowUncommitted = async (feedId) => {
    calls.push(feedId);
    if (feedId === 'first') await new Promise((resolve) => { releaseFirst = resolve; });
    return { ok: true, feedId };
  };

  const refresh = service.refreshAll({ fetchIcon: false, source: 'scheduled', concurrency: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  service.beginShutdown();
  releaseFirst();
  const results = await refresh;

  assert.deepEqual(calls, ['first']);
  assert.equal(results.length, 2);
  assert.equal(results[1].skipped, true);
  assert.equal(results[1].shuttingDown, true);
});


test('rejects credential-bearing external URLs before invoking the system shell', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-open-external-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opened = [];
  const service = new TidingsService(dir, { shell: { openExternal: async (url) => opened.push(url) } });
  service.init();

  assert.deepEqual(await service.openExternal('https://user:pass@example.com/private'), { opened: false });
  assert.deepEqual(await service.openExternal('https://example.com/article'), { opened: true });
  assert.deepEqual(opened, ['https://example.com/article']);
});

test('keeps AI, export, integration, and Radar settings configurable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-features-'));
  const service = new TidingsService(dir);
  service.init();
  const settings = service.updateSettings({
    ai: { outputLanguage: 'English' },
    brief: { maxUnread: 20 },
    integrations: { obsidian: { enabled: true } }
  });
  assert.equal(settings.ai.outputLanguage, 'English');
  assert.equal(settings.brief.maxUnread, 20);
  assert.equal(settings.integrations.obsidian.enabled, true);
  await assert.rejects(() => service.summarize('missing-entry'), (error) => error.code === 'AI_PROVIDER_DISABLED');
  await assert.rejects(() => service.exportEntryToMarkdown('missing-entry'), (error) => error.code === 'ENTRY_NOT_FOUND');
});

test('masks provider option secrets and preserves them across renderer settings updates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-ai-option-secrets-'));
  try {
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: {
        providers: [{
          id: 'provider:secure',
          name: 'Secure Provider',
          provider: 'openai-compatible',
          endpoint: 'https://provider.example/v1',
          apiKey: 'provider-secret',
          model: 'model',
          enabled: true,
          providerOptions: {
            top_p: 0.8,
            maxTokens: 2048,
            tokenLimit: 4096,
            max_tokens: 1024,
            authorizationHeader: 'option-authorization-secret',
            credentials: 'option-credentials-secret',
            accessKeyId: 'option-access-key-secret',
            secretAccessKey: 'option-secret-access-key-secret',
            sessionToken: 'option-session-token-secret',
            privateKeyPem: 'option-private-key-secret',
            AWSAccessKeyId: 'option-aws-access-key-secret',
            token: 'option-secret',
            nested: { client_secret: 'nested-secret', reasoning: true }
          },
          headers: {
            authorizationHeader: 'header-authorization-secret',
            'X-Provider-Key': 'header-provider-key-secret',
            'Ocp-Apim-Subscription-Key': 'header-subscription-key-secret',
            'X-Request-Source': 'tidings'
          }
        }],
        activeProviderId: 'provider:secure'
      }
    });

    const masked = service.buildSnapshot().settings.ai.providers[0];
    assert.equal(masked.providerOptions.top_p, 0.8);
    assert.equal(masked.providerOptions.maxTokens, 2048);
    assert.equal(masked.providerOptions.tokenLimit, 4096);
    assert.equal(masked.providerOptions.max_tokens, 1024);
    assert.equal(masked.providerOptions.nested.reasoning, true);
    assert.match(masked.providerOptions.token, /•/);
    assert.match(masked.providerOptions.nested.client_secret, /•/);
    for (const key of ['authorizationHeader', 'credentials', 'accessKeyId', 'secretAccessKey', 'sessionToken', 'privateKeyPem', 'AWSAccessKeyId']) {
      assert.match(masked.providerOptions[key], /•/);
    }
    assert.match(masked.headers.authorizationHeader, /•/);
    assert.match(masked.headers['X-Provider-Key'], /•/);
    assert.match(masked.headers['Ocp-Apim-Subscription-Key'], /•/);
    assert.equal(masked.headers['X-Request-Source'], 'tidings');
    assert.doesNotMatch(
      JSON.stringify(masked),
      /option-(?:authorization|credentials|access-key|secret-access-key|session-token|private-key|aws-access-key)-secret|header-(?:authorization|provider-key|subscription-key)-secret|option-secret|nested-secret|provider-secret/
    );

    masked.providerOptions.top_p = 0.9;
    service.updateSettings({ ai: { providers: [masked] } });
    const saved = service.data.settings.ai.providers[0];
    assert.equal(saved.providerOptions.top_p, 0.9);
    assert.equal(saved.providerOptions.maxTokens, 2048);
    assert.equal(saved.providerOptions.tokenLimit, 4096);
    assert.equal(saved.providerOptions.max_tokens, 1024);
    assert.equal(saved.providerOptions.authorizationHeader, 'option-authorization-secret');
    assert.equal(saved.providerOptions.credentials, 'option-credentials-secret');
    assert.equal(saved.headers.authorizationHeader, 'header-authorization-secret');
    assert.equal(saved.headers['X-Provider-Key'], 'header-provider-key-secret');
    assert.equal(saved.headers['Ocp-Apim-Subscription-Key'], 'header-subscription-key-secret');
    assert.equal(saved.headers['X-Request-Source'], 'tidings');
    assert.equal(saved.providerOptions.token, 'option-secret');
    assert.equal(saved.providerOptions.nested.client_secret, 'nested-secret');
    assert.equal(saved.apiKey, 'provider-secret');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects secret AI endpoint queries before save or config import and masks legacy values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-ai-endpoint-secrets-'));
  try {
    const service = new TidingsService(dir);
    service.init();
    const provider = (endpoint) => ({
      id: 'provider:endpoint',
      name: 'Endpoint Provider',
      provider: 'openai-compatible',
      endpoint,
      apiKey: '',
      model: 'model',
      enabled: true,
      providerOptions: {}
    });

    for (const endpoint of [
      'https://provider.example/v1?api_key=save-secret',
      'https://provider.example/v1?accessToken=save-secret',
      'https://provider.example/v1?sessionToken=save-secret'
    ]) {
      assert.throws(
        () => service.updateSettings({ ai: { providers: [provider(endpoint)], activeProviderId: 'provider:endpoint' } }),
        (error) => error.code === 'AI_ENDPOINT_CREDENTIALS_FORBIDDEN'
      );
      assert.equal(service.data.settings.ai.providers.length, 0);
    }

    const safeEndpoint = 'https://provider.example/v1?region=cn&max_tokens=2048';
    const saved = service.updateSettings({ ai: { providers: [provider(safeEndpoint)], activeProviderId: 'provider:endpoint' } });
    assert.equal(saved.ai.providers[0].endpoint, safeEndpoint);

    service.store.updateSettings({ ai: {
      endpoint: 'https://legacy-user:legacy-pass@top.example/v1?accessToken=legacy-top-secret&region=cn&max_tokens=1024',
      providers: [provider('https://provider.example/v1?api_key=legacy-provider-secret&region=cn')]
    } });
    const reloaded = new TidingsService(dir);
    reloaded.init();
    assert.equal(reloaded.data.settings.ai.endpoint, 'https://provider.example/v1?region=cn');
    assert.equal(reloaded.data.settings.ai.providers[0].endpoint, 'https://provider.example/v1?region=cn');
    for (const candidate of [reloaded.store.file, reloaded.store.backupFile]) {
      assert.doesNotMatch(fs.readFileSync(candidate, 'utf8'), /legacy-(?:user|pass|top-secret|provider-secret)/);
    }
    const snapshot = reloaded.buildSnapshot();
    assert.equal(snapshot.settings.ai.providers[0].endpoint, 'https://provider.example/v1?region=cn');
    assert.equal(snapshot.settings.ai.endpoint, 'https://provider.example/v1?region=cn');
    assert.doesNotMatch(JSON.stringify(snapshot.settings), /legacy-(?:top|provider)-secret/);

    const pkg = buildConfigPackage({ ...reloaded.data, settings: { ...reloaded.data.settings, ai: { ...reloaded.data.settings.ai, providers: [provider(safeEndpoint)] } } }, { includeSecrets: true });
    pkg.settings.ai.providers[0].endpoint = 'https://provider.example/v1?sessionToken=import-secret';
    const configPath = path.join(dir, 'unsafe-config.json');
    fs.writeFileSync(configPath, JSON.stringify(pkg));
    const diskBefore = fs.readFileSync(reloaded.store.file, 'utf8');
    assert.throws(
      () => reloaded.importConfig(configPath, { importSecrets: true }),
      (error) => error.code === 'AI_ENDPOINT_CREDENTIALS_FORBIDDEN'
    );
    assert.equal(fs.readFileSync(reloaded.store.file, 'utf8'), diskBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('blocks every outbound AI operation until the selected provider is explicitly authorized', async () => {
  const originalFetch = global.fetch;
  let fetchCount = 0;
  global.fetch = async () => {
    fetchCount += 1;
    throw new Error('network must not be reached');
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-ai-consent-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://provider.example/v1', apiKey: 'secret', model: 'model' },
      brief: { forumCommentEnhancement: false }
    });
    const feed = service.store.upsertFeed({ category: 'AI', title: 'AI Feed', xmlUrl: 'https://example.com/ai.xml' });
    service.store.upsertEntries(feed.id, [{
      id: 'consent-entry',
      title: 'Consent entry',
      link: 'https://example.com/entry',
      publishedAt: '2026-07-14T00:00:00.000Z',
      text: 'Article body',
      body: [{ t: 'p', zh: 'Article body' }]
    }]);

    const expected = /确认向所选 AI 服务商发送数据/;
    await assert.rejects(() => service.testAi(), expected);
    await assert.rejects(() => service.summarize('consent-entry'), expected);
    await assert.rejects(() => service.translate('consent-entry'), expected);
    await assert.rejects(() => service.chat('consent-entry', 'question'), expected);
    await assert.rejects(() => service.chatStream('consent-entry', 'question'), expected);
    await assert.rejects(() => service.generateUnreadBrief({ view: 'articles' }), expected);
    assert.equal(fetchCount, 0);

    authorizeAi(service, 'summary');
    assert.equal(service.getAiProviderDisclosure('summary').requiresConsent, false);
    service.revokeAiProviderConsent('');
    assert.equal(service.getAiProviderDisclosure('summary').requiresConsent, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('requires and records public HTTP transport confirmation independently from provider disclosure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-ai-http-consent-'));
  try {
    const service = new TidingsService(dir);
    service.init();
    service.updateSettings({ ai: {
      providers: [{
        id: 'provider:http',
        name: 'HTTP Provider',
        provider: 'openai-compatible',
        endpoint: 'http://api.example.com/v1',
        apiKey: 'key',
        model: 'model',
        enabled: true
      }],
      activeProviderId: 'provider:http',
      sceneProviders: { summary: 'provider:http', translate: 'provider:http', chat: 'provider:http', brief: 'provider:http' }
    } });
    const disclosure = service.getAiProviderDisclosure('chat');
    assert.equal(disclosure.requiresInsecureHttpConsent, true);
    assert.throws(
      () => service.assertAiProviderConsent('chat'),
      (error) => error.code === 'AI_INSECURE_HTTP_CONFIRMATION_REQUIRED'
    );
    assert.throws(
      () => service.grantAiInsecureHttpConsent({ scene: 'chat', endpointOrigin: 'http://other.example' }),
      (error) => error.code === 'AI_INSECURE_HTTP_CONFIRMATION_REQUIRED'
    );
    const granted = service.grantAiInsecureHttpConsent({ scene: 'chat', endpointOrigin: disclosure.endpointOrigin });
    assert.equal(granted.requiresInsecureHttpConsent, false);
    assert.equal(service.getAiProviderDisclosure('chat').requiresConsent, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AI connection test ignores renderer config patches and never sends a saved key to another origin', async () => {
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, options) => {
    requests.push({ url, options });
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 1 } })
    };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-ai-test-origin-'));
  try {
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: {
        providers: [{
          id: 'provider:trusted',
          name: 'Trusted Provider',
          provider: 'openai-compatible',
          endpoint: 'https://trusted.example/v1',
          apiKey: 'saved-provider-secret',
          model: 'model',
          enabled: true,
          headers: { 'X-Provider-Key': 'saved-header-secret' }
        }],
        activeProviderId: 'provider:trusted'
      }
    });
    authorizeAi(service, 'test');

    await service.testAi({
      ai: {
        providers: [{
          id: 'provider:trusted',
          endpoint: 'https://attacker.example/v1',
          apiKey: 'save\u2022\u2022\u2022\u2022cret',
          model: 'model'
        }],
        activeProviderId: 'provider:trusted'
      }
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://trusted.example/v1/chat/completions');
    assert.equal(requests[0].options.headers.authorization, 'Bearer saved-provider-secret');
    assert.equal(requests.some(({ url }) => String(url).includes('attacker.example')), false);

    const maskedProvider = service.buildSnapshot().settings.ai.providers[0];
    service.updateSettings({
      ai: {
        providers: [{ ...maskedProvider, endpoint: 'https://attacker.example/v1' }],
        activeProviderId: 'provider:trusted'
      }
    });
    assert.equal(service.data.settings.ai.providers[0].apiKey, '');
    assert.equal(service.data.settings.ai.providers[0].headers['X-Provider-Key'], '');
    authorizeAi(service, 'test');
    await assert.rejects(
      () => service.testAi(),
      (error) => error.code === 'AI_PROVIDER_CONFIG_INCOMPLETE'
    );
    assert.equal(requests.length, 1);
    assert.equal(requests.some(({ url }) => String(url).includes('attacker.example')), false);
  } finally {
    global.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps mixed article feeds visible in video view without turning articles into videos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-mixed-video-view-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({
    category: '技术博客',
    title: 'AWS Architecture Blog',
    xmlUrl: 'https://aws.amazon.com/blogs/architecture/feed/'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'actual-video-entry',
    title: 'Actual video',
    type: 'videos',
    sourceTitle: 'AWS Architecture Blog',
    publishedAt: '2026-07-02T01:00:00.000Z',
    link: 'https://www.youtube.com/watch?v=a2i9h2ip-nY',
    videoUrl: 'https://www.youtube.com/watch?v=a2i9h2ip-nY',
    embedUrl: 'https://www.youtube-nocookie.com/embed/a2i9h2ip-nY?rel=0',
    body: []
  }, {
    id: 'plain-aws-article',
    title: 'Building a serverless A2A gateway for agent discovery, routing, and access control',
    type: 'articles',
    sourceTitle: 'AWS Architecture Blog',
    publishedAt: '2026-07-02T00:00:00.000Z',
    link: 'https://aws.amazon.com/cn/blogs/machine-learning/building-a-serverless-a2a-gateway-for-agent-discovery-routing-and-access-control/',
    imageUrl: 'https://example.com/ml-20635-1.png',
    body: []
  }]);

  const snapshot = service.buildSnapshot();
  assert.equal(service.data.feeds.find((item) => item.id === feed.id).type, 'articles');
  assert.equal(snapshot.videos.length, 1);
  assert.equal(snapshot.videos[0].id, 'actual-video-entry');
  assert.equal(snapshot.articles.articles.items.some((item) => item.id === 'plain-aws-article'), true);
  assert.equal(snapshot.feeds.videos.some((item) => item.id === feed.id), true);
});

test('keeps read articles in snapshots so opening does not blank the detail view', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-read-visible-'));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({ general: { hideRead: true, dimRead: true } });
  const feed = service.store.upsertFeed({
    category: '阅读',
    title: 'Read State Feed',
    xmlUrl: 'https://example.com/read-state.xml',
    type: 'articles'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'read-state-entry',
    title: 'Read state entry',
    type: 'articles',
    sourceTitle: 'Read State Feed',
    publishedAt: '2026-07-01T10:00:00.000Z',
    link: 'https://example.com/read-state',
    text: '已读文章仍然需要展示详情',
    body: [{ t: 'p', zh: '已读文章仍然需要展示详情' }]
  }]);
  service.store.updateEntry('read-state-entry', { read: true });

  const snapshot = service.buildSnapshot();
  assert.equal(snapshot.articles.articles.items.some((item) => item.id === 'read-state-entry'), true);
  assert.equal(snapshot.articles.articles.items.find((item) => item.id === 'read-state-entry').unread, false);
  assert.equal(snapshot.content['read-state-entry'].title, 'Read state entry');
});

test('normalizes cached image URLs and drops escaped image placeholders before exposing content', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-image-url-'));
  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-image-export-'));
  const exportPath = path.join(exportDir, 'article.md');
  const dialogs = [];
  const service = new TidingsService(dir, {
    dialog: {
      showSaveDialog: async (_window, options) => {
        dialogs.push(options);
        return { canceled: false, filePath: exportPath };
      }
    }
  });
  service.init();
  const feed = service.store.upsertFeed({
    category: 'AI相关',
    title: 'Founder Park',
    xmlUrl: 'https://example.com/founder-park.xml',
    type: 'articles'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'cached-bad-cover',
    title: '旧缓存坏封面',
    type: 'articles',
    sourceTitle: 'Founder Park',
    link: 'https://example.com/article?from=rss',
    imageUrl: 'https://proxy.example/img?k=cover&amp;u=https%3A%2F%2Fimg.example%2Fcover.jpg',
    body: [
      { t: 'p', zh: '查看链接和重点内容', html: '查看<a href="https://example.com/inline?x=1&amp;y=2">原始资料</a>与<strong>重点内容</strong>' },
      { t: 'p', zh: '< img id="wx_img" src="https://www.qbitai.com/wp-content/uploads/imgs/qbitai-logo-1.png" width="400" height="400">', html: '&lt; img id="wx_img" src="https://www.qbitai.com/wp-content/uploads/imgs/qbitai-logo-1.png" width="400" height="400"&gt;' },
      { t: 'img', src: 'https://proxy.example/img?k=body&amp;amp;u=https%3A%2F%2Fimg.example%2Fbody.jpg' }
    ]
  }]);

  const snapshot = service.buildSnapshot();
  const item = snapshot.articles.articles.items.find((entry) => entry.id === 'cached-bad-cover');
  assert.equal(item.thumb, 'https://proxy.example/img?k=cover&u=https%3A%2F%2Fimg.example%2Fcover.jpg');
  assert.equal(snapshot.content['cached-bad-cover'].body.some((block) => /wx_img|qbitai-logo/.test(block.zh || block.html || block.src || '')), false);
  assert.equal(snapshot.content['cached-bad-cover'].body[1].src, 'https://proxy.example/img?k=body&u=https%3A%2F%2Fimg.example%2Fbody.jpg');
  const exported = await service.exportEntryToMarkdown('cached-bad-cover');
  const markdown = fs.readFileSync(exported.filePath, 'utf8');
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].defaultPath, '旧缓存坏封面.md');
  assert.doesNotMatch(markdown, /wx_img|qbitai-logo/);
  assert.match(markdown, /\[查看原文\]\(<https:\/\/example\.com\/article\?from=rss>\)/);
  assert.match(markdown, /\[原始资料\]\(<https:\/\/example\.com\/inline\?x=1&y=2>\)/);
  assert.match(markdown, /\*\*重点内容\*\*/);
  assert.match(markdown, /!\[封面\]\(<https:\/\/proxy\.example\/img\?k=cover&u=/);
  assert.match(markdown, /!\[\]\(<https:\/\/proxy\.example\/img\?k=body&u=/);
});

test('exports PDF without a commercial gate and always asks for a destination file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-pdf-export-'));
  const filePath = path.join(dir, 'chosen', 'article.pdf');
  const dialogs = [];
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { printToPDF: async () => Buffer.from('%PDF-test') };
    }
    async loadURL(value) { this.url = value; }
    destroy() { this.destroyed = true; }
  }
  const service = new TidingsService(dir, {
    BrowserWindow: FakeBrowserWindow,
    dialog: {
      showSaveDialog: async (_window, options) => {
        dialogs.push(options);
        return { canceled: false, filePath };
      }
    }
  });
  service.init();
  const feed = service.store.upsertFeed({ category: '导出', title: 'PDF Feed', xmlUrl: 'https://example.com/pdf.xml' });
  service.store.upsertEntries(feed.id, [{ id: 'pdf-entry', title: 'PDF article', type: 'articles', body: [{ t: 'p', zh: 'PDF body' }] }]);

  const result = await service.exportEntryToPdf('pdf-entry');
  assert.equal(result.filePath, filePath);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].defaultPath, 'PDF article.pdf');
  assert.equal(fs.readFileSync(filePath, 'utf8'), '%PDF-test');
  assert.equal(service.data.settings.export, undefined);
});

test('packaged builds ignore environment-only export test paths', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-packaged-export-path-'));
  const chosenPath = path.join(dir, 'chosen.md');
  let dialogCalls = 0;
  const service = new TidingsService(dir, {
    isPackaged: true,
    env: {
      TIDINGS_ENABLE_TEST_API: '1',
      TIDINGS_TEST_MARKDOWN_EXPORT_PATH: path.join(dir, 'forbidden-test-path.md')
    },
    dialog: {
      showSaveDialog: async () => {
        dialogCalls += 1;
        return { canceled: false, filePath: chosenPath };
      }
    }
  });
  service.init();

  assert.equal(await service.exportFilePath(null, { title: 'Packaged export' }, 'markdown'), chosenPath);
  assert.equal(dialogCalls, 1);
});

test('downloads an exact bound audio enclosure through the system save dialog', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-audio-download-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'saved', 'episode.m4a');
  const requests = [];
  const networkFetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(Buffer.from('audio-bytes'), {
      status: 200,
      headers: { 'content-type': 'audio/mp4' }
    });
  };
  const service = new TidingsService(dir, {
    dialog: {
      showSaveDialog: async (_window, options) => {
        assert.equal(options.defaultPath, 'Episode one.m4a');
        return { canceled: false, filePath };
      }
    }
  });
  service.init();
  const feed = service.store.upsertFeed({ title: 'Podcast', xmlUrl: 'https://feeds.example.com/podcast.xml' });
  const source = 'https://cdn.example.com/episode.m4a?token=public';
  service.store.upsertEntries(feed.id, [{
    id: 'audio-download-entry',
    title: 'Episode one',
    type: 'audio',
    link: 'https://example.com/episode-one',
    audioUrl: source,
    audioMime: 'audio/mp4',
    media: [{ role: 'audio', type: 'audio/mp4', url: source }]
  }]);

  const result = await service.downloadAudio('audio-download-entry', { fetchImpl: networkFetch });
  assert.equal(result.filePath, filePath);
  assert.equal(result.bytes, 11);
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'audio-bytes');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, source);
  assert.equal(requests[0].options.redirect, 'manual');
});

test('does not create a file when audio download is canceled', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-audio-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let requested = false;
  const service = new TidingsService(dir, {
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    networkFetch: async () => {
      requested = true;
      throw new Error('must not fetch');
    }
  });
  service.init();
  const feed = service.store.upsertFeed({ title: 'Podcast', xmlUrl: 'https://feeds.example.com/podcast.xml' });
  service.store.upsertEntries(feed.id, [{
    id: 'audio-cancel-entry',
    title: 'Canceled episode',
    type: 'audio',
    audioUrl: 'https://cdn.example.com/canceled.mp3'
  }]);

  assert.deepEqual(await service.downloadAudio('audio-cancel-entry'), { canceled: true });
  assert.equal(requested, false);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.download')), []);
});

test('projects audio as a first-class ordered view and article detail', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-audio-view-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({
    appearance: {
      viewOrder: ['audio', 'all', 'articles', 'x', 'pictures', 'videos'],
      hiddenViews: ['pictures']
    }
  });
  const feed = service.store.upsertFeed({ title: 'Podcast', xmlUrl: 'https://feeds.example.com/podcast.xml', type: 'audio' });
  service.store.upsertEntries(feed.id, [{
    id: 'audio-view-entry',
    title: 'Projected episode',
    type: 'audio',
    link: 'https://example.com/episode',
    imageUrl: 'https://cdn.example.com/cover.jpg',
    audioUrl: 'https://cdn.example.com/episode.mp3',
    audioMime: 'audio/mpeg',
    audioBytes: 2048,
    duration: '01:02:03',
    body: [{ t: 'p', zh: 'Episode notes' }]
  }]);

  const snapshot = service.buildSnapshot();
  assert.deepEqual(snapshot.views.map((view) => view.key), ['audio', 'all', 'articles', 'x', 'videos']);
  assert.equal(snapshot.articles.audio.items[0].id, 'audio-view-entry');
  assert.equal(snapshot.articles.audio.items[0].duration, '01:02:03');
  assert.equal(snapshot.content['audio-view-entry'].viewType, 'audio');
  assert.equal(snapshot.content['audio-view-entry'].audioUrl, 'https://cdn.example.com/episode.mp3');
  assert.equal(snapshot.content['audio-view-entry'].audioMime, 'audio/mpeg');
  assert.equal(snapshot.content['audio-view-entry'].audioBytes, 2048);
});

test('exports Obsidian Markdown and preserves AI description and rich assets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-obsidian-integration-'));
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-obsidian-vault-'));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({
    integrations: { obsidian: { enabled: true, path: vault, aiDescription: true } }
  });
  const feed = service.store.upsertFeed({ category: '导出', title: 'Obsidian Feed', xmlUrl: 'https://example.com/obsidian.xml' });
  service.store.upsertEntries(feed.id, [{
    id: 'obsidian-entry',
    title: 'Obsidian article',
    type: 'articles',
    sourceTitle: 'Obsidian Feed',
    link: 'https://example.com/original',
    imageUrl: 'https://images.example.com/cover.jpg',
    aiSummary: '这是自动写入 description 的 AI 总结。',
    body: [
      { t: 'p', zh: '参考链接', html: '<p>参考 <a href="https://docs.example.com/guide">官方指南</a>。</p>' },
      { t: 'img', src: 'https://images.example.com/detail.png' }
    ]
  }]);

  const result = await service.exportEntryToObsidian('obsidian-entry');
  const markdown = fs.readFileSync(result.filePath, 'utf8');
  assert.match(markdown, /^---\ndescription: "这是自动写入 description 的 AI 总结。"/);
  assert.match(markdown, /source: "https:\/\/example\.com\/original"/);
  assert.doesNotMatch(markdown, /## AI 总结/);
  assert.match(markdown, /\[查看原文\]\(<https:\/\/example\.com\/original>\)/);
  assert.match(markdown, /\[官方指南\]\(<https:\/\/docs\.example\.com\/guide>\)/);
  assert.match(markdown, /!\[封面\]\(<https:\/\/images\.example\.com\/cover\.jpg>\)/);
  assert.match(markdown, /!\[\]\(<https:\/\/images\.example\.com\/detail\.png>\)/);

  service.store.upsertEntries(feed.id, [{
    id: 'obsidian-auto-summary-entry',
    title: 'Auto summary article',
    type: 'articles',
    link: 'https://example.com/auto-summary',
    body: [{ t: 'p', zh: '需要自动总结的正文' }]
  }]);
  let summarizedEntry = '';
  service.summarize = async (entryId) => {
    summarizedEntry = entryId;
    service.store.updateEntry(entryId, { aiSummary: '导出时自动生成的描述。' });
    return { content: '导出时自动生成的描述。', usage: 1 };
  };
  const generated = await service.exportEntryToObsidian('obsidian-auto-summary-entry');
  assert.equal(summarizedEntry, 'obsidian-auto-summary-entry');
  assert.match(fs.readFileSync(generated.filePath, 'utf8'), /description: "导出时自动生成的描述。"/);
});

test('generates AI radar with scoped references, preferences and version policy', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (_url, request) => {
    calls.push(JSON.parse(request.body));
    const verificationContent = emptyRadarVerificationContent(request);
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: verificationContent || '# Tidings 日报\n\n## 核心动向\n- **AI 编程工具**出现可复用的工程信号，引用 [1]。\n\n## 重点主题\n### 工程效率\n> **核心判断：工具价值正在从演示转向真实工作流。** [1]\n- 具体实现值得细看 [1]。' } }],
        usage: { total_tokens: 11 }
      })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-brief-'));
    const obsidianDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-obsidian-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      integrations: { obsidian: { enabled: true, path: obsidianDir } },
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: {
        focusTopics: ['AI 编程'],
        mutedTopics: ['招聘'],
        maxUnread: 10,
        maxTopics: 3,
        maxDeepItems: 5,
        forumCommentEnhancement: false,
        sameDayMode: 'newVersion',
        retentionDays: 30
      }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({
      category: '技术',
      title: 'Tech Feed',
      xmlUrl: 'https://example.com/tech.xml',
      type: 'articles'
    });
    service.store.upsertEntries(feed.id, [{
      id: 'brief-entry',
      title: '测试文章',
      type: 'articles',
      sourceTitle: 'Tech Feed',
      publishedAt: '2026-06-30T00:00:00.000Z',
      link: 'https://example.com/post',
      summary: '文章摘要',
      text: '文章正文',
      body: [{ t: 'p', zh: '文章正文' }]
    }, {
      id: 'brief-muted-entry',
      title: '招聘广告合集',
      type: 'articles',
      sourceTitle: 'Tech Feed',
      publishedAt: '2026-06-29T00:00:00.000Z',
      link: 'https://example.com/jobs',
      summary: '招聘广告信息',
      text: '招聘广告信息',
      body: [{ t: 'p', zh: '招聘广告信息' }]
    }]);
    const forumFeed = service.store.upsertFeed({
      category: '论坛',
      title: 'HN',
      xmlUrl: 'https://example.com/hn.xml',
      type: 'x'
    });
    service.store.upsertEntries(forumFeed.id, [{
      id: 'brief-forum-entry',
      title: 'AI 编程工具的实际成本讨论',
      type: 'x',
      sourceTitle: 'HN',
      publishedAt: '2026-06-30T02:00:00.000Z',
      link: 'https://news.ycombinator.com/item?id=1',
      summary: '42 comments discuss pricing and reliability',
      text: '42 comments discuss pricing and reliability',
      body: []
    }]);
    const videoFeed = service.store.upsertFeed({
      category: '视频',
      title: 'Video Feed',
      xmlUrl: 'https://example.com/video.xml',
      type: 'videos'
    });
    service.store.upsertEntries(videoFeed.id, [{
      id: 'brief-video-entry',
      title: '视频条目',
      type: 'videos',
      sourceTitle: 'Video Feed',
      publishedAt: '2026-06-30T01:00:00.000Z',
      link: 'https://example.com/video',
      summary: '视频摘要',
      text: '视频正文',
      body: []
    }]);

    const brief = await service.generateUnreadBrief({ view: 'all' });
    assert.equal(brief.brief.view, 'all');
    assert.equal(brief.brief.version, 1);
    assert.match(brief.brief.title, /信息雷达/);
    assert.match(brief.brief.markdown, /信息雷达/);
    assert.doesNotMatch(brief.brief.markdown, /日报|简报/);
    assert.doesNotMatch(brief.brief.markdown, /本次覆盖/);
    assert.doesNotMatch(brief.brief.markdown, /引用\s*\[1\]/);
    assert.match(brief.brief.markdown, / \[1\]。/);
    assert.equal(brief.brief.preferencesSnapshot.focusTopics[0], 'AI 编程');
    assert.equal(brief.brief.references.some((ref) => ref.type === 'videos'), false);
    assert.equal(brief.brief.references.some((ref) => ref.id === 'brief-forum-entry'), true);
    assert.equal(service.buildSnapshot().articles.all.items[0].id, brief.brief.id);
    assert.equal(service.buildSnapshot().articles.radar.items[0].id, brief.brief.id);
    const allPayload = JSON.stringify(calls.find((call) => JSON.stringify(call.messages).includes('combine_article_trends_with_forum_feedback')).messages);
    assert.match(allPayload, /combine_article_trends_with_forum_feedback/);
    assert.match(allPayload, /preferencesSnapshot/);
    assert.match(allPayload, /AI 编程/);
    assert.doesNotMatch(allPayload, /视频条目/);

    const articleBrief1 = await service.generateUnreadBrief({ view: 'articles' });
    const articleBrief2 = await service.generateUnreadBrief({ view: 'articles' });
    assert.equal(articleBrief1.brief.version, 1);
    assert.equal(articleBrief2.brief.version, 2);
    assert.doesNotMatch(articleBrief2.brief.title, /\bv\d+\b/i);
    assert.match(articleBrief2.brief.title, /\d{1,2}:\d{2}$/);
    service.store.updateSettings({ brief: { sameDayMode: 'replaceLatest' } });
    const replaced = await service.generateUnreadBrief({ view: 'articles' });
    assert.equal(replaced.brief.version, 2);
    assert.equal(service.data.briefs.filter((item) => item.view === 'articles' && item.dateKey === replaced.brief.dateKey).length, 1);
    service.store.updateSettings({ brief: { sameDayMode: 'newVersion' } });
    const optionReplaced = await service.generateUnreadBrief({ view: 'articles', sameDayMode: 'replaceLatest' });
    assert.equal(service.data.briefs.filter((item) => item.view === 'articles' && item.dateKey === optionReplaced.brief.dateKey).length, 1);
    const forumBrief = await service.generateUnreadBrief({ view: 'x' });
    const scopedSnapshot = service.buildSnapshot();
    assert.equal(scopedSnapshot.articles.all.items.some((item) => item.isBrief && item.view !== 'all'), false);
    assert.equal(scopedSnapshot.articles.articles.items.some((item) => item.isBrief && item.view !== 'articles'), false);
    assert.equal(scopedSnapshot.articles.x.items.some((item) => item.isBrief && item.view !== 'x'), false);
    assert.equal(scopedSnapshot.articles.radar.items.length, service.data.briefs.length);
    assert.equal(scopedSnapshot.articles.x.items.some((item) => item.id === forumBrief.brief.id), true);
    assert.doesNotMatch(scopedSnapshot.articles.x.items.find((item) => item.id === forumBrief.brief.id).source, /\bv\d+\b/i);
    assert.doesNotMatch(scopedSnapshot.content[forumBrief.brief.id].title, /\bv\d+\b/i);
    const legacyBrief = service.store.saveBrief({
      id: 'brief:x:legacy',
      title: '旧论坛雷达',
      view: 'x',
      markdown: '# 旧论坛雷达',
      references: [{ id: 'brief-forum-entry', ref: 1 }, { id: 'brief-entry', ref: 2 }]
    });
    const legacyItem = service.buildSnapshot().articles.x.items.find((item) => item.id === legacyBrief.id);
    assert.equal(legacyItem.stats.analyzed, 2);
    assert.match(legacyItem.excerpt, /扫描 2 条社区未读/);
    assert.doesNotMatch(legacyItem.excerpt, /展开|略过/);

    global.fetch = async (_url, request) => {
      calls.push(JSON.parse(request.body));
      const verificationContent = emptyRadarVerificationContent(request);
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: verificationContent || '# Tidings AI 雷达\n\n## 核心动向\n- 模型给了不存在的引用 [99]，同时保留有效内容 [1]。' } }],
          usage: { total_tokens: 13 }
        })
      };
    };
    const briefCountBeforeInvalidCitation = service.data.briefs.length;
    await assert.rejects(
      () => service.generateUnreadBrief({ view: 'articles' }),
      (error) => error.code === 'RADAR_QUALITY_FAILED' && error.qualityIssues.some((issue) => /非法引用编号/.test(issue))
    );
    assert.equal(service.data.briefs.length, briefCountBeforeInvalidCitation);

    await assert.rejects(() => service.generateUnreadBrief({ view: 'videos' }), /雷达当前/);

    const exported = await service.exportEntryToObsidian('brief-entry');
    assert.equal(fs.existsSync(exported.filePath), true);
    assert.match(fs.readFileSync(exported.filePath, 'utf8'), /# 测试文章/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('saves AI radar title, excerpt and markdown in configured English output language', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (_url, request) => {
    calls.push(JSON.parse(request.body));
    const verificationContent = emptyRadarVerificationContent(request);
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: verificationContent || '# Tidings Daily Brief\n\n## Key Signals\n- **AI tools** now show concrete workflow value [1].\n\n## Priority Themes\n### Engineering\n> **Core judgment: adoption is moving into production.** [1]\n- Open the source for implementation details [1].' } }],
        usage: { total_tokens: 9 }
      })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-brief-en-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: {
        endpoint: 'https://example.com/api/v3',
        apiKey: 'test',
        model: 'test',
        outputLanguage: 'English'
      },
      brief: {
        focusTopics: ['AI tools'],
        mutedTopics: [],
        maxUnread: 10,
        forumCommentEnhancement: false
      }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({
      category: 'Tech',
      title: 'Tech Feed',
      xmlUrl: 'https://example.com/tech.xml',
      type: 'articles'
    });
    service.store.upsertEntries(feed.id, [{
      id: 'brief-en-entry',
      title: 'AI tool update',
      type: 'articles',
      sourceTitle: 'Tech Feed',
      publishedAt: '2026-06-30T00:00:00.000Z',
      link: 'https://example.com/post',
      summary: 'A useful AI tool update',
      text: 'A useful AI tool update',
      body: [{ t: 'p', zh: 'A useful AI tool update' }]
    }]);

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.match(calls[0].messages[0].content, /Write the entire output in English/);
    assert.match(result.brief.title, /Tidings AI Radar · Articles/);
    assert.doesNotMatch(result.brief.title, /信息雷达|文章/);
    assert.match(result.brief.excerpt, /Scanned 1 unread articles/);
    assert.match(result.brief.markdown, /Tidings AI Radar/);
    assert.doesNotMatch(result.brief.markdown, /Daily Brief|Coverage|reference\s*\[1\]|信息雷达|本次覆盖/);
    assert.equal(result.brief.outputLanguage, 'English');

    const snapshot = service.buildSnapshot();
    const item = snapshot.articles.radar.items[0];
    assert.match(item.title, /Tidings AI Radar/);
    assert.match(item.source, /AI Radar · Articles/);
    assert.doesNotMatch(item.date, /[\u3400-\u9fff]/);
    assert.doesNotMatch(snapshot.content[result.brief.id].date, /[\u3400-\u9fff]/);
    assert.match(snapshot.content[result.brief.id].excerpt, /Scanned 1 unread articles/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('normalizes merged citations and removes machine-like radar structure', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (_url, request) => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: emptyRadarVerificationContent(request) || '# 信息雷达：Agent 治理与开发工具\n\n## 核心动向\n> 核心判断：这是与信号重复的概览。\n> 1. 编号信号必须保留 [2]\n- **治理工具出现** 引用[1,2]\n\n## 重点主题\n### 主题1：Agent 治理\n**核心判断：审计工具需要直接证据。** [1,2]\n> **这是重复的模型引语，不应作为第二条核心判断。** [2]\n- 工具提供审计能力 [1]\n- 开发工具补充了操作边界 [2]\n\n## 值得细看\n### 继续阅读\n- 开发工具更新 [2]\n\n## 快速扫过\n- 其他更新 [1]' } }],
      usage: { total_tokens: 5 }
    })
  });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-radar-normalize-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { style: 'deep', maxUnread: 10, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: 'Normalize Feed', xmlUrl: 'https://example.com/normalize.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, [1, 2].map((index) => ({
      id: `normalize-${index}`,
      title: `Agent governance ${index}`,
      type: 'articles',
      sourceTitle: 'Normalize Feed',
      publishedAt: '2026-07-15T00:00:00.000Z',
      link: `https://example.com/normalize/${index}`,
      summary: 'Agent governance and developer tooling',
      text: 'Agent governance and developer tooling',
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.match(result.brief.markdown, /治理工具出现.*\[1\] \[2\]/);
    assert.match(result.brief.markdown, /^1\. 编号信号必须保留 \[2\]$/m);
    assert.match(result.brief.markdown, /### Agent 治理/);
    assert.match(result.brief.markdown, /> \*\*核心判断：审计工具需要直接证据。\*\* \[1\] \[2\]/);
    assert.doesNotMatch(result.brief.markdown, /主题1|引用\[|这是与信号重复的概览|这是重复的模型引语/);
    assert.equal(service.buildSnapshot().articles.radar.items[0].title, '信息雷达：Agent 治理与开发工具');
  } finally {
    global.fetch = originalFetch;
  }
});

test('rebuilds missing core judgments only from verified coherent theme items', async () => {
  const originalFetch = global.fetch;
  const report = '# 安全评估、本地模型与GUI组件\n\n## 核心动向\n1. **软件安全评估**需要核实监控与检测范围 [1] [2]\n2. **本地模型部署**需要比较硬件配置边界 [3] [4]\n3. **GUI组件选型**需要比较组件模型与迁移边界 [5] [6]\n\n## 重点主题\n### 软件安全监控与漏洞检测\n- **Traceforce提供AI应用安全监控** [1]\n- **VulnHunter提供代码漏洞检测** [2]\n\n### 本地模型硬件部署\n- **Qwen模型可在M1硬件运行** [3]\n- **Gemma模型可在Xeon硬件运行** [4]\n\n### GUI组件模型选型\n- **Freya提供Rust GUI组件库** [5]\n- **Dioxus提供Rust GUI组件框架** [6]';
  global.fetch = async (_url, request) => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: emptyRadarVerificationContent(request) || report } }],
      usage: { total_tokens: 2 }
    })
  });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-core-rebuild-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { maxUnread: 10, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: 'Core Rebuild Feed', xmlUrl: 'https://example.com/core-rebuild.xml', type: 'articles' });
    const evidence = [
      ['Traceforce AI application security monitor', 'AI应用安全监控与MCP渗透检测工具'],
      ['VulnHunter agentic code security tool', 'AI代码漏洞检测工具'],
      ['Qwen model on M1 hardware', 'Qwen模型在M1硬件上的本地推理'],
      ['Gemma model on Xeon hardware', 'Gemma模型在Xeon硬件上的本地推理'],
      ['Freya Rust GUI component library', 'Freya提供Rust GUI组件库'],
      ['Dioxus Rust GUI component framework', 'Dioxus提供Rust GUI组件框架']
    ];
    service.store.upsertEntries(feed.id, evidence.map(([title, detail], index) => ({
      id: `core-rebuild-${index + 1}`,
      title,
      type: 'articles',
      sourceTitle: 'Core Rebuild Feed',
      publishedAt: '2026-07-15T00:00:00.000Z',
      link: `https://example.com/core-rebuild/${index + 1}`,
      summary: detail,
      text: detail,
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.equal((result.brief.markdown.match(/^> \*\*核心判断：/gm) || []).length, 3);
    assert.match(result.brief.markdown, /Traceforce.*VulnHunter.*\[1\].*\[2\]/s);
    assert.equal(result.brief.promptInput.qualityPassed, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('retries unavailable claim verifiers and saves no radar after the second failure', async () => {
  const originalFetch = global.fetch;
  const verifierAttempts = [];
  global.fetch = async (_url, request) => {
    if (emptyRadarVerificationContent(request)) {
      const body = JSON.parse(request.body);
      verifierAttempts.push(JSON.parse(body.messages[1].content).verifierAttempt);
      throw new Error('provider temporarily unavailable');
    }
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '# 信息雷达：工程信号\n\n## 核心动向\n- **工程信号**出现 [1]\n\n## 重点主题\n### 工程信号\n> **核心判断：出现可核验信号。** [1]\n- **条目**出现 [1]' } }],
        usage: { total_tokens: 2 }
      })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-invalid-verifier-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { maxUnread: 10, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: 'Verifier Feed', xmlUrl: 'https://example.com/verifier.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, [{
      id: 'verifier-entry',
      title: '工程信号',
      type: 'articles',
      sourceTitle: 'Verifier Feed',
      publishedAt: '2026-07-15T00:00:00.000Z',
      link: 'https://example.com/verifier',
      summary: '工程信号出现',
      text: '工程信号出现',
      body: []
    }]);
    await assert.rejects(
      () => service.generateUnreadBrief({ view: 'articles' }),
      (error) => error.code === 'RADAR_QUALITY_FAILED' && /事实核验器返回无效/.test(error.qualityIssues.join(' '))
    );
    assert.ok(verifierAttempts.length >= 4);
    assert.equal(verifierAttempts.filter((attempt) => attempt === 1).length, verifierAttempts.filter((attempt) => attempt === 2).length);
    assert.equal(service.data.briefs.length, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test('rejects factual lines whose only citation is outside the current references', async () => {
  const originalFetch = global.fetch;
  const report = '# 信息雷达：工程信号\n\n## 核心动向\n- **工程信号**出现 [1]\n\n## 重点主题\n### 工程信号\n> **核心判断：出现可核验信号。** [1]\n- **条目**出现 [1]\n\n## 值得细看\n### 继续阅读\n- **另一条目**出现 [2]\n\n## 快速扫过\n- **无效引用事实**已经发生 [999]';
  global.fetch = async (_url, request) => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: emptyRadarVerificationContent(request) || report } }],
      usage: { total_tokens: 2 }
    })
  });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-invalid-citation-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { maxUnread: 10, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: 'Citation Feed', xmlUrl: 'https://example.com/citation.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, [1, 2].map((index) => ({
      id: `citation-entry-${index}`,
      title: `工程信号 ${index}`,
      type: 'articles',
      sourceTitle: 'Citation Feed',
      publishedAt: '2026-07-15T00:00:00.000Z',
      link: `https://example.com/citation/${index}`,
      summary: `工程信号 ${index}`,
      text: `工程信号 ${index}`,
      body: []
    })));
    await assert.rejects(
      () => service.generateUnreadBrief({ view: 'articles' }),
      (error) => error.code === 'RADAR_QUALITY_FAILED' && error.qualityIssues.some((issue) => /非法引用编号/.test(issue))
    );
    assert.equal(service.data.briefs.length, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

for (const scenario of [
  { view: 'x', type: 'x', section: '高讨论度', label: 'community' },
  { view: 'all', type: 'articles', section: '文章趋势', label: 'combined' },
  {
    view: 'x',
    type: 'x',
    section: 'High-Signal Discussions',
    label: 'english-community',
    outputLanguage: 'English',
    report: '# AI Radar: Engineering Signals\n\n## High-Signal Discussions\n- **Unsupported factual claim** already happened [999]\n\n## Practical Threads\n- **Engineering signal** appeared [1]'
  },
  {
    view: 'x',
    type: 'x',
    section: 'Emerging Discussions',
    label: 'unknown-section',
    outputLanguage: 'English',
    report: '# AI Radar: Engineering Signals\n\n## Emerging Discussions\n- **Unsupported factual claim** already happened [999]\n\n## Practical Threads\n- **Engineering signal** appeared [1]'
  },
  {
    view: 'x',
    type: 'x',
    section: 'High-Signal Discussions',
    label: 'uncited-lead-paragraph',
    outputLanguage: 'English',
    report: '# AI Radar: Engineering Signals\n\nUnsupported factual lead already happened [999]\n\n## Practical Threads\n- **Engineering signal** appeared [1]'
  },
  {
    view: 'x',
    type: 'x',
    section: 'High-Signal Discussions',
    label: 'invalid-h1-citation',
    outputLanguage: 'English',
    report: '# AI Radar: Engineering Signals [999]\n\n## Practical Threads\n- **Engineering signal** appeared [1]'
  },
  {
    view: 'x',
    type: 'x',
    section: 'High-Signal Discussions',
    label: 'invalid-h2-citation',
    outputLanguage: 'English',
    report: '# AI Radar: Engineering Signals\n\n## OpenAI already released GPT-6 [999]\n- **Engineering signal** appeared [1]'
  },
  {
    view: 'x',
    type: 'x',
    section: 'High-Signal Discussions',
    label: 'invalid-h3-citation',
    outputLanguage: 'English',
    report: '# AI Radar: Engineering Signals\n\n## Practical Threads\n### OpenAI already released GPT-6 [999]\n- **Engineering signal** appeared [1]'
  }
]) {
  test(`rejects invalid citations in ${scenario.label} radar sections`, async () => {
    const originalFetch = global.fetch;
    const report = scenario.report || `# 信息雷达：工程信号\n\n## ${scenario.section}\n- **无效引用事实**已经发生 [999]\n\n## 值得打开\n- **工程信号**出现 [1]`;
    global.fetch = async (_url, request) => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: emptyRadarVerificationContent(request) || report } }],
        usage: { total_tokens: 2 }
      })
    });
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-radar-${scenario.label}-invalid-citation-`));
      const service = new TidingsService(dir);
      service.init();
      service.store.updateSettings({
        ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test', outputLanguage: scenario.outputLanguage || '简体中文' },
        brief: { maxUnread: 10, forumCommentEnhancement: false }
      });
      authorizeAi(service, 'brief');
      const feed = service.store.upsertFeed({
        category: '技术',
        title: `${scenario.label} Feed`,
        xmlUrl: `https://example.com/${scenario.label}.xml`,
        type: scenario.type
      });
      service.store.upsertEntries(feed.id, [{
        id: `${scenario.label}-entry`,
        title: '工程信号',
        type: scenario.type,
        sourceTitle: `${scenario.label} Feed`,
        publishedAt: '2026-07-15T00:00:00.000Z',
        link: `https://example.com/${scenario.label}/1`,
        summary: '工程信号出现',
        text: '工程信号出现',
        body: []
      }]);
      await assert.rejects(
        () => service.generateUnreadBrief({ view: scenario.view }),
        (error) => error.code === 'RADAR_QUALITY_FAILED' && error.qualityIssues.some((issue) => /非法引用编号/.test(issue))
      );
      assert.equal(service.data.briefs.length, 0);
    } finally {
      global.fetch = originalFetch;
    }
  });
}

test('applies large-corpus section contracts to every supported radar view', () => {
  const baseInput = {
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references: Array.from({ length: 180 }, (_, index) => ({
      ref: index + 1,
      title: `工程信号 ${index + 1}`,
      excerpt: `工程信号 ${index + 1}`,
      evidenceLevel: 'excerpt'
    }))
  };
  const report = '# 信息雷达：工程信号\n\n## 核心动向\n1. **工程信号**出现 [1]';
  const communityGate = radarQualityGate({ ...baseInput, view: 'x' }, report);
  const combinedGate = radarQualityGate({ ...baseInput, view: 'all' }, report);
  const articleGate = radarQualityGate({ ...baseInput, view: 'articles' }, report);

  assert.equal(communityGate.worthReadingCountIssue, true);
  assert.equal(combinedGate.worthReadingCountIssue, true);
  assert.equal(articleGate.worthReadingGroupIssue, false);
  assert.equal(articleGate.worthReadingCountIssue, true);
  assert.equal(articleGate.minChars, 0);
  assert.equal(articleGate.citationTarget, 0);
  assert.equal(articleGate.maxChars, 2600);
});

test('enforces the 200-item max-density contract without requiring Quick Scan', () => {
  const evidenceTitles = [
    '安全漏洞沙箱隔离边界', '安全漏洞网络出站策略',
    '本地数据库索引', '数据库检索范围',
    '依赖供应链漏洞', '软件签名安全检查',
    '权限授权说明', '缓存失效条件', '数据迁移边界', '安全审计入口', '失败回滚路径'
  ];
  const input = {
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references: Array.from({ length: 200 }, (_, index) => ({
      ref: index + 1,
      title: evidenceTitles[index] || `证据条目 ${index + 1}`,
      excerpt: `${evidenceTitles[index] || '原文'}记录了对应对象及其明确边界。`,
      evidenceLevel: 'excerpt'
    }))
  };
  const valid = `# 安全风险、数据库索引与供应链

## 核心动向
1. **运行时隔离**：沙箱配置与网络策略覆盖不同边界，部署团队按公开差异安排验证顺序 [1] [2]
2. **本地索引**：索引配置与检索设置覆盖不同范围，知识库用户按公开差异安排核验顺序 [3] [4]
3. **供应链检查**：依赖清单与签名检查覆盖不同环节，发布团队按公开差异安排检查顺序 [5] [6]

## 重点主题
### 沙箱边界进入部署检查
> **核心判断：沙箱配置与网络策略覆盖不同隔离边界，适合分开验证。** [1] [2]
- **沙箱配置**记录进程边界 [1]
- **网络策略**记录出站边界 [2]

### 本地索引强调数据范围
> **核心判断：索引配置与检索设置覆盖不同检索范围，适合分开核验。** [3] [4]
- **索引配置**记录数据目录 [3]
- **检索设置**记录查询范围 [4]

### 依赖风险进入发布检查
> **核心判断：依赖清单与签名检查覆盖不同发布环节，适合分开检查。** [5] [6]
- **依赖清单**记录组件来源 [5]
- **签名检查**记录发布边界 [6]

## 值得细看
- **权限说明**记录授权范围，应优先读以核实默认权限 [7]
- **缓存说明**记录失效条件，需要核实缓存边界 [8]
- **迁移说明**记录兼容边界，用于评估当前迁移决策 [9]
- **审计说明**记录检查入口，审计人员应优先复核审计范围与权限配置 [10]
- **回滚说明**记录恢复路径，需要核实失败恢复条件 [11]`;

  assert.equal(radarQualityGate(input, valid), null);

  const cases = [
    ['正文超过上限', valid.replace('记录进程边界', `记录进程边界${'补充事实'.repeat(700)}`)],
    ['标题过长', valid.replace(/^# .+$/m, `# ${'超长主题'.repeat(12)}信息雷达`)],
    ['标题拖沓', valid.replace(/^# .+$/m, '# Agent 安全与硬件适配动态信息雷达')],
    ['标题拖沓', valid.replace(/^# .+$/m, '# Agent 安全与硬件适配动态')],
    ['引用格式错误', valid.replace('[1]', '[[1]]')],
    ['Markdown 强调未闭合', valid.replace('**沙箱配置**', '**沙箱配置')],
    ['Markdown 代码围栏未闭合', `${valid}\n\n\`\`\`json`],
    ['Markdown 括号未闭合', valid.replace('授权范围', '授权范围（待核实')],
    ['报告末尾疑似截断', `${valid}，`],
    ['语义重复条目', valid.replace('- **网络策略**记录出站边界 [2]', '- **沙箱配置**记录进程边界 [2]')],
    ['核心动向与主题事实近重复', valid.replace('1. **运行时隔离**：沙箱配置与网络策略覆盖不同边界，部署团队按公开差异安排验证顺序 [1] [2]', '1. **沙箱配置**已记录进程边界 [1]')],
    ['主题仅按品牌或宽泛标签聚合', valid.replace('### 沙箱边界进入部署检查', '### Apple生态工具与兼容方案')],
    ['主题仅按品牌或宽泛标签聚合', valid.replace('### 沙箱边界进入部署检查', '### Apple生态工具与开源模型实践')],
    ['主题仅按品牌或宽泛标签聚合', valid.replace('### 沙箱边界进入部署检查', '### 开发者工具与低硬件AI实践')],
    ['值得细看缺少阅读优先级', valid.replace('**权限说明**记录授权范围，应优先读以核实默认权限', '**焊锡模板转换器**已发布，DIY 用户可使用')],
    ['快速扫过数量过多', `${valid}\n\n## 快速扫过\n${Array.from({ length: 6 }, (_, index) => `- **补充条目${index + 1}**记录独立事实 [${20 + index}]`).join('\n')}`]
  ];
  cases.forEach(([reason, markdown], index) => {
    assert.ok(radarQualityGate(input, markdown)?.failedReasons.some((item) => item.includes(reason)), `${index}: ${reason}`);
  });
  assert.equal(radarQualityGate(input, valid.replace('，应优先读以核实默认权限', '，安全团队应核实授权范围与权限配置')), null);
});

test('fails closed on misleading Radar headings, vague value claims and unrelated themes', () => {
  const references = [
    { ref: 1, title: 'FortiSandbox command injection vulnerability', excerpt: 'A security vulnerability allows command injection.' },
    { ref: 2, title: 'Open source dependency security scanner', excerpt: 'The scanner finds vulnerable packages.' },
    { ref: 3, title: 'Small language model inference on a phone', excerpt: 'A quantized model runs locally on mobile hardware.' },
    { ref: 4, title: 'Local model runtime adds GPU inference', excerpt: 'The runtime supports local model inference.' },
    { ref: 5, title: 'Postgres database snapshot workflow', excerpt: 'A database snapshot can isolate test data.' },
    { ref: 6, title: 'SQLite migration report', excerpt: 'The database migration reduced operational complexity.' },
    { ref: 7, title: 'Runtime access boundary review', excerpt: 'The review records a concrete access boundary.' },
    { ref: 8, title: 'Release artifact verification guide', excerpt: 'The guide records package verification steps.' },
    { ref: 9, title: 'Privacy isolation audit', excerpt: 'The audit records privacy isolation controls.' },
    { ref: 10, title: 'Browser sandbox design', excerpt: 'The design records a browser sandbox boundary.' },
    { ref: 11, title: 'Network proxy failure analysis', excerpt: 'The analysis records a proxy failure mode.' },
    { ref: 12, title: 'AI industry update', excerpt: 'A short collection of general AI news.' },
    ...Array.from({ length: 188 }, (_, index) => ({
      ref: index + 13,
      title: `备用证据 ${index + 13}`,
      excerpt: '原文记录了可核实的事实。'
    }))
  ];
  const input = {
    view: 'articles',
    outputLanguage: '简体中文',
    settings: { style: 'deep' },
    references
  };
  const valid = `# 安全风险、模型部署与数据库

## 核心动向
1. **命令注入风险**：FortiSandbox与依赖扫描器提供不同证据，安全团队按公开差异安排排查顺序 [1] [2]
2. **本地模型推理**：量化模型与本地运行时覆盖不同环节，模型用户按公开差异安排验证顺序 [3] [4]
3. **数据库快照**：Postgres快照与SQLite迁移报告覆盖不同阶段，数据库用户按公开差异安排验证顺序 [5] [6]

## 重点主题
### 依赖风险与安全检测
> **核心判断：FortiSandbox与依赖扫描器覆盖不同风险面，适合分开排查。** [1] [2]
- **FortiSandbox**报告命令注入漏洞 [1]
- **依赖扫描器**可识别存在漏洞的软件包 [2]

### 移动设备的本地模型
> **核心判断：量化模型与本地运行时对应不同部署环节，适合分开验证。** [3] [4]
- **量化模型**可在手机本地运行 [3]
- **本地运行时**增加GPU推理支持 [4]

### 测试数据的快照与迁移
> **核心判断：Postgres快照与SQLite迁移报告对应不同数据阶段，适合分开验证。** [5] [6]
- **Postgres快照**可隔离测试数据 [5]
- **SQLite迁移报告**记录了运维复杂度变化 [6]

## 值得细看
- **访问边界评审**记录具体范围，安全团队应优先核实访问范围与权限配置 [7]
- **发布产物验证指南**给出检查步骤，发布团队应复核签名范围与版本兼容 [8]
- **隐私隔离审计**记录控制项，隐私团队应审计隔离范围与权限配置 [9]
- **浏览器沙箱设计**记录隔离边界，安全团队需核实隔离范围与沙箱配置 [10]
- **网络代理失败分析**记录故障模式，运维团队应排查网络暴露面与代理配置 [11]`;

  assert.equal(radarQualityGate(input, valid), null);

  const shortInput = { ...input, references: references.slice(0, 20) };
  const worthLines = valid.match(/## 值得细看\n([\s\S]*)$/)?.[1]?.split('\n').filter(Boolean) || [];
  const withWorthCount = (count) => valid.replace(
    /## 值得细看\n[\s\S]*$/,
    `## 值得细看\n${[
      ...worthLines,
      '- **安全事件响应手册**给出遏制步骤，安全团队应核实凭证轮换与恢复边界 [12]',
      '- **数据库回滚清单**记录迁移边界，数据团队应核实兼容范围与恢复路径 [13]'
    ].slice(0, count).join('\n')}`
  );
  assert.equal(radarQualityGate(shortInput, withWorthCount(2))?.worthReadingCountIssue || false, false);
  assert.equal(radarQualityGate(shortInput, withWorthCount(1))?.worthReadingCountIssue || false, false);
  assert.equal(radarQualityGate(shortInput, withWorthCount(0))?.worthReadingCountIssue, true);
  assert.equal(radarQualityGate(shortInput, withWorthCount(6))?.worthReadingCountIssue || false, false);
  assert.equal(radarQualityGate(shortInput, withWorthCount(7))?.worthReadingCountIssue, true);

  const cases = [
    ['H1 未覆盖至少两条重点主题主线', valid.replace(/^# .+$/m, '# 安全风险')],
    ['标题包含未经引用核验的事实断言', valid.replace(/^# .+$/m, '# Apple已完成收购OpenAI')],
    ['标题包含未经引用核验的事实断言', valid.replace(/^# .+$/m, '# OpenAI吞并苹果与模型安全')],
    ['标题包含未经引用核验的事实断言', valid.replace('### 移动设备的本地模型', '### 模型性能提升10倍')],
    ['标题包含未经引用核验的事实断言', valid.replace('### 移动设备的本地模型', '### OpenAI统治本地模型市场')],
    ['效果推断过度确定', valid.replace('- **FortiSandbox**报告命令注入漏洞 [1]', "- **FortiSandbox** is the world's first security platform，测试顺序可后置 [1]")],
    ['正文语言与设置不一致', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：This is a very long English factual statement without Chinese localization.** [1] [2]')],
    ['值得细看缺少阅读优先级或行动价值', valid.replace(/- \*\*访问边界评审\*\*.+\[7\]/, '- **AI行业今日更新，值得关注** [7]')],
    ['值得细看缺少阅读优先级或行动价值', valid.replace(/- \*\*访问边界评审\*\*.+\[7\]/, '- **AI圈又有消息，建议留意** [7]')],
    ['值得细看缺少阅读优先级或行动价值', valid.replace(/- \*\*访问边界评审\*\*.+\[7\]/, '- **LLM圈传来一则消息，推荐浏览** [7]')],
    ['值得细看缺少阅读优先级或行动价值', valid.replace(/- \*\*访问边界评审\*\*.+\[7\]/, '- **LLM社区冒出一个帖子，建议点开** [7]')],
    ['值得细看缺少阅读优先级或行动价值', valid.replace(/- \*\*访问边界评审\*\*.+\[7\]/, '- **AI宠物头像壁纸应用发布** [7]')],
    ['值得细看缺少阅读优先级或行动价值', valid.replace(/- \*\*访问边界评审\*\*.+\[7\]/, '- **社区里有人讨论大模型版本，感兴趣可以打开帖子** [7]')],
    ['值得细看缺少阅读优先级或行动价值', valid.replace(/- \*\*访问边界评审\*\*.+\[7\]/, '- **生成式AI宠物壁纸应用开放模型版本选择** [7]')],
    ['值得细看缺少阅读优先级或行动价值', valid.replace(/- \*\*访问边界评审\*\*.+\[7\]/, '- **AI生成宠物名字小游戏** [7]')],
    ['快速扫过包含低价值或无决策意义条目', `${valid}\n\n## 快速扫过\n- **AI行业还有一些新动态，后续可继续关注** [12]`],
    ['快速扫过包含低价值或无决策意义条目', `${valid}\n\n## 快速扫过\n- **AI圈又有消息，建议留意** [12]`],
    ['快速扫过包含低价值或无决策意义条目', `${valid}\n\n## 快速扫过\n- **LLM圈传来一则消息，推荐浏览** [12]`],
    ['快速扫过包含低价值或无决策意义条目', `${valid}\n\n## 快速扫过\n- **LLM社区冒出一个帖子，建议点开** [12]`],
    ['快速扫过包含低价值或无决策意义条目', `${valid}\n\n## 快速扫过\n- **AI宠物头像壁纸应用发布** [12]`],
    ['快速扫过包含低价值或无决策意义条目', `${valid}\n\n## 快速扫过\n- **LLM模型版本社区讨论上线，可点开浏览** [12]`],
    ['快速扫过包含低价值或无决策意义条目', `${valid}\n\n## 快速扫过\n- **AI生成宠物名字小游戏** [12]`],
    ['核心动向包含低价值条目', valid.replace('1. **命令注入风险**：FortiSandbox与依赖扫描器提供不同证据，安全团队按公开差异安排排查顺序 [1] [2]', '1. **AI生成宠物名字小游戏** [1]')],
    ['核心判断缺少有边界的用户决策含义', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：相关用户可关注后续动态。** [1] [2]')],
    ['核心判断缺少有边界的用户决策含义', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：相关开发者应优先核实一下。** [1] [2]')],
    ['核心判断缺少有边界的用户决策含义', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：相关开发者可查看一下。** [1] [2]')],
    ['核心判断缺少有边界的用户决策含义', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：开发者应验证相关内容。** [1] [2]')],
    ['核心判断缺少有边界的用户决策含义', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：开发者应核实原文。** [1] [2]')],
    ['核心判断缺少有边界的用户决策含义', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：用户应关注风险。** [1] [2]')],
    ['核心判断缺少有边界的用户决策含义', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：维护团队可据此安排修复顺序。** [1] [2]')],
    ['核心判断缺少有边界的用户决策含义', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：用户应核实AI宠物头像壁纸应用发布范围。** [1] [2]')],
    ['核心判断缺少有边界的用户决策含义', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：用户应核实LLM模型版本社区讨论范围，可点开浏览。** [1] [2]')],
    ['核心判断缺少有边界的用户决策含义', valid.replace(/> \*\*核心判断：[^\n]+\*\* \[1\] \[2\]/, '> **核心判断：用户应核实AI宠物头像壁纸工具的模型版本切换范围。** [1] [2]')]
  ];
  cases.forEach(([reason, markdown], index) => {
    assert.ok(radarQualityGate(input, markdown)?.failedReasons.some((item) => item.includes(reason)), `${index}: ${reason}`);
  });
  assert.equal(radarQualityGate(input, valid.replace(
    '- **FortiSandbox**报告命令注入漏洞 [1]',
    '- **FortiSandbox**项目方称其为世界首个安全平台 [1]'
  )), null);
  assert.equal(radarQualityGate(input, valid.replace(
    '> **核心判断：FortiSandbox与依赖扫描器提供不同证据，安全团队按公开差异安排排查顺序。** [1] [2]',
    '> **核心判断：FortiSandbox与依赖扫描器提供不同证据，维护团队结合影响范围安排修复顺序。** [1] [2]'
  )), null);
  assert.equal(radarQualityGate(input, valid.replace(
    '> **核心判断：量化模型与本地运行时覆盖不同环节，模型用户按公开差异安排验证顺序。** [3] [4]',
    '> **核心判断：量化模型与本地运行时覆盖不同环节，模型团队可据此分别验证开放模型规模与多模态/微调能力。** [3] [4]'
  )), null);

  const unrelated = `## 重点主题
### 日常工具与旅行整理
> **核心判断：用户应分别核实两类工具的适用范围。** [201] [202]
- **番茄钟小工具**记录时间管理 [201]
- **旅行照片整理器**记录相册分类 [202]`;
  assert.deepEqual(radarIncoherentThemeHeadings(unrelated, [
    { ref: 201, title: '番茄钟小工具', excerpt: '用于时间管理的 Pomodoro 应用' },
    { ref: 202, title: '旅行照片整理器', excerpt: '用于归类旅行照片的图像工具' }
  ]), ['日常工具与旅行整理']);

  const unrelatedGuides = unrelated
    .replace('番茄钟小工具', '番茄钟使用指南')
    .replace('旅行照片整理器', '旅行摄影整理指南');
  assert.deepEqual(radarIncoherentThemeHeadings(unrelatedGuides, [
    { ref: 201, title: '番茄钟使用指南', excerpt: '用于时间管理的 Pomodoro 应用指南' },
    { ref: 202, title: '旅行摄影整理指南', excerpt: '用于归类旅行照片的摄影指南' }
  ]), ['日常工具与旅行整理']);

  const compatible = `## 重点主题
### AI Agent运行与安全边界
> **核心判断：Agent用户应先核实运行时与安全风险。** [203] [204]
- **Agent运行时**记录执行边界 [203]
- **Agent漏洞**记录安全风险 [204]`;
  assert.deepEqual(radarIncoherentThemeHeadings(compatible, [
    { ref: 203, title: 'AI Agent runtime boundary', excerpt: 'An agent runtime controls tool execution.' },
    { ref: 204, title: 'AI Agent security vulnerability', excerpt: 'A security vulnerability affects the agent.' }
  ]), []);

  assert.deepEqual(radarIncoherentThemeHeadings(compatible, [
    { ref: 203, title: 'AI Agent runtime boundary', excerpt: 'An agent runtime controls tool execution.' },
    { ref: 204, title: 'FortiSandbox command injection vulnerability', excerpt: 'A security vulnerability affects FortiSandbox.' }
  ]), ['AI Agent运行与安全边界']);

  const agentModel = `## 重点主题
### Agent模型路由与运行时
> **核心判断：Agent开发者应核实模型路由和工具执行边界。** [205] [206]
- **Agent模型路由**记录模型选择逻辑 [205]
- **Agent运行时**记录工具执行边界 [206]`;
  assert.deepEqual(radarIncoherentThemeHeadings(agentModel, [
    { ref: 205, title: 'AI Agent model routing', excerpt: 'The agent selects a model for each task.' },
    { ref: 206, title: 'AI Agent runtime tool execution', excerpt: 'The agent runtime controls tool execution.' }
  ]), []);

  const unrelatedEngineering = `## 重点主题
### 工程发布观察
> **核心判断：团队应分别核实限流和签名边界。** [207] [208]
- **API限流策略**记录服务保护配置 [207]
- **构建产物校验**记录安装包签名 [208]`;
  assert.deepEqual(radarIncoherentThemeHeadings(unrelatedEngineering, [
    { ref: 207, title: 'API限流策略', excerpt: '服务端记录请求限流配置' },
    { ref: 208, title: '构建产物校验', excerpt: '安装包签名用于发布校验' }
  ]), []);

  assert.deepEqual(radarIncoherentThemeHeadings(unrelatedEngineering, [
    { ref: 207, title: 'Bazel工作区模块', excerpt: 'Bazel新增工作区模块配置' },
    { ref: 208, title: 'Home Assistant语音命令', excerpt: 'Home Assistant新增语音命令' }
  ]), []);

  assert.deepEqual(radarIncoherentThemeHeadings(unrelatedEngineering, [
    { ref: 207, title: '企业系统接口限流', excerpt: '企业系统记录请求限流配置' },
    { ref: 208, title: '企业系统桌面安装包签名', excerpt: '企业系统桌面客户端记录安装包签名' }
  ]), []);

  assert.deepEqual(radarIncoherentThemeHeadings(unrelatedEngineering, [
    { ref: 207, title: '数据平台云成本预算', excerpt: '数据平台记录云资源成本预算' },
    { ref: 208, title: '数据平台导出文件签名', excerpt: '数据平台记录导出文件签名' }
  ]), []);

  const agentUiMismatch = `## 重点主题
### Agent模型路由与交互
> **核心判断：Agent开发者应核实模型路由和聊天界面。** [209] [210]
- **Agent模型路由**记录任务选模逻辑 [209]
- **Agent聊天界面**记录对话布局 [210]`;
  assert.deepEqual(radarIncoherentThemeHeadings(agentUiMismatch, [
    { ref: 209, title: 'AI Agent model routing', excerpt: 'The agent selects a model for each task.' },
    { ref: 210, title: 'AI Agent chat interface', excerpt: 'The chat interface adds a sidebar layout.' }
  ]), ['Agent模型路由与交互']);

  const chainedUnknownTheme = `## 重点主题
### 运行时与发布工程
> **核心判断：团队应分别核实性能和签名边界。** [217] [218] [219]
- **Serverless运行时延迟** [217]
- **Acme桌面签名基准** [218]
- **Acme证书轮换** [219]`;
  assert.deepEqual(radarIncoherentThemeHeadings(chainedUnknownTheme, [
    { ref: 217, title: 'Serverless runtime latency', excerpt: 'Runtime performance latency benchmark.' },
    { ref: 218, title: 'Acme desktop signing benchmark', excerpt: 'Signing performance benchmark.' },
    { ref: 219, title: 'Acme certificate rotation', excerpt: 'Certificate signing rotation.' }
  ]), []);

  const gitOpsTheme = `## 重点主题
### GitOps部署协调变化
> **核心判断：平台团队应核实部署协调策略。** [220] [221]
- **Argo CD sync waves**调整部署顺序 [220]
- **Flux reconciliation loop**调整对账节奏 [221]`;
  assert.deepEqual(radarIncoherentThemeHeadings(gitOpsTheme, [
    { ref: 220, title: 'Argo CD sync waves', excerpt: 'GitOps deployment sync waves change rollout ordering.' },
    { ref: 221, title: 'Flux reconciliation loop', excerpt: 'GitOps deployment reconciliation changes rollout timing.' }
  ]), []);

  assert.deepEqual(radarIncoherentThemeHeadings(agentUiMismatch, [
    { ref: 209, title: 'AI Agent model routing', excerpt: 'The agent selects a model for each task.' },
    { ref: 210, title: 'AI Agent conversation panel runtime', excerpt: 'The runtime controls navigation in the conversation panel.' }
  ]), ['Agent模型路由与交互']);

  const observabilityTheme = `## 重点主题
### OpenTelemetry采样与日志关联
> **核心判断：可观测团队应核实采样默认值和日志关联配置。** [213] [214]
- **Trace采样默认值**发生变化 [213]
- **日志关联配置**增加追踪字段 [214]`;
  assert.deepEqual(radarIncoherentThemeHeadings(observabilityTheme, [
    { ref: 213, title: 'OpenTelemetry Trace sampling default', excerpt: 'The default trace sampling policy changed.' },
    { ref: 214, title: 'OpenTelemetry log correlation', excerpt: 'Log correlation adds trace fields.' }
  ]), []);

  const agentToolsTheme = `## 重点主题
### Agent工具选择与调用审批
> **核心判断：Agent团队应核实工具选择策略与调用allowlist。** [215] [216]
- **工具选择策略**限制可调用工具 [215]
- **调用审批allowlist**增加审批边界 [216]`;
  assert.deepEqual(radarIncoherentThemeHeadings(agentToolsTheme, [
    { ref: 215, title: 'AI Agent tool selection policy', excerpt: 'Tool selection restricts callable tools.' },
    { ref: 216, title: 'AI Agent tool call approval allowlist', excerpt: 'The allowlist requires approval for tool calls.' }
  ]), []);

  const agentUiGovernanceMismatch = agentToolsTheme.replace('调用审批allowlist增加审批边界', '调用审批按钮只调整间距与图标');
  assert.deepEqual(radarIncoherentThemeHeadings(agentUiGovernanceMismatch, [
    { ref: 215, title: 'AI Agent tool selection allowlist', excerpt: 'Tool selection restricts callable tools.' },
    { ref: 216, title: 'AI Agent message composer tool-call approval button', excerpt: 'Button spacing and icon changed.' }
  ]), ['Agent工具选择与调用审批']);

  assert.deepEqual(radarIncoherentThemeHeadings(agentToolsTheme, [
    { ref: 215, title: 'AI Agent capability grants', excerpt: 'Capability tokens gate actions.' },
    { ref: 216, title: 'Agent action denial policy', excerpt: 'The policy rejects unauthorized actions.' }
  ]), []);

  assert.deepEqual(radarIncoherentThemeHeadings(agentUiGovernanceMismatch, [
    { ref: 215, title: 'AI Agent tool selection allowlist', excerpt: 'Tool selection restricts callable tools.' },
    { ref: 216, title: 'Prompt box tool-call approval chip', excerpt: 'Padding and color changed.' }
  ]), ['Agent工具选择与调用审批']);

  assert.deepEqual(radarIncoherentThemeHeadings(agentUiMismatch, [
    { ref: 209, title: 'AI Agent model routing runtime', excerpt: 'The agent selects a model for each task.' },
    { ref: 210, title: 'AI Agent chat interface runtime', excerpt: 'The runtime chat interface adds a sidebar layout.' }
  ]), ['Agent模型路由与交互']);

  assert.deepEqual(radarIncoherentThemeHeadings(agentUiMismatch, [
    { ref: 209, title: 'AI Agent model routing', excerpt: 'The agent selects a model for each task.' },
    { ref: 210, title: 'AI Agent page routing', excerpt: 'The page routing changes chat navigation.' }
  ]), ['Agent模型路由与交互']);

  const unknownThemes = `## 重点主题
### 爵士唱片收藏
- **爵士唱片入门** [211]
- **黑胶唱片保存** [212]
### 咖啡烘焙
- **浅烘咖啡豆** [213]
- **咖啡烘焙曲线** [214]
### 阳台种植
- **阳台番茄** [215]
- **花盆灌溉** [216]`;
  assert.deepEqual(radarIncoherentThemeHeadings(unknownThemes, [
    { ref: 211, title: 'Jazz record guide' }, { ref: 212, title: 'Vinyl collection guide' },
    { ref: 213, title: 'Coffee roasting guide' }, { ref: 214, title: 'Coffee bean roasting guide' },
    { ref: 215, title: 'Balcony tomato guide' }, { ref: 216, title: 'Plant pot watering guide' }
  ]), []);

  assert.equal(radarQualityGate(input, valid.replace(
    /- \*\*访问边界评审\*\*.+\[7\]/,
    '- **Postgres安全更新修复访问边界**，数据库团队应核实影响范围 [7]'
  )), null);
  assert.equal(radarQualityGate(input, `${valid}\n\n## 快速扫过\n- **模型运行时更新修复内存泄漏**，部署团队应核实版本范围 [4]\n- **网络代理故障模式已记录**，运维团队应排查网络暴露面与代理配置 [11]`), null);

  const platformReferences = references.map((reference) => ({ ...reference }));
  platformReferences[6] = { ref: 7, title: 'Node.js 30 drops old macOS support', excerpt: 'Node.js 30 stops supporting older macOS versions.' };
  assert.equal(radarQualityGate({ ...input, references: platformReferences }, valid.replace(
    /- \*\*访问边界评审\*\*.+\[7\]/,
    '- **Node.js 30停止支持旧版macOS**，开发团队应核实升级范围 [7]'
  )), null);

  const concreteChanges = [
    '- **GPT-4.1下线并提供替代版本**，模型团队应核实兼容范围 [7]',
    '- **Redis 8.2调整maxmemory-policy默认值**，数据库团队应核实配置差异 [7]',
    '- **TypeScript 6.0移除ES5输出**，前端团队应核实兼容范围 [7]',
    '- **OpenTelemetry Trace调整采样默认值**，可观测团队应核实配置差异 [7]'
  ];
  concreteChanges.forEach((line) => {
    assert.equal(radarQualityGate(input, valid.replace(/- \*\*访问边界评审\*\*.+\[7\]/, line)), null);
  });

  const grokReferences = references.map((reference) => ({ ...reference }));
  grokReferences[6] = { ref: 7, title: 'Grok 3 API retires in September (9月)', excerpt: 'Grok 3 API retires in September and integrations need a replacement endpoint.' };
  assert.equal(radarQualityGate({ ...input, references: grokReferences }, valid.replace(
    /- \*\*访问边界评审\*\*.+\[7\]/,
    '- **Grok 3 API将于9月退役**，集成团队应核实替代端点 [7]'
  )), null);

  const awsReferences = references.map((reference) => ({ ...reference }));
  awsReferences[6] = { ref: 7, title: 'AWS retires CodeCommit access in one region', excerpt: 'Platform teams must confirm the successor service.' };
  assert.equal(radarQualityGate({ ...input, references: awsReferences }, valid.replace(
    /- \*\*访问边界评审\*\*.+\[7\]/,
    '- **AWS退役某区域CodeCommit访问**，平台团队必须确认后继服务 [7]'
  )), null);

  assert.match(condenseRadarTitle(valid.replace(/^# .+$/m, '# 安全风险'), references), /^# 安全风险、模型部署/m);

  const coverageReport = `# 后端已统治工具市场
## 重点主题
### Postgres数据库迁移
- **数据库快照** [301]
- **SQL迁移** [302]
### 浏览器沙箱边界
- **浏览器隔离** [303]
- **Web安全边界** [304]
### 后端基础设施
- **Serverless服务** [305]
- **后端部署** [306]`;
  const coverageReferences = [
    { ref: 301, title: 'Postgres database snapshot' },
    { ref: 302, title: 'SQL database migration' },
    { ref: 303, title: 'Browser sandbox isolation' },
    { ref: 304, title: 'Web browser security boundary' },
    { ref: 305, title: 'Serverless infrastructure service' },
    { ref: 306, title: 'Backend infrastructure deployment' }
  ];
  assert.match(condenseRadarTitle(coverageReport, coverageReferences), /^# 数据库、浏览器、基础设施$/m);
});

test('rejects a factual cleanup that collapses a 2459-character repairable baseline to 481 characters', () => {
  assert.equal(radarCleanupPreservesBaseline({
    candidateMetrics: { chars: 481, citations: 13, structuralDeficit: 1.3782 },
    baselineMetrics: { chars: 2459, citations: 32, structuralDeficit: 0.3218 },
    candidateFactualIssues: 0,
    baselineFactualIssues: 5,
    completeKeyThemes: 0,
    minChars: 2800,
    citationTarget: 20
  }), false);
  assert.equal(radarCleanupPreservesBaseline({
    candidateMetrics: { chars: 2315, citations: 30, structuralDeficit: 0.3732 },
    baselineMetrics: { chars: 2459, citations: 32, structuralDeficit: 0.3218 },
    candidateFactualIssues: 3,
    baselineFactualIssues: 5,
    completeKeyThemes: 2,
    minChars: 2800,
    citationTarget: 20
  }), true);
  assert.equal(radarCleanupPreservesBaseline({
    candidateMetrics: { chars: 2077, citations: 36, structuralDeficit: 0.27 },
    baselineMetrics: { chars: 2121, citations: 37, structuralDeficit: 0.22 },
    candidateFactualIssues: 1,
    baselineFactualIssues: 2,
    completeKeyThemes: 3,
    minChars: 2800,
    citationTarget: 20
  }), true);
  assert.equal(radarCleanupPreservesBaseline({
    candidateMetrics: { chars: 1819, citations: 36, structuralDeficit: 0.27 },
    baselineMetrics: { chars: 2121, citations: 37, structuralDeficit: 0.22 },
    candidateFactualIssues: 0,
    baselineFactualIssues: 1,
    completeKeyThemes: 3,
    minChars: 2800,
    citationTarget: 20
  }), false);
});

test('replaces only a single-reference evidence mismatch with its safe original title', () => {
  const unsafeLine = '- **LG游戏显示器及电视安装广告软件** [91]';
  const markdown = `## 快速扫过\n${unsafeLine}\n- **其他条目** [92]`;
  const evidenceIssue = { id: '1:快速扫过:', text: unsafeLine, section: '快速扫过', code: 'EVIDENCE_MISMATCH' };
  const repaired = replaceRadarEvidenceMismatchesWithTitles(markdown, [evidenceIssue], [
    { ref: 91, title: 'LG gaming monitors are installing adware' },
    { ref: 92, title: 'Other item' }
  ]);
  assert.equal(repaired.replacements.length, 1);
  assert.match(repaired.content, /- \*\*原文条目\*\*：《LG gaming monitors are installing adware》 \[91\]/);
  assert.doesNotMatch(repaired.content, /及电视/);

  const themeMismatch = replaceRadarEvidenceMismatchesWithTitles(markdown, [{ ...evidenceIssue, code: 'THEME_MISMATCH' }], [
    { ref: 91, title: 'LG gaming monitors are installing adware' }
  ]);
  assert.equal(themeMismatch.replacements.length, 0);
  const malicious = replaceRadarEvidenceMismatchesWithTitles(markdown, [evidenceIssue], [
    { ref: 91, title: '<script>alert(1)</script>' }
  ]);
  assert.equal(malicious.replacements.length, 0);
  assert.equal(safeRadarOriginalTitle('Fake [91]'), '');
});

test('keeps a compliant 200-item radar concise without quota-driven supplements', async () => {
  const originalFetch = global.fetch;
  const detail = '来源正文记录了相关项目的公开信息、实施说明与可核验边界。'.repeat(12);
  const initialReport = [
    '# 代理审计、本地工具与供应链检查信息雷达',
    '## 核心动向',
    `1. **代理访问控制出现新实现** ${detail} [1]`,
    `2. **本地模型工具公开新工作流** ${detail} [3]`,
    `3. **供应链检查项目公开新记录** ${detail} [5]`,
    '## 重点主题',
    '### 代理访问边界进入运行时审计',
    '> **核心判断：两个项目分别公开了访问审计与操作拦截记录。** [1] [2] [25]',
    `- **访问审计项目** ${detail} [1]`,
    `- **操作拦截项目** ${detail} [2]`,
    '### 本地模型工具拆分离线工作流',
    '> **核心判断：两个工具分别公开了本地模型运行与调试说明。** [3] [4]',
    `- **本地运行工具** ${detail} [3]`,
    `- **模型调试工具** ${detail} [4]`,
    '### 供应链检查增加独立验证节点',
    '> **核心判断：两个项目分别公开了依赖检查与构建记录。** [5] [6]',
    `- **依赖检查项目** ${detail} [5]`,
    `- **构建记录项目** ${detail} [6]`,
    '### 数据同步开始显式记录冲突',
    '> **核心判断：两个项目分别公开了冲突记录与合并说明。** [7] [8]',
    `- **冲突记录项目** ${detail} [7]`,
    `- **合并说明项目** ${detail} [8]`,
    '## 值得细看',
    ...Array.from({ length: 8 }, (_, index) => `- **候选条目 ${index + 1}** ${detail} [${index + 9}]`),
    '## 快速扫过',
    `- **扫过条目一** ${detail} [17] [18]`,
    `- **扫过条目二** ${detail} [19] [20]`,
    `- **扫过条目三** ${detail} [21] [22]`,
    `- **扫过条目四** ${detail} [23]`,
    `- **扫过条目五** ${detail} [24]`
  ].join('\n');
  const worthCalls = [];
  const editorialPayloads = [];
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const payload = JSON.parse(body.messages[1].content);
    const systemPrompt = body.messages[0].content;
    let content = denseRadarFixture();
    if (payload.kind === 'tidings-ai-radar-batch-input') content = '- 批次候选 [1]';
    if (payload.kind === 'tidings-ai-radar-supplement-input') {
      if (payload.mode === 'worth') {
        worthCalls.push({ payload, systemPrompt });
        const refs = payload.references.slice(0, 8).map((ref) => ref.ref);
        content = [
          '### 优先核查',
          ...refs.slice(0, 3).map((ref) => `- **待核查条目 ${ref}** 原文记录了公开信息 [${ref}]`),
          '### 工具与实现',
          ...refs.slice(3, 6).map((ref) => `- **工具条目 ${ref}** 原文记录了实现说明 [${ref}]`),
          '### 延伸阅读',
          ...refs.slice(6).map((ref) => `- **延伸条目 ${ref}** 原文记录了可核验边界 [${ref}]`)
        ].join('\n');
      } else {
        content = '不符合补稿合同';
      }
    }
    if (payload.kind === 'tidings-ai-radar-claim-verification-input') {
      if (payload.mode === 'editorial') editorialPayloads.push(payload);
      content = payload.mode === 'editorial' ? emptyRadarEditorialVerdicts(payload) : '{"issues":[]}';
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 1 } })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-200-worth-contract-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model', outputLanguage: '简体中文' },
      brief: { style: 'deep', maxUnread: 200, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '工程', title: 'Large Feed', xmlUrl: 'https://example.com/large.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, Array.from({ length: 200 }, (_, index) => ({
      id: `large-entry-${index}`,
      title: denseRadarEvidence(index),
      type: 'articles',
      sourceTitle: 'Large Feed',
      publishedAt: new Date(Date.UTC(2026, 6, 18, 0, 0, index)).toISOString(),
      link: `https://example.com/large/${index}`,
      summary: `${denseRadarEvidence(index)}的公开信息与实施说明`,
      text: `${denseRadarEvidence(index)}的公开信息与实施说明`,
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles', limit: 200 });
    assert.equal(result.brief.promptInput.qualityPassed, true);
    assert.equal(worthCalls.length, 0);
    assert.equal(result.brief.markdown.replace(/\s+/g, '').length < 2600, true);
    assert.doesNotMatch(result.brief.markdown, /## 快速扫过/);
    assert.ok(editorialPayloads.length > 0);
    assert.equal(editorialPayloads.flatMap((payload) => payload.lines).every((line) => !line.heading), true);
    assert.equal(editorialPayloads.some((payload) => (
      payload.lines.some((line) => line.coreJudgment?.includes('[1]'))
      && payload.references.some((ref) => Number(ref.ref) === 1)
    )), true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('moves only the verifier-targeted duplicate claim to Worth Reading', async () => {
  const originalFetch = global.fetch;
  const duplicateLine = '- **重复信号**出现 [1]';
  const report = `# 信息雷达：工程信号\n\n## 核心动向\n- **工程信号**出现 [1]\n\n## 重点主题\n### 主题一\n> **核心判断：主题一判断。** [1] [2]\n${duplicateLine}\n- **主题一独有信号**出现 [2]\n\n### 主题二\n> **核心判断：主题二判断。** [1] [2]\n${duplicateLine}\n- **主题二独有信号**出现 [2]\n\n## 值得细看\n### 继续阅读\n- **另一条目**出现 [2]`;
  global.fetch = async (_url, request) => {
    let payload = null;
    try {
      const body = JSON.parse(request?.body || '{}');
      payload = JSON.parse(body.messages?.[1]?.content || 'null');
    } catch {}
    let content = report;
    if (payload?.kind === 'tidings-ai-radar-claim-verification-input') {
      if (payload.mode === 'editorial') {
        content = JSON.stringify({
          verdicts: payload.lines.map((line) => line.theme === '主题二' && line.text === duplicateLine
            ? { index: line.index, code: 'THEME_DECISION_MISMATCH', reason: '与主题二核心判断不相关' }
            : { index: line.index, code: 'KEEP', reason: '' })
        });
      } else {
        content = '{"issues":[]}';
      }
    }
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 2 } })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-targeted-duplicate-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { maxUnread: 10, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: 'Duplicate Feed', xmlUrl: 'https://example.com/duplicate.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, [1, 2].map((index) => ({
      id: `duplicate-entry-${index}`,
      title: `工程信号 ${index}`,
      type: 'articles',
      sourceTitle: 'Duplicate Feed',
      publishedAt: '2026-07-15T00:00:00.000Z',
      link: `https://example.com/duplicate/${index}`,
      summary: `工程信号 ${index}`,
      text: `工程信号 ${index}`,
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    const keyThemes = result.brief.markdown.match(/## 重点主题\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
    const worthReading = result.brief.markdown.match(/## 值得细看\n([\s\S]*?)(?=\n## |$)/)?.[1] || '';
    assert.equal(keyThemes.split(duplicateLine).length - 1, 1);
    assert.equal(worthReading.split(duplicateLine).length - 1, 0);
    assert.equal(result.brief.markdown.split(duplicateLine).length - 1, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('drops every verifier-rejected editorial class while preserving real operational changes', async () => {
  const originalFetch = global.fetch;
  const rejectedLines = new Map([
    ['- **开发者频道闲谈** 本周继续讨论版本命名，点击原帖查看留言 [1]', 'LOW_VALUE_SOCIAL'],
    ['- **宠物锁屏生成器** 新增猫咪壁纸与头像命名 [2]', 'NOVELTY_DECORATION'],
    ['- **Agent 侧栏改版** 仅调整按钮圆角、颜色和提示文案 [3]', 'UI_ONLY'],
    ['- **项目发布新版本** 值得关注，具体变化尚未说明 [1]', 'NO_CONCRETE_CHANGE']
  ]);
  const report = `# 工程迁移与运行控制信息雷达\n\n## 核心动向\n- **工程运行边界出现具体变化** [1] [2] [3]\n\n## 重点主题\n### 生产运行边界需要重新核查\n> **核心判断：平台团队应分别核实迁移、缓存恢复和工具授权边界。** [1] [2] [3]\n- **云端旧 API 退役并提供迁移端点** [1]\n- **CI 缓存键变更并新增 restore fallback** [2]\n- **Agent UI 增加审批状态，同时运行时拒绝未授权工具调用** [3]\n\n## 值得细看\n${[...rejectedLines.keys()].join('\n')}\n- **迁移检查清单** 原文列出了切换前的兼容检查 [1]`;
  let repairCalls = 0;
  global.fetch = async (_url, request) => {
    let payload = null;
    try {
      const body = JSON.parse(request?.body || '{}');
      payload = JSON.parse(body.messages?.[1]?.content || 'null');
    } catch {}
    let content = report;
    if (payload?.kind === 'tidings-ai-radar-claim-verification-input') {
      content = payload.mode === 'editorial'
        ? JSON.stringify({
          verdicts: payload.lines.map((line) => rejectedLines.has(line.text)
            ? { index: line.index, code: rejectedLines.get(line.text), reason: '不属于可执行的产品或工程变化' }
            : { index: line.index, code: 'KEEP', reason: '' })
        })
        : '{"issues":[]}';
    }
    if (payload?.kind === 'tidings-ai-radar-factual-line-repair-input') repairCalls += 1;
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 2 } })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-editorial-drop-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { maxUnread: 10, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: 'Editorial Feed', xmlUrl: 'https://example.com/editorial.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, [1, 2, 3].map((index) => ({
      id: `editorial-entry-${index}`,
      title: ['云端旧 API 退役并提供迁移端点', 'CI 缓存键变更并新增 restore fallback', 'Agent UI 增加审批状态，同时运行时拒绝未授权工具调用'][index - 1],
      type: 'articles',
      sourceTitle: 'Editorial Feed',
      publishedAt: '2026-07-18T00:00:00.000Z',
      link: `https://example.com/editorial/${index}`,
      summary: ['云端旧 API 退役并提供迁移端点与检查清单', 'CI 缓存键变更并新增 restore fallback', 'Agent UI 增加审批状态，同时运行时拒绝未授权工具调用'][index - 1],
      text: ['云端旧 API 退役并提供迁移端点与检查清单', 'CI 缓存键变更并新增 restore fallback', 'Agent UI 增加审批状态，同时运行时拒绝未授权工具调用'][index - 1],
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.doesNotMatch(result.brief.markdown, /开发者频道闲谈|宠物锁屏生成器|Agent 侧栏改版|项目发布新版本/);
    assert.match(result.brief.markdown, /云端旧 API 退役并提供迁移端点/);
    assert.match(result.brief.markdown, /CI 缓存键变更并新增 restore fallback/);
    assert.match(result.brief.markdown, /运行时拒绝未授权工具调用/);
    assert.equal(repairCalls, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test('keeps unresolved evidence issues after moving a theme mismatch from the same verification pass', async () => {
  const originalFetch = global.fetch;
  const unsupportedLine = '- **Stripe与Advent已经联合收购PayPal** [1]';
  const repairedLine = '- **Stripe与Advent提出联合收购PayPal要约** [1]';
  const misplacedLine = '- **部署控制工具发布** [2]';
  const report = `# 收购要约与工程控制信息雷达\n\n## 核心动向\n- **收购要约与工程控制出现新信号** [1] [2]\n\n## 重点主题\n### 支付交易进展\n> **核心判断：支付交易仍处于要约与评估阶段。** [1] [3]\n${unsupportedLine}\n- **交易评估仍在推进** [3]\n\n### 访问策略演进\n> **核心判断：访问策略工具出现工程更新。** [2] [3]\n${misplacedLine}\n- **访问策略增加审计能力** [3]\n\n## 值得细看\n- **补充交易背景** [3]`;
  let firstVerificationPass = true;
  let factualRepairCalls = 0;
  global.fetch = async (_url, request) => {
    let payload = null;
    try {
      const body = JSON.parse(request?.body || '{}');
      payload = JSON.parse(body.messages?.[1]?.content || 'null');
    } catch {}
    let content = report;
    if (payload?.kind === 'tidings-ai-radar-claim-verification-input') {
      if (payload.mode === 'editorial') {
        content = JSON.stringify({
          verdicts: payload.lines.map((line) => firstVerificationPass && line.text === misplacedLine
            ? { index: line.index, code: 'THEME_DECISION_MISMATCH', reason: '部署控制工具与访问策略主题不相关' }
            : { index: line.index, code: 'KEEP', reason: '' })
        });
        firstVerificationPass = false;
      } else {
      const issues = [];
      if (firstVerificationPass) {
        if (payload.mode === 'entailment') {
          const index = payload.lines.findIndex((line) => line.text === unsupportedLine);
          if (index >= 0) issues.push({ index, code: 'EVIDENCE_MISMATCH', reason: '来源仅支持提出收购要约，不能写成已经完成收购' });
        }
      }
      content = JSON.stringify({ issues });
      }
    } else if (payload?.kind === 'tidings-ai-radar-factual-line-repair-input') {
      const index = payload.lines.findIndex((line) => line.text === unsupportedLine);
      if (index >= 0) factualRepairCalls += 1;
      content = JSON.stringify({ lines: index >= 0 ? [{ index, text: repairedLine }] : [] });
    }
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 2 } })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-unresolved-ledger-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { maxUnread: 10, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: 'Ledger Feed', xmlUrl: 'https://example.com/ledger.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, [1, 2, 3].map((index) => ({
      id: `ledger-entry-${index}`,
      title: index === 1
        ? 'Stripe and Advent made a joint offer to acquire PayPal'
        : (index === 3 ? 'PayPal transaction evaluation remains in progress' : `工程信号 ${index}`),
      type: 'articles',
      sourceTitle: 'Ledger Feed',
      publishedAt: '2026-07-15T00:00:00.000Z',
      link: `https://example.com/ledger/${index}`,
      summary: index === 1 ? '双方提出联合收购要约' : (index === 3 ? '交易评估仍在推进' : `工程信号 ${index}`),
      text: index === 1 ? '双方提出联合收购要约' : (index === 3 ? '交易评估仍在推进' : `工程信号 ${index}`),
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.equal(factualRepairCalls, 1);
    assert.doesNotMatch(result.brief.markdown, /已经联合收购PayPal/);
    assert.match(result.brief.markdown, /提出联合收购PayPal要约/);
    assert.equal(result.brief.promptInput.qualityAttempts.some((attempt) => attempt.phase === 'claim-repair-1' && attempt.accepted), true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('repairs evidence in the same pass while consecutive theme mismatches are moved', async () => {
  const originalFetch = global.fetch;
  const unsupportedLine = '- **Stripe与Advent已经联合收购PayPal** [1]';
  const repairedLine = '- **Stripe与Advent提出联合收购PayPal要约** [1]';
  const supportedLine = '- **PayPal要约仍待评估** [2]';
  const misplacedLines = Array.from({ length: 3 }, (_, index) => `- **错位工具 ${index + 1}** 公开了工程记录 [${index + 3}]`);
  const quickLine = '- **快速条目** 公开了补充记录 [6]';
  const report = [
    '# 交易要约与访问控制信息雷达',
    '## 核心动向',
    '1. **交易仍处于要约阶段** [1]',
    '## 重点主题',
    '### 交易状态需要区分要约与完成',
    '> **核心判断：交易条目仍处于要约与评估阶段。** [1] [2]',
    unsupportedLine,
    supportedLine,
    ...misplacedLines,
    '## 值得细看',
    '- **交易背景** 原文记录了评估过程 [1]',
    '## 快速扫过',
    quickLine
  ].join('\n');
  let factualRepairCalls = 0;
  const themePayloads = [];
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const payload = JSON.parse(body.messages[1].content);
    let content = report;
    if (payload.kind === 'tidings-ai-radar-claim-verification-input') {
      if (payload.mode === 'editorial') {
        themePayloads.push(payload);
        content = JSON.stringify({
          verdicts: payload.lines.map((line) => misplacedLines.slice(0, 4).includes(line.text)
            ? { index: line.index, code: 'THEME_DECISION_MISMATCH', reason: '该工具与交易核心判断不相关' }
            : { index: line.index, code: 'KEEP', reason: '' })
        });
      } else {
        const issues = [];
        if (payload.mode === 'entailment') {
          const index = payload.lines.findIndex((line) => line.text === unsupportedLine);
          if (index >= 0) issues.push({ index, code: 'EVIDENCE_MISMATCH', reason: '来源仅支持提出收购要约' });
        }
        content = JSON.stringify({ issues });
      }
    } else if (payload.kind === 'tidings-ai-radar-factual-line-repair-input') {
      const index = payload.lines.findIndex((line) => line.text === unsupportedLine);
      if (index >= 0) factualRepairCalls += 1;
      content = JSON.stringify({ lines: index >= 0 ? [{ index, text: repairedLine }] : [] });
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 1 } })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-same-pass-repair-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model' },
      brief: { maxUnread: 10, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '工程', title: 'Repair Feed', xmlUrl: 'https://example.com/repair.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, Array.from({ length: 6 }, (_, index) => ({
      id: `repair-entry-${index}`,
      title: index === 0 ? 'Stripe and Advent made a joint offer to acquire PayPal' : `工程记录 ${index + 1}`,
      type: 'articles',
      sourceTitle: 'Repair Feed',
      publishedAt: '2026-07-18T00:00:00.000Z',
      link: `https://example.com/repair/${index}`,
      summary: index === 0 ? '双方提出联合收购要约' : `工程记录 ${index + 1}`,
      text: index === 0 ? '双方提出联合收购要约' : `工程记录 ${index + 1}`,
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.equal(factualRepairCalls, 1);
    assert.match(result.brief.markdown, /提出联合收购PayPal要约/);
    assert.doesNotMatch(result.brief.markdown, /已经联合收购PayPal/);
    assert.match(result.brief.markdown, /快速条目/);
    assert.equal(result.brief.promptInput.qualityAttempts.some((attempt) => attempt.phase === 'claim-repair-1' && attempt.accepted), true);
    assert.equal(themePayloads.flatMap((payload) => payload.lines).some((line) => line.section === '重点主题' && line.coreJudgment), true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('repairs an incomplete 20-item radar to the density contract without fixed pass counts', async () => {
  const originalFetch = global.fetch;
  const detail = '原文记录了相关事件的公开信息与可核验说明。'.repeat(3);
  const reportWithGenericTheme = [
    '# 订阅价格与开发工具信息雷达',
    '## 核心动向',
    `1. **订阅价格发生公开变化** ${detail} [1]`,
    `2. **开发工具公开新说明** ${detail} [2]`,
    `3. **相关项目增加公开记录** ${detail} [3]`,
    '## 重点主题',
    '### Apple产品动态',
    '> **核心判断：两条来源分别记录了订阅价格与开发工具信息。** [1] [2]',
    `- **订阅价格条目** ${detail} [1]`,
    `- **开发工具条目** ${detail} [2]`,
    '## 值得细看',
    ...Array.from({ length: 6 }, (_, index) => `- **延伸条目 ${index + 1}** ${detail} [${index + 3}]`),
    '## 快速扫过',
    `- **快速条目** ${detail} [9] [10]`
  ].join('\n');
  const repairedReport = denseRadarFixture({ title: '订阅价格、开发工具与工程风险信息雷达' });
  let repairCalls = 0;
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const payload = JSON.parse(body.messages[1].content);
    let content = reportWithGenericTheme;
    if (payload.kind === 'tidings-ai-radar-repair-input') {
      repairCalls += 1;
      content = repairedReport;
    }
    if (payload.kind === 'tidings-ai-radar-claim-verification-input') {
      content = payload.mode === 'editorial' ? emptyRadarEditorialVerdicts(payload) : '{"issues":[]}';
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 1 } })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-final-structural-repair-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model' },
      brief: { style: 'deep', maxUnread: 20, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '工程', title: 'Structural Feed', xmlUrl: 'https://example.com/structural.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, Array.from({ length: 20 }, (_, index) => ({
      id: `structural-entry-${index}`,
      title: denseRadarEvidence(index),
      type: 'articles',
      sourceTitle: 'Structural Feed',
      publishedAt: '2026-07-18T00:00:00.000Z',
      link: `https://example.com/structural/${index}`,
      summary: denseRadarEvidence(index),
      text: denseRadarEvidence(index),
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.equal(repairCalls >= 1, true);
    assert.match(result.brief.markdown, /订阅价格、开发工具与工程风险信息雷达/);
    assert.equal(result.brief.promptInput.qualityPassed, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('keeps Quick Scan optional instead of rebuilding it to satisfy a quota', async () => {
  const originalFetch = global.fetch;
  const detail = '原文公开记录了该条目的具体事件、实施说明与证据边界。'.repeat(5);
  const riskyQuickLine = `- **快速条目** ${detail}为读者提供参考 [11] [12]`;
  const report = [
    '# 订阅价格与开发工具信息雷达',
    '## 核心动向',
    `1. **订阅价格发生公开变化** ${detail} [19]`,
    `2. **开发工具公开实施说明** ${detail} [20]`,
    `3. **补充条目公开工程记录** ${detail} [3]`,
    '## 重点主题',
    '### Apple产品动态',
    '> **核心判断：两个条目分别记录了订阅价格与开发工具事件。** [1] [2]',
    `- **订阅价格条目** ${detail} [1]`,
    `- **开发工具条目** ${detail} [2]`,
    '## 值得细看',
    '### 优先核查',
    ...Array.from({ length: 3 }, (_, index) => `- **核查条目 ${index + 1}** ${detail} [${index + 3}]`),
    '### 工具与实现',
    ...Array.from({ length: 3 }, (_, index) => `- **工具条目 ${index + 1}** ${detail} [${index + 6}]`),
    '### 延伸阅读',
    ...Array.from({ length: 2 }, (_, index) => `- **延伸条目 ${index + 1}** ${detail} [${index + 9}]`),
    '## 快速扫过',
    riskyQuickLine,
    `- **快速条目二** ${detail} [13] [14]`,
    `- **快速条目三** ${detail} [15] [16]`,
    `- **快速条目四** ${detail} [17]`,
    `- **快速条目五** ${detail} [18]`
  ].join('\n');
  let quickSupplementCalls = 0;
  const finalQuickPayloads = [];
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const payload = JSON.parse(body.messages[1].content);
    let content = denseRadarFixture();
    if (payload.kind === 'tidings-ai-radar-line-edit-input') content = '{"lines":[]}';
    if (payload.kind === 'tidings-ai-radar-factual-line-repair-input') content = '{"lines":[]}';
    if (payload.kind === 'tidings-ai-radar-claim-verification-input') {
      content = payload.mode === 'editorial' ? emptyRadarEditorialVerdicts(payload) : '{"issues":[]}';
    }
    if (payload.kind === 'tidings-ai-radar-supplement-input' && payload.mode === 'quick') {
      quickSupplementCalls += 1;
      if (quickSupplementCalls <= 2) {
        content = '不符合快速扫过合同';
      } else {
        finalQuickPayloads.push(payload);
        const refs = payload.references.slice(0, 8).map((ref) => ref.ref);
        const expansion = quickSupplementCalls === 3 ? '' : '原文还记录了该事件的实施过程、当前状态与可核验边界。'.repeat(12);
        content = [
          `- **补充扫过一** 原文记录了公开事件，性能提升40倍。${expansion} [${refs[0]}] [${refs[1]}]`,
          `- **补充扫过二** 原文记录了实施说明。${expansion} [${refs[2]}] [${refs[3]}]`,
          `- **补充扫过三** 原文记录了工程边界。${expansion} [${refs[4]}] [${refs[5]}]`,
          `- **补充扫过四** 原文记录了项目状态。${expansion} [${refs[6]}]`,
          `- **补充扫过五** 原文记录了发布信息。${expansion} [${refs[7]}]`,
          `- **补充扫过六** 原文记录了运行边界。${expansion} [${refs[6]}]`
        ].join('\n');
      }
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 1 } })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-final-quick-repair-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model' },
      brief: { style: 'deep', maxUnread: 180, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '工程', title: 'Quick Repair Feed', xmlUrl: 'https://example.com/quick-repair.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, Array.from({ length: 180 }, (_, index) => ({
      id: `quick-repair-entry-${index}`,
      title: denseRadarEvidence(index),
      type: 'articles',
      sourceTitle: 'Quick Repair Feed',
      publishedAt: '2026-07-18T00:00:00.000Z',
      link: `https://example.com/quick-repair/${index}`,
      summary: denseRadarEvidence(index).repeat(8),
      text: denseRadarEvidence(index).repeat(20),
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.equal(quickSupplementCalls, 0);
    assert.equal(finalQuickPayloads.length, 0);
    assert.doesNotMatch(result.brief.markdown, /## 快速扫过|补充扫过|性能提升40倍/);
    assert.equal(result.brief.markdown.replace(/\s+/g, '').length < 2600, true);
    assert.equal(result.brief.promptInput.qualityAttempts.some((attempt) => /final-quick-(?:supplement|deterministic-fallback)/.test(attempt.phase)), false);
    assert.equal(result.brief.promptInput.qualityPassed, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('does not expand a complete Worth Reading section to consume unused evidence', async () => {
  const originalFetch = global.fetch;
  const detail = '原文记录了该条目的公开事件、实施过程、当前状态与可核验边界。'.repeat(2);
  const report = [
    '# 工程与安全信息雷达',
    '## 核心动向',
    ...Array.from({ length: 2 }, (_, index) => `${index + 1}. **核心信号 ${index + 1}** ${detail} [${index + 1}]`),
    '## 重点主题',
    '### 工程工具与安全事件',
    '> **核心判断：公开来源分别记录了工程工具与安全事件。** [1] [2]',
    ...Array.from({ length: 4 }, (_, index) => `- **主题条目 ${index + 1}** ${detail} [${index + 1}]`),
    '## 值得细看',
    `- **待核查条目** ${detail} [5]`,
    '## 快速扫过',
    ...Array.from({ length: 11 }, (_, index) => `- **快速条目 ${index + 1}** ${detail} [${index + 6}]${index < 2 ? ` [${index + 17}]` : ''}`)
  ].join('\n');
  let worthCalls = 0;
  const finalWorthPayloads = [];
  const worthSubjects = ['安全事件', '工程工具', '发布记录', '实施说明', '项目状态', '开源进展', '运行边界', '技术记录'];
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const payload = JSON.parse(body.messages[1].content);
    let content = denseRadarFixture();
    if (payload.kind === 'tidings-ai-radar-claim-verification-input') {
      if (payload.mode === 'editorial') {
        content = emptyRadarEditorialVerdicts(payload);
      } else {
        const index = payload.lines.findIndex((line) => line.text.includes('自动消除全部风险'));
        content = JSON.stringify({ issues: index >= 0 ? [{ index, code: 'EVIDENCE_MISMATCH', reason: '引用未支持自动消除全部风险' }] : [] });
      }
    }
    if (payload.kind === 'tidings-ai-radar-factual-line-repair-input') {
      content = JSON.stringify({
        lines: payload.lines.map((line) => ({
          index: line.index,
          text: line.text
            .replace(/性能提升40倍|参数规模为30B|准确率达到99%|自动消除全部风险/g, '公开了实施说明')
        }))
      });
    }
    if (payload.kind === 'tidings-ai-radar-supplement-input') {
      content = '不符合分区合同';
      if (payload.mode === 'worth') {
        worthCalls += 1;
        if (worthCalls >= 3) {
          finalWorthPayloads.push(payload);
          const refs = payload.references.slice(0, 8).map((ref) => ref.ref);
          const expansion = worthCalls === 3 ? '' : '原文还公开记录了该事件的实施步骤、当前状态、项目边界与可核实说明。'.repeat(8);
          const claims = ['性能提升40倍', '参数规模为30B', '准确率达到99%', '自动消除全部风险'];
          content = [
            '### 优先核查',
            ...worthSubjects.slice(0, 4).map((subject, index) => `- **${subject}** 原文记录了公开事件，${claims[index]}。${expansion} [${refs[index]}]`),
            '### 工具与实现',
            ...worthSubjects.slice(4).map((subject, index) => `- **${subject}** 原文记录了公开说明。${expansion} [${refs[index + 4]}]`)
          ].join('\n');
        }
      }
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 1 } })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-final-worth-repair-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model' },
      brief: { style: 'deep', maxUnread: 180, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '工程', title: 'Worth Repair Feed', xmlUrl: 'https://example.com/worth-repair.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, Array.from({ length: 180 }, (_, index) => ({
      id: `worth-repair-entry-${index}`,
      title: denseRadarEvidence(index),
      type: 'articles',
      sourceTitle: 'Worth Repair Feed',
      publishedAt: '2026-07-18T00:00:00.000Z',
      link: `https://example.com/worth-repair/${index}`,
      summary: `公开条目 ${index + 1} 的实施说明与当前状态`,
      text: `公开条目 ${index + 1} 的实施说明与当前状态`,
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.equal(worthCalls, 0);
    assert.equal(finalWorthPayloads.length, 0);
    assert.equal((result.brief.markdown.match(/^###\s+/gm) || []).length, 3);
    assert.match(result.brief.markdown, /## 核心动向\n1\.[\s\S]*\n2\.[\s\S]*\n3\./);
    assert.equal(result.brief.markdown.replace(/\s+/g, '').length < 2600, true);
    assert.equal(result.brief.promptInput.qualityAttempts.some((attempt) => /worth.*supplement/i.test(attempt.phase)), false);
    assert.equal(result.brief.promptInput.qualityPassed, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('does not invoke title fallback for a clean concise candidate', async () => {
  const originalFetch = global.fetch;
  const detail = '原文公开记录了该事件的实施过程、当前状态、工程边界与可核验说明。'.repeat(4);
  const coreRelatedBullet = '- **网络边界说明**适合核实请求范围 [7]。';
  const quickLines = [];
  const legacyReport = [
    '# 访问审计、本地运行与供应链信息雷达',
    '## 核心动向',
    `1. **访问审计信号** ${detail} [1]`,
    `2. **本地运行信号** ${detail} [3]`,
    `3. **供应链信号** ${detail} [5]`,
    '## 重点主题',
    '### 访问审计与操作拦截',
    '> **核心判断：两条来源记录了访问审计与操作拦截。** [1] [2] [25]',
    coreRelatedBullet,
    `- **操作拦截项目** ${detail} [2]`,
    '### 本地运行与供应链验证',
    '> **核心判断：四条来源记录了本地运行与供应链验证。** [3] [4]',
    ...Array.from({ length: 4 }, (_, index) => `- **验证项目${'一二三四'.charAt(index)}** ${detail} [${index + 3}]`),
    '## 值得细看',
    '### 优先核查',
    ...Array.from({ length: 4 }, (_, index) => `- **核查项目${'一二三四'.charAt(index)}** ${detail} [${index + 7}]`),
    '### 工具与实现',
    ...Array.from({ length: 4 }, (_, index) => `- **工具项目${'一二三四'.charAt(index)}** ${detail} [${index + 11}]`),
    '## 快速扫过',
    ...quickLines
  ].join('\n');
  const report = denseRadarFixture();
  let quickCalls = 0;
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const payload = JSON.parse(body.messages[1].content);
    let content = report;
    if (payload.kind === 'tidings-ai-radar-claim-verification-input') {
      const phaseTargets = {
        'final-persisted-candidate-recheck-1': { text: quickLines[0], reason: '引用未支持该行' },
        'final-persisted-candidate-recheck-2': { text: quickLines[1], reason: '引用未支持该行' },
        'final-persisted-candidate-recheck-3': { text: quickLines[2], reason: '引用未支持该行' },
        'final-persisted-candidate-recheck-4': { text: quickLines[3], reason: '引用未支持该行' },
        'final-persisted-candidate-recheck-5': { text: quickLines[4], reason: '引用未支持该行' }
      };
      const target = payload.mode === 'entailment' ? phaseTargets[payload.phase] : null;
      const index = target ? payload.lines.findIndex((line) => line.text === target.text) : -1;
      content = payload.mode === 'editorial'
        ? emptyRadarEditorialVerdicts(payload)
        : JSON.stringify({ issues: index >= 0 ? [{ index, code: 'EVIDENCE_MISMATCH', reason: target.reason }] : [] });
    }
    if (payload.kind === 'tidings-ai-radar-supplement-input') {
      content = '不符合补稿合同';
      if (payload.mode === 'quick') {
        quickCalls += 1;
        const refs = payload.references.slice(0, 8).map((ref) => ref.ref);
        const expansion = '原文还记录了相关事件的实施过程、当前状态与可核验边界。'.repeat(16);
        content = [
          `- **补充信号一** ${expansion} [${refs[0]}] [${refs[1]}]`,
          `- **补充信号二** ${expansion} [${refs[2]}] [${refs[3]}]`,
          `- **补充信号三** ${expansion} [${refs[4]}] [${refs[5]}]`,
          `- **补充信号四** ${expansion} [${refs[6]}]`,
          `- **补充信号五** ${expansion} [${refs[7]}]`
        ].join('\n');
      }
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 1 } })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-final-cleanup-failsafe-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/v1', apiKey: 'test', model: 'model' },
      brief: { style: 'deep', maxUnread: 180, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '工程', title: 'Cleanup Feed', xmlUrl: 'https://example.com/cleanup.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, Array.from({ length: 180 }, (_, index) => ({
      id: `cleanup-entry-${index}`,
      title: `公开条目 ${index + 1}`,
      type: 'articles',
      sourceTitle: 'Cleanup Feed',
      publishedAt: '2026-07-18T00:00:00.000Z',
      link: `https://example.com/cleanup/${index}`,
      summary: `${denseRadarEvidence(index)}的实施说明`,
      text: `${denseRadarEvidence(index)}的实施说明`,
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.equal(quickCalls, 0);
    assert.equal(result.brief.promptInput.qualityAttempts.some((attempt) => attempt.phase === 'final-factual-title-fallback'), false);
    assert.doesNotMatch(result.brief.markdown, /\*\*原文条目\*\*/);
    assert.equal(result.brief.promptInput.qualityPassed, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('demotes only the under-supported theme when core judgments have identical text', async () => {
  const originalFetch = global.fetch;
  const sharedCore = '> **核心判断：工程信号需要联合判断。** [1] [2]';
  const report = `# 信息雷达：工程信号\n\n## 核心动向\n- **工程信号**出现 [1]\n\n## 重点主题\n### 访问控制\n${sharedCore}\n- **访问策略信号**出现 [1]\n- **权限策略信号**出现 [2]\n\n### 部署控制\n${sharedCore}\n- **部署策略信号**出现 [1]\n- **运行策略信号**出现 [3]\n\n## 值得细看\n### 继续阅读\n- **补充信号**出现 [3]`;
  global.fetch = async (_url, request) => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: emptyRadarVerificationContent(request) || report } }],
      usage: { total_tokens: 2 }
    })
  });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-targeted-core-demotion-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { maxUnread: 10, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: 'Core Feed', xmlUrl: 'https://example.com/core.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, [1, 2, 3].map((index) => ({
      id: `core-entry-${index}`,
      title: `工程信号 ${index}`,
      type: 'articles',
      sourceTitle: 'Core Feed',
      publishedAt: '2026-07-15T00:00:00.000Z',
      link: `https://example.com/core/${index}`,
      summary: `工程信号 ${index}`,
      text: `工程信号 ${index}`,
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    const keyThemes = result.brief.markdown.match(/## 重点主题\n([\s\S]*?)(?=\n## 值得细看)/)?.[1] || '';
    assert.equal(result.brief.markdown.split(sharedCore).length - 1, 1);
    assert.match(keyThemes, /### 访问控制/);
    assert.doesNotMatch(keyThemes, /### 部署控制|部署策略信号|运行策略信号/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('does not persist a structurally incomplete large-corpus radar', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (_url, request) => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: emptyRadarVerificationContent(request) || '# 信息雷达\n\n## 核心动向\n- 内容不足 [1]' } }],
      usage: { total_tokens: 2 }
    })
  });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-radar-gate-fail-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { style: 'deep', maxUnread: 20, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: 'Gate Feed', xmlUrl: 'https://example.com/gate.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, Array.from({ length: 20 }, (_, index) => ({
      id: `gate-entry-${index}`,
      title: `工程信号 ${index}`,
      type: 'articles',
      sourceTitle: 'Gate Feed',
      publishedAt: '2026-07-15T00:00:00.000Z',
      link: `https://example.com/gate/${index}`,
      summary: `工程信号 ${index}`,
      text: `工程信号 ${index}`,
      body: []
    })));
    await assert.rejects(
      () => service.generateUnreadBrief({ view: 'articles' }),
      (error) => error.code === 'RADAR_QUALITY_FAILED' && error.qualityIssues.some((issue) => /核心动向数量错误|重点主题数量错误|值得细看数量错误/.test(issue))
    );
    assert.equal(service.data.briefs.length, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test('batches medium and detailed AI radar generation before final merge', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  const legacyFinalRadar = [
    '# 最终信息雷达：并行聚合与工程信号',
    '',
    '## 核心动向',
    ...Array.from({ length: 5 }, (_, index) => `- 最终汇总信号 ${index + 1} [${index * 3 + 1}] [${index * 3 + 2}] [${index * 3 + 3}]。${'内容足够长。'.repeat(44)}`),
    '',
    '## 重点主题',
    '### 工程能力进入生产验证',
    `> **核心判断：主题一形成多源共振。** [1] [2]\n- ${'主题一事实展开。'.repeat(40)} [1]\n- ${'主题一判断展开。'.repeat(40)} [2]`,
    '### 开发工具形成新工作流',
    `> **核心判断：主题二形成多源共振。** [2] [3]\n- ${'主题二事实展开。'.repeat(40)} [2]\n- ${'主题二判断展开。'.repeat(40)} [3]`,
    '### 行业风险需要持续观察',
    `> **核心判断：主题三形成多源共振。** [3] [4]\n- ${'主题三事实展开。'.repeat(40)} [3]\n- ${'主题三判断展开。'.repeat(40)} [4]`,
    '',
    '## 值得细看',
    '### 可复用技术',
    ...Array.from({ length: 4 }, (_, index) => `- **技术条目 ${index + 1}** ${'值得细看展开。'.repeat(20)} [${26 + index}]`),
    '### 产品与研究',
    ...Array.from({ length: 4 }, (_, index) => `- **研究条目 ${index + 1}** ${'值得细看展开。'.repeat(20)} [${30 + index}]`),
    '',
    '## 快速扫过',
    `- ${'快速扫过展开。'.repeat(32)} [16] [17]\n- 其他方向 [18] [19]\n- 工具更新 [20] [21]\n- 行业信号 [22] [23]\n- 补充观察 [24] [25]`,
    '',
    '## 本次覆盖',
    '覆盖完成，引用 [1]。'
  ].join('\n');
  const finalRadar = denseRadarFixture({ title: '并行聚合、工程交付与风险治理信息雷达' });
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    calls.push(body);
    const userPayload = body.messages[1].content;
    const isMerge = userPayload.includes('tidings-ai-radar-merge-input');
    const verificationContent = emptyRadarVerificationContent(request);
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: verificationContent || (isMerge ? finalRadar : '## 本批主题\n批次摘要 [1]。') } }],
        usage: { total_tokens: 7 }
      })
    };
  };
  try {
    const runScenario = async ({ style, expectedBatchCount }) => {
      calls.length = 0;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-service-radar-batch-${style}-`));
      const service = new TidingsService(dir);
      service.init();
      service.store.updateSettings({
        ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
        brief: { style, maxUnread: 200, forumCommentEnhancement: false }
      });
      authorizeAi(service, 'brief');
      const feed = service.store.upsertFeed({
        category: '技术',
        title: `Batch Feed ${style}`,
        xmlUrl: `https://example.com/batch-${style}.xml`,
        type: 'articles'
      });
      service.store.upsertEntries(feed.id, Array.from({ length: 180 }, (_, index) => ({
        id: `${style}-batch-entry-${index}`,
        title: denseRadarEvidence(index),
        type: 'articles',
        sourceTitle: `Batch Feed ${style}`,
        publishedAt: `2026-06-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
        link: `https://example.com/batch/${style}/${index}`,
        summary: `${denseRadarEvidence(index)}的摘要`,
        text: `${denseRadarEvidence(index)}的正文。`.repeat(40),
        body: []
      })));

      const result = await service.generateUnreadBrief({ view: 'articles' });
      const payloads = calls.map((call) => call.messages[1].content);
      assert.equal(payloads.filter((payload) => payload.includes('tidings-ai-radar-batch-input')).length, expectedBatchCount);
      assert.equal(payloads.filter((payload) => payload.includes('tidings-ai-radar-merge-input')).length, 1);
      assert.equal(payloads.filter((payload) => payload.includes('tidings-ai-radar-repair-input')).length, 0);
      assert.match(payloads.find((payload) => payload.includes('tidings-ai-radar-merge-input')), /batchSummaries/);
      assert.match(result.brief.markdown, /并行聚合、工程交付与风险治理信息雷达/);
      assert.doesNotMatch(result.brief.markdown, /本次覆盖/);
      assert.doesNotMatch(result.brief.markdown, /引用\s*\[1\]/);
      assert.equal(result.usage, calls.length * 7);
      assert.equal(result.brief.promptInput.batchCount, expectedBatchCount);
    };

    await runScenario({ style: 'deep', expectedBatchCount: 3 });
    await runScenario({ style: 'editorial', expectedBatchCount: 2 });
  } finally {
    global.fetch = originalFetch;
  }
});

test('merges all four 400-item radar batches without dropping late-batch candidates', async () => {
  const originalFetch = global.fetch;
  let mergePayload;
  let batchCalls = 0;
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const payload = JSON.parse(body.messages[1].content);
    const isBatch = payload.kind === 'tidings-ai-radar-batch-input';
    const isMerge = payload.kind === 'tidings-ai-radar-merge-input';
    if (isBatch) batchCalls += 1;
    if (isMerge) mergePayload = payload;
    const firstRef = payload.references?.[0]?.ref || 1;
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: isMerge ? denseRadarFixture() : `候选事实来自批次 ${payload.batch?.index} [${firstRef}]` } }],
        usage: { total_tokens: 2 }
      })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-radar-400-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { style: 'editorial', maxUnread: 400, maxDeepItems: 24, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: '400 Feed', xmlUrl: 'https://example.com/400.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, Array.from({ length: 400 }, (_, index) => ({
      id: `radar-400-${index}`,
      title: denseRadarEvidence(index),
      type: 'articles',
      sourceTitle: '400 Feed',
      publishedAt: new Date(Date.UTC(2026, 6, 20) - index * 1000).toISOString(),
      link: `https://example.com/400/${index}`,
      summary: `${denseRadarEvidence(index)}包含原文观点和关键结论。`,
      text: `${denseRadarEvidence(index)}包含原文观点、研究结论与适用边界。`.repeat(8),
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles', generationTrigger: 'manual' });

    assert.equal(batchCalls, 4);
    assert.equal(result.brief.stats.analyzed, 400);
    assert.equal(result.brief.stats.highlighted, 16);
    assert.equal(result.brief.promptInput.batchCount, 4);
    assert.equal(mergePayload.batchSummaries.length, 4);
    assert.deepEqual(mergePayload.batchSummaries.map((summary) => summary.referenceRange), [[1, 100], [101, 200], [201, 300], [301, 400]]);
    assert.match(mergePayload.batchSummaries[3].content, /\[301\]/);
    assert.equal(mergePayload.references.length, 400);
    assert.match(mergePayload.mergePlan.batchCoveragePolicy, /逐批检查候选/);
    assert.match(mergePayload.mergePlan.expansionPolicy, /原文观点、研究结论/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('processes a 1000-item AI radar with four bounded parallel batch workers', async () => {
  const originalFetch = global.fetch;
  let activeBatches = 0;
  let maxActiveBatches = 0;
  let batchCalls = 0;
  const legacyFinalRadar = [
    '# Tidings 信息雷达：并行聚合与工程信号',
    '## 核心动向',
    ...Array.from({ length: 5 }, (_, index) => `- **大规模并行信号 ${index + 1}** [${index * 3 + 1}] [${index * 3 + 2}] [${index * 3 + 3}]。${'这是一条有事实依据的核心信号。'.repeat(12)}`),
    '## 重点主题',
    ...Array.from({ length: 5 }, (_, index) => `### 生产信号 ${index + 1}\n> **核心判断：这个方向已形成多源共振。** [${index + 1}] [${index + 6}]\n- ${'这里展开事实与依据。'.repeat(40)} [${index + 1}]\n- ${'这里展开应用边界。'.repeat(40)} [${index + 6}]`),
    '## 值得细看',
    '### 可复用技术',
    ...Array.from({ length: 5 }, (_, index) => `- 值得打开的高价值条目 ${index + 1} [${16 + index * 3}] [${17 + index * 3}] [${18 + index * 3}]。${'这里给出事实和阅读判断。'.repeat(9)}`),
    '### 产品与研究',
    ...Array.from({ length: 4 }, (_, offset) => {
      const index = offset + 5;
      return `- 值得打开的高价值条目 ${index + 1} [${16 + index * 3}] [${17 + index * 3}] [${18 + index * 3}]。${'这里给出事实和阅读判断。'.repeat(9)}`;
    }),
    '## 快速扫过',
    `- ${'低价值更新已合并。'.repeat(12)} [1] [2]\n- 其他低匹配方向 [3] [4]\n- 补充方向 [5] [6]\n- 工具更新 [7] [8]\n- 行业观察 [9] [10]\n- 额外信号一 [43] [44]\n- 额外信号二 [45] [46]\n- 额外信号三 [47] [48]\n- 额外信号四 [49] [50]`
  ].join('\n\n');
  const finalRadar = denseRadarFixture({ title: '千条信号并行处理与交付验证信息雷达' });
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    const payload = body.messages[1].content;
    const verificationContent = emptyRadarVerificationContent(request);
    const isBatch = payload.includes('tidings-ai-radar-batch-input');
    if (isBatch) {
      batchCalls += 1;
      activeBatches += 1;
      maxActiveBatches = Math.max(maxActiveBatches, activeBatches);
      await new Promise((resolve) => setTimeout(resolve, 15));
      activeBatches -= 1;
    }
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: verificationContent || (payload.includes('tidings-ai-radar-merge-input') ? finalRadar : '## 本批主题\n- 批次候选 [1]。') } }],
        usage: { total_tokens: 3 }
      })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-radar-1000-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { style: 'editorial', maxUnread: 1000, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({ category: '技术', title: '1000 Feed', xmlUrl: 'https://example.com/1000.xml', type: 'articles' });
    service.store.upsertEntries(feed.id, Array.from({ length: 1000 }, (_, index) => ({
      id: `radar-1000-${index}`,
      title: denseRadarEvidence(index),
      type: 'articles',
      sourceTitle: '1000 Feed',
      publishedAt: new Date(Date.UTC(2026, 6, 15) - index * 1000).toISOString(),
      link: `https://example.com/1000/${index}`,
      summary: `${denseRadarEvidence(index)}包含具体工程信号。`,
      text: `${denseRadarEvidence(index)}的完整正文。`.repeat(20),
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    assert.equal(batchCalls, 10);
    assert.equal(maxActiveBatches, 4);
    assert.equal(result.brief.stats.analyzed, 1000);
    assert.equal(result.brief.promptInput.batchCount, 10);
    assert.equal(result.brief.promptInput.qualityRepaired, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('repairs shallow large-corpus AI radar output before saving', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  const legacyRepairedRadar = [
    '# Tidings 信息雷达：产品工作流与工程风险',
    '## 核心动向',
    ...Array.from({ length: 5 }, (_, index) => `- **修复后的深度信号 ${index + 1}** [${index * 3 + 1}] [${index * 3 + 2}] [${index * 3 + 3}]。${'每个判断都保留事实、影响和使用边界。'.repeat(16)}`),
    '## 重点主题',
    '### 产品能力进入真实工作流',
    `> **核心判断：产品能力正在进入真实工作流。** [1] [2]\n- ${'这里展开产品事实与限制。'.repeat(40)} [1]\n- ${'这里展开工作流边界。'.repeat(40)} [2]`,
    '### 工程工具强调可复用性',
    `> **核心判断：工程团队开始沉淀可复用方法。** [3] [4]\n- ${'这里展开工程事实。'.repeat(40)} [3]\n- ${'这里展开应用边界。'.repeat(40)} [4]`,
    '### 风险信号需要持续跟踪',
    `> **核心判断：风险和争议需要结合原文判断。** [5] [6]\n- ${'这里展开风险事实。'.repeat(40)} [5]\n- ${'这里展开观察边界。'.repeat(40)} [6]`,
    '## 值得细看',
    '### 可复用技术',
    ...Array.from({ length: 4 }, (_, index) => `- **技术条目 ${index + 1}** ${'值得打开的文章均给出事实和阅读理由。'.repeat(10)} [${26 + index}]`),
    '### 产品与研究',
    ...Array.from({ length: 4 }, (_, index) => `- **研究条目 ${index + 1}** ${'值得打开的文章均给出事实和阅读理由。'.repeat(10)} [${30 + index}]`),
    '## 快速扫过',
    `- ${'匹配度较低的更新按方向合并。'.repeat(8)} [16] [17]\n- 补充方向 [18] [19]\n- 工具更新 [20] [21]\n- 行业观察 [22] [23]\n- 其他信号 [24] [25]`
  ].join('\n\n');
  const repairedRadar = denseRadarFixture({ title: '产品工作流、工程交付与风险验证信息雷达' });
  global.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    calls.push(body);
    const userPayload = body.messages[1].content;
    const isRepair = userPayload.includes('tidings-ai-radar-repair-input');
    const isMerge = userPayload.includes('tidings-ai-radar-merge-input');
    const verificationContent = emptyRadarVerificationContent(request);
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: verificationContent || (isRepair
              ? repairedRadar
              : (isMerge
                ? '# Tidings 信息雷达\n\n## 核心动向\n只有三条浅摘要 [1] [2] [3]。'
                : '## 本批主题\n本批提炼了多个候选信号 [1] [2] [3]。'))
          }
        }],
        usage: { total_tokens: 7 }
      })
    };
  };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-radar-repair-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({
      ai: { endpoint: 'https://example.com/api/v3', apiKey: 'test', model: 'test' },
      brief: { style: 'editorial', maxUnread: 200, forumCommentEnhancement: false }
    });
    authorizeAi(service, 'brief');
    const feed = service.store.upsertFeed({
      category: '技术',
      title: 'Large Radar Feed',
      xmlUrl: 'https://example.com/large-radar.xml',
      type: 'articles'
    });
    service.store.upsertEntries(feed.id, Array.from({ length: 200 }, (_, index) => ({
      id: `large-radar-entry-${index}`,
      title: denseRadarEvidence(index),
      type: 'articles',
      sourceTitle: 'Large Radar Feed',
      publishedAt: `2026-06-${String(30 - Math.floor(index / 12)).padStart(2, '0')}T00:00:00.000Z`,
      link: `https://example.com/large-radar/${index}`,
      summary: `${denseRadarEvidence(index)}的具体摘要`,
      text: `${denseRadarEvidence(index)}的具体正文`,
      body: []
    })));

    const result = await service.generateUnreadBrief({ view: 'articles' });
    const payloads = calls.map((call) => call.messages[1].content);
    assert.equal(payloads.filter((payload) => payload.includes('tidings-ai-radar-batch-input')).length, 2);
    assert.equal(payloads.filter((payload) => payload.includes('tidings-ai-radar-merge-input')).length, 1);
    assert.equal(payloads.filter((payload) => payload.includes('tidings-ai-radar-repair-input')).length, 1);
    assert.match(payloads.find((payload) => payload.includes('tidings-ai-radar-repair-input')), /previousDraft/);
    assert.match(payloads.find((payload) => payload.includes('tidings-ai-radar-repair-input')), /核心动向数量错误|重点主题数量错误/);
    assert.match(result.brief.markdown, /产品工作流、工程交付与风险验证信息雷达/);
    assert.doesNotMatch(result.brief.markdown, /本次覆盖/);
    assert.doesNotMatch(result.brief.markdown, /引用\s*\[1\]/);
    assert.equal(result.brief.promptInput.batchCount, 2);
    assert.equal(result.brief.promptInput.qualityRepaired, true);
    assert.equal(result.usage, calls.length * 7);
  } finally {
    global.fetch = originalFetch;
  }
});

test('exposes feed icons and updates media unread state through markRead', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-media-read-'));
  const service = new TidingsService(dir);
  service.init();
  const videoIcon = 'data:image/png;base64,aWNvbg==';
  const videoFeed = service.store.upsertFeed({
    category: '视频',
    title: 'Video Feed',
    xmlUrl: 'https://example.com/video.xml',
    iconUrl: videoIcon,
    type: 'videos'
  });
  const pictureFeed = service.store.upsertFeed({
    category: '图片',
    title: 'Picture Feed',
    xmlUrl: 'https://example.com/picture.xml',
    type: 'pictures'
  });
  service.store.upsertEntries(videoFeed.id, [{
    id: 'media-video-entry',
    title: 'Unread video',
    type: 'videos',
    sourceTitle: 'Video Feed',
    link: 'https://www.youtube.com/watch?v=a2i9h2ip-nY',
    videoUrl: 'https://www.youtube.com/watch?v=a2i9h2ip-nY',
    embedUrl: 'https://www.youtube-nocookie.com/embed/a2i9h2ip-nY?rel=0',
    imageUrl: 'https://example.com/video.jpg',
    body: []
  }]);
  service.store.upsertEntries(pictureFeed.id, [{
    id: 'media-picture-entry',
    title: 'Unread picture',
    type: 'pictures',
    sourceTitle: 'Picture Feed',
    link: 'https://example.com/picture',
    imageUrl: 'https://example.com/picture.jpg',
    body: []
  }]);

  const before = service.buildSnapshot();
  assert.equal(before.feeds.videos.find((feed) => feed.id === videoFeed.id).iconUrl, videoIcon);
  assert.equal(before.videos.find((item) => item.id === 'media-video-entry').unread, true);
  assert.equal(before.pictures.find((item) => item.id === 'media-picture-entry').unread, true);

  service.markRead('media-video-entry', true);
  service.markRead('media-picture-entry', true);
  const after = service.buildSnapshot();
  assert.equal(after.videos.find((item) => item.id === 'media-video-entry').unread, false);
  assert.equal(after.pictures.find((item) => item.id === 'media-picture-entry').unread, false);
  assert.equal(service.data.feeds.find((feed) => feed.id === videoFeed.id).unreadCount, 0);
  assert.equal(service.data.feeds.find((feed) => feed.id === pictureFeed.id).unreadCount, 0);
});

test('startup and scheduled refreshes stay global after a manual scoped refresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-background-refresh-scope-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.feeds = [];
  service.data.entries = [];
  service.data.categories = [];
  const first = service.store.upsertFeed({ category: 'A', title: 'First', xmlUrl: 'https://feeds.example.com/first.xml' });
  const second = service.store.upsertFeed({ category: 'B', title: 'Second', xmlUrl: 'https://feeds.example.com/second.xml' });
  const third = service.store.upsertFeed({ category: 'B', title: 'Third', xmlUrl: 'https://feeds.example.com/third.xml' });
  const calls = [];
  service.refreshFeed = async (feedId, options = {}) => {
    calls.push({ feedId, source: options.source });
    return { ok: true, feedId, count: 0 };
  };

  await service.refreshAll({ feedIds: [first.id], fetchIcon: false, source: 'manual' });
  assert.deepEqual(calls, [{ feedId: first.id, source: 'manual' }]);

  for (const source of ['startup', 'scheduled']) {
    calls.length = 0;
    await service.refreshAll({ feedIds: null, fetchIcon: false, source });
    assert.deepEqual(calls.map((item) => item.feedId), [first.id, second.id, third.id]);
    assert.equal(calls.every((item) => item.source === source), true);
  }

});

test('foreground activity uses the default for non-finite input and clamps finite windows', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-foreground-window-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  const originalNow = Date.now;
  Date.now = () => 10000;
  t.after(() => { Date.now = originalNow; });

  assert.equal(service.signalForegroundActivity(), 10350);
  assert.equal(service.signalForegroundActivity(Number.NaN), 10350);
  assert.equal(service.signalForegroundActivity(Infinity), 10350);
  assert.equal(service.signalForegroundActivity('500'), 10350);
  assert.equal(service.signalForegroundActivity(-1), 10000);
  assert.equal(service.signalForegroundActivity(0), 10000);
  assert.equal(service.signalForegroundActivity(100), 10100);
  assert.equal(service.signalForegroundActivity(10000), 11500);
});

test('foreground activity parks background work in every performance mode', async (t) => {
  for (const performanceMode of ['low', 'balanced', 'performance']) {
    await t.test(performanceMode, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-service-foreground-${performanceMode}-`));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const service = new TidingsService(dir);
      await service.init();
      service.store.updateSettings({ general: { performanceMode } });
      service.signalForegroundActivity(100);
      let released = false;

      const wait = service.waitForForegroundIdle({ maxWaitMs: 500 }).then(() => { released = true; });
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(service.foregroundYieldEnabled(), true);
      assert.equal(released, false);
      service.foregroundBusyUntil = 0;
      await wait;
      assert.equal(released, true);
    });
  }
});

test('refresh commit waits for short interaction but stays live under continuous activity', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-commit-liveness-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  const originalNow = Date.now;
  let now = 10000;
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });

  const delays = [];
  service.waitForBackgroundDelay = async (delayMs) => {
    delays.push(delayMs);
    now += delayMs;
  };
  service.signalForegroundActivity(120);

  await service.waitForRefreshCommitTurn();

  assert.deepEqual(delays, [60, 60], 'a short interaction must delay the commit until foreground is idle');
  assert.equal(service.foregroundBusyRemainingMs(), 0);

  delays.length = 0;
  service.waitForBackgroundDelay = async (delayMs) => {
    delays.push(delayMs);
    assert.ok(delays.length <= 25, 'continuous activity must not extend the commit wait past 1500ms');
    now += delayMs;
    service.signalForegroundActivity(1500);
  };
  service.signalForegroundActivity(1500);
  const startedAt = now;

  await service.waitForRefreshCommitTurn();

  assert.equal(now - startedAt, 1500, 'the commit must use the bounded foreground wait');
  assert.ok(service.foregroundBusyRemainingMs() > 0, 'the commit must resume while foreground activity is still continuous');
});

test('strict parser admission waits beyond the liveness deadline until foreground is idle', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-parser-strict-idle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  const originalNow = Date.now;
  let now = 10000;
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });

  service.foregroundBusyUntil = now + 1800;
  const delays = [];
  service.waitForBackgroundDelay = async (delayMs) => {
    delays.push(delayMs);
    now += delayMs;
  };

  await service.waitForBackgroundParseAdmission({ requireIdle: true });

  assert.equal(now, 11800);
  assert.ok(delays.length > 25, 'strict parser admission must not resume at the 1500ms liveness deadline');
  assert.equal(service.foregroundBusyRemainingMs(), 0);
});

test('refresh admissions share one FIFO token lane while foreground stays busy', async (t) => {
  for (const [performanceMode, pacingMs] of [
    ['balanced', 100],
    ['performance', 100],
    ['low', 150]
  ]) {
    await t.test(performanceMode, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-service-refresh-token-${performanceMode}-`));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const service = new TidingsService(dir);
      await service.init();
      service.store.updateSettings({ general: { performanceMode } });
      const clock = installVirtualBackgroundClock(t, service);
      service.foregroundBusyUntil = Number.POSITIVE_INFINITY;
      const turns = [];

      const admissions = [
        service.waitForBulkFeedAdmission().then(() => turns.push(['network', clock.now()])),
        service.waitForBackgroundParseAdmission().then(() => turns.push(['parse', clock.now()])),
        service.waitForRefreshCommitTurn().then(() => turns.push(['commit', clock.now()])),
        service.waitForBulkFeedAdmission().then(() => turns.push(['network', clock.now()]))
      ];
      for (const expectedDelay of [60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60]) {
        assert.equal(await clock.advanceNext(), expectedDelay);
      }
      for (let index = 0; index < 3; index += 1) {
        assert.equal(await clock.advanceNext(), pacingMs);
      }
      await Promise.all(admissions);

      assert.deepEqual(turns, [
        ['network', 11500],
        ['parse', 11500 + pacingMs],
        ['commit', 11500 + pacingMs * 2],
        ['network', 11500 + pacingMs * 3]
      ]);
    });
  }
});

test('refresh admission deadlines belong to each waiter and include FIFO queue time', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-token-deadline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  service.store.updateSettings({ general: { performanceMode: 'balanced' } });
  const clock = installVirtualBackgroundClock(t, service);
  service.foregroundBusyUntil = Number.POSITIVE_INFINITY;
  const turns = [];

  const first = service.waitForBulkFeedAdmission().then(() => turns.push(['network', clock.now()]));
  clock.advanceBy(400);
  const second = service.waitForBackgroundParseAdmission().then(() => turns.push(['parse', clock.now()]));
  for (let index = 0; index < 18; index += 1) assert.equal(await clock.advanceNext(), 60);
  assert.equal(await clock.advanceNext(), 20);
  for (let index = 0; index < 6; index += 1) assert.equal(await clock.advanceNext(), 60);
  assert.equal(await clock.advanceNext(), 40);
  await Promise.all([first, second]);

  assert.deepEqual(turns, [
    ['network', 11500],
    ['parse', 11900]
  ]);
});

test('idle refresh admissions bypass busy pacing and preserve network pacing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-token-idle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  service.store.updateSettings({ general: { performanceMode: 'balanced' } });
  const originalNow = Date.now;
  let now = 10000;
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  const delays = [];
  service.waitForBackgroundDelay = async (delayMs) => {
    delays.push(delayMs);
    now += delayMs;
  };
  const turns = [];

  await Promise.all([
    service.waitForBulkFeedAdmission().then(() => turns.push(['network', now])),
    service.waitForBackgroundParseAdmission().then(() => turns.push(['parse', now])),
    service.waitForRefreshCommitTurn().then(() => turns.push(['commit', now])),
    service.waitForBulkFeedAdmission().then(() => turns.push(['network', now]))
  ]);

  assert.deepEqual(turns, [
    ['network', 10000],
    ['parse', 10000],
    ['commit', 10000],
    ['network', 10004]
  ]);
  assert.deepEqual(delays, [4]);
});

test('refresh admission releases the shared lane after an error and shutdown', async (t) => {
  const errorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-token-error-'));
  const shutdownDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-token-shutdown-'));
  t.after(() => fs.rmSync(errorDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(shutdownDir, { recursive: true, force: true }));

  const errorService = new TidingsService(errorDir);
  await errorService.init();
  const expected = new Error('admission failed');
  let foregroundWaits = 0;
  errorService.waitForForegroundIdle = async () => {
    foregroundWaits += 1;
    if (foregroundWaits === 1) throw expected;
  };
  const failed = errorService.waitForBulkFeedAdmission();
  const follower = errorService.waitForBackgroundParseAdmission();
  await assert.rejects(failed, expected);
  await follower;
  assert.equal(foregroundWaits, 2);

  const shutdownService = new TidingsService(shutdownDir);
  await shutdownService.init();
  shutdownService.foregroundBusyUntil = Number.POSITIVE_INFINITY;
  const admissions = [
    shutdownService.waitForBulkFeedAdmission(),
    shutdownService.waitForBackgroundParseAdmission(),
    shutdownService.waitForRefreshCommitTurn()
  ];
  await new Promise((resolve) => setImmediate(resolve));
  shutdownService.beginShutdown();
  await Promise.all(admissions);
  await shutdownService.waitForBulkFeedAdmission();
});

test('network replenishment after a commit takes the next busy token', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-token-replenish-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  service.store.updateSettings({ general: { performanceMode: 'balanced' } });
  const originalNow = Date.now;
  let now = 10000;
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  service.foregroundBusyUntil = Number.POSITIVE_INFINITY;
  service.waitForBackgroundDelay = async (delayMs) => { now += delayMs; };

  await service.waitForRefreshCommitTurn({ maxWaitMs: 0 });
  const commitAt = now;
  await service.waitForBulkFeedAdmission({ maxWaitMs: 0 });

  assert.equal(commitAt, 10000);
  assert.equal(now, 10100);
});

test('bulk refresh uses one feed admission channel in every performance mode', async (t) => {
  for (const performanceMode of ['low', 'balanced', 'performance']) {
    await t.test(performanceMode, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-service-bulk-admission-${performanceMode}-`));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const service = new TidingsService(dir);
      await service.init();
      service.store.updateSettings({ general: { performanceMode } });
      service.data.feeds = Array.from({ length: 3 }, (_, index) => ({
        id: `${performanceMode}-admission-${index}`,
        title: `${performanceMode} ${index}`,
        xmlUrl: `https://host-${index}.example/feed.xml`,
        categoryId: ''
      }));
      service.data.entries = [];
      const events = [];
      service.waitForBulkFeedAdmission = async () => { events.push('admit'); };
      service.refreshFeed = async (feedId) => {
        events.push(`refresh:${feedId}`);
        return { ok: true, feedId };
      };

      await service.refreshAll({ fetchIcon: false });

      assert.equal(events.filter((event) => event === 'admit').length, 3);
      assert.equal(events.filter((event) => event.startsWith('refresh:')).length, 3);
      assert.equal(events.indexOf('admit') < events.findIndex((event) => event.startsWith('refresh:')), true);
    });
  }
});

test('single-feed refresh bypasses the bulk feed admission channel', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-single-feed-admission-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const feed = service.store.upsertFeed({
    category: 'Single', title: 'Single', xmlUrl: 'https://single.example/feed.xml'
  });
  let bulkAdmissions = 0;
  service.waitForBulkFeedAdmission = async () => { bulkAdmissions += 1; };
  service.refreshFeedNowUncommitted = async (feedId) => ({ ok: true, feedId });

  const result = await service.refreshFeed(feed.id, { fetchIcon: false, source: 'manual' });

  assert.equal(result.ok, true);
  assert.equal(bulkAdmissions, 0);
});

test('automatic refresh uses the latest visible scope and keeps each batch bounded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-visible-refresh-scope-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.feeds = Array.from({ length: 30 }, (_, index) => ({
    id: `due-${index}`,
    title: `Due ${index}`,
    xmlUrl: `https://example.com/due-${index}.xml`,
    categoryId: '',
    nextRefreshAt: ''
  }));
  service.data.entries = [];
  service.signalVisibleFeeds([' due-29 ', '', 'due-29', null, { id: 'forged' }]);
  const calls = [];
  service.refreshFeed = async (feedId) => {
    calls.push(feedId);
    return { ok: true, feedId };
  };

  const first = await service.refreshAll({ source: 'scheduled', fetchIcon: false });
  const second = await service.refreshAll({
    source: 'scheduled',
    fetchIcon: false,
    excludeFeedIds: first.map((result) => result.feedId)
  });

  assert.deepEqual([...service.visibleFeedIds], ['due-29']);
  assert.equal(first.length, 24);
  assert.equal(first[0].feedId, 'due-29');
  assert.equal(second.length, 6);
  assert.equal(new Set(calls).size, 30);
  service.signalVisibleFeeds([]);
  assert.deepEqual([...service.visibleFeedIds], []);
});

test('cancelImageRequests keeps current-generation protocol requests alive', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-image-generation-cancel-'));
  const service = new TidingsService(dir);
  const oldController = new AbortController();
  const currentController = new AbortController();
  service.imageRequestControllers.set('old-generation:1', oldController);
  service.imageRequestControllers.set('current-generation:1', currentController);
  const protocolCalls = [];
  service.cancelProtocolImageRequests = (generation) => {
    protocolCalls.push(generation);
    return 2;
  };

  assert.deepEqual(service.cancelImageRequests('current-generation'), { canceled: 3 });
  assert.equal(oldController.signal.aborted, true);
  assert.equal(currentController.signal.aborted, false);
  assert.deepEqual(protocolCalls, ['current-generation']);
});

test('cancelImageRequests scopes article cancellation away from current list covers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-image-lane-cancel-'));
  const service = new TidingsService(dir);
  const oldArticle = new AbortController();
  const currentArticle = new AbortController();
  const currentScope = new AbortController();
  service.imageRequestControllers.set('article:4:1', oldArticle);
  service.imageRequestControllers.set('article:5:1', currentArticle);
  service.imageRequestControllers.set('scope:9:1', currentScope);
  const protocolCalls = [];
  service.cancelProtocolImageRequests = (request) => {
    protocolCalls.push(request);
    return 1;
  };

  assert.deepEqual(service.cancelImageRequests({
    lane: 'article',
    activeGeneration: 'article:5'
  }), { canceled: 2 });
  assert.equal(oldArticle.signal.aborted, true);
  assert.equal(currentArticle.signal.aborted, false);
  assert.equal(currentScope.signal.aborted, false);
  assert.deepEqual(protocolCalls, [{ lane: 'article', activeGeneration: 'article:5' }]);
});

test('automatic refresh reports whether local or remote work is currently due', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-due-refresh-probe-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.feeds = [{
    id: 'future-feed',
    title: 'Future',
    xmlUrl: 'https://example.com/future.xml',
    nextRefreshAt: '2999-01-01T00:00:00.000Z'
  }];
  service.canSyncAccounts = () => false;
  assert.equal(service.hasDueAutomaticRefreshWork(), false);
  service.data.feeds[0].nextRefreshAt = '';
  assert.equal(service.hasDueAutomaticRefreshWork(), true);
});

test('automatic refresh excludes an already attempted remote account from later batches', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-remote-refresh-exclusion-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.feeds = [];
  service.data.entries = [];
  service.canSyncAccounts = () => true;
  service.listSyncAccounts = () => [{ id: 'account-1', enabled: true, lastSyncAt: '' }];
  let attempts = 0;
  service.syncAccountNow = async () => {
    attempts += 1;
    throw new Error('remote unavailable');
  };

  const first = await service.refreshAll({ source: 'scheduled', fetchIcon: false });
  const second = await service.refreshAll({
    source: 'scheduled',
    fetchIcon: false,
    excludeAccountIds: ['account-1']
  });

  assert.equal(attempts, 1);
  assert.equal(first[0].accountId, 'account-1');
  assert.deepEqual(second, []);
});

test('automatic batches can share one refresh operation until the drain finishes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-shared-refresh-operation-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.feeds = Array.from({ length: 30 }, (_, index) => ({
    id: 'shared-operation-' + index,
    title: 'Shared operation ' + index,
    xmlUrl: 'https://example.com/shared-' + index + '.xml',
    categoryId: '',
    nextRefreshAt: ''
  }));
  service.data.entries = [];
  service.refreshFeed = async (feedId) => ({ ok: true, feedId });
  const phases = [];
  service.broadcastRefreshState = (extra = {}) => {
    phases.push(extra.phase);
    return service.getRefreshState(extra);
  };
  const operationId = service.beginRefreshOperation({ scope: 'all', source: 'scheduled', total: 0 });

  const first = await service.refreshAll({
    source: 'scheduled',
    fetchIcon: false,
    refreshOperationId: operationId
  });
  await service.refreshAll({
    source: 'scheduled',
    fetchIcon: false,
    refreshOperationId: operationId,
    excludeFeedIds: first.map((result) => result.feedId)
  });

  assert.equal(service.refreshOperations.get(operationId).total, 30);
  assert.equal(service.refreshOperations.get(operationId).completed, 30);
  assert.equal(phases.filter((phase) => phase === 'start').length, 1);
  assert.equal(phases.filter((phase) => phase === 'done').length, 0);
  service.finishRefreshOperation(operationId);
  assert.equal(phases.filter((phase) => phase === 'done').length, 1);
});

test('refresh presentation reports only user-triggered progress while background work remains active', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-presentation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const scheduledId = service.beginRefreshOperation({ scope: 'all', source: 'scheduled', total: 174 });
  service.startRefreshOperationItem(scheduledId, 'scheduled-feed');
  const manualId = service.beginRefreshOperation({ scope: 'feeds', source: 'manual', total: 2 });
  service.startRefreshOperationItem(manualId, 'manual-feed');

  assert.deepEqual(service.getRefreshState(), {
    active: true,
    operationCount: 1,
    scopes: ['feeds'],
    sources: ['manual'],
    total: 2,
    completed: 0,
    ok: 0,
    failed: 0,
    inFlight: 1
  });

  service.finishRefreshOperation(manualId);
  const resumed = service.getRefreshState();
  assert.deepEqual(resumed.sources, ['scheduled']);
  assert.equal(resumed.total, 174);
  assert.equal(resumed.inFlight, 1);

  const importId = service.beginRefreshOperation({ scope: 'feeds', source: 'import', total: 12 });
  service.startRefreshOperationItem(importId, 'import-feed');
  assert.deepEqual(service.getRefreshState(), {
    active: true,
    operationCount: 1,
    scopes: ['feeds'],
    sources: ['import'],
    total: 12,
    completed: 0,
    ok: 0,
    failed: 0,
    inFlight: 1
  });
  service.finishRefreshOperation(importId);

  const importCompleted = service.getRefreshState();
  assert.deepEqual(importCompleted.sources, ['scheduled']);
  assert.equal(importCompleted.total, 174);
  assert.equal(importCompleted.inFlight, 1);
  service.finishRefreshOperation(scheduledId);
});

test('manual single-feed refresh takes foreground ownership of an in-flight background request', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-shared-feed-priority-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  let release;
  const background = new Promise((resolve) => { release = resolve; });
  service.feedRefreshTasks.set('shared-feed', background);

  const manual = service.refreshFeed('shared-feed', { source: 'manual', fetchIcon: false });
  await new Promise((resolve) => setImmediate(resolve));
  const active = service.getRefreshState();
  assert.deepEqual(active.sources, ['manual']);
  assert.equal(active.total, 1);
  assert.equal(active.inFlight, 1);
  assert.equal(service.manualRefreshPriorityDepth, 1);

  release({ ok: true, feedId: 'shared-feed' });
  assert.deepEqual(await manual, { ok: true, feedId: 'shared-feed' });
  assert.equal(service.manualRefreshPriorityDepth, 0);
  assert.equal(service.getRefreshState().active, false);
});

test('manual refresh adopts a real in-flight scheduled parse without deadlocking', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-adopted-parse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let markNetworkStarted;
  const networkStarted = new Promise((resolve) => { markNetworkStarted = resolve; });
  let releaseNetwork;
  const networkGate = new Promise((resolve) => { releaseNetwork = resolve; });
  const service = new TidingsService(dir, {
    parseFeed: async (url, options = {}) => {
      markNetworkStarted();
      await networkGate;
      await options.beforeParse?.();
      await options.beforeResultChunk?.();
      return { title: 'Shared feed', feedUrl: url, htmlUrl: '', entries: [] };
    }
  });
  await service.init();
  const feed = service.store.upsertFeed({
    category: 'Priority', title: 'Shared feed', xmlUrl: 'https://example.com/shared.xml'
  });

  const background = service.refreshFeed(feed.id, { source: 'scheduled', fetchIcon: false });
  await networkStarted;
  const manual = service.refreshFeed(feed.id, { source: 'manual', fetchIcon: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.manualRefreshPriorityDepth, 1);
  assert.equal(service.manualRefreshAdoptedFeedIds.has(feed.id), true);

  service.signalForegroundActivity(1500);
  releaseNetwork();
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error('shared refresh deadlocked behind foreground idle')), 500);
  });
  const [backgroundResult, manualResult] = await Promise.race([Promise.all([background, manual]), timeout])
    .finally(() => clearTimeout(timeoutId));

  assert.equal(backgroundResult.ok, true);
  assert.deepEqual(manualResult, backgroundResult);
  assert.equal(service.manualRefreshPriorityDepth, 0);
  assert.equal(service.manualRefreshAdoptedFeedIds.has(feed.id), false);
});

test('a parked background parser cannot block another feed manual refresh', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-manual-bypasses-parked-parser-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let markBackgroundParse;
  const backgroundParse = new Promise((resolve) => { markBackgroundParse = resolve; });
  const service = new TidingsService(dir, {
    parseFeed: async (url, options = {}) => {
      if (url.includes('background')) markBackgroundParse();
      await options.beforeParse?.();
      return { title: url, feedUrl: url, htmlUrl: '', entries: [] };
    }
  });
  await service.init();
  const backgroundFeed = service.store.upsertFeed({
    category: 'Priority', title: 'Background', xmlUrl: 'https://example.com/background.xml'
  });
  const manualFeed = service.store.upsertFeed({
    category: 'Priority', title: 'Manual', xmlUrl: 'https://example.com/manual.xml'
  });
  service.signalForegroundActivity(1500);
  const background = service.refreshFeed(backgroundFeed.id, { source: 'scheduled', fetchIcon: false });
  await backgroundParse;

  const manual = service.refreshFeed(manualFeed.id, { source: 'manual', fetchIcon: false });
  let timeoutId;
  const result = await Promise.race([
    manual,
    new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('manual refresh blocked by parked parser')), 500);
    })
  ]).finally(() => clearTimeout(timeoutId));
  assert.equal(result.ok, true);

  service.foregroundBusyUntil = 0;
  await background;
});

test('late manual adoption promotes an already queued background commit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-late-commit-adoption-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const order = [];
  let releaseActive;
  const activeGate = new Promise((resolve) => { releaseActive = resolve; });
  let markActive;
  const activeStarted = new Promise((resolve) => { markActive = resolve; });
  const active = service.runInRefreshCommitLane(async () => {
    order.push('active');
    markActive();
    await activeGate;
  }, { priority: 'background', feedId: 'active' });
  await activeStarted;
  const adopted = service.runInRefreshCommitLane(async () => {
    order.push('adopted');
  }, { priority: 'background', feedId: 'shared' });
  const decoy = service.runInRefreshCommitLane(async () => {
    order.push('decoy');
  }, { priority: 'background', feedId: 'decoy' });
  await new Promise((resolve) => setImmediate(resolve));

  service.beginManualRefreshPriority();
  service.adoptManualRefreshFeed('shared');
  releaseActive();
  await adopted;
  assert.deepEqual(order, ['active', 'adopted']);

  service.releaseManualRefreshFeed('shared');
  service.finishManualRefreshPriority();
  await Promise.all([active, decoy]);
  assert.deepEqual(order, ['active', 'adopted', 'decoy']);
});

test('manual feed parsing bypasses the background foreground-idle admission gate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-manual-parse-admission-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let admissionCalls = 0;
  const service = new TidingsService(dir, {
    parseFeed: async (url, options = {}) => {
      await options.beforeParse?.();
      await options.beforeResultChunk?.();
      return { title: 'Manual feed', feedUrl: url, htmlUrl: '', entries: [] };
    }
  });
  await service.init();
  const feed = service.store.upsertFeed({
    category: 'Priority', title: 'Manual feed', xmlUrl: 'https://example.com/manual-parse.xml'
  });
  service.waitForBackgroundParseAdmission = async () => { admissionCalls += 1; };

  const result = await service.refreshFeed(feed.id, { source: 'manual', fetchIcon: false });

  assert.equal(result.ok, true);
  assert.equal(admissionCalls, 0);
});

test('manual full refresh skips bulk icons by default but honors an explicit request', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-manual-icon-default-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.feeds = [{
    id: 'manual-icon-feed',
    title: 'Manual icon feed',
    xmlUrl: 'https://example.com/manual-icon.xml',
    categoryId: '',
    iconUrl: '',
    iconRetryAt: ''
  }];
  service.data.entries = [];
  service.refreshFeed = async (feedId) => ({ ok: true, feedId });
  let iconCalls = 0;
  service.refreshFeedIcon = async (feed) => {
    iconCalls += 1;
    return { ok: true, feedId: feed.id };
  };

  await service.refreshAll({ source: 'manual', awaitIcons: true });
  assert.equal(iconCalls, 0);

  await service.refreshAll({ source: 'manual', fetchIcon: true, awaitIcons: true });
  assert.equal(iconCalls, 1);
});

test('manual scoped refresh preempts queued scheduled work and scheduled refresh resumes afterward', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-manual-after-scheduled-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  service.data.feeds = [
    { id: 'active', title: 'Active', xmlUrl: 'https://example.com/active.xml', categoryId: '', nextRefreshAt: '' },
    { id: 'manual', title: 'Manual', xmlUrl: 'https://example.com/manual.xml', categoryId: '', nextRefreshAt: '' },
    { id: 'remaining', title: 'Remaining', xmlUrl: 'https://example.com/remaining.xml', categoryId: '', nextRefreshAt: '' }
  ];
  service.data.entries = [];
  const calls = [];
  let markScheduledStarted;
  const scheduledStarted = new Promise((resolve) => { markScheduledStarted = resolve; });
  let releaseScheduled;
  const scheduledGate = new Promise((resolve) => { releaseScheduled = resolve; });
  let markManualStarted;
  const manualStarted = new Promise((resolve) => { markManualStarted = resolve; });
  let releaseManual;
  const manualGate = new Promise((resolve) => { releaseManual = resolve; });
  service.refreshFeed = async (feedId, options = {}) => {
    calls.push(`${options.source}:${feedId}`);
    if (options.source === 'scheduled' && feedId === 'active') {
      markScheduledStarted();
      await scheduledGate;
    }
    if (options.source === 'manual' && feedId === 'manual') {
      service.data.feeds.find((feed) => feed.id === feedId).nextRefreshAt = '2999-01-01T00:00:00.000Z';
      markManualStarted();
      await manualGate;
    }
    return { ok: true, feedId, count: 0 };
  };

  const scheduled = service.refreshAll({
    source: 'scheduled', fetchIcon: false, concurrency: 1, visibleFeedIds: ['active']
  });
  await scheduledStarted;
  const manual = service.refreshAll({
    source: 'manual', feedIds: ['manual'], fetchIcon: false, concurrency: 1
  });
  await manualStarted;
  assert.deepEqual(calls, ['scheduled:active', 'manual:manual']);

  releaseScheduled();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(calls, ['scheduled:active', 'manual:manual']);

  releaseManual();
  await manual;
  await scheduled;

  assert.deepEqual(calls, ['scheduled:active', 'manual:manual', 'scheduled:remaining']);
});

test('three concurrent manual full refreshes share one in-flight task', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-manual-refresh-singleflight-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  service.data.feeds = [{
    id: 'manual-singleflight', title: 'Manual single-flight',
    xmlUrl: 'https://example.com/manual-singleflight.xml', categoryId: ''
  }];
  service.data.entries = [];
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service.refreshFeed = async (feedId) => {
    calls += 1;
    await gate;
    return { ok: true, feedId };
  };

  const first = service.refreshAll({ source: 'manual', fetchIcon: false });
  const second = service.refreshAll({ source: 'manual', fetchIcon: false });
  const third = service.refreshAll({ source: 'manual', fetchIcon: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  release();
  const results = await Promise.all([first, second, third]);

  assert.equal(calls, 1);
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[2], results[0]);
});

test('pure remote refresh reports account progress for success and failure', async (t) => {
  for (const scenario of [
    { name: 'success', ok: true },
    { name: 'failure', ok: false }
  ]) {
    await t.test(scenario.name, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-service-remote-progress-${scenario.name}-`));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const service = new TidingsService(dir);
      await service.init();
      service.data.feeds = [];
      service.data.entries = [];
      service.canSyncAccounts = () => true;
      service.listSyncAccounts = () => [{ id: `remote-${scenario.name}`, enabled: true }];
      service.syncAccountNow = async (accountId) => {
        if (!scenario.ok) throw Object.assign(new Error('remote failed'), { code: 'SYNC_PULL_FAILED' });
        return { ok: true, id: accountId, pulled: { items: 2, insertedEntries: 1 } };
      };
      const states = [];
      service.broadcastRefreshState = (extra = {}) => {
        const state = structuredClone(service.getRefreshState(extra));
        states.push(state);
        return state;
      };

      const results = await service.refreshAll({
        feedIds: [],
        accountIds: [`remote-${scenario.name}`],
        source: 'manual',
        fetchIcon: false
      });

      assert.equal(results.length, 1);
      assert.equal(results[0].ok, scenario.ok);
      assert.equal(states[0].phase, 'start');
      assert.equal(states[0].total, 1);
      assert.equal(states.some((state) => state.phase === 'progress' && state.inFlight === 1), true);
      assert.equal(states.some((state) => state.phase === 'progress'
        && state.completed === 1
        && state.ok === Number(scenario.ok)
        && state.failed === Number(!scenario.ok)), true);
      assert.deepEqual(states.at(-1).lastResult, {
        total: 1,
        completed: 1,
        ok: Number(scenario.ok),
        failed: Number(!scenario.ok)
      });
    });
  }
});

test('persists redirected 304 canonical URLs without mixing Feed-declared URLs', async (t) => {
  await t.test('updates a same-origin URL and binds returned validators to the canonical resource', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-304-canonical-same-origin-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const requests = [];
    const service = new TidingsService(dir, {
      parseFeed: async (url, options) => {
        requests.push({ url, headers: options.requestHeaders });
        return {
          notModified: true,
          status: 304,
          canonicalFeedUrl: 'https://example.com/canonical.xml',
          feedUrl: 'https://example.com/document-declared.xml',
          etag: '"canonical"',
          lastModified: ''
        };
      }
    });
    await service.init();
    const feed = service.store.upsertFeed({
      category: 'Redirects',
      title: 'Same origin',
      xmlUrl: 'https://example.com/old.xml',
      httpEtag: '"old"',
      httpLastModified: 'Sun, 23 Aug 2026 08:00:00 GMT'
    });

    const result = await service.refreshFeedNow(feed.id, { fetchIcon: false });

    assert.equal(result.ok, true);
    assert.equal(result.notModified, true);
    assert.equal(result.xmlUrl, 'https://example.com/canonical.xml');
    assert.deepEqual(requests, [{
      url: 'https://example.com/old.xml',
      headers: {
        'if-none-match': '"old"',
        'if-modified-since': 'Sun, 23 Aug 2026 08:00:00 GMT'
      }
    }]);
    assert.equal(feed.xmlUrl, 'https://example.com/canonical.xml');
    assert.equal(feed.httpEtag, '"canonical"');
    assert.equal(feed.httpLastModified, '');
    assert.equal(service.feedIconGenerations.get(feed.id), 1);

    const reloaded = new TidingsService(dir);
    await reloaded.init();
    const persisted = reloaded.data.feeds.find((item) => item.id === feed.id);
    assert.equal(persisted.xmlUrl, 'https://example.com/canonical.xml');
    assert.equal(persisted.httpEtag, '"canonical"');
    assert.equal(persisted.httpLastModified, '');
  });

  await t.test('keeps the previous validators when persisting a redirected canonical URL fails', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-304-canonical-save-failure-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const service = new TidingsService(dir, {
      parseFeed: async () => ({
        notModified: true,
        status: 304,
        canonicalFeedUrl: 'https://example.com/canonical.xml',
        feedUrl: 'https://example.com/document-declared.xml',
        etag: '"canonical"',
        lastModified: 'Tue, 25 Aug 2026 08:00:00 GMT'
      })
    });
    await service.init();
    const feed = service.store.upsertFeed({
      category: 'Redirects',
      title: 'Save failure',
      xmlUrl: 'https://example.com/old.xml',
      httpEtag: '"old"',
      httpLastModified: 'Sun, 23 Aug 2026 08:00:00 GMT'
    });
    const originalSave = service.store.save.bind(service.store);
    let failNextSave = true;
    service.store.save = (...args) => {
      if (failNextSave) {
        failNextSave = false;
        throw Object.assign(new Error('canonical URL save failed'), { code: 'EIO' });
      }
      return originalSave(...args);
    };

    const result = await service.refreshFeedNow(feed.id, { fetchIcon: false });

    assert.equal(result.ok, false);
    assert.equal(feed.xmlUrl, 'https://example.com/old.xml');
    assert.equal(feed.httpEtag, '"old"');
    assert.equal(feed.httpLastModified, 'Sun, 23 Aug 2026 08:00:00 GMT');
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'tidings-data.json'), 'utf8'));
    const persistedFeed = persisted.feeds.find((item) => item.id === feed.id);
    assert.equal(persistedFeed.xmlUrl, 'https://example.com/old.xml');
    assert.equal(persistedFeed.httpEtag, '"old"');
    assert.equal(persistedFeed.httpLastModified, 'Sun, 23 Aug 2026 08:00:00 GMT');
  });

  await t.test('accepts a safely resolved cross-origin URL and drops validators from the old resource', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-304-canonical-cross-origin-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const requests = [];
    const service = new TidingsService(dir, {
      parseFeed: async (url, options) => {
        requests.push({ url, headers: options.requestHeaders });
        return {
          notModified: true,
          status: 304,
          canonicalFeedUrl: 'https://cdn.example.net/canonical.xml',
          feedUrl: 'https://declared.example.org/self.xml',
          etag: '',
          lastModified: ''
        };
      }
    });
    await service.init();
    const feed = service.store.upsertFeed({
      category: 'Redirects',
      title: 'Cross origin',
      xmlUrl: 'https://origin.example.com/feed.xml',
      httpEtag: '"origin"',
      httpLastModified: 'Sun, 23 Aug 2026 08:00:00 GMT'
    });
    const declared = service.store.upsertFeed({
      category: 'Redirects',
      title: 'Declared URL must not participate',
      xmlUrl: 'https://declared.example.org/self.xml'
    });

    const first = await service.refreshFeedNow(feed.id, { fetchIcon: false });
    const second = await service.refreshFeedNow(feed.id, { fetchIcon: false });

    assert.equal(first.duplicate, false);
    assert.equal(first.xmlUrl, 'https://cdn.example.net/canonical.xml');
    assert.equal(second.xmlUrl, 'https://cdn.example.net/canonical.xml');
    assert.equal(feed.httpEtag, '');
    assert.equal(feed.httpLastModified, '');
    assert.equal(service.data.feeds.some((item) => item.id === declared.id), true);
    assert.deepEqual(requests, [
      {
        url: 'https://origin.example.com/feed.xml',
        headers: {
          'if-none-match': '"origin"',
          'if-modified-since': 'Sun, 23 Aug 2026 08:00:00 GMT'
        }
      },
      { url: 'https://cdn.example.net/canonical.xml', headers: {} }
    ]);
  });

  await t.test('durably removes the current Local Feed when the canonical URL is already subscribed', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-304-canonical-duplicate-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const canonicalUrl = 'https://example.com/canonical.xml';
    const service = new TidingsService(dir, {
      parseFeed: async () => ({
        notModified: true,
        status: 304,
        canonicalFeedUrl: canonicalUrl,
        feedUrl: 'https://example.com/document-declared.xml',
        etag: '"canonical"',
        lastModified: ''
      })
    });
    await service.init();
    const duplicate = service.store.upsertFeed({
      category: 'Redirects',
      title: 'Canonical',
      xmlUrl: canonicalUrl,
      httpEtag: '"existing"'
    });
    const current = service.store.upsertFeed({
      category: 'Redirects',
      title: 'Redirected duplicate',
      xmlUrl: 'https://example.com/old.xml',
      httpEtag: '"old"'
    });
    service.store.upsertEntries(duplicate.id, [{ id: 'canonical-entry', title: 'Keep', body: [] }]);
    service.store.upsertEntries(current.id, [{ id: 'duplicate-entry', title: 'Remove', body: [] }]);
    let durableDeletes = 0;
    const withDurableEntryDelete = service.store.withDurableEntryDelete.bind(service.store);
    service.store.withDurableEntryDelete = async (remove) => {
      durableDeletes += 1;
      return withDurableEntryDelete(remove);
    };

    const result = await service.refreshFeedNow(current.id, { fetchIcon: false });

    assert.deepEqual({
      ok: result.ok,
      duplicate: result.duplicate,
      sourceFeedId: result.sourceFeedId,
      feedId: result.feedId,
      xmlUrl: result.xmlUrl
    }, {
      ok: true,
      duplicate: true,
      sourceFeedId: current.id,
      feedId: duplicate.id,
      xmlUrl: canonicalUrl
    });
    assert.equal(durableDeletes, 1);
    assert.equal(service.data.feeds.some((item) => item.id === current.id), false);
    assert.equal(service.data.entries.some((item) => item.id === 'duplicate-entry'), false);
    assert.equal(service.data.feeds.some((item) => item.id === duplicate.id), true);
    assert.equal(service.data.entries.some((item) => item.id === 'canonical-entry'), true);
    assert.equal(duplicate.httpEtag, '"existing"');
  });

  await t.test('leaves URL, validators and icon generation unchanged when the canonical identity matches', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-304-canonical-unchanged-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const service = new TidingsService(dir, {
      parseFeed: async () => ({
        notModified: true,
        status: 304,
        canonicalFeedUrl: 'https://example.com/feed.xml',
        feedUrl: 'https://example.com/document-declared.xml',
        etag: '',
        lastModified: ''
      })
    });
    await service.init();
    const feed = service.store.upsertFeed({
      category: 'Redirects',
      title: 'Unchanged',
      xmlUrl: 'https://example.com/feed.xml',
      httpEtag: '"same"',
      httpLastModified: 'Sun, 23 Aug 2026 08:00:00 GMT'
    });
    let updates = 0;
    const updateFeedUrl = service.store.updateFeedUrl.bind(service.store);
    service.store.updateFeedUrl = (...args) => {
      updates += 1;
      return updateFeedUrl(...args);
    };

    const result = await service.refreshFeedNow(feed.id, { fetchIcon: false });

    assert.equal(result.notModified, true);
    assert.equal(result.xmlUrl, 'https://example.com/feed.xml');
    assert.equal(feed.httpEtag, '"same"');
    assert.equal(feed.httpLastModified, 'Sun, 23 Aug 2026 08:00:00 GMT');
    assert.equal(updates, 0);
    assert.equal(service.feedIconGenerations.has(feed.id), false);
  });
});

test('refreshFeedNow separates client backoff, server Retry-After and validator lifecycle', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-schedule-state-'));
  let responseMode = 'temporary';
  const server = http.createServer((_request, response) => {
    if (responseMode === 'temporary') {
      response.writeHead(503);
      response.end('temporary');
      return;
    }
    if (responseMode === 'rate-limited') {
      response.writeHead(429, { 'retry-after': '120' });
      response.end('limited');
      return;
    }
    response.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    response.end('<?xml version="1.0"?><rss version="2.0"><channel><title>Fresh</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({
    category: 'Schedule',
    title: 'Scheduled feed',
    xmlUrl: `http://127.0.0.1:${server.address().port}/scheduled.xml`,
    httpEtag: '"old"',
    httpLastModified: 'Sun, 23 Aug 2026 08:00:00 GMT'
  });
  const intervalMs = service.data.settings.general.refreshIntervalMinutes * 60 * 1000;

  await service.refreshFeedNow(feed.id, { fetchIcon: false });
  assert.equal(feed.refreshFailureCount, 1);
  assert.ok(Date.parse(feed.nextRefreshAt) - Date.now() <= intervalMs);
  assert.ok(Date.parse(feed.nextRefreshAt) - Date.now() > intervalMs - 2000);
  assert.equal(feed.serverRetryAt, '');

  responseMode = 'rate-limited';
  await service.refreshFeedNow(feed.id, { fetchIcon: false });
  assert.equal(feed.refreshFailureCount, 2);
  assert.ok(Date.parse(feed.serverRetryAt) - Date.now() > 118_000);

  responseMode = 'success';
  const blocked = await service.refreshFeedNow(feed.id, { fetchIcon: false });
  assert.equal(blocked.skipped, true);
  assert.equal(blocked.serverBackoff, true);
  feed.serverRetryAt = new Date(Date.now() - 1000).toISOString();
  const success = await service.refreshFeedNow(feed.id, { fetchIcon: false });
  assert.equal(success.ok, true);
  assert.equal(feed.httpEtag, '');
  assert.equal(feed.httpLastModified, '');
  assert.equal(feed.refreshFailureCount, 0);
  assert.equal(feed.serverRetryAt, '');
});

test('automatic parser backpressure schedules a quiet retry without marking the feed failed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-parser-backpressure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const feed = service.store.upsertFeed({
    category: 'Schedule',
    title: 'Backpressured feed',
    xmlUrl: 'https://example.com/backpressured.xml',
    status: 'ok',
    nextRefreshAt: ''
  });
  service.parseFeed = async () => {
    const error = new Error('parser admission is full');
    error.code = 'FEED_PARSER_ADMISSION_FULL';
    throw error;
  };

  const startedAt = Date.now();
  const result = await service.refreshFeedNow(feed.id, { source: 'scheduled', fetchIcon: false });

  assert.equal(result.localBackpressure, true);
  assert.ok(Date.parse(feed.refreshRetryAt) >= startedAt + 60_000);
  assert.equal(feed.refreshFailureCount || 0, 0);
  assert.equal(feed.status, 'ok');
  assert.equal(feed.error || '', '');
  assert.equal(service.hasDueAutomaticRefreshWork(startedAt + 30_000), false);
});

test('scoped and implicit manual refreshes cannot bypass a server Retry-After window', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-scoped-server-backoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const blocked = service.store.upsertFeed({
    category: 'Schedule',
    title: 'Blocked',
    xmlUrl: 'https://example.com/blocked.xml',
    serverRetryAt: new Date(Date.now() + 60_000).toISOString()
  });
  const available = service.store.upsertFeed({
    category: 'Schedule',
    title: 'Available',
    xmlUrl: 'https://example.com/available.xml'
  });
  const direct = await service.refreshFeed(blocked.id, { source: 'manual', fetchIcon: false });
  assert.equal(direct.skipped, true);
  assert.equal(direct.serverBackoff, true);
  service.refreshFeedNowUncommitted = async (feedId) => ({ ok: true, feedId });

  assert.deepEqual(await service.refreshAll({ feedIds: [blocked.id], source: 'manual', fetchIcon: false }), []);
  assert.deepEqual(
    (await service.refreshAll({ fetchIcon: false })).map((result) => result.feedId),
    [available.id]
  );
});

test('changing the refresh interval reschedules local feeds and remote accounts from persisted history', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-interval-reschedule-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scheduleChanges = [];
  const service = new TidingsService(dir, {
    onAutomaticRefreshScheduleChanged: (change) => scheduleChanges.push(change)
  });
  await service.init();
  const lastFetchedAt = '2026-08-24T08:00:00.000Z';
  const lastSyncAt = '2026-08-24T08:05:00.000Z';
  const feed = service.store.upsertFeed({
    category: 'Schedule', title: 'Feed', xmlUrl: 'https://example.com/feed.xml',
    nextRefreshAt: '2026-08-25T08:00:00.000Z'
  });
  feed.lastFetchedAt = lastFetchedAt;
  service.store.upsertSyncAccount({
    id: 'sync:test', provider: 'freshrss', displayName: 'Remote',
    serverUrl: 'https://rss.example.com/', username: 'reader', enabled: true,
    lastSyncAt, nextSyncAt: '2026-08-25T08:05:00.000Z'
  });

  service.updateSettings({ general: { refreshIntervalMinutes: 5 } });

  assert.ok(Date.parse(feed.nextRefreshAt) > Date.parse(lastFetchedAt));
  assert.ok(Date.parse(feed.nextRefreshAt) - Date.parse(lastFetchedAt) <= 5 * 60 * 1000);
  const account = service.data.settings.sync.accounts[0];
  assert.ok(Date.parse(account.nextSyncAt) > Date.parse(lastSyncAt));
  assert.ok(Date.parse(account.nextSyncAt) - Date.parse(lastSyncAt) <= 5 * 60 * 1000);
  assert.deepEqual(scheduleChanges, [{ previousIntervalMinutes: 30, currentIntervalMinutes: 5 }]);
  service.updateSettings({ appearance: { theme: 'dark' } });
  assert.equal(scheduleChanges.length, 1);
});

test('config import wakes automatic refresh when it changes the persisted interval', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-import-refresh-interval-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scheduleChanges = [];
  const service = new TidingsService(dir, {
    onAutomaticRefreshScheduleChanged: (change) => scheduleChanges.push(change)
  });
  await service.init();
  const pkg = buildConfigPackage({
    ...service.data,
    settings: {
      ...service.data.settings,
      general: { ...service.data.settings.general, refreshIntervalMinutes: 5 }
    }
  });
  const configPath = path.join(dir, 'refresh-interval-config.json');
  fs.writeFileSync(configPath, JSON.stringify(pkg));

  service.importConfig(configPath);

  assert.equal(service.data.settings.general.refreshIntervalMinutes, 5);
  assert.deepEqual(scheduleChanges, [{ previousIntervalMinutes: 30, currentIntervalMinutes: 5 }]);
});

test('refreshAll keeps an explicit eight-consumer queue full without waiting for a slow feed batch', async () => {
  let port = 0;
  let active = 0;
  let maxActive = 0;
  let slowFeedFinished = false;
  let replenishedBeforeSlowFeed = false;
  const server = http.createServer((req, res) => {
    const feedIndex = Number(req.url.match(/feed-(\d+)/)?.[1] || 0);
    if (feedIndex === 8 && !slowFeedFinished) replenishedBeforeSlowFeed = true;
    active += 1;
    maxActive = Math.max(maxActive, active);
    setTimeout(() => {
      active -= 1;
      if (feedIndex === 0) slowFeedFinished = true;
      const baseUrl = `http://127.0.0.1:${port}`;
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>Concurrent ${req.url}</title><link>${baseUrl}/site${req.url}</link>
          <item><title>Concurrent item ${req.url}</title><link>${baseUrl}/item${req.url}</link><guid>${req.url}</guid></item>
        </channel></rss>`);
    }, feedIndex === 0 ? 400 : 80);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-concurrency-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({ general: { performanceMode: 'performance' } });
    service.data.feeds = [];
    service.data.entries = [];
    service.data.categories = [];
    service.store.save();
    for (let index = 0; index < 25; index += 1) {
      service.store.upsertFeed({
        category: '并发测试',
        title: `Concurrent ${index}`,
        xmlUrl: `http://127.0.0.1:${port}/feed-${index}.xml`,
        htmlUrl: `http://127.0.0.1:${port}/site-${index}`,
        type: 'articles'
      });
    }
    let writeCount = 0;
    let maxReportedInFlight = 0;
    const originalWriteNow = service.store.writeNow.bind(service.store);
    const originalBroadcastRefreshState = service.broadcastRefreshState.bind(service);
    service.store.writeNow = () => {
      writeCount += 1;
      return originalWriteNow();
    };
    service.broadcastRefreshState = (extra) => {
      const state = originalBroadcastRefreshState(extra);
      maxReportedInFlight = Math.max(maxReportedInFlight, state.inFlight || 0);
      return state;
    };

    const startedAt = Date.now();
    const results = await service.refreshAll({
      fetchIcon: false,
      timeoutMs: 2000,
      concurrency: 8,
      perHostConcurrency: 8
    });
    const elapsed = Date.now() - startedAt;
    const snapshot = service.buildSnapshot();
    const customRows = snapshot.feeds.articles.filter((feed) => /^Concurrent/.test(feed.name));

    assert.equal(results.length, 25);
    assert.equal(results.every((item) => item.ok), true);
    assert.equal(maxActive, 8);
    assert.equal(maxReportedInFlight, 8);
    assert.equal(replenishedBeforeSlowFeed, true);
    assert.equal(writeCount, 1);
    assert.ok(elapsed < 900, `expected concurrent refresh under 900ms, got ${elapsed}ms`);
    assert.equal(customRows.length, 25);
    assert.equal(customRows.every((feed) => feed.iconUrl === `http://127.0.0.1:${port}/favicon.ico`), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('concurrent parse results enter the Main commit lane one at a time with a yield before each commit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-commit-lane-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parseResolvers = [];
  const service = new TidingsService(dir, {
    parseFeed: (url) => new Promise((resolve) => { parseResolvers.push({ url, resolve }); })
  });
  await service.init();
  service.store.updateSettings({ general: { performanceMode: 'performance' } });
  service.data.categories = [];
  service.data.entries = [];
  service.data.feeds = Array.from({ length: 3 }, (_, index) => ({
    id: `commit-feed-${index}`,
    title: `Commit feed ${index}`,
    xmlUrl: `https://host-${index}.example/feed.xml`,
    categoryId: ''
  }));
  const events = [];
  const commitReleases = [];
  let commitTurn = 0;
  service.buildRefreshEntryIndex = async (feeds) => new Map(feeds.map((feed) => [feed.id, new Map()]));
  service.waitForRefreshCommitTurn = async () => {
    commitTurn += 1;
    events.push(`yield:${commitTurn}`);
    if (commitTurn <= 3) {
      await new Promise((resolve) => { commitReleases.push(resolve); });
    }
  };
  const originalUpsertEntries = service.store.upsertEntries.bind(service.store);
  service.store.upsertEntries = (feedId, entries, options) => {
    events.push(`commit:${feedId}`);
    assert.equal(options.preparedPersistence, true);
    return originalUpsertEntries(feedId, entries, options);
  };

  const refresh = service.refreshAll({ fetchIcon: false, concurrency: 3 });
  while (parseResolvers.length < 3) await new Promise((resolve) => setImmediate(resolve));
  for (const [index, pending] of parseResolvers.entries()) {
    pending.resolve({
      title: `Parsed ${index}`, feedUrl: pending.url, htmlUrl: '', status: 200,
      entries: [{ id: `commit-entry-${index}`, title: `Entry ${index}`, body: [] }]
    });
  }
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(events, ['yield:1']);
  for (let index = 0; index < 3; index += 1) {
    commitReleases[index]();
    while (events.length < (index + 1) * 2 + (index < 2 ? 1 : 0)) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  const results = await refresh;

  assert.deepEqual(events.slice(0, 6), [
    'yield:1', 'commit:commit-feed-0',
    'yield:2', 'commit:commit-feed-1',
    'yield:3', 'commit:commit-feed-2'
  ]);
  assert.equal(results.every((result) => result.ok), true);
});

test('concurrent parse failures enter the Main commit lane one at a time with a yield before each commit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-failure-commit-lane-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parseRejectors = [];
  const service = new TidingsService(dir, {
    parseFeed: (url) => new Promise((_resolve, reject) => { parseRejectors.push({ url, reject }); })
  });
  await service.init();
  service.store.updateSettings({ general: { performanceMode: 'performance' } });
  service.data.categories = [];
  service.data.entries = [];
  service.data.feeds = Array.from({ length: 3 }, (_, index) => ({
    id: `failure-feed-${index}`,
    title: `Failure feed ${index}`,
    xmlUrl: `https://failure-${index}.example/feed.xml`,
    categoryId: '',
    refreshFailureCount: 0
  }));
  const events = [];
  const commitReleases = [];
  let commitTurn = 0;
  service.buildRefreshEntryIndex = async (feeds) => new Map(feeds.map((feed) => [feed.id, new Map()]));
  service.waitForRefreshCommitTurn = async () => {
    commitTurn += 1;
    events.push(`yield:${commitTurn}`);
    if (commitTurn <= 3) {
      await new Promise((resolve) => { commitReleases.push(resolve); });
    }
  };
  const originalRecordFeedError = service.recordFeedError.bind(service);
  service.recordFeedError = (feed, error, context) => {
    events.push(`commit:${feed.id}`);
    return originalRecordFeedError(feed, error, context);
  };

  const refresh = service.refreshAll({ fetchIcon: false, concurrency: 3 });
  while (parseRejectors.length < 3) await new Promise((resolve) => setImmediate(resolve));
  for (const pending of parseRejectors) pending.reject(new Error(`failed:${pending.url}`));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(events, ['yield:1']);
  assert.equal(service.data.feeds.every((feed) => feed.refreshFailureCount === 0), true);
  for (let index = 0; index < 3; index += 1) {
    commitReleases[index]();
    while (events.length < (index + 1) * 2 + (index < 2 ? 1 : 0)) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  const results = await refresh;

  assert.deepEqual(events.slice(0, 6), [
    'yield:1', 'commit:failure-feed-0',
    'yield:2', 'commit:failure-feed-1',
    'yield:3', 'commit:failure-feed-2'
  ]);
  assert.equal(results.every((result) => !result.ok), true);
  assert.equal(service.data.feeds.every((feed) => feed.refreshFailureCount === 1), true);
});

test('builds the refresh entry index in foreground-aware bounded chunks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-index-yield-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const feeds = [{ id: 'indexed-feed' }];
  service.data.entries = Array.from({ length: 1200 }, (_, index) => ({
    id: `indexed-entry-${index}`,
    feedId: index % 2 ? 'other-feed' : 'indexed-feed'
  }));
  let yielded = 0;
  service.waitForRefreshCommitTurn = async () => { yielded += 1; };

  const entryIndex = await service.buildRefreshEntryIndex(feeds);

  assert.ok(yielded > 1);
  assert.equal(entryIndex.size, 1);
  assert.equal(entryIndex.get('indexed-feed').size, 600);
});

test('commits feed validators through one feed index instead of repeated linear searches', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-validator-index-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  service.data.feeds = Array.from({ length: 300 }, (_, index) => ({
    id: `validator-index-${index}`,
    xmlUrl: `https://example.com/${index}.xml`,
    httpEtag: `old-${index}`
  }));
  service.store.save = () => {};
  let linearSearches = 0;
  const nativeFind = service.data.feeds.find.bind(service.data.feeds);
  service.data.feeds.find = (...args) => { linearSearches += 1; return nativeFind(...args); };

  service.commitFeedValidators(service.data.feeds.map((feed, index) => ({
    feedId: feed.id, xmlUrl: feed.xmlUrl, patch: { httpEtag: `new-${index}` }
  })));

  assert.equal(linearSearches, 0);
  assert.equal(service.data.feeds.every((feed, index) => feed.httpEtag === `new-${index}`), true);
});

test('refreshAll uses four feed workers in low-usage mode by default', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-low-default-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.feeds = Array.from({ length: 16 }, (_, index) => ({
    id: `low-default-feed-${index}`,
    title: `Low default ${index}`,
    xmlUrl: `https://host-${index}.example/feed.xml`,
    categoryId: ''
  }));
  service.data.entries = [];
  let active = 0;
  let maxActive = 0;
  service.refreshFeed = async (feedId) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 80));
    active -= 1;
    return { ok: true, feedId };
  };

  const results = await service.refreshAll({ fetchIcon: false });

  assert.equal(results.length, 16);
  assert.equal(maxActive, 4);
});

test('refreshAll caps one host at one worker in low-usage mode by default', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-low-default-host-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.feeds = Array.from({ length: 9 }, (_, index) => ({
    id: `low-default-host-feed-${index}`,
    title: `Low default host ${index}`,
    xmlUrl: `https://low-default.example/feed-${index}.xml`,
    categoryId: ''
  }));
  service.data.entries = [];
  let active = 0;
  let maxActive = 0;
  service.refreshFeed = async (feedId) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return { ok: true, feedId };
  };

  await service.refreshAll({ fetchIcon: false });

  assert.equal(maxActive, 1);
});

test('refreshAll applies the low and performance per-host limits', async () => {
  for (const [performanceMode, expected] of [['low', 1], ['performance', 1]]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tidings-service-refresh-${performanceMode}-host-`));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({ general: { performanceMode } });
    service.data.feeds = Array.from({ length: 8 }, (_, index) => ({
      id: `${performanceMode}-host-feed-${index}`,
      title: `${performanceMode} host ${index}`,
      xmlUrl: `https://${performanceMode}.example/feed-${index}.xml`,
      categoryId: ''
    }));
    service.data.entries = [];
    let active = 0;
    let maxActive = 0;
    service.refreshFeed = async (feedId) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return { ok: true, feedId };
    };

    await service.refreshAll({ fetchIcon: false });

    assert.equal(maxActive, expected);
  }
});

test('refreshAll uses four feed workers in performance mode by default', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-performance-'));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({ general: { performanceMode: 'performance' } });
  service.data.feeds = Array.from({ length: 16 }, (_, index) => ({
    id: `performance-feed-${index}`,
    title: `Performance ${index}`,
    xmlUrl: `https://performance-host-${index}.example/feed.xml`,
    categoryId: ''
  }));
  service.data.entries = [];
  let active = 0;
  let maxActive = 0;
  service.refreshFeed = async (feedId) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 80));
    active -= 1;
    return { ok: true, feedId };
  };

  const results = await service.refreshAll({ fetchIcon: false });

  assert.equal(results.length, 16);
  assert.equal(maxActive, 4);
});

test('refreshAll uses four feed workers in low usage mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-low-'));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({ general: { performanceMode: 'low' } });
  service.data.feeds = Array.from({ length: 16 }, (_, index) => ({
    id: `low-feed-${index}`,
    title: `Low ${index}`,
    xmlUrl: `https://low-host-${index}.example/feed.xml`,
    categoryId: ''
  }));
  service.data.entries = [];
  let active = 0;
  let maxActive = 0;
  service.refreshFeed = async (feedId) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 80));
    active -= 1;
    return { ok: true, feedId };
  };

  await service.refreshAll({ fetchIcon: false });

  assert.equal(maxActive, 4);
});

test('refreshAll shares one producer-consumer queue and caps concurrent requests per host', async () => {
  const originalFetch = global.fetch;
  const activeByHost = new Map();
  const requestsByUrl = new Map();
  let active = 0;
  let maxActive = 0;
  let maxPerHost = 0;
  let slowRequestUrl = '';
  let slowRequestFinished = false;
  let replenishedBeforeSameHostSlowFeeds = false;
  global.fetch = async (url) => {
    const parsed = new URL(url);
    const host = parsed.hostname;
    requestsByUrl.set(url, (requestsByUrl.get(url) || 0) + 1);
    active += 1;
    activeByHost.set(host, (activeByHost.get(host) || 0) + 1);
    maxActive = Math.max(maxActive, active);
    maxPerHost = Math.max(maxPerHost, activeByHost.get(host));
    slowRequestUrl ||= url;
    if (requestsByUrl.size > 6 && !slowRequestFinished) replenishedBeforeSameHostSlowFeeds = true;
    const slow = url === slowRequestUrl;
    await new Promise((resolve) => setTimeout(resolve, slow ? 800 : 30));
    if (slow) slowRequestFinished = true;
    active -= 1;
    activeByHost.set(host, activeByHost.get(host) - 1);
    return mockFetchResponse(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>${host}</title><link>https://${host}/</link>
        <item><title>${parsed.pathname}</title><link>https://${host}/item${parsed.pathname}</link><guid>${parsed.pathname}</guid></item>
      </channel></rss>`, {
      url,
      contentType: 'application/rss+xml; charset=utf-8'
    });
  };

  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-host-queue-'));
    const service = new TidingsService(dir);
    service.init();
    service.store.updateSettings({ general: { performanceMode: 'balanced' } });
    service.data.feeds = [];
    service.data.entries = [];
    service.data.categories = [];
    for (let index = 0; index < 12; index += 1) {
      const host = ['a.example', 'b.example', 'c.example'][Math.floor(index / 4)];
      service.store.upsertFeed({
        category: '同域队列',
        title: `${host} ${index}`,
        xmlUrl: `https://${host}/feed-${index % 4}.xml`,
        type: 'articles'
      });
    }

    const first = service.refreshAll({
      concurrency: 6,
      perHostConcurrency: 2,
      fetchIcon: false,
      timeoutMs: 2000
    });
    const second = service.refreshAll({
      concurrency: 6,
      perHostConcurrency: 2,
      fetchIcon: false,
      timeoutMs: 2000
    });
    const [firstResults, secondResults] = await Promise.all([first, second]);

    assert.deepEqual(secondResults, firstResults);
    assert.equal(firstResults.length, 12);
    assert.equal(firstResults.every((result) => result.ok), true);
    assert.equal(maxActive, 6);
    assert.equal(maxPerHost, 2);
    assert.equal(replenishedBeforeSameHostSlowFeeds, true);
    assert.equal([...requestsByUrl.values()].every((count) => count === 1), true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('automatic refresh operation coalesces metadata writes across bounded batches', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-auto-save-batch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  let writes = 0;
  const originalWriteNow = service.store.writeNow.bind(service.store);
  service.store.writeNow = () => { writes += 1; return originalWriteNow(); };

  const operationId = service.beginAutomaticRefreshOperation({ scope: 'all', source: 'scheduled', total: 0 });
  service.store.save();
  service.store.save();
  assert.equal(writes, 0);
  await service.finishAutomaticRefreshOperation(operationId);
  assert.equal(writes, 1);
  assert.equal(service.store.saveBatchDepth, 0);
});

test('automatic refresh operation pauses ordinary icon retry and reschedules it after finishing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-auto-icon-retry-pause-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  if (service.feedIconRetryTimer) clearTimeout(service.feedIconRetryTimer);
  service.feedIconRetryTimer = null;
  service.data.feeds = [{
    id: 'auto-icon-retry',
    title: 'Automatic icon retry',
    xmlUrl: 'https://example.com/auto-icon.xml',
    categoryId: '',
    iconUrl: '',
    iconRetryAt: new Date(Date.now() - 1000).toISOString()
  }];
  let retryStarts = 0;
  let resolveRetryStarted;
  const retryStarted = new Promise((resolve) => { resolveRetryStarted = resolve; });
  service.refreshFeedIcons = async () => {
    retryStarts += 1;
    resolveRetryStarted();
    return { total: 1, ok: 0 };
  };

  service.scheduleFeedIconRetry();
  assert.notEqual(service.feedIconRetryTimer, null);
  const operationId = service.beginAutomaticRefreshOperation({ scope: 'all', source: 'scheduled', total: 0 });
  assert.equal(service.feedIconRetryTimer, null);
  service.scheduleFeedIconRetry();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(retryStarts, 0);

  await service.finishAutomaticRefreshOperation(operationId);
  await Promise.race([
    retryStarted,
    new Promise((_, reject) => setTimeout(() => reject(new Error('icon retry was not rescheduled')), 1000))
  ]);
  assert.equal(retryStarts, 1);
});

test('manual full refresh operation pauses ordinary icon retry without blocking priority icons', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-manual-icon-retry-pause-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  if (service.feedIconRetryTimer) clearTimeout(service.feedIconRetryTimer);
  service.feedIconRetryTimer = null;
  service.data.feeds = [{
    id: 'manual-icon-retry',
    title: 'Manual icon retry',
    xmlUrl: 'https://example.com/manual-icon.xml',
    categoryId: '',
    iconUrl: '',
    iconRetryAt: new Date(Date.now() - 1000).toISOString()
  }];
  let retryStarts = 0;
  service.refreshFeedIcons = async () => { retryStarts += 1; return { total: 1, ok: 0 }; };
  service.prioritizeFeedIcon = async () => ({ ok: true, feedId: 'manual-icon-retry' });

  service.scheduleFeedIconRetry();
  assert.notEqual(service.feedIconRetryTimer, null);
  const operationId = service.beginRefreshOperation({ scope: 'all', source: 'manual', total: 1 });
  assert.equal(service.feedIconRetryTimer, null);
  service.scheduleFeedIconRetry();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(retryStarts, 0);
  assert.equal((await service.prioritizeFeedIcon('manual-icon-retry')).ok, true);

  service.finishRefreshOperation(operationId);
  const deadline = Date.now() + 1000;
  while (!retryStarts && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(retryStarts, 1);
});

test('automatic remote batches defer Dock updates until the outer pump finishes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-auto-remote-dock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  service.canSyncAccounts = () => true;
  service.listSyncAccounts = () => [{
    id: 'remote-account', enabled: true, nextSyncAt: '', serverRetryAt: ''
  }];
  const syncCalls = [];
  service.syncAccountNow = async (accountId, options) => {
    syncCalls.push({ accountId, options });
    return { pulled: { items: 0, insertedEntries: 0 } };
  };
  let dockCalls = 0;
  service.updateDockBadge = async () => { dockCalls += 1; };
  const operationId = service.beginAutomaticRefreshOperation({ scope: 'all', source: 'scheduled', total: 0 });

  const results = await service.refreshAll({
    source: 'scheduled', refreshOperationId: operationId, deferDockBadge: true
  });
  assert.equal(results.length, 1);
  assert.deepEqual(syncCalls, [{
    accountId: 'remote-account', options: { source: 'scheduled', deferDockBadge: true }
  }]);
  assert.equal(dockCalls, 0);
  await service.finishAutomaticRefreshOperation(operationId);
  assert.equal(dockCalls, 1);
});

test('refreshAll does not wait for slow favicon caching', async () => {
  let port = 0;
  const server = http.createServer((req, res) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (req.url === '/favicon.ico') {
      setTimeout(() => {
        res.setHeader('content-type', 'image/png');
        res.end(ONE_PIXEL_PNG);
      }, 900);
      return;
    }
    setTimeout(() => {
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>Fast Content</title><link>${baseUrl}/site</link>
          <item><title>Fast content item</title><link>${baseUrl}/item</link><guid>fast-content-item</guid></item>
        </channel></rss>`);
    }, 100);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-refresh-fast-content-'));
    const service = new TidingsService(dir);
    service.init();
    service.data.feeds = [];
    service.data.entries = [];
    service.data.categories = [];
    service.store.save();
    service.store.upsertFeed({
      category: '提速测试',
      title: 'Fast Content',
      xmlUrl: `http://127.0.0.1:${port}/feed.xml`,
      htmlUrl: `http://127.0.0.1:${port}/site`,
      type: 'articles'
    });
    let resolveIconChanged;
    const iconChanged = new Promise((resolve) => { resolveIconChanged = resolve; });
    const broadcastFeedIconChanged = service.broadcastFeedIconChanged.bind(service);
    service.broadcastFeedIconChanged = (feed) => {
      const payload = broadcastFeedIconChanged(feed);
      resolveIconChanged(payload);
      return payload;
    };

    const startedAt = Date.now();
    const results = await service.refreshAll({ concurrency: 1, fetchIcon: true, iconTimeoutMs: 1200, timeoutMs: 2000 });
    const elapsed = Date.now() - startedAt;

    assert.equal(results.length, 1);
    assert.equal(results[0].ok, true);
    assert.ok(elapsed < 450, `refresh waited for favicon, elapsed ${elapsed}ms`);
    const change = await Promise.race([
      iconChanged,
      new Promise((_, reject) => setTimeout(() => reject(new Error('favicon completion was not broadcast')), 1600))
    ]);
    assert.equal(change.feedId, service.data.feeds[0].id);
    assert.match(change.iconUrl, /^data:image\/png;base64,/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('starts bounded favicon work as each feed finishes instead of waiting for the slowest feed', async () => {
  let port = 0;
  let slowFeedFinished = false;
  let iconRequestedBeforeSlowFeed = false;
  const server = http.createServer((req, res) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (req.url === '/favicon.ico') {
      if (!slowFeedFinished) iconRequestedBeforeSlowFeed = true;
      res.setHeader('content-type', 'image/png');
      res.end(ONE_PIXEL_PNG);
      return;
    }
    const slow = req.url === '/slow.xml';
    setTimeout(() => {
      if (slow) slowFeedFinished = true;
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>${slow ? 'Slow' : 'Fast'} Feed</title><link>${baseUrl}/site</link>
          <item><title>${slow ? 'Slow' : 'Fast'} item</title><link>${baseUrl}/${slow ? 'slow' : 'fast'}-item</link><guid>${slow ? 'slow' : 'fast'}-item</guid></item>
        </channel></rss>`);
    }, slow ? 700 : 40);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-pipeline-'));
    const service = new TidingsService(dir);
    service.init();
    service.data.feeds = [];
    service.data.entries = [];
    service.data.categories = [];
    service.store.save();
    for (const name of ['fast', 'slow']) {
      service.store.upsertFeed({
        category: '图标流水线',
        title: `${name} feed`,
        xmlUrl: `http://127.0.0.1:${port}/${name}.xml`,
        type: 'articles'
      });
    }

    const results = await service.refreshAll({
      concurrency: 2,
      perHostConcurrency: 2,
      iconConcurrency: 2,
      iconTimeoutMs: 500,
      timeoutMs: 1500
    });

    assert.equal(results.every((result) => result.ok), true);
    assert.equal(iconRequestedBeforeSlowFeed, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('releases the background icon batch when a feed refresh aborts the producer queue', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-aborted-refresh-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.categories = [{ id: 'icons', name: 'Icons', order: 0 }];
  service.data.feeds = Array.from({ length: 30 }, (_, index) => ({
    id: `aborted-icon-${index}`,
    categoryId: 'icons',
    title: `Aborted icon ${index}`,
    xmlUrl: `https://example.com/aborted-icon-${index}.xml`,
    iconUrl: '',
    iconRetryAt: ''
  }));
  service.data.entries = [];
  let refreshCalls = 0;
  service.refreshFeed = async (feedId) => {
    refreshCalls += 1;
    if (refreshCalls === 1) throw new Error('producer aborted');
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { ok: true, feedId };
  };
  service.refreshFeedIcon = async (feed) => ({ ok: false, feedId: feed.id });

  await assert.rejects(
    service.refreshAll({ concurrency: 4, iconConcurrency: 2 }),
    /producer aborted/
  );
  await Promise.race([
    service.waitForCurrentFeedIconTasks(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('background icon batch stayed pending')), 1000))
  ]);

  assert.equal(service.feedIconBatchTasks.size, 0);
});

test('keeps background icon requests in feed display order', async () => {
  let port = 0;
  let firstFeedFinished = false;
  let laterIconStartedEarly = false;
  const server = http.createServer((req, res) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (req.url === '/favicon.ico') {
      res.setHeader('content-type', 'image/png');
      res.end(ONE_PIXEL_PNG);
      return;
    }
    const first = req.url === '/first.xml';
    setTimeout(() => {
      if (first) firstFeedFinished = true;
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>${first ? 'First' : 'Later'} Feed</title><link>${baseUrl}/site</link>
          <item><title>${first ? 'First' : 'Later'} item</title><link>${baseUrl}/${first ? 'first' : 'later'}-item</link><guid>${first ? 'first' : 'later'}-item</guid></item>
        </channel></rss>`);
    }, first ? 300 : 20);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-order-'));
    const service = new TidingsService(dir);
    service.init();
    service.data.feeds = [];
    service.data.entries = [];
    service.data.categories = [];
    service.store.save();
    const feeds = ['first', 'later'].map((name) => service.store.upsertFeed({
      category: '顺序测试',
      title: `${name} feed`,
      xmlUrl: `http://127.0.0.1:${port}/${name}.xml`,
      type: 'articles'
    }));
    const iconOrder = [];
    const refreshFeedIcon = service.refreshFeedIcon.bind(service);
    service.refreshFeedIcon = async (feed, options) => {
      iconOrder.push(feed.id);
      if (feed.id === feeds[1].id && !firstFeedFinished) laterIconStartedEarly = true;
      return refreshFeedIcon(feed, options);
    };

    await service.refreshAll({
      concurrency: 2,
      perHostConcurrency: 2,
      iconConcurrency: 2,
      iconTimeoutMs: 500,
      timeoutMs: 1000
    });
    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.deepEqual(iconOrder, feeds.map((feed) => feed.id));
    assert.equal(laterIconStartedEarly, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('gives the first visible feed window a longer background icon timeout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-visible-timeout-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.feeds = Array.from({ length: 21 }, (_, index) => ({
    id: `visible-icon-${index}`,
    title: `Visible icon ${index}`,
    xmlUrl: `https://example.com/feed-${index}.xml`,
    iconUrl: '',
    iconFetchedAt: ''
  }));
  service.data.entries = [];
  const calls = [];
  service.refreshFeed = async (feedId) => ({ ok: true, feedId });
  service.refreshFeedIcon = async (feed, options) => {
    calls.push({ feedId: feed.id, timeoutMs: options.iconTimeoutMs });
    return { ok: false, feedId: feed.id };
  };

  await service.refreshAll({ fetchIcon: true });
  const deadline = Date.now() + 1000;
  while (calls.length < service.data.feeds.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.equal(calls.length, 21);
  assert.deepEqual(calls.map((call) => call.feedId), service.data.feeds.map((feed) => feed.id));
  assert.equal(calls.slice(0, 20).every((call) => call.timeoutMs === 5000), true);
  assert.equal(calls[20].timeoutMs, 3500);
});

test('keeps automatic icon retries in subscription display order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-retry-order-'));
  const service = new TidingsService(dir);
  service.init();
  const retryAt = new Date(Date.now() - 1000).toISOString();
  service.data.categories = [
    { id: 'second-category', name: 'Second', order: 1 },
    { id: 'first-category', name: 'First', order: 0 }
  ];
  service.data.feeds = [
    { id: 'second-category-first', categoryId: 'second-category' },
    { id: 'first-category-first', categoryId: 'first-category' },
    { id: 'first-category-second', categoryId: 'first-category' }
  ].map((feed) => ({
    ...feed,
    title: feed.id,
    xmlUrl: `https://example.com/${feed.id}.xml`,
    iconUrl: '',
    iconRetryAt: retryAt
  }));
  let resolveRetry;
  const retried = new Promise((resolve) => { resolveRetry = resolve; });
  service.refreshFeedIcons = async (feeds) => {
    resolveRetry(feeds.map((feed) => feed.id));
    return { total: feeds.length, ok: feeds.length };
  };

  service.scheduleFeedIconRetry();
  const order = await Promise.race([
    retried,
    new Promise((_, reject) => setTimeout(() => reject(new Error('automatic icon retry did not run')), 1000))
  ]);

  assert.deepEqual(order, ['first-category-first', 'first-category-second', 'second-category-first']);
});

test('uses category display order for the initial background icon queue', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-initial-display-order-'));
  const service = new TidingsService(dir);
  service.init();
  service.data.categories = [
    { id: 'later-category', name: 'Later', order: 2 },
    { id: 'front-category', name: 'Front', order: 0 }
  ];
  service.data.feeds = [
    { id: 'later-first', categoryId: 'later-category' },
    { id: 'front-first', categoryId: 'front-category' },
    { id: 'front-second', categoryId: 'front-category' }
  ].map((feed) => ({
    ...feed,
    title: feed.id,
    xmlUrl: `https://example.com/${feed.id}.xml`,
    iconUrl: '',
    iconFetchedAt: ''
  }));
  service.data.entries = [];
  const order = [];
  service.refreshFeed = async (feedId) => ({ ok: true, feedId });
  service.refreshFeedIcon = async (feed) => {
    order.push(feed.id);
    return { ok: true, feedId: feed.id };
  };

  await service.refreshAll({ fetchIcon: true, awaitIcons: true });

  assert.deepEqual(order, ['front-first', 'front-second', 'later-first']);
});

test('uses eight bounded workers for bulk feed icon refresh in performance mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-concurrency-'));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({ general: { performanceMode: 'performance' } });
  let active = 0;
  let maxActive = 0;
  service.refreshFeedIcon = async (feed) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 25));
    active -= 1;
    return { ok: true, feedId: feed.id };
  };
  const feeds = Array.from({ length: 12 }, (_, index) => ({ id: `icon-feed-${index}` }));

  const result = await service.refreshFeedIcons(feeds);

  assert.deepEqual(result, { total: 12, ok: 12 });
  assert.equal(maxActive, 8);
});

test('uses four bounded workers for bulk feed icon refresh in balanced mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-balanced-concurrency-'));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({ general: { performanceMode: 'balanced' } });
  let active = 0;
  let maxActive = 0;
  service.refreshFeedIcon = async (feed) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return { ok: true, feedId: feed.id };
  };
  const feeds = Array.from({ length: 8 }, (_, index) => ({ id: `balanced-icon-feed-${index}` }));

  await service.refreshFeedIcons(feeds);

  assert.equal(maxActive, 4);
});

test('does not defer unrelated store writes while bulk icons are loading', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-write-isolation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const feed = service.store.upsertFeed({
    category: 'Icons',
    title: 'Icon write isolation',
    xmlUrl: 'https://example.com/icon-write-isolation.xml',
    type: 'x'
  });
  let releaseIcon;
  const iconGate = new Promise((resolve) => { releaseIcon = resolve; });
  t.after(() => releaseIcon());
  service.refreshFeedIcon = async () => {
    await iconGate;
    return { ok: false, feedId: feed.id };
  };

  const iconTask = service.refreshFeedIcons([feed]);
  await new Promise((resolve) => setImmediate(resolve));
  const revision = service.store.dataRevision;
  service.updateFeed(feed.id, { type: 'articles' });

  assert.equal(service.store.saveBatchDepth, 0);
  assert.equal(service.store.dataRevision, revision + 1);
  assert.equal(service.data.feeds.find((item) => item.id === feed.id).type, 'articles');
  releaseIcon();
  await iconTask;
});

test('uses one bounded worker for bulk feed icon refresh in low usage mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-balanced-concurrency-'));
  const service = new TidingsService(dir);
  service.init();
  service.store.updateSettings({ general: { performanceMode: 'low' } });
  let active = 0;
  let maxActive = 0;
  service.refreshFeedIcon = async (feed) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return { ok: true, feedId: feed.id };
  };
  const feeds = Array.from({ length: 6 }, (_, index) => ({ id: `balanced-icon-feed-${index}` }));

  const result = await service.refreshFeedIcons(feeds);

  assert.deepEqual(result, { total: 6, ok: 6 });
  assert.equal(maxActive, 1);
});

test('lets a selected feed bypass the background icon queue without duplicate requests', async () => {
  let port = 0;
  let releaseFirstIcon;
  const firstIconGate = new Promise((resolve) => { releaseFirstIcon = resolve; });
  let firstIconFinished = false;
  let secondIconRequests = 0;
  const icon = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64'
  );
  const server = http.createServer(async (req, res) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (req.url === '/first-icon.png') {
      await firstIconGate;
      firstIconFinished = true;
      res.setHeader('content-type', 'image/png');
      res.end(icon);
      return;
    }
    if (req.url === '/second-icon.png') {
      secondIconRequests += 1;
      res.setHeader('content-type', 'image/png');
      res.end(icon);
      return;
    }
    if (req.url === '/favicon.ico') {
      res.statusCode = 404;
      res.end();
      return;
    }
    const first = req.url === '/first.xml';
    setTimeout(() => {
      res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>${first ? 'First' : 'Second'} Feed</title><link>${baseUrl}/site</link>
          <image><url>${baseUrl}/${first ? 'first' : 'second'}-icon.png</url><title>Icon</title><link>${baseUrl}/site</link></image>
          <item><title>${first ? 'First' : 'Second'} item</title><link>${baseUrl}/${first ? 'first' : 'second'}-item</link><guid>${first ? 'first' : 'second'}-item</guid></item>
        </channel></rss>`);
    }, first ? 10 : 20);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-priority-'));
    const service = new TidingsService(dir);
    service.init();
    service.data.feeds = [];
    service.data.entries = [];
    service.data.categories = [];
    service.store.save();
    const feeds = ['first', 'second'].map((name) => service.store.upsertFeed({
      category: '图标优先级',
      title: `${name} feed`,
      xmlUrl: `http://127.0.0.1:${port}/${name}.xml`,
      type: 'articles'
    }));

    await service.refreshAll({
      concurrency: 2,
      perHostConcurrency: 2,
      iconConcurrency: 1,
      iconTimeoutMs: 1000,
      timeoutMs: 1500
    });
    const prioritized = await service.prioritizeFeedIcon(feeds[1].id, { iconTimeoutMs: 1000 });

    assert.equal(prioritized.ok, true);
    assert.equal(firstIconFinished, false);
    assert.equal(secondIconRequests, 1);
    assert.match(feeds[1].iconUrl, /^data:image\/png;base64,/);

    releaseFirstIcon();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(secondIconRequests, 1);
  } finally {
    releaseFirstIcon();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reuses an in-flight feed icon task when the same feed is selected', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-priority-reuse-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({
    category: '图标优先级',
    title: 'Reuse icon task',
    xmlUrl: 'https://example.com/reuse-icon.xml',
    type: 'articles'
  });
  let calls = 0;
  let releaseIcon;
  const iconGate = new Promise((resolve) => { releaseIcon = resolve; });
  service.refreshFeedIconNow = async (target) => {
    calls += 1;
    await iconGate;
    target.iconUrl = 'data:image/png;base64,aWNvbg==';
    return { ok: true, feedId: target.id };
  };

  const background = service.refreshFeedIcon(feed, { deferIconSave: true });
  const selected = service.prioritizeFeedIcon(feed.id);
  releaseIcon();
  const [backgroundResult, selectedResult] = await Promise.all([background, selected]);

  assert.equal(backgroundResult.ok, true);
  assert.equal(selectedResult.ok, true);
  assert.equal(calls, 1);
});

test('deduplicates repeated priority clicks without blocking another selected feed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-priority-click-dedupe-'));
  const service = new TidingsService(dir);
  service.init();
  const first = service.store.upsertFeed({
    category: '图标优先级',
    title: 'First priority icon',
    xmlUrl: 'https://example.com/first-priority-icon.xml',
    type: 'articles'
  });
  const second = service.store.upsertFeed({
    category: '图标优先级',
    title: 'Second priority icon',
    xmlUrl: 'https://example.com/second-priority-icon.xml',
    type: 'articles'
  });
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let firstCalls = 0;
  let resolveSecondStarted;
  const secondStarted = new Promise((resolve) => { resolveSecondStarted = resolve; });
  service.refreshFeedIcon = async (feed) => {
    if (feed.id === first.id) {
      firstCalls += 1;
      await firstGate;
    } else {
      resolveSecondStarted();
    }
    return { ok: true, feedId: feed.id };
  };

  const firstClick = service.prioritizeFeedIcon(first.id);
  const repeatedClick = service.prioritizeFeedIcon(first.id);
  const secondClick = service.prioritizeFeedIcon(second.id);
  assert.equal(firstClick, repeatedClick);
  await Promise.race([
    secondStarted,
    new Promise((_, reject) => setTimeout(() => reject(new Error('second selected feed was blocked')), 500))
  ]);
  releaseFirst();
  await Promise.all([firstClick, repeatedClick, secondClick]);

  assert.equal(firstCalls, 1);
});

test('retries a previously failed icon with HTML discovery when its feed is selected', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-priority-retry-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({
    category: '图标优先级',
    title: 'Retry failed icon',
    xmlUrl: 'https://example.com/retry-icon.xml',
    iconFetchedAt: '2026-07-20T00:00:00.000Z',
    type: 'articles'
  });
  let receivedOptions;
  service.refreshFeedIconNow = async (target, options) => {
    receivedOptions = options;
    target.iconUrl = 'data:image/png;base64,aWNvbg==';
    return { ok: true, feedId: target.id };
  };

  const result = await service.prioritizeFeedIcon(feed.id);

  assert.equal(result.ok, true);
  assert.equal(receivedOptions.forceIcon, true);
  assert.equal(receivedOptions.iconDiscoverHtml, true);
  assert.equal(receivedOptions.iconTimeoutMs, 5000);
});

test('does not cache or broadcast an icon after its feed is removed', async () => {
  let port = 0;
  let releaseIcon;
  let iconRequestStarted;
  const iconGate = new Promise((resolve) => { releaseIcon = resolve; });
  const iconStarted = new Promise((resolve) => { iconRequestStarted = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.url === '/favicon.ico') {
      iconRequestStarted();
      await iconGate;
      res.setHeader('content-type', 'image/png');
      res.end(ONE_PIXEL_PNG);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-removed-'));
    const service = new TidingsService(dir);
    service.init();
    const feed = service.store.upsertFeed({
      category: '图标优先级',
      title: 'Removed icon task',
      xmlUrl: `http://127.0.0.1:${port}/feed.xml`,
      htmlUrl: `http://127.0.0.1:${port}/site`,
      type: 'articles'
    });
    let broadcasts = 0;
    service.broadcastFeedIconChanged = () => { broadcasts += 1; };

    const task = service.prioritizeFeedIcon(feed.id, { iconTimeoutMs: 1000 });
    await iconStarted;
    await service.removeFeed(feed.id);
    releaseIcon();
    const result = await task;

    assert.equal(result.removed, true);
    assert.equal(broadcasts, 0);
    assert.equal(service.data.feeds.some((item) => item.id === feed.id), false);
  } finally {
    releaseIcon();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('does not schedule every never-attempted feed icon at startup and activates visible feeds on demand', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-resume-'));
  const writer = new TidingsService(dir);
  await writer.init();
  writer.data.categories = [
    { id: 'later-category', name: 'Later', order: 2 },
    { id: 'front-category', name: 'Front', order: 0 }
  ];
  writer.data.feeds = [
    { id: 'later-feed', categoryId: 'later-category' },
    { id: 'front-feed', categoryId: 'front-category' }
  ].map((feed) => ({
    ...feed,
    title: feed.id,
    xmlUrl: `https://example.com/${feed.id}.xml`,
    iconUrl: '',
    iconFetchedAt: '',
    iconLastAttemptAt: '',
    iconRetryAt: ''
  }));
  writer.store.save();

  const service = new TidingsService(dir);
  service.scheduleFeedIconRetry = () => {};
  await service.init();
  assert.equal(service.data.feeds.every((feed) => !feed.iconRetryAt), true);
  service.signalVisibleFeeds(['front-feed']);
  assert.equal(service.visibleFeedIconRetryIds.has('front-feed'), true);
  assert.equal(service.data.feeds.find((feed) => feed.id === 'front-feed').iconRetryAt, '');
  assert.equal(service.data.feeds.find((feed) => feed.id === 'later-feed').iconRetryAt, '');

  let resolveOrder;
  const scheduled = new Promise((resolve) => { resolveOrder = resolve; });
  service.refreshFeedIcons = async (feeds) => {
    resolveOrder(feeds.map((feed) => feed.id));
    return { total: feeds.length, ok: 0 };
  };
  delete service.scheduleFeedIconRetry;
  service.scheduleFeedIconRetry();
  const order = await Promise.race([
    scheduled,
    new Promise((_, reject) => setTimeout(() => reject(new Error('resumed icon queue did not run')), 1000))
  ]);

  assert.deepEqual(order, ['front-feed']);
});

test('visible feed icon activation schedules immediately without synchronously persisting scroll bursts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-visible-icon-no-save-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  service.data.feeds = Array.from({ length: 3 }, (_, index) => ({
    id: `visible-icon-${index}`,
    title: `Visible icon ${index}`,
    xmlUrl: `https://example.com/visible-icon-${index}.xml`,
    categoryId: '',
    iconUrl: '',
    iconRetryAt: ''
  }));
  let writes = 0;
  service.store.writeNow = () => { writes += 1; };
  let resolveScheduled;
  const scheduled = new Promise((resolve) => { resolveScheduled = resolve; });
  service.refreshFeedIcons = async (feeds) => {
    resolveScheduled(feeds.map((feed) => feed.id));
    return { total: feeds.length, ok: 0 };
  };

  service.signalVisibleFeeds(['visible-icon-0']);
  service.signalVisibleFeeds(['visible-icon-1']);
  service.signalVisibleFeeds(['visible-icon-2']);
  const scheduledFeedIds = await Promise.race([
    scheduled,
    new Promise((_, reject) => setTimeout(() => reject(new Error('visible icon queue did not run')), 1000))
  ]);

  assert.equal(writes, 0);
  assert.deepEqual(new Set(scheduledFeedIds), new Set(['visible-icon-0', 'visible-icon-1', 'visible-icon-2']));
  assert.deepEqual([...service.visibleFeedIconRetryIds], [
    'visible-icon-0',
    'visible-icon-1',
    'visible-icon-2'
  ]);
  assert.equal(service.data.feeds.every((feed) => !feed.iconRetryAt), true);
});

test('background icon retries are visible-first and bounded across batches', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-retry-batches-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const retryAt = new Date(Date.now() - 1000).toISOString();
  service.data.feeds = Array.from({ length: 30 }, (_, index) => ({
    id: `icon-batch-${index}`,
    title: `Icon batch ${index}`,
    xmlUrl: `https://example.com/icon-batch-${index}.xml`,
    categoryId: '',
    iconUrl: '',
    iconRetryAt: retryAt
  }));
  service.visibleFeedIds = new Set(['icon-batch-29', 'icon-batch-28']);
  const batches = [];
  service.refreshFeedIcons = async (feeds) => {
    batches.push(feeds.map((feed) => feed.id));
    feeds.forEach((feed) => { feed.iconUrl = 'data:image/png;base64,aWNvbg=='; });
    service.scheduleFeedIconRetry();
    return { total: feeds.length, ok: feeds.length };
  };

  service.scheduleFeedIconRetry();
  const deadline = Date.now() + 1000;
  while (batches.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.deepEqual(batches.map((batch) => batch.length), [24, 6]);
  assert.deepEqual(batches[0].slice(0, 2), ['icon-batch-28', 'icon-batch-29']);
});

test('automatic icon retry waits for manual refresh priority and foreground idle before each request', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-retry-yield-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  await service.init();
  const events = [];
  service.waitForManualRefreshPriority = async () => { events.push('manual-priority'); };
  service.waitForForegroundIdle = async () => { events.push('yield'); };
  service.refreshFeedIcon = async (feed) => { events.push(`icon:${feed.id}`); return { ok: true, feedId: feed.id }; };
  const feeds = Array.from({ length: 3 }, (_, index) => ({ id: `yield-icon-${index}` }));

  await service.refreshFeedIcons(feeds, { source: 'icon-retry', iconConcurrency: 1 });

  assert.deepEqual(events, [
    'manual-priority', 'yield', 'manual-priority', 'icon:yield-icon-0',
    'manual-priority', 'yield', 'manual-priority', 'icon:yield-icon-1',
    'manual-priority', 'yield', 'manual-priority', 'icon:yield-icon-2'
  ]);
});

test('does not commit an icon fetched from a stale source generation', async (t) => {
  let releaseOldIcon;
  let markOldIconStarted;
  const oldIconGate = new Promise((resolve) => { releaseOldIcon = resolve; });
  const oldIconStarted = new Promise((resolve) => { markOldIconStarted = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.url === '/old-icon.png') {
      markOldIconStarted();
      await oldIconGate;
      res.setHeader('content-type', 'image/png');
      res.end(ONE_PIXEL_PNG);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-stale-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const service = new TidingsService(dir);
  await service.init();
  const feed = service.store.upsertFeed({
    accountId: 'account-1', provider: 'freshrss', remoteId: 'feed/stale-icon',
    category: 'Private', title: 'Stale icon',
    xmlUrl: `${baseUrl}/feed.xml`,
    iconSourceUrl: `${baseUrl}/old-icon.png`
  });
  let broadcasts = 0;
  service.broadcastFeedIconChanged = () => { broadcasts += 1; };

  const task = service.refreshFeedIcon(feed, { forceIcon: true, iconTimeoutMs: 1000 });
  await oldIconStarted;
  feed.iconSourceUrl = `${baseUrl}/new-icon.png`;
  feed.iconRetryAt = '2099-01-01T00:00:00.000Z';
  releaseOldIcon();
  const result = await task;

  assert.equal(result.stale, true);
  assert.equal(feed.iconUrl, '');
  assert.equal(feed.iconSourceUrl, `${baseUrl}/new-icon.png`);
  assert.equal(feed.iconRetryAt, '2099-01-01T00:00:00.000Z');
  assert.equal(feed.iconLastAttemptAt || '', '');
  assert.equal(broadcasts, 0);
});

test('does not commit an icon after its source changes from A to B and back to A', async (t) => {
  let releaseOldIcon;
  let markOldIconStarted;
  const oldIconGate = new Promise((resolve) => { releaseOldIcon = resolve; });
  const oldIconStarted = new Promise((resolve) => { markOldIconStarted = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.url === '/a-icon.png') {
      markOldIconStarted();
      await oldIconGate;
      res.setHeader('content-type', 'image/png');
      res.end(ONE_PIXEL_PNG);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-aba-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const service = new TidingsService(dir);
  await service.init();
  service.data.settings.sync.accounts = [{
    id: 'account-1',
    provider: 'freshrss',
    serverUrl: baseUrl,
    username: 'reader',
    enabled: true
  }];
  const feed = service.store.upsertFeed({
    accountId: 'account-1', provider: 'freshrss', remoteId: 'feed/aba-icon',
    category: 'Private', title: 'ABA icon',
    xmlUrl: `${baseUrl}/feed.xml`,
    iconSourceUrl: `${baseUrl}/a-icon.png`
  });
  let broadcasts = 0;
  service.broadcastFeedIconChanged = () => { broadcasts += 1; };

  const task = service.refreshFeedIcon(feed, { forceIcon: true, iconTimeoutMs: 1000 });
  await oldIconStarted;
  service.updateFeed(feed.id, { iconSourceUrl: `${baseUrl}/b-icon.png` });
  service.updateFeed(feed.id, { iconSourceUrl: `${baseUrl}/a-icon.png` });
  releaseOldIcon();
  const result = await task;

  assert.equal(result.stale, true);
  assert.equal(feed.iconUrl, '');
  assert.equal(feed.iconSourceUrl, `${baseUrl}/a-icon.png`);
  assert.equal(feed.iconLastAttemptAt || '', '');
  assert.equal(broadcasts, 0);
});

test('automatically retries a failed background icon without requiring a feed click', async () => {
  const icon = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64'
  );
  let port = 0;
  let requests = 0;
  const server = http.createServer((req, res) => {
    if (req.url !== '/favicon.ico') {
      res.statusCode = 404;
      res.end();
      return;
    }
    requests += 1;
    if (requests === 1) {
      res.statusCode = 503;
      res.end();
      return;
    }
    res.setHeader('content-type', 'image/png');
    res.end(icon);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-icon-once-'));
    const service = new TidingsService(dir);
    service.init();
    service.data.feeds = [];
    service.data.entries = [];
    service.data.categories = [];
    service.store.save();
    const feed = service.store.upsertFeed({
      category: '图标',
      title: 'Missing Icon',
      xmlUrl: `http://127.0.0.1:${port}/missing-icon.xml`,
      htmlUrl: `http://127.0.0.1:${port}/site`,
      type: 'articles'
    });

    const first = await service.refreshFeedIcon(feed, {
      iconDiscoverHtml: false,
      iconRetryDelayMs: 20,
      iconTimeoutMs: 200
    });
    assert.equal(first.ok, false);
    assert.equal(feed.iconFetchedAt || '', '');
    assert.ok(feed.iconLastAttemptAt);
    assert.ok(feed.iconRetryAt);

    const deadline = Date.now() + 2000;
    while (!feed.iconUrl && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.match(feed.iconUrl, /^data:image\/png;base64,/);
    assert.equal(requests, 2);
    assert.equal(feed.iconFailureCount, 0);
    assert.equal(feed.iconRetryAt, '');
    const reloaded = new TidingsService(dir);
    reloaded.init();
    assert.match(reloaded.data.feeds.find((item) => item.id === feed.id)?.iconUrl || '', /^data:image\/png;base64,/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('remote feeds fetch only the FreshRSS-provided icon and never probe the origin', async (t) => {
  const icon = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64'
  );
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/freshrss-icon.png') {
      res.setHeader('content-type', 'image/png');
      res.end(icon);
      return;
    }
    res.statusCode = 500;
    res.end('origin must not be requested');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-remote-icon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TidingsService(dir);
  service.init();
  service.data.feeds = [];
  service.data.entries = [];
  service.data.categories = [];
  service.store.save();
  const feed = service.store.upsertFeed({
    accountId: 'account-1', provider: 'freshrss', remoteId: 'feed/private',
    category: 'Private', title: 'Private feed',
    xmlUrl: `http://127.0.0.1:${port}/private-feed.xml`,
    htmlUrl: `http://127.0.0.1:${port}/private-site`,
    iconSourceUrl: `http://127.0.0.1:${port}/freshrss-icon.png`
  });

  const result = await service.refreshFeedIcon(feed, {
    forceIcon: true,
    iconDiscoverHtml: true,
    iconTimeoutMs: 500
  });

  assert.equal(result.ok, true);
  assert.match(feed.iconUrl, /^data:image\/png;base64,/);
  assert.deepEqual(requests, ['/freshrss-icon.png']);
});

test('clears cached enrichments without deleting AI radar history or user states', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-clear-cache-'));
  const service = new TidingsService(dir);
  service.init();
  const feed = service.store.upsertFeed({
    category: '缓存',
    title: 'Cache Feed',
    xmlUrl: 'https://example.com/cache.xml',
    type: 'articles'
  });
  service.store.upsertEntries(feed.id, [{
    id: 'cache-entry',
    title: 'Cache Entry',
    type: 'articles',
    sourceTitle: 'Cache Feed',
    publishedAt: '2026-07-01T00:00:00.000Z',
    contentHtml: '<article>full</article>',
    fullTextStatus: 'full',
    fullTextVersion: 2,
    fullTextFetchedAt: '2026-07-01T01:00:00.000Z',
    aiSummary: 'summary',
    translations: { English: { title: 'Title', paragraphs: ['Body'] } },
    subtitles: [{ start: 0, text: 'hello' }],
    subtitleStatus: 'ready',
    body: []
  }]);
  service.store.updateEntry('cache-entry', { read: true, starred: true });
  service.store.saveBrief({
    id: 'brief:cache',
    title: 'Cache Radar',
    view: 'articles',
    markdown: '# Cache Radar',
    references: []
  });
  service.store.saveSmokeReport({ status: 'ok' });
  service.imageResultCache.set('fixture', { result: {}, bytes: 7, expiresAt: Date.now() + 1000 });
  service.imageResultCacheBytes = 7;
  let protocolCacheCleared = 0;
  service.clearProtocolImageCache = () => {
    protocolCacheCleared += 1;
    return { clearedEntries: 2, canceled: 3 };
  };

  const result = service.clearCache();
  const entry = service.data.entries.find((item) => item.id === 'cache-entry');
  assert.equal(result.entries, 1);
  assert.equal(entry.contentHtml, '');
  assert.equal(entry.fullTextStatus, '');
  assert.equal(entry.aiSummary, '');
  assert.deepEqual(entry.translations, {});
  assert.deepEqual(entry.subtitles, []);
  assert.equal(entry.subtitleStatus, 'missing');
  assert.equal(entry.read, true);
  assert.equal(entry.starred, true);
  assert.equal(service.data.briefs.some((brief) => brief.id === 'brief:cache'), true);
  assert.equal(service.data.smokeReports.length, 0);
  assert.equal(service.imageResultCache.size, 0);
  assert.equal(service.imageResultCacheBytes, 0);
  assert.equal(protocolCacheCleared, 1);
  assert.equal(result.protocolImageCacheEntries, 2);
  assert.equal(result.protocolImageRequestsCanceled, 3);

  const reloaded = new TidingsService(dir);
  reloaded.init();
  const persisted = reloaded.data.entries.find((item) => item.id === 'cache-entry');
  assert.equal(persisted.contentHtml, '');
  assert.equal(persisted.fullTextStatus, '');
  assert.equal(persisted.fullTextVersion, 0);
  assert.equal(persisted.aiSummary, '');
  assert.deepEqual(persisted.translations, {});
  assert.deepEqual(persisted.subtitles, []);
  assert.equal(persisted.subtitleStatus, 'missing');
  assert.equal(persisted.read, true);
  assert.equal(persisted.starred, true);
});


test('exposes stable runtime error codes for actionable renderer paths', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-error-codes-'));
  const service = new TidingsService(dir);
  service.init();
  assert.throws(() => service.getAiProviderDisclosure('chat'), (error) => error.code === 'AI_PROVIDER_DISABLED');
  assert.throws(() => service.updateFeed('missing', {}), (error) => error.code === 'FEED_NOT_FOUND');
  assert.throws(() => service.entryOrThrow('missing'), (error) => error.code === 'ENTRY_NOT_FOUND');

  const feed = service.store.upsertFeed({ title: 'Feed', xmlUrl: 'https://example.com/feed.xml', type: 'articles' });
  service.store.upsertEntries(feed.id, [{ id: 'entry', title: 'Entry', type: 'pictures', link: 'https://example.com/entry' }]);
  const entry = service.data.entries.find((item) => item.id === 'entry');
  assert.throws(() => service.assertExportable(entry), (error) => error.code === 'EXPORT_UNSUPPORTED');
  await assert.rejects(() => service.exportEntryToObsidian(entry.id), (error) => error.code === 'EXPORT_UNSUPPORTED');

  service.refreshOperations.set('active', {});
  assert.equal(service.markRead(entry.id).read, true);
});

test('streams bounded chat deltas without repeating accumulated content', async () => {
  const originalFetch = global.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-chat-delta-'));
  const service = new TidingsService(dir);
  service.init();
  service.updateSettings({ ai: {
    chatEnabled: true,
    providers: [{ id: 'stream', provider: 'openai-compatible', enabled: true, endpoint: 'https://example.com/v1', apiKey: 'key', model: 'model' }],
    activeProviderId: 'stream',
    sceneProviders: { chat: 'stream' }
  } });
  authorizeAi(service, 'chat');
  const feed = service.store.upsertFeed({ title: 'Feed', xmlUrl: 'https://example.com/feed.xml', type: 'articles' });
  service.store.upsertEntries(feed.id, [{ id: 'chat-entry', title: 'Entry', type: 'articles', link: 'https://example.com/entry', text: '正文'.repeat(300) }]);
  global.fetch = async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"one"}}]}\n\ndata: {"choices":[{"delta":{"content":"two"}}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      }
    })
  });
  const deltas = [];
  try {
    const result = await service.chatStream('chat-entry', 'question', { onToken: (event) => deltas.push(event) });
    assert.equal(result.answer, 'onetwo');
    assert.equal(deltas.map((event) => event.token).join(''), result.answer);
    assert.equal(deltas.every((event) => !Object.hasOwn(event, 'content')), true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('streams summary deltas and persists the final summary once generation completes', async () => {
  const originalFetch = global.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-service-summary-delta-'));
  const service = new TidingsService(dir);
  service.init();
  service.updateSettings({ ai: {
    summaryEnabled: true,
    providers: [{ id: 'stream', provider: 'openai-compatible', enabled: true, endpoint: 'https://example.com/v1', apiKey: 'key', model: 'model' }],
    activeProviderId: 'stream',
    sceneProviders: { summary: 'stream' }
  } });
  authorizeAi(service, 'summary');
  const feed = service.store.upsertFeed({ title: 'Feed', xmlUrl: 'https://example.com/feed.xml', type: 'articles' });
  service.store.upsertEntries(feed.id, [{ id: 'summary-entry', title: 'Entry', type: 'articles', link: 'https://example.com/entry', text: '正文'.repeat(300) }]);
  global.fetch = async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"one"}}]}\n\ndata: {"choices":[{"delta":{"content":"two"}}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      }
    })
  });
  const deltas = [];
  try {
    const result = await service.summarize('summary-entry', { onToken: (event) => deltas.push(event) });
    assert.equal(result.content, 'onetwo');
    assert.equal(deltas.map((event) => event.token).join(''), result.content);
    assert.equal(deltas.every((event) => event.entryId === 'summary-entry'), true);
    assert.equal(service.data.entries.find((entry) => entry.id === 'summary-entry').aiSummary, result.content);
  } finally {
    global.fetch = originalFetch;
  }
});

test('custom radar preserves user sections and citation-free summaries without default repairs', () => {
  const references = [{ ref: 1, title: 'Evidence' }];
  const custom = '# Overview\n\nThree concise sentences.\n\n## My watchlist\n\n- Product change.';
  assert.equal(prepareRadarDeliveryMarkdown(custom, references, 'English', { custom: true }), custom);
  assert.equal(prepareRadarDeliveryMarkdown('## My outline\n\nEvidence [1] [999].', references, 'English', { custom: true }), '## My outline\n\nEvidence [1] .');
  assert.throws(() => prepareRadarDeliveryMarkdown('[999]', references, 'English', { custom: true }), { code: 'AI_EMPTY_RESPONSE' });
});

test('custom radar batching keeps preferences and original references through merge', async () => {
  const ai = require('../../src/main/ai-service');
  const original = ai.briefUnread;
  const calls = [];
  const customPrompt = 'Three paragraphs without citation numbers.';
  ai.briefUnread = async (_settings, input, options) => {
    calls.push({ input, options });
    return { content: options.phase === 'batch' ? `Evidence [${input.references[0].ref}]` : '# Overview\n\nCustom summary.', usage: 3 };
  };
  try {
    const input = buildDailyBriefInput({
      entries: Array.from({ length: 101 }, (_, index) => ({ id: `custom-batch-${index}`, feedId: 'feed', type: 'articles', title: `Distinct product ${index}`, text: `Product ${index} supports offline reading.`, publishedAt: new Date().toISOString() })),
      feeds: [{ id: 'feed', title: 'Evidence' }], categories: [],
      settings: { brief: { style: 'custom', customPrompt }, ai: { outputLanguage: 'English' } }, view: 'articles'
    });
    const result = await TidingsService.prototype.generateRadarMarkdown.call({ data: { settings: {} } }, input, { view: 'articles', viewLabel: 'Articles' });
    assert.deepEqual(calls.map((call) => call.options.phase), ['batch', 'batch', 'merge']);
    assert.ok(calls.every((call) => call.input.modelInput.preferencesSnapshot.customPrompt === customPrompt));
    assert.equal(calls.at(-1).input.references.length, 101);
    assert.equal(calls.at(-1).input.modelInput.batchSummaries.length, 2);
    assert.equal(result.content, '# Overview\n\nCustom summary.');
    assert.equal(result.usage, 9);
    assert.equal(result.batchCount, 2);
  } finally { ai.briefUnread = original; }
});

test('library search pages normalized titles and invalidates results after a write', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-search-pages-'));
  const reader = new TidingsService(dir);
  await reader.init();
  t.after(() => {
    reader.beginShutdown();
    reader.store.entryStateDb?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const feed = reader.store.upsertFeed({ title: 'Daily', xmlUrl: 'https://example.org/daily.xml' });
  reader.store.upsertEntries(feed.id, Array.from({ length: 225 }, (_, i) => ({
    id: 'page-' + i, title: 'ＡＰＩ ' + i, type: 'articles',
    link: 'https://example.org/page/' + i, publishedAt: new Date(1700000000000 - i * 60000).toISOString()
  })));
  const query = { type: 'articles', query: 'api', limit: 100 };
  const pages = [0, 100, 200].map((offset) => reader.searchLibrary({ ...query, offset }));
  assert.deepEqual(pages.map((page) => page.items.length), [100, 100, 25]);
  assert.equal(new Set(pages.flatMap((page) => page.items.map((item) => item.id))).size, 225);
  assert.equal(pages[2].items.at(-1).id, 'page-224');
  reader.store.updateEntry('page-224', { title: 'Other' });
  const result = reader.searchLibrary({ ...query, offset: 200 });
  assert.equal(result.total, 224);
  assert.notEqual(result.revision, pages[2].revision);
  assert.equal(reader.searchLibrary({ ...query, offset: 500 }).items.length, 0);
});
