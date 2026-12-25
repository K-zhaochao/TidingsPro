const SUPPORTED_BRIEF_VIEWS = new Set(['all', 'articles', 'x']);

const BRIEF_STYLE_OPTIONS = new Set(['editorial', 'minimal', 'deep', 'custom']);
const BRIEF_STYLE_LABELS = {
  editorial: '适中',
  minimal: '轻量',
  deep: '详细',
  custom: '自定义'
};
const BRIEF_STYLE_LABELS_EN = {
  editorial: 'Balanced',
  minimal: 'Light',
  deep: 'Detailed',
  custom: 'Custom'
};

const SAME_DAY_MODES = new Set(['newVersion', 'replaceLatest', 'ask']);
const RETENTION_DAYS = new Set([0, 7, 30, 90]);

const VALUE_HINTS = [
  [{ zh: '事故复盘', en: 'Incident postmortem' }, /事故|故障|复盘|outage|incident|postmortem/i],
  [{ zh: '实践教程', en: 'Practical guide' }, /教程|实践|指南|how to|guide|tutorial|playbook/i],
  [{ zh: '工具发布', en: 'Tool launch' }, /发布|上线|release|launch|announc/i],
  [{ zh: '深度分析', en: 'Deep analysis' }, /深度|分析|research|benchmark|architecture|analysis/i],
  [{ zh: '观点争议', en: 'Debate' }, /争议|质疑|debate|why|opinion|controvers/i]
];

