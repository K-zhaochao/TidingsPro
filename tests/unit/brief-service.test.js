const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildDailyBriefInput,
  compactDailyBriefInput,
  buildBriefBatchInput,
  buildBriefMergeInput,
  buildBriefRepairInput,
  briefTitle
} = require('../../src/main/brief-service');

test('compacts oversized AI radar payload without stale forum metadata', () => {
  const feed = { id: 'forum-feed', title: 'HN', categoryId: 'cat-forum', type: 'x' };
  const category = { id: 'cat-forum', name: '论坛', order: 0 };
  const longText = '很长的评论内容'.repeat(600);
  const entries = Array.from({ length: 12 }, (_, index) => ({
    id: `forum-${index}`,
    feedId: feed.id,
    type: 'x',
    title: `AI 编程工具讨论 ${index}`,
    sourceTitle: 'HN',
    link: `https://news.ycombinator.com/item?id=${index}`,
    summary: `42 comments ${longText}`,
    text: longText,
    publishedAt: `2026-07-01T0${index % 9}:00:00.000Z`
  }));
  const input = buildDailyBriefInput({
    entries,
    feeds: [feed],
    categories: [category],
    settings: {
      brief: {
        maxUnread: 12,
        maxTopics: 5,
        maxDeepItems: 8,
        focusTopics: ['AI 编程'],
        forumCommentEnhancement: true
      }
    },
    view: 'x'
  });
  input.references.forEach((ref) => {
    ref.commentEnrichment = {
      status: 'failed',
      source: 'hackernews',
      error: longText,
      topComments: [longText, longText, longText, longText]
    };
  });
  input.modelInput.forumEnhancement = {
    attempted: input.references.length,
    enhanced: 0,
    failures: input.references.map((ref) => ({ ref: ref.ref, error: longText }))
  };

  compactDailyBriefInput(input, 4000);

  assert.ok(JSON.stringify(input.modelInput).length <= 4000);
  assert.ok(input.references.length <= 5);
  assert.equal(input.modelInput.forumEnhancement.attempted, input.references.length);
  assert.deepEqual(
    input.modelInput.forumEnhancement.failures.map((failure) => failure.ref),
    input.references.map((ref) => ref.ref)
  );
});

test('keeps analysis limit even when unread titles repeat', () => {
  const feed = { id: 'forum-feed', title: 'V2EX 技术', categoryId: 'cat-forum', type: 'x' };
  const category = { id: 'cat-forum', name: '论坛', order: 0 };
  const entries = Array.from({ length: 80 }, (_, index) => ({
    id: `duplicate-forum-${index}`,
    feedId: feed.id,
    type: 'x',
    title: index < 60 ? '同一个讨论标题' : `独立讨论 ${index}`,
    sourceTitle: 'V2EX 技术',
    link: `https://www.v2ex.com/t/${index}`,
    summary: `第 ${index} 条讨论摘要`,
    text: `第 ${index} 条讨论正文`,
    publishedAt: `2026-07-01T${String(index % 24).padStart(2, '0')}:00:00.000Z`
  }));

  const input = buildDailyBriefInput({
    entries,
    feeds: [feed],
    categories: [category],
    settings: { brief: { maxUnread: 50, maxDeepItems: 8 } },
    view: 'x'
  });

  assert.equal(input.stats.unreadTotal, 80);
  assert.equal(input.references.length, 50);
  assert.equal(input.stats.analyzed, 50);
  assert.equal(input.stats.skipped, 30);
});

test('uses the 400 default and reports a configured 500 against all 916 unread items', () => {
  const feeds = [
    { id: 'articles', title: 'Articles', categoryId: 'category', type: 'articles' },
    { id: 'community', title: 'Community', categoryId: 'category', type: 'x' },
    { id: 'pictures', title: 'Pictures', categoryId: 'category', type: 'pictures' },
    { id: 'videos', title: 'Videos', categoryId: 'category', type: 'videos' }
  ];
  const category = { id: 'category', name: '测试', order: 0 };
  const specs = [
    ['articles', 'articles', 768],
    ['community', 'x', 76],
    ['pictures', 'pictures', 71],
    ['videos', 'videos', 1]
  ];
  const entries = specs.flatMap(([feedId, type, count]) => Array.from({ length: count }, (_, index) => ({
    id: `${type}-${index}`,
    feedId,
    type,
    title: `${type} unread ${index}`,
    sourceTitle: type,
    link: `https://example.com/${type}/${index}`,
    summary: `第 ${index} 条未读内容`,
    text: `第 ${index} 条未读正文`,
    publishedAt: new Date(Date.UTC(2026, 6, 16) - index * 1000).toISOString()
  })));

  const defaultInput = buildDailyBriefInput({
    entries,
    feeds,
    categories: [category],
    settings: {},
    view: 'all'
  });
  assert.equal(defaultInput.preferencesSnapshot.maxUnread, 400);
  assert.equal(defaultInput.stats.analyzed, 400);
  assert.equal(defaultInput.stats.unreadTotal, 916);
  assert.equal(defaultInput.stats.skipped, 516);
  assert.equal(defaultInput.modelInput.outputTargets.worthReadingTarget, 16);
  assert.equal(defaultInput.modelInput.outputTargets.worthReadingMinimum, 11);
  assert.equal(defaultInput.modelInput.deepReads.length, 16);
  assert.equal(defaultInput.references.some((reference) => ['pictures', 'videos'].includes(reference.type)), false);

  const configuredInput = buildDailyBriefInput({
    entries,
    feeds,
    categories: [category],
    settings: { brief: { maxUnread: 500 } },
    view: 'all'
  });
  assert.equal(configuredInput.preferencesSnapshot.maxUnread, 500);
  assert.equal(configuredInput.stats.analyzed, 500);
  assert.equal(configuredInput.stats.unreadTotal, 916);
  assert.equal(configuredInput.stats.skipped, 416);
});

test('marks title-only radar evidence so the model cannot invent use cases', () => {
  const feed = { id: 'hn-feed', title: 'HN', categoryId: 'cat-tech', type: 'articles' };
  const category = { id: 'cat-tech', name: '技术', order: 0 };
  const entries = [
    {
      id: 'title-only',
      feedId: feed.id,
      type: 'articles',
      title: 'Apple acquires observability startup SigScalr',
      sourceTitle: '9to5mac.com',
      summary: 'Hacker News 热度 14，评论 0。 来源：9to5mac.com。',
      text: 'Hacker News 热度 14，评论 0。 来源：9to5mac.com。',
      publishedAt: '2026-07-15T08:00:00.000Z'
    },
    {
      id: 'rich-excerpt',
      feedId: feed.id,
      type: 'articles',
      title: 'A detailed engineering report',
      sourceTitle: 'example.com',
      summary: '这篇工程报告解释了具体架构、约束条件、实现步骤和已验证结果，并给出了足够长的正文摘录供事实核验。'.repeat(3),
      text: '这篇工程报告解释了具体架构、约束条件、实现步骤和已验证结果，并给出了足够长的正文摘录供事实核验。'.repeat(3),
      publishedAt: '2026-07-15T09:00:00.000Z'
    },
    {
      id: 'full-text',
      feedId: feed.id,
      type: 'articles',
      title: 'A fully extracted engineering report',
      sourceTitle: 'example.com',
      summary: '这是 feed 中的简短摘要。',
      text: '全文抽取结果详细说明了具体架构、适用版本、运行边界、实施步骤和验证结果。'.repeat(4),
      fullTextStatus: 'full',
      publishedAt: '2026-07-15T10:00:00.000Z'
    }
  ];

  const input = buildDailyBriefInput({ entries, feeds: [feed], categories: [category], settings: {}, view: 'articles' });
  const byId = new Map(input.references.map((ref) => [ref.id, ref]));

  assert.equal(byId.get('title-only').evidenceLevel, 'title_only');
  assert.equal(byId.get('rich-excerpt').evidenceLevel, 'excerpt');
  assert.equal(byId.get('full-text').evidenceLevel, 'full_text');
});