const HISTORICAL_RETROSPECTIVE_PATTERN = /(?:\b(?:turned|turns)\s+\d{1,3}\b|\b\d{1,3}(?:st|nd|rd|th)?\s+anniversary\b|\banniversary\b|\b\d{1,3}\s+years?\s+ago\b|(?:诞生|推出|发布|问世)?\s*\d{1,3}\s*周年|距今\s*\d{1,3}\s*年)/i;
const SOURCE_EVENT_VERB_PATTERN = /(?:宣布|发布|上线|推出|开放测试|announc\w*|publish\w*|releas\w*|launch\w*|introduc\w*|roll(?:ed|s|ing)?\s+out)/i;
const ANNOUNCEMENT_EVENT_PATTERN = /(?:宣布|预告|开放测试|announc\w*|preview\w*|public beta)/i;
const COMPLETED_RELEASE_EVENT_PATTERN = /(?:已|现已|正式)?(?:发布|上线|推出)|publish(?:ed|es|ing)|releas(?:ed|es|ing)|launch(?:ed|es|ing)|available now|roll(?:ed|s|ing)?\s+out/i;
const FIRST_PERSON_EXPERIENCE_PATTERN = /(?:\b(?:i|we|my|our)\b.{0,100}\b(?:think|believe|feel|find|found|use|used|using|run|running|tried|experience|can(?:not|'t) tell)\b|(?:我|我们|笔者|作者).{0,80}(?:认为|觉得|体验|使用|试用|运行|分辨不出|看不出))/i;

const LOW_VALUE_HINTS = [
  [{ zh: '招聘', en: 'Hiring' }, /招聘|招人|hiring|job/i],
  [{ zh: '营销广告', en: 'Marketing' }, /广告|赞助|推广|sponsor|sale|discount/i],
  [{ zh: '纯发布公告', en: 'Low-context announcement' }, /weekly|roundup|链接|合集|newsletter|changelog/i],
  [{ zh: '币圈', en: 'Crypto' }, /币圈|加密货币|\bcrypto\b|\bcryptocurrenc(?:y|ies)\b|\bweb3\b/i],
  [{ zh: '历史回顾', en: 'Historical retrospective' }, HISTORICAL_RETROSPECTIVE_PATTERN]
];

const STOP_WORDS = new Set([
  'with', 'from', 'that', 'this', 'have', 'will', 'your', 'about', 'into', 'over',
  'after', 'before', 'using', 'use', 'new', 'the', 'and', 'for', 'rss', 'www',
  '一个', '一些', '以及', '关于', '如何', '为什么', '今天', '最新', '这个', '我们'
]);

function clampNumber(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function listFromValue(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value || '').split(/[,\n，、]/).map((item) => item.trim()).filter(Boolean);
}

function isEnglishOutput(language = '') {
  return /^english$/i.test(String(language || '').trim()) || /^en\b/i.test(String(language || '').trim());
}

function briefOutputLanguage(settings = {}) {
  return settings.ai?.outputLanguage || '简体中文';
}

function localized(label, language) {
  if (!label || typeof label !== 'object') return label || '';
  return isEnglishOutput(language) ? label.en : label.zh;
}

function normalizeBriefSettings(brief = {}) {
  const style = BRIEF_STYLE_OPTIONS.has(brief.style) ? brief.style : 'editorial';
  const sameDayMode = SAME_DAY_MODES.has(brief.sameDayMode) ? brief.sameDayMode : 'newVersion';
  const retentionDays = RETENTION_DAYS.has(Number(brief.retentionDays)) ? Number(brief.retentionDays) : 0;
  const dailyTimeMatch = String(brief.dailyTime || '').trim().match(/^(\d{2}):(\d{2})$/);
  const dailyTime = dailyTimeMatch
    && Number(dailyTimeMatch[1]) <= 23
    && Number(dailyTimeMatch[2]) <= 59
    ? dailyTimeMatch[0]
    : '09:00';
  return {
    autoGenerateEnabled: brief.autoGenerateEnabled !== false,
    dailyTime,
    style,
    customPrompt: typeof brief.customPrompt === 'string' ? brief.customPrompt.trim().slice(0, 4000) : '',
    focusTopics: listFromValue(brief.focusTopics),
    mutedTopics: listFromValue(brief.mutedTopics),
    maxUnread: clampNumber(brief.maxUnread, 400, 10, 1000),
    maxTopics: clampNumber(brief.maxTopics, 5, 3, 8),
    maxDeepItems: clampNumber(brief.maxDeepItems, 24, 6, 40),
    forumCommentEnhancement: brief.forumCommentEnhancement !== false,
    forumCommentCandidateLimit: clampNumber(brief.forumCommentCandidateLimit, 8, 1, 20),
    retentionDays,
    sameDayMode
  };
}

function dateKeyFor(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return dateKeyFor(new Date());
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function displayDateKey(dateKey, language = '简体中文') {
  const [, month, day] = String(dateKey || '').split('-');
  if (!month || !day) return dateKey || '';
  if (isEnglishOutput(language)) {
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(`${dateKey}T00:00:00`));
  }
  return `${Number(month)}月${Number(day)}日`;
}

function displayTime(value, language = '简体中文') {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(isEnglishOutput(language) ? 'en-US' : 'zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date);
}

function briefViewLabel(view, language = '简体中文') {
  const labels = isEnglishOutput(language) ? {
    all: 'All',
    articles: 'Articles',
    x: 'Community'
  } : {
    all: '全部',
    articles: '文章',
    x: '社区'
  };
  return labels[view] || labels.articles;
}

function entryMatchesBriefView(entry, view) {
  const type = entry.type || 'articles';
  if (view === 'all') return type === 'articles' || type === 'x' || !entry.type;
  if (view === 'articles') return type === 'articles' || !entry.type;
  if (view === 'x') return type === 'x';
  return false;
}

function textForEntry(entry) {
  return [
    entry.title,
    entry.summary,
    entry.text
  ].filter(Boolean).join('\n');
}

function topicMatches(text, topics) {
  const haystack = String(text || '').toLowerCase();
  return topics.filter((topic) => haystack.includes(String(topic).toLowerCase()));
}

function tokenize(text) {
  return (String(text || '').match(/[\u4e00-\u9fa5]{2,6}|[a-zA-Z][a-zA-Z0-9+#.-]{2,}/g) || [])
    .map((token) => token.toLowerCase())
    .filter((token) => !STOP_WORDS.has(token))
    .slice(0, 12);
}

function findHintLabels(text, hints, language = '简体中文') {
  return hints.filter(([, pattern]) => pattern.test(text)).map(([label]) => localized(label, language));
}

function parseForumSignals(entry) {
  const text = textForEntry(entry);
  const numberBefore = (words) => {
    const match = text.match(new RegExp(`(\\d{1,5})\\s*(?:${words})`, 'i'));
    return match ? Number(match[1]) : 0;
  };
  return {
    comments: Number(entry.comments || entry.commentCount || entry.commentsCount || numberBefore('comments?|replies|回复|评论')) || 0,
    points: Number(entry.points || entry.score || entry.votes || numberBefore('points?|votes?|赞|分')) || 0,
    lastReplyAt: entry.lastReplyAt || ''
  };
}

function scoreEntry(entry, context) {
  const text = textForEntry(entry);
  const feed = context.feedsById.get(entry.feedId);
  const category = context.categoriesById.get(feed?.categoryId);
  const matchedFocus = topicMatches(text, context.briefSettings.focusTopics);
  const matchedMuted = topicMatches(text, context.briefSettings.mutedTopics);
  const valueReasons = findHintLabels(text, VALUE_HINTS, context.language);
  const lowValueReasons = [
    ...findHintLabels(text, LOW_VALUE_HINTS, context.language),
    ...matchedMuted.map((topic) => isEnglishOutput(context.language) ? `Muted topic: ${topic}` : `不感兴趣：${topic}`)
  ];
  const forumSignals = entry.type === 'x' ? parseForumSignals(entry) : {};
  const ageHours = entry.publishedAt
    ? Math.max(0, (context.now.getTime() - new Date(entry.publishedAt).getTime()) / 36e5)
    : 48;
  let score = 5;
  score += matchedFocus.length * 4;
  score += valueReasons.length * 1.2;
  score += Math.max(0, 2 - ageHours / 48);
  if (entry.starred) score += 1.5;
  if (forumSignals.comments) score += Math.min(3, Math.log2(forumSignals.comments + 1));
  if (forumSignals.points) score += Math.min(2, Math.log2(forumSignals.points + 1) / 2);
  score -= lowValueReasons.length * 3;
  if (!entry.summary && !entry.text) score -= 1.2;
  return {
    entry,
    feed,
    category,
    score,
    matchedFocus,
    valueReasons,
    lowValueReasons,
    forumSignals,
    tokens: tokenize(`${entry.title} ${entry.summary || ''}`)
  };
}

function primaryTopic(candidate, focusTopics, language = '简体中文') {
  if (candidate.matchedFocus.length) return candidate.matchedFocus[0];
  if (candidate.valueReasons.length) return candidate.valueReasons[0];
  return candidate.tokens[0] || candidate.category?.name || candidate.feed?.title || (isEnglishOutput(language) ? 'General Updates' : '综合动态');
}

function addResonanceScores(candidates, focusTopics, language = '简体中文') {
  const groups = new Map();
  candidates.forEach((candidate) => {
    const topic = primaryTopic(candidate, focusTopics, language);
    if (!groups.has(topic)) groups.set(topic, []);
    groups.get(topic).push(candidate);
  });
  groups.forEach((items) => {
    const sourceCount = new Set(items.map((item) => item.feed?.title || item.entry.sourceTitle || '')).size;
    if (items.length > 1) {
      items.forEach((item) => {
        item.score += Math.min(2.4, 0.8 + sourceCount * 0.4);
        item.valueReasons.push(sourceCount > 1
          ? (isEnglishOutput(language) ? 'Multi-source resonance' : '多源共振')
          : (isEnglishOutput(language) ? 'Same-theme cluster' : '同主题聚合'));
      });
    }
  });
}

function toReference(candidate, ref, language = '简体中文') {
  const entry = candidate.entry;
  const excerpt = (entry.text || entry.summary || '').slice(0, 1200);
  const substantiveExcerpt = excerpt
    .replace(/Hacker News\s*(?:热度|score)\s*\d+[^。.!?]*[。.!?]?/gi, ' ')
    .replace(/(?:来源|source)\s*[:：]\s*(?:https?:\/\/)?[^\s。!?！？]+[。!?！？]?/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const firstEvidenceSentence = substantiveExcerpt.split(/\n|[.!?。！？]/).map((unit) => unit.trim()).find(Boolean) || '';
  const evidenceText = `${entry.title || ''} ${excerpt}`;
  const primaryEvidenceText = `${entry.title || ''} ${firstEvidenceSentence}`;
  const editorialFlags = [
    ...(HISTORICAL_RETROSPECTIVE_PATTERN.test(evidenceText) ? ['historical_retrospective_low_priority'] : []),
    ...(FIRST_PERSON_EXPERIENCE_PATTERN.test(evidenceText) ? ['first_person_experience_keep_attribution'] : []),
    ...(!SOURCE_EVENT_VERB_PATTERN.test(primaryEvidenceText) ? ['no_release_event_in_evidence'] : []),
    ...(ANNOUNCEMENT_EVENT_PATTERN.test(primaryEvidenceText) && !COMPLETED_RELEASE_EVENT_PATTERN.test(primaryEvidenceText)
      ? ['announcement_only_not_launched']
      : [])
  ];
  const eventSemanticsAreConservative = editorialFlags.includes('no_release_event_in_evidence')
    || editorialFlags.includes('announcement_only_not_launched');
  const valueReasons = candidate.valueReasons.filter((reason) => !eventSemanticsAreConservative
    || !/^(?:工具发布|Tool launch)$/i.test(reason));
  const neutralTopic = editorialFlags.includes('announcement_only_not_launched')
    ? (isEnglishOutput(language) ? 'Announcement' : '公告预告')
    : '';
  const topicCandidate = { ...candidate, valueReasons };
  return {
    ref,
    id: entry.id,
    title: entry.title,
    source: entry.sourceTitle || candidate.feed?.title || '',
    category: candidate.category?.name || (isEnglishOutput(language) ? 'Default Category' : '默认分类'),
    type: entry.type || 'articles',
    link: entry.link || '',
    publishedAt: entry.publishedAt || '',
    excerpt,
    evidenceLevel: substantiveExcerpt.length >= 40
      ? (entry.fullTextStatus === 'full' ? 'full_text' : 'excerpt')
      : 'title_only',
    score: Number(candidate.score.toFixed(2)),
    topicHints: [...new Set([neutralTopic, primaryTopic(topicCandidate, [], language), ...candidate.tokens.slice(0, 4)])].filter(Boolean),
    scoreReasons: [...new Set([
      ...candidate.matchedFocus.map((topic) => isEnglishOutput(language) ? `Focus topic: ${topic}` : `关注主题：${topic}`),
      ...valueReasons
    ])].slice(0, 5),
    lowValueReasons: [...new Set(candidate.lowValueReasons)],
    editorialFlags,
    forumSignals: candidate.forumSignals
  };
}

function buildTopicGroups(references, maxTopics, language = '简体中文') {
  const groups = new Map();
  references.forEach((ref) => {
    const topic = ref.topicHints?.[0] || ref.category || (isEnglishOutput(language) ? 'General Updates' : '综合动态');
    if (!groups.has(topic)) groups.set(topic, []);
    groups.get(topic).push(ref);
  });
  return [...groups.entries()]
    .map(([topic, refs]) => ({
      topic,
      refIds: refs.map((ref) => ref.ref),
      sourceCount: new Set(refs.map((ref) => ref.source)).size,
      reasons: [...new Set(refs.flatMap((ref) => ref.scoreReasons || []))].slice(0, 4)
    }))
    .sort((a, b) => b.refIds.length - a.refIds.length || b.sourceCount - a.sourceCount)
    .slice(0, maxTopics);
}

function quickSweepGroups(references, deepRefIds, language = '简体中文') {
  const deep = new Set(deepRefIds);
  const rest = references.filter((ref) => !deep.has(ref.ref));
  const low = rest.filter((ref) => ref.lowValueReasons?.length);
  const normal = rest.filter((ref) => !ref.lowValueReasons?.length);
  return [
    low.length ? {
      label: isEnglishOutput(language) ? 'Low-signal or outside preferences' : '低信息量或偏离偏好',
      count: low.length,
      sampleRefs: low.slice(0, 6).map((ref) => ref.ref),
      reasons: [...new Set(low.flatMap((ref) => ref.lowValueReasons || []))].slice(0, 5)
    } : null,
    normal.length ? {
      label: isEnglishOutput(language) ? 'Optional quick scan' : '可按需扫过',
      count: normal.length,
      sampleRefs: normal.slice(0, 6).map((ref) => ref.ref),
      reasons: [isEnglishOutput(language) ? 'Not selected for deep expansion' : '未进入重点展开']
    } : null
  ].filter(Boolean);
}

function editorialTargetCount(total, settings = {}) {
  const configured = clampNumber(settings.maxDeepItems, 24, 6, 40);
  if (total >= 300) return Math.min(configured, 16);
  if (total >= 180) return Math.min(configured, 12);
  if (total >= 50) return Math.min(configured, 10);
  if (total >= 20) return Math.min(configured, 8);
  return Math.min(configured, total);
}

function buildOutputTargets(total, settings = {}, language = '简体中文') {
  const worthReadingTarget = Math.min(total, editorialTargetCount(total, settings));
  const english = isEnglishOutput(language);
  const largeCorpus = total >= 180;
  const shortStructuredCorpus = total >= 20;
  const worthReadingMinimum = largeCorpus
    ? Math.min(worthReadingTarget, worthReadingTarget > 8 ? Math.max(8, Math.ceil(worthReadingTarget * 0.65)) : 3)
    : Math.min(worthReadingTarget, total >= 20 ? 1 : 0);
  const topicRange = largeCorpus ? '3-5' : (shortStructuredCorpus ? '1-4' : '1-3');
  const signalRange = topicRange;
  return {
    corpusSize: total,
    topicRange,
    topicTarget: english ? `${topicRange} themes` : `${topicRange} 个主题`,
    signalRange,
    signalTarget: english ? `${signalRange} Key Signals` : `${signalRange} 条核心动向`,
    themeMinimum: largeCorpus ? 3 : 1,
    themeMaximum: largeCorpus ? 5 : (shortStructuredCorpus ? 4 : 3),
    signalMinimum: largeCorpus ? 3 : 1,
    signalMaximum: largeCorpus ? 5 : (shortStructuredCorpus ? 4 : 3),
    signalsMatchThemes: true,
    allowStrongSingletonTheme: !largeCorpus,
    singletonEvidenceLevels: ['excerpt', 'full_text'],
    h1ThemeCoverage: 'min(2, actualThemeCount)',
    worthReadingTarget,
    worthReadingMinimum,
    density: largeCorpus ? 'large_corpus_editorial' : 'focused_editorial',
    requiredSignals: english
      ? ['Facts', 'Editorial insights', 'Tools/products', 'Industry movement', 'Reusable ideas', 'Risks/disputes']
      : ['内容事实', '观点洞察', '工具产品', '行业动向', '可复用想法', '风险争议'],
    rules: english ? [
      'Group by theme, not by article number',
      largeCorpus
        ? 'Keep 2-4 evidence items from at least two references in each theme'
        : 'Prefer multiple references; a singleton theme may use only one excerpt or full_text reference, never title_only',
      'Write exactly one Key Signal for each final Key Theme',
      'Make H1 cover min(2, actualThemeCount) concrete themes',
      'Omit Quick Scan when it adds no distinct value',
      'Never add filler to meet a length or citation quota'
    ] : [
      '按主题聚合，不按文章编号流水账',
      largeCorpus
        ? '每个主题保留 2-4 条证据项，且至少覆盖两个引用'
        : '优先使用多条引用；单条证据主题只允许 excerpt 或 full_text，禁止 title_only',
      '最终每个重点主题恰好对应一条核心动向',
      'H1 覆盖 min(2, 实际主题数) 条具体主线',
      '快速扫过没有独立价值时直接省略',
      '禁止为达到字数或引用配额补充废话'
    ]
  };
}

function briefTitle({ view, dateKey, createdAt, language = '简体中文' }) {
  const time = displayTime(createdAt, language);
  const name = isEnglishOutput(language) ? 'AI Radar' : '信息雷达';
  return `Tidings ${name} · ${briefViewLabel(view, language)} · ${displayDateKey(dateKey, language)}${time ? ` ${time}` : ''}`;
}

function briefExcerpt(stats, view, language = '简体中文') {
  const label = briefViewLabel(view, language);
  const analyzed = Number(stats.analyzed) || 0;
  const unreadTotal = Number(stats.unreadTotal) || analyzed;
  const count = unreadTotal > analyzed ? `${analyzed} / ${unreadTotal}` : String(analyzed);
  if (isEnglishOutput(language)) {
    const noun = { all: 'items', articles: 'articles', x: 'community items' }[view] || `${label.toLowerCase()} items`;
    return `Scanned ${count} unread ${noun}`;
  }
  return `扫描 ${count} 条${label}未读`;
}

function normalizedTitleKey(entry) {
  return String(entry.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function candidateTime(candidate) {
  const time = new Date(candidate.entry.publishedAt || 0).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function compareCandidatePriority(a, b) {
  return b.score - a.score || candidateTime(b) - candidateTime(a);
}

function selectAnalysisCandidates(candidates, maxUnread, focusTopics, language = '简体中文') {
  addResonanceScores(candidates, focusTopics, language);
  const ranked = [...candidates].sort(compareCandidatePriority);
  const primary = [];
  const fallback = [];
  const seenTitles = new Set();
  for (const candidate of ranked) {
    const key = normalizedTitleKey(candidate.entry);
    if (key && seenTitles.has(key)) {
      fallback.push(candidate);
      continue;
    }
    if (key) seenTitles.add(key);
    primary.push(candidate);
  }
  return primary.concat(fallback).slice(0, maxUnread);
}

function buildDailyBriefInput({ entries = [], feeds = [], categories = [], settings = {}, view = 'articles', now = new Date(), limit }) {
  if (!SUPPORTED_BRIEF_VIEWS.has(view)) {
    throw new Error('AI 雷达当前先支持全部、文章、社区，可切换到这些视图生成');
  }
  const language = briefOutputLanguage(settings);
  const briefSettings = normalizeBriefSettings(settings.brief || {});
  const maxUnread = clampNumber(limit || briefSettings.maxUnread, briefSettings.maxUnread, 10, 1000);
  const feedsById = new Map(feeds.map((feed) => [feed.id, feed]));
  const categoriesById = new Map(categories.map((category) => [category.id, category]));
  const unreadEntries = entries.filter((entry) => !entry.read);
  const candidates = unreadEntries
    .filter((entry) => entryMatchesBriefView(entry, view))
    .map((entry) => scoreEntry(entry, { feedsById, categoriesById, briefSettings, now, language }));
  const unreadTotal = view === 'all' ? unreadEntries.length : candidates.length;
  const selected = selectAnalysisCandidates(candidates, maxUnread, briefSettings.focusTopics, language);
  const references = selected.map((candidate, index) => toReference(candidate, index + 1, language));
  const outputTargets = buildOutputTargets(references.length, briefSettings, language);
  const deepReads = references
    .filter((ref) => !ref.lowValueReasons?.length)
    .slice(0, outputTargets.worthReadingTarget);
  const stats = {
    unreadTotal,
    analyzed: references.length,
    highlighted: deepReads.length,
    skipped: Math.max(0, unreadTotal - references.length),
    forumEnhanced: 0
  };
  const preferencesSnapshot = {
    style: briefSettings.style,
    customPrompt: briefSettings.style === 'custom' ? briefSettings.customPrompt : '',
    focusTopics: briefSettings.focusTopics,
    mutedTopics: briefSettings.mutedTopics,
    maxUnread,
    maxTopics: briefSettings.maxTopics,
    maxDeepItems: briefSettings.maxDeepItems,
    forumCommentEnhancement: briefSettings.forumCommentEnhancement,
    forumCommentCandidateLimit: briefSettings.forumCommentCandidateLimit
  };
  const modelInput = {
    kind: 'tidings-ai-radar-input',
    view,
    viewLabel: briefViewLabel(view, language),
    dateKey: dateKeyFor(now),
    style: briefSettings.style,
    styleLabel: isEnglishOutput(language) ? BRIEF_STYLE_LABELS_EN[briefSettings.style] : BRIEF_STYLE_LABELS[briefSettings.style],
    outputLanguage: language,
    strategy: view === 'all'
      ? 'combine_article_trends_with_forum_feedback'
      : (view === 'x' ? 'discussion_radar' : 'editorial_trend_brief'),
    preferencesSnapshot,
    stats,
    outputTargets,
    topicGroups: buildTopicGroups(references, briefSettings.maxTopics, language),
    deepReads: deepReads.map((ref) => ({ ref: ref.ref, title: ref.title, source: ref.source, reasons: ref.scoreReasons })),
    quickSweep: quickSweepGroups(references, deepReads.map((ref) => ref.ref), language),
    references
  };
  return {
    view,
    viewLabel: briefViewLabel(view, language),
    dateKey: dateKeyFor(now),
    outputLanguage: language,
    settings: briefSettings,
    preferencesSnapshot,
    stats,
    references,
    modelInput
  };
}

function refreshModelInput(input) {
  const language = input.outputLanguage || input.modelInput?.outputLanguage || '简体中文';
  const outputTargets = buildOutputTargets(input.references.length, input.settings, language);
  const deepReads = input.references
    .filter((ref) => !ref.lowValueReasons?.length)
    .slice(0, outputTargets.worthReadingTarget);
  const enhancedRefs = input.references.filter((ref) => ref.type === 'x' && ref.commentEnrichment && ref.commentEnrichment.status !== 'unsupported');
  const enhancedCount = enhancedRefs.filter((ref) => ref.commentEnrichment.status === 'ok').length;
  input.stats.analyzed = input.references.length;
  input.stats.highlighted = deepReads.length;
  input.stats.skipped = Math.max(0, input.stats.unreadTotal - input.references.length);
  input.stats.forumEnhanced = enhancedCount;
  input.modelInput.stats = input.stats;
  input.modelInput.outputTargets = outputTargets;
  input.modelInput.topicGroups = buildTopicGroups(input.references, input.settings.maxTopics, language);
  input.modelInput.deepReads = deepReads.map((ref) => ({ ref: ref.ref, title: ref.title, source: ref.source, reasons: ref.scoreReasons }));
  input.modelInput.quickSweep = quickSweepGroups(input.references, deepReads.map((ref) => ref.ref), language);
  input.modelInput.references = input.references;
  if (input.modelInput.forumEnhancement) {
    input.modelInput.forumEnhancement = {
      attempted: enhancedRefs.length,
      enhanced: enhancedCount,
      failures: enhancedRefs
        .filter((ref) => ref.commentEnrichment.status === 'failed')
        .map((ref) => ({ ref: ref.ref, error: String(ref.commentEnrichment.error || '').slice(0, 180) }))
    };
  }
}

function compactDailyBriefInput(input, maxChars = 140000, options = {}) {
  let removed = 0;
  const preserveReferenceIndex = !!options.preserveReferenceIndex;
  const fits = () => JSON.stringify(input.modelInput).length <= maxChars;
  const shrinkBatchSummaries = (maxContentLength) => {
    if (!Array.isArray(input.modelInput.batchSummaries)) return;
    input.modelInput.batchSummaries = input.modelInput.batchSummaries.map((summary) => ({
      ...summary,
      content: String(summary.content || '').slice(0, maxContentLength)
    }));
  };
  const minimizeModelReferences = (excerptLength = 120) => {
    input.modelInput.references = input.references.map((ref) => ({
      ref: ref.ref,
      id: ref.id,
      title: String(ref.title || '').slice(0, 160),
      source: String(ref.source || '').slice(0, 80),
      category: String(ref.category || '').slice(0, 80),
      type: ref.type,
      link: String(ref.link || '').slice(0, 220),
      excerpt: String(ref.excerpt || '').slice(0, excerptLength),
      evidenceLevel: ref.evidenceLevel || 'title_only',
      topicHints: (ref.topicHints || []).slice(0, 3),
      scoreReasons: (ref.scoreReasons || []).slice(0, 3),
      lowValueReasons: (ref.lowValueReasons || []).slice(0, 2)
    }));
  };
  const minimizeReferenceIndex = () => {
    input.modelInput.references = input.references.map((ref) => ({
      ref: ref.ref,
      title: String(ref.title || '').slice(0, 100),
      source: String(ref.source || '').slice(0, 50),
      category: String(ref.category || '').slice(0, 50),
      type: ref.type,
      evidenceLevel: ref.evidenceLevel || 'title_only'
    }));
    input.modelInput.topicGroups = [];
    input.modelInput.deepReads = [];
    input.modelInput.quickSweep = [];
  };
  const compressReferenceText = (aggressive = false) => {
    input.references.forEach((ref) => {
      ref.excerpt = String(ref.excerpt || '').slice(0, aggressive ? 360 : 700);
      ref.topicHints = (ref.topicHints || []).slice(0, aggressive ? 3 : 4);
      ref.scoreReasons = (ref.scoreReasons || []).slice(0, aggressive ? 3 : 5);
      ref.lowValueReasons = (ref.lowValueReasons || []).slice(0, aggressive ? 2 : 4);
      if (ref.commentEnrichment?.topComments) {
        ref.commentEnrichment.topComments = aggressive
          ? []
          : ref.commentEnrichment.topComments.slice(0, 3).map((comment) => String(comment).slice(0, 360));
      }
    });
    refreshModelInput(input);
  };

  if (!fits()) compressReferenceText(false);
  if (!fits() && preserveReferenceIndex) shrinkBatchSummaries(4200);
  if (!fits() && preserveReferenceIndex) compressReferenceText(true);
  if (!fits() && preserveReferenceIndex) {
    minimizeModelReferences(300);
    refreshModelInput(input);
    minimizeModelReferences(300);
  }
  while (!fits() && !preserveReferenceIndex && input.references.length > 5) {
    input.references.pop();
    removed += 1;
    refreshModelInput(input);
  }
  if (!fits() && !preserveReferenceIndex) compressReferenceText(true);
  while (!fits() && !preserveReferenceIndex && input.references.length > 1) {
    input.references.pop();
    removed += 1;
    refreshModelInput(input);
  }
  if (!fits() && preserveReferenceIndex) shrinkBatchSummaries(2500);
  if (!fits() && preserveReferenceIndex) {
    shrinkBatchSummaries(1400);
    minimizeReferenceIndex();
  }
  if (removed) {
    input.modelInput.truncationNotice = `输入过长，已减少 ${removed} 条低优先级候选；信息雷达只分析前 ${input.references.length} 条。`;
  }
  if (!fits()) {
    if (preserveReferenceIndex) minimizeReferenceIndex();
    else minimizeModelReferences(160);
    if (!preserveReferenceIndex) {
      input.modelInput.topicGroups = [];
      input.modelInput.deepReads = input.modelInput.references.map((ref) => ({ ref: ref.ref, title: ref.title, source: ref.source }));
      input.modelInput.quickSweep = [];
    }
    input.modelInput.truncationNotice = `${input.modelInput.truncationNotice || ''} 输入仍偏长，已改用最小引用字段。`.trim();
  }
  return input;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function buildBriefBatchInput(input, references, batch) {
  const next = {
    view: input.view,
    viewLabel: input.viewLabel,
    dateKey: input.dateKey,
    settings: input.settings,
    preferencesSnapshot: input.preferencesSnapshot,
    stats: {
      ...input.stats,
      unreadTotal: references.length,
      analyzed: references.length
    },
    references: cloneJson(references),
    modelInput: {
      ...cloneJson(input.modelInput),
      kind: 'tidings-ai-radar-batch-input',
      phase: 'batch',
      batch,
      stats: {
        ...input.stats,
        unreadTotal: references.length,
        analyzed: references.length
      },
      references: cloneJson(references)
    }
  };
  refreshModelInput(next);
  next.modelInput.kind = 'tidings-ai-radar-batch-input';
  next.modelInput.phase = 'batch';
  next.modelInput.batch = batch;
  next.modelInput.batchCandidateTarget = Math.min(
    references.length,
    Math.max(10, Math.ceil((input.modelInput.outputTargets?.worthReadingTarget || 8) / Math.max(1, batch.total) * 2.5))
  );
  return next;
}

function buildBriefMergeInput(input, batchSummaries) {
  const next = {
    ...input,
    stats: cloneJson(input.stats),
    references: cloneJson(input.references),
    modelInput: {
      ...cloneJson(input.modelInput),
      kind: 'tidings-ai-radar-merge-input',
      phase: 'merge',
      mergePlan: {
        sourceCorpusSize: input.references.length,
        qualityBar: '像编辑部今日精选一样按主题重写，不沿用批次顺序，不输出浅摘要',
        citationPolicy: '最终正文必须引用来自 references 的编号；同一主题应保留多个来源编号',
        batchCoveragePolicy: '逐批检查候选；只要该批存在未重复的高价值事实，最终重点主题或值得细看至少保留一项，禁止只汇总前几批',
        expansionPolicy: '重要条目不能只复述标题；excerpt 或 full_text 有依据时，补充原文观点、研究结论、关键数字或适用边界',
        itemFormatPolicy: '最重要的条目按具体主题分组；每个独立条目固定写成“**具体标题**：一到两句简明概括 [n]”'
      },
      batchSummaries: batchSummaries.filter(Boolean).map((item) => ({
        batchIndex: item.batchIndex,
        totalBatches: item.totalBatches,
        referenceRange: item.referenceRange,
        content: String(item.content || '').slice(0, 10000)
      }))
    }
  };
  return next;
}

function buildBriefRepairInput(input, draft, batchSummaries, qualityGate) {
  const next = buildBriefMergeInput(input, batchSummaries);
  const referenceLimit = input.references.length >= 500 ? 120 : (input.references.length >= 180 ? 90 : 60);
  const referencesById = new Map(input.references.map((ref) => [String(ref.ref), ref]));
  const selectedIds = [];
  const seen = new Set();
  const addId = (id) => {
    const key = String(id || '');
    if (!key || seen.has(key) || !referencesById.has(key) || selectedIds.length >= referenceLimit) return;
    seen.add(key);
    selectedIds.push(key);
  };
  const citedIds = (text = '') => [...String(text).matchAll(/\[([\d\s,，、]+)\]/g)]
    .flatMap((match) => match[1].split(/\s*[,，、]\s*/))
    .filter(Boolean);
  const batchCitationLists = batchSummaries.filter(Boolean).map((summary) => citedIds(summary.content));
  const maxBatchCandidates = Math.max(6, Math.ceil(referenceLimit / Math.max(1, batchCitationLists.length)));
  for (let offset = 0; offset < maxBatchCandidates; offset += 1) {
    for (const ids of batchCitationLists) addId(ids?.[offset]);
  }
  citedIds(draft).forEach(addId);
  (input.modelInput?.deepReads || []).forEach((item) => addId(item.ref));
  input.references.forEach((ref) => addId(ref.ref));
  const repairReferences = selectedIds.map((id) => cloneJson(referencesById.get(id)));
  next.references = repairReferences;
  next.modelInput.kind = 'tidings-ai-radar-repair-input';
  next.modelInput.phase = 'repair';
  next.modelInput.previousDraft = String(draft || '').slice(0, 9000);
  next.modelInput.qualityGate = qualityGate;
  next.modelInput.repairEvidence = {
    sourceCorpusSize: input.references.length,
    selectedReferenceCount: repairReferences.length,
    selection: '按批次均匀保留候选信号，再补充上一稿引用与高优先级条目',
    instruction: '只使用 references 中保留原始编号的证据重写；不必覆盖全部语料，优先删除重复和低价值内容，并严格满足 qualityGate 的事实、结构与密度边界'
  };
  next.modelInput.references = cloneJson(repairReferences);
  next.modelInput.topicGroups = [];
  next.modelInput.deepReads = [];
  next.modelInput.quickSweep = [];
  return next;
}

module.exports = {
  SUPPORTED_BRIEF_VIEWS,
  normalizeBriefSettings,
  dateKeyFor,
  displayDateKey,
  briefViewLabel,
  briefTitle,
  briefExcerpt,
  buildDailyBriefInput,
  compactDailyBriefInput,
  buildBriefBatchInput,
  buildBriefMergeInput,
  buildBriefRepairInput,
  entryMatchesBriefView
};