test('uses adaptive Radar structure targets below 180 items and strict targets from 180 items', () => {
  const feed = { id: 'adaptive-feed', title: 'Adaptive', categoryId: 'cat-tech', type: 'articles' };
  const category = { id: 'cat-tech', name: '技术', order: 0 };
  const entries = Array.from({ length: 180 }, (_, index) => ({
    id: `adaptive-${index}`,
    feedId: feed.id,
    type: 'articles',
    title: `工程信号 ${index}`,
    sourceTitle: 'Adaptive',
    summary: `第 ${index} 条详细记录了具体工程变化、适用版本、运行边界和验证结果。`,
    text: `第 ${index} 条详细记录了具体工程变化、适用版本、运行边界和验证结果。`,
    publishedAt: new Date(Date.UTC(2026, 6, 18) - index * 1000).toISOString()
  }));
  const build = (maxUnread) => buildDailyBriefInput({
    entries,
    feeds: [feed],
    categories: [category],
    settings: { brief: { maxUnread } },
    view: 'articles',
    limit: maxUnread
  }).modelInput.outputTargets;

  const short = build(50);
  assert.equal(short.topicRange, '1-4');
  assert.equal(short.signalRange, '1-4');
  assert.equal(short.themeMinimum, 1);
  assert.equal(short.themeMaximum, 4);
  assert.equal(short.signalsMatchThemes, true);
  assert.equal(short.allowStrongSingletonTheme, true);
  assert.deepEqual(short.singletonEvidenceLevels, ['excerpt', 'full_text']);
  assert.equal(short.h1ThemeCoverage, 'min(2, actualThemeCount)');
  assert.ok(short.rules.some((rule) => /singleton|single.*theme|单条证据主题/i.test(rule)));

  const boundary = build(180);
  assert.equal(boundary.topicRange, '3-5');
  assert.equal(boundary.signalRange, '3-5');
  assert.equal(boundary.themeMinimum, 3);
  assert.equal(boundary.themeMaximum, 5);
  assert.equal(boundary.allowStrongSingletonTheme, false);
});

test('does not classify cryptographic security research as crypto content', () => {
  const feed = { id: 'security-feed', title: 'Security', categoryId: 'cat-tech', type: 'articles' };
  const category = { id: 'cat-tech', name: '技术', order: 0 };
  const entries = [
    {
      id: 'cryptographic-research',
      feedId: feed.id,
      title: 'Cryptographic flaws leak camera GPS coordinates',
      summary: 'Researchers explain cryptography weaknesses in a camera protocol.',
      publishedAt: '2026-07-18T08:00:00.000Z'
    },
    {
      id: 'crypto-market',
      feedId: feed.id,
      title: 'Crypto and Web3 market update',
      summary: 'Cryptocurrency projects published a weekly market roundup.',
      publishedAt: '2026-07-18T09:00:00.000Z'
    },
    {
      id: 'crypto-zh',
      feedId: feed.id,
      title: '币圈与加密货币市场周报',
      summary: '行情整理。',
      publishedAt: '2026-07-18T10:00:00.000Z'
    },
    {
      id: 'z80-anniversary',
      feedId: feed.id,
      title: 'The Z80 turns 50',
      summary: 'The processor was launched 50 years ago.',
      publishedAt: '2026-07-18T11:00:00.000Z'
    },
    {
      id: 'personal-model-comparison',
      feedId: feed.id,
      title: 'Notes on Kimi K3',
      summary: "I've been running it for a week and I can't tell it apart from Claude.",
      publishedAt: '2026-07-18T12:00:00.000Z'
    },
    {
      id: 'anthology',
      feedId: feed.id,
      title: "Ryan's engineering anthology",
      summary: 'A collection of engineering notes and essays.',
      publishedAt: '2026-07-18T13:00:00.000Z'
    },
    {
      id: 'library-with-later-published-word',
      feedId: feed.id,
      title: 'Transcribe.cpp is a speech-to-text library',
      summary: 'Transcribe.cpp is a library for speech-to-text. Every model published by the project is listed below.',
      publishedAt: '2026-07-18T14:00:00.000Z'
    },
    {
      id: 'announcement-only',
      feedId: feed.id,
      title: 'Announcing the Nimbus preview',
      summary: 'The team announced a public preview for next month.',
      publishedAt: '2026-07-18T15:00:00.000Z'
    },
    {
      id: 'metadata-prefixed-announcement',
      feedId: feed.id,
      title: "Mayor says landlords can't use AI images",
      summary: 'Hacker News 热度 414，评论 187。 来源：example.com。 The mayor announced recommendations including disclosure requirements for AI images.',
      publishedAt: '2026-07-18T16:00:00.000Z'
    }
  ];

  const input = buildDailyBriefInput({ entries, feeds: [feed], categories: [category], settings: {}, view: 'articles' });
  const byId = new Map(input.references.map((ref) => [ref.id, ref]));

  assert.deepEqual(byId.get('cryptographic-research').lowValueReasons, []);
  assert.ok(byId.get('crypto-market').lowValueReasons.includes('币圈'));
  assert.ok(byId.get('crypto-zh').lowValueReasons.includes('币圈'));
  assert.ok(byId.get('z80-anniversary').lowValueReasons.includes('历史回顾'));
  assert.ok(byId.get('z80-anniversary').editorialFlags.includes('historical_retrospective_low_priority'));
  assert.ok(byId.get('personal-model-comparison').editorialFlags.includes('first_person_experience_keep_attribution'));
  assert.ok(byId.get('anthology').editorialFlags.includes('no_release_event_in_evidence'));
  assert.ok(byId.get('library-with-later-published-word').editorialFlags.includes('no_release_event_in_evidence'));
  assert.ok(byId.get('announcement-only').editorialFlags.includes('announcement_only_not_launched'));
  assert.ok(byId.get('metadata-prefixed-announcement').editorialFlags.includes('announcement_only_not_launched'));
  assert.equal(byId.get('metadata-prefixed-announcement').editorialFlags.includes('no_release_event_in_evidence'), false);
  assert.equal(byId.get('metadata-prefixed-announcement').topicHints[0], '公告预告');
  assert.equal(byId.get('metadata-prefixed-announcement').scoreReasons.includes('工具发布'), false);
});

test('1000-item AI radar input keeps a bounded high-value output target', () => {
  const feed = { id: 'tech-feed', title: 'AI 工具', categoryId: 'cat-tech', type: 'articles' };
  const category = { id: 'cat-tech', name: '技术', order: 0 };
  const entries = Array.from({ length: 1000 }, (_, index) => ({
    id: `large-radar-${index}`,
    feedId: feed.id,
    type: 'articles',
    title: `AI 产品和工程实践 ${index}`,
    sourceTitle: 'AI 工具',
    link: `https://example.com/ai/${index}`,
    summary: `第 ${index} 条包含产品动向、工具发布和工程实践。`,
    text: `第 ${index} 条包含产品动向、工具发布和工程实践。`.repeat(120),
    publishedAt: `2026-07-01T${String(index % 24).padStart(2, '0')}:00:00.000Z`
  }));

  const input = buildDailyBriefInput({
    entries,
    feeds: [feed],
    categories: [category],
    settings: { brief: { maxUnread: 1000, maxDeepItems: 8 } },
    view: 'articles'
  });

  assert.equal(input.references.length, 1000);
  assert.equal(input.references[0].excerpt.length, 1200);
  assert.equal(input.modelInput.outputTargets.worthReadingTarget, 8);
  assert.equal(input.modelInput.deepReads.length, 8);
  assert.equal(input.modelInput.outputTargets.topicRange, '3-5');
  assert.match(input.modelInput.outputTargets.density, /large_corpus/);
});

test('compacting merge prompt does not mutate saved radar scan stats', () => {
  const feed = { id: 'forum-feed', title: 'V2EX 技术', categoryId: 'cat-forum', type: 'x' };
  const category = { id: 'cat-forum', name: '论坛', order: 0 };
  const longText = '这是一段用于撑大合并输入的长正文。'.repeat(500);
  const entries = Array.from({ length: 80 }, (_, index) => ({
    id: `merge-forum-${index}`,
    feedId: feed.id,
    type: 'x',
    title: `论坛讨论 ${index}`,
    sourceTitle: 'V2EX 技术',
    link: `https://www.v2ex.com/t/${index}`,
    summary: longText,
    text: longText,
    publishedAt: `2026-07-01T${String(index % 24).padStart(2, '0')}:00:00.000Z`
  }));
  const input = buildDailyBriefInput({
    entries,
    feeds: [feed],
    categories: [category],
    settings: { brief: { maxUnread: 80, maxDeepItems: 8 } },
    view: 'x'
  });
  const originalReferenceCount = input.references.length;

  const mergeInput = buildBriefMergeInput(input, [{
    batchIndex: 1,
    totalBatches: 1,
    referenceRange: [1, 80],
    content: longText
  }]);
  compactDailyBriefInput(mergeInput, 4000);

  assert.ok(mergeInput.references.length < originalReferenceCount);
  assert.equal(input.references.length, originalReferenceCount);
  assert.equal(input.stats.analyzed, originalReferenceCount);
  assert.equal(input.stats.unreadTotal, 80);
});

test('keeps every reference index while compacting a radar batch', () => {
  const references = Array.from({ length: 100 }, (_, index) => ({
    ref: index + 1,
    id: `batch-${index + 1}`,
    title: `批次证据 ${index + 1}`,
    source: 'Batch Feed',
    excerpt: `第 ${index + 1} 条原文观点与关键结论。${'完整摘录。'.repeat(800)}`,
    evidenceLevel: 'full_text'
  }));
  const input = {
    view: 'articles',
    viewLabel: '文章',
    outputLanguage: '简体中文',
    dateKey: '2026-07-20',
    settings: { maxTopics: 5, maxDeepItems: 24 },
    preferencesSnapshot: {},
    stats: { unreadTotal: 400, analyzed: 400 },
    references,
    modelInput: {
      outputTargets: { worthReadingTarget: 16 },
      references
    }
  };
  const batch = buildBriefBatchInput(input, references, {
    index: 1,
    total: 4,
    totalReferences: 400,
    referenceRange: [1, 100]
  });

  compactDailyBriefInput(batch, 20000, { preserveReferenceIndex: true });

  assert.equal(batch.references.length, 100);
  assert.deepEqual(batch.modelInput.references.map((reference) => reference.ref), Array.from({ length: 100 }, (_, index) => index + 1));
  assert.ok(batch.modelInput.batchCandidateTarget >= 10);
});

test('focuses large-corpus repair on a bounded, batch-balanced evidence set', () => {
  const references = Array.from({ length: 1000 }, (_, index) => ({
    ref: index + 1,
    title: `Reference ${index + 1}`,
    excerpt: `Evidence ${index + 1}`
  }));
  const input = {
    view: 'articles',
    settings: { style: 'deep' },
    preferencesSnapshot: {},
    stats: { unreadTotal: 1000, analyzed: 1000 },
    references,
    modelInput: {
      references,
      deepReads: [{ ref: 999 }],
      topicGroups: [],
      quickSweep: []
    }
  };
  const repair = buildBriefRepairInput(input, '# Draft [850]', [
    { batchIndex: 1, totalBatches: 2, referenceRange: [1, 80], content: '[1] [2] [3] [4] [5] [6]' },
    undefined,
    { batchIndex: 2, totalBatches: 2, referenceRange: [81, 160], content: '[81] [82] [83] [84] [85] [86]' }
  ], { minChars: 0, citationTarget: 0, maxChars: 2600 });

  assert.equal(repair.references.length, 120);
  assert.deepEqual(repair.references.slice(0, 4).map((ref) => ref.ref), [1, 81, 2, 82]);
  assert.equal(repair.references.some((ref) => ref.ref === 850), true);
  assert.equal(repair.references.some((ref) => ref.ref === 999), true);
  assert.equal(repair.modelInput.repairEvidence.sourceCorpusSize, 1000);
  assert.equal(repair.modelInput.references.length, 120);
  assert.equal(input.references.length, 1000);
});

test('AI radar title uses generated time instead of visible version suffix', () => {
  const title = briefTitle({
    view: 'x',
    dateKey: '2026-07-02',
    version: 3,
    createdAt: '2026-07-02T15:10:00'
  });

  assert.equal(title, 'Tidings 信息雷达 · 社区 · 7月2日 15:10');
  assert.doesNotMatch(title, /\bv\d+\b/i);
});
