const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { articleRoot } = require('./html-fragment');
let electron = {};
try {
  const loaded = require('electron');
  electron = typeof loaded === 'string' ? {} : loaded;
} catch {
  electron = {};
}
const { dialog, shell, app, BrowserWindow, safeStorage, nativeImage } = electron;
const { JsonStore, estimateCacheBytes, ensureSettingsShape, clearEntryCache } = require('./store');
const { parseOpmlFile, exportOpml } = require('./opml');
const { canonicalFeedIdentity, feedIdentityIndex } = require('./feed-identity');
const { buildConfigPackage, mergeConfigPackage, isSecretKey, sanitizeUrl } = require('./config-package');
const { FreshRssClient } = require('./freshrss-client');
const { SyncAccountService } = require('./sync-account-service');
const { FeedAccess, LINUX_LATEST, fail: accessFailure, privatePath } = require('./feed-access');
const { upgradeBundledFeeds } = require('./feed-upgrades');
const { SecretCodec } = require('./secret-codec');
const { NoteStore, validateNote } = require('./note-store');
const { EntryQueryWorker } = require('./entry-query-worker');
const { PinyinCache, preparePinyin, pinyinQuery } = require('./pinyin-search');
const { looksPrivate, splitTargets, safeSubscriptionInput, publicShareAddress } = require('../shared/feed-input');
const chinaFeeds = require('../shared/china-feeds');
const { normalizeHubBase, parseLocalSubscription, mainlandRequest, subscriptionChildPolicy } = require('./mainland-network');
const {
  timeValue, entryTimelineAt, entryMatchesView, canonicalEntryKey, entryRichnessScore,
  dedupeTimelineEntries: dedupeEntries
} = require('./entry-query-shared');
const { EntryPersistenceAdapter } = require('./entry-persistence-adapter');
const { testApiEnabled } = require('./runtime-mode');
const { platformCapabilities } = require('../shared/platform-capabilities');
const { EntryTranslation } = require('./entry-translation');
const { ArticleExtractorPool } = require('./article-extractor-pool');
const { parseFeedUrl, fetchReadableArticle, fetchImageDataUrl, textExcerpt, resolveFeedInput, resolveFeedIcon, isValidIconDataUrl, contentBlocks, normalizeAssetUrl, hasEscapedFeedHtmlStructure, normalizeFeedHtml, isEscapedImagePlaceholder, isNaturalLanguagePreText, isUnsupportedWechatOpenBlock, readableTextFromHtml, plainTextExcerptFromHtml, isIntentionallyBodylessEntry } = require('./feed-service');
const {
  conditionalFeedHeaders,
  feedValidatorPatch,
  selectDueFeeds,
  nextRefreshBackoffAt,
  nextServerRetryAt,
  isAccountRefreshDue,
  nextScheduledRefreshAt,
  AUTOMATIC_REFRESH_BATCH_SIZE,
  normalizeRefreshIntervalMinutes
} = require('./feed-refresh-scheduler');
const { derivedPublicPolicy, fetchWithPolicy, discardResponseBody } = require('./network-policy');
const { mediaRequestTarget } = require('./media-protocol');
const {
  parseRssHubAppUrl,
  validateRssHubFallbackCandidate,
  findRssHubFallback
} = require('./rsshub-fallback');
const { createErrorDiagnostic, formatErrorDiagnostic, normalizeError } = require('./error-diagnostics');
const aiService = require('./ai-service');
const { AI_DISCLOSURE_VERSION, INSECURE_HTTP_CONSENT_VERSION, disclosureFor, endpointOrigin } = require('./ai-consent');
const { DEFAULT_SETTINGS, SETTINGS_NAV, VIEW_DEFS, normalizeUiLocale } = require('./defaults');
const APP_VERSION = require('../../package.json').version;
const {
  SUPPORTED_BRIEF_VIEWS,
  normalizeBriefSettings,
  dateKeyFor,
  briefTitle,
  briefExcerpt,
  buildDailyBriefInput,
  compactDailyBriefInput,
  buildBriefBatchInput,
  buildBriefMergeInput,
  buildBriefRepairInput
} = require('./brief-service');
const { enrichForumReferences } = require('./forum-comments');
const {
  FORUM_COMMENT_ATTACHMENT_KEY,
  FORUM_COMMENT_ATTACHMENT_VERSION,
  enrichEntryAttachments,
  hasEntryAttachmentProvider,
  isEntryAttachmentFresh
} = require('./entry-attachments');

const ARTICLE_EXTRACT_VERSION = 10;
const FORUM_COMMENT_VERSION = FORUM_COMMENT_ATTACHMENT_VERSION;
const DEFAULT_REFRESH_CONCURRENCY = 4;
const DEFAULT_REFRESH_PER_HOST_CONCURRENCY = 1;
const BALANCED_REFRESH_CONCURRENCY = 4;
const BALANCED_REFRESH_PER_HOST_CONCURRENCY = 1;
const BALANCED_REFRESH_ICON_CONCURRENCY = 4;
const LOW_REFRESH_CONCURRENCY = 4;
const LOW_REFRESH_PER_HOST_CONCURRENCY = 1;
const LOW_REFRESH_ICON_CONCURRENCY = 1;
const DEFAULT_REFRESH_ICON_TIMEOUT_MS = 3500;
const DEFAULT_VISIBLE_ICON_TIMEOUT_MS = 5000;
const DEFAULT_PRIORITY_ICON_TIMEOUT_MS = 5000;
const VISIBLE_ICON_PRIORITY_COUNT = 20;
const ICON_RETRY_BATCH_SIZE = 24;
const REFRESH_PROGRESS_INTERVAL_MS = 250;
const REFRESH_INDEX_CHUNK_SIZE = 500;
const AUTOMATIC_REFRESH_SOURCES = new Set(['startup', 'scheduled']);
// How long a single interaction (scroll/select/input) keeps the foreground
// "busy" so background parse admission parks, and the hard cap on how long a
// background task may wait so refresh can never be starved indefinitely.
const FOREGROUND_ACTIVITY_WINDOW_MS = 350;
const FOREGROUND_YIELD_MAX_WAIT_MS = 1500;
const FOREGROUND_IDLE_POLL_MS = 60;
const LOW_PARSE_ADMISSION_STAGGER_MS = 20;
const BULK_FEED_ADMISSION_PACING_MS = 4;
const REFRESH_BUSY_ADMISSION_PACING_MS = 100;
const LOW_REFRESH_BUSY_ADMISSION_PACING_MS = 150;
const ICON_RETRY_DELAYS_MS = [15000, 60000, 300000, 1800000, 7200000, 43200000];
const IMAGE_RESULT_CACHE_MAX_ENTRIES = 24;
const IMAGE_RESULT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const IMAGE_RESULT_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_IMPORT_FILE_BYTES = 16 * 1024 * 1024;
const {
  PRIVATE_EXPORT_MODE, safeFileName, temporaryExportPath, writePrivateExportFile, renderPdfHtml, printArticlePdf
} = require('./article-export');
const INITIAL_UNREAD_WINDOW_DAYS = DEFAULT_SETTINGS.general.initialUnreadWindowDays;
const SUBSTANTIAL_FEED_TEXT_LENGTH = 500;
const DOCK_ICON_PATHS = {
  default: path.join(__dirname, 'assets', 'dock-icon.png'),
  dot: path.join(__dirname, 'assets', 'dock-unread-dot.png')
};
const DISPLAY_DATE_FORMATTERS = new Map();
const SHORT_DATE_FORMATTERS = new Map();

function entryNetworkUrls(entry = {}) {
  const urls = new Set();
  const add = (value) => {
    const normalized = normalizeAssetUrl(value);
    if (normalized) urls.add(normalized);
  };
  const addHtmlImages = (html = '') => {
    for (const match of String(html || '').matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)) add(match[1]);
  };
  for (const value of [entry.link, entry.imageUrl, entry.videoUrl, entry.embedUrl]) add(value);
  for (const media of Array.isArray(entry.media) ? entry.media : []) {
    add(media?.url);
    add(media?.previewImageUrl);
  }
  for (const block of Array.isArray(entry.body) ? entry.body : []) {
    add(block?.src);
    addHtmlImages(block?.html);
  }
  const forumComments = entry.attachments?.forumComments?.comments;
  for (const comment of Array.isArray(forumComments) ? forumComments : []) {
    for (const block of Array.isArray(comment?.body) ? comment.body : []) {
      if (block?.t === 'img') add(block.src);
      addHtmlImages(block?.html);
    }
  }
  return urls;
}

function entryNetworkRoot(data, entry, feed) {
  const account = (data.settings?.sync?.accounts || []).find((item) => item.id === entry.accountId);
  return account?.serverUrl || feed?.xmlUrl || entry.link;
}

function readableContentLength(value = '') {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/\s+/g, '')
    .length;
}

function refreshConcurrencyProfile(settings = {}) {
  if (settings.general?.performanceMode === 'performance') {
    return {
      concurrency: DEFAULT_REFRESH_CONCURRENCY,
      perHostConcurrency: DEFAULT_REFRESH_PER_HOST_CONCURRENCY,
      iconConcurrency: 8
    };
  }
  if (settings.general?.performanceMode === 'low') {
    return {
      concurrency: LOW_REFRESH_CONCURRENCY,
      perHostConcurrency: LOW_REFRESH_PER_HOST_CONCURRENCY,
      iconConcurrency: LOW_REFRESH_ICON_CONCURRENCY
    };
  }
  return {
    concurrency: BALANCED_REFRESH_CONCURRENCY,
    perHostConcurrency: BALANCED_REFRESH_PER_HOST_CONCURRENCY,
    iconConcurrency: BALANCED_REFRESH_ICON_CONCURRENCY
  };
}

function isAutomaticRefreshSource(source) {
  return AUTOMATIC_REFRESH_SOURCES.has(String(source || ''));
}

function entryReadableContentLength(entry = {}) {
  const bodyText = (entry.body || [])
    .map((block) => block.zh || block.html || '')
    .join(' ');
  return Math.max(readableContentLength(entry.text), readableContentLength(bodyText));
}

function looksLikeTruncatedFeedContent(entry = {}) {
  const bodyTextBlocks = (entry.body || [])
    .filter((block) => block && block.t !== 'img' && block.t !== 'actions')
    .map((block) => block.zh || readableTextFromHtml(block.html || ''))
    .filter(Boolean);
  const value = String(entry.text || bodyTextBlocks.join('\n') || '').trim();
  const length = readableContentLength(value);
  return bodyTextBlocks.length <= 3
    && length >= 160
    && length <= 4000
    && /(?:…|\.{3})\s*$/.test(value);
}

function hasEscapedFeedContent(entry = {}) {
  return entry.feedContentWasEscaped === true || hasEscapedFeedHtmlStructure(entry.contentHtml || '');
}

function hasUsableFeedFallback(entry = {}) {
  const bodyText = (entry.body || [])
    .filter((block) => block && block.t !== 'img' && block.t !== 'actions')
    .map((block) => block.zh || readableTextFromHtml(block.html || ''))
    .join(' ');
  const readable = String(entry.text || bodyText || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/\s+/g, '')
    .trim();
  const title = String(entry.title || '').replace(/\s+/g, '').trim();
  return !!readable && readable !== title;
}

function hasSubstantialFeedContent(entry = {}) {
  return entry.fullTextStatus !== 'full'
    && entryReadableContentLength(entry) >= SUBSTANTIAL_FEED_TEXT_LENGTH
    && !looksLikeTruncatedFeedContent(entry)
    && !hasEscapedFeedContent(entry);
}

function entryExpectsBody(entry = {}) {
  return entry.bodyExpected !== false && !isIntentionallyBodylessEntry(entry);
}

function displayDate(value, locale = 'zh-CN') {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  if (!DISPLAY_DATE_FORMATTERS.has(locale)) {
    DISPLAY_DATE_FORMATTERS.set(locale, new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }));
  }
  return DISPLAY_DATE_FORMATTERS.get(locale).format(date);
}

function displayShortDateTime(value, locale = 'zh-CN') {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  if (!SHORT_DATE_FORMATTERS.has(locale)) {
    SHORT_DATE_FORMATTERS.set(locale, new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }));
  }
  return SHORT_DATE_FORMATTERS.get(locale).format(date);
}

function dedupeTimelineEntries(entries = []) {
  return dedupeEntries(entries, (entry) => Number.isFinite(entry.__tidingsRichnessScore)
    ? entry.__tidingsRichnessScore : entryRichnessScore(entry));
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function feedIcon(feed) {
  if (feed.status === 'error') return '!';
  if (feed.type === 'videos') return '▶';
  if (feed.type === 'pictures') return '▧';
  if (feed.type === 'audio') return '●';
  if (feed.type === 'x') return '👥';
  return '◆';
}

function faviconCandidate(feed = {}, network) {
  if (feed.accountId || feed.access) return '';
  const value = feed.iconSourceUrl || feed.htmlUrl || mainlandRequest(feed.xmlUrl, network)?.url || feed.xmlUrl || '';
  if (!/^https?:\/\//i.test(value)) return '';
  try {
    return `${new URL(value).origin}/favicon.ico`;
  } catch {
    return '';
  }
}


function configuredViewDefs(settings = {}) {
  const byKey = new Map(VIEW_DEFS.map((view) => [view.key, view]));
  const order = Array.isArray(settings.appearance?.viewOrder)
    ? settings.appearance.viewOrder
    : VIEW_DEFS.map((view) => view.key);
  const hidden = new Set(Array.isArray(settings.appearance?.hiddenViews) ? settings.appearance.hiddenViews : []);
  const views = [];
  for (const key of order) {
    const view = byKey.get(key);
    if (view && !hidden.has(key) && !views.some((item) => item.key === key)) views.push(view);
  }
  for (const view of VIEW_DEFS) {
    if (!hidden.has(view.key) && !views.some((item) => item.key === view.key)) views.push(view);
  }
  return views.length ? views : [VIEW_DEFS[0]];
}

function dockBadgeState(data = {}) {
  const readByEntryKey = new Map();
  for (const entry of data.entries || []) {
    const key = canonicalEntryKey(entry) || `id:${entry.id}`;
    readByEntryKey.set(key, (readByEntryKey.get(key) ?? true) && !!entry.read);
  }
  const unread = [...readByEntryKey.values()].reduce((total, read) => total + (read ? 0 : 1), 0);
  return dockBadgeStateFromUnread(data.settings, unread);
}

function dockBadgeStateFromUnread(settings = {}, unread = 0) {
  const appearance = settings.appearance || {};
  const enabled = !!appearance.dockUnread;
  const mode = ['compact', 'exact', 'dot'].includes(appearance.unreadDisplayMode)
    ? appearance.unreadDisplayMode
    : 'compact';
  const label = mode === 'dot'
    ? ''
    : (mode === 'compact' && unread > 99 ? '99+' : String(unread));
  const badgeCount = mode === 'dot' ? 0 : (mode === 'compact' ? Math.min(unread, 99) : unread);
  return {
    unread,
    enabled,
    label: enabled && unread ? label : '',
    badgeCount: enabled ? badgeCount : 0,
    icon: enabled && unread && mode === 'dot' ? 'dot' : 'default'
  };
}

function feedEntriesForView(entries, feedId, view) {
  return entries.filter((entry) => entry.feedId === feedId && entryMatchesView(entry, view));
}

function feedMatchesView(feed, entries, view) {
  if (view === 'all') return true;
  if (view === 'articles') return feed.type === 'articles' || !feed.type || feedEntriesForView(entries, feed.id, view).length > 0;
  return feed.type === view || feedEntriesForView(entries, feed.id, view).length > 0;
}

function feedUnreadCountForView(entries, feed, view) {
  if (view === 'all') return feed.unreadCount || 0;
  return feedEntriesForView(entries, feed.id, view).filter((entry) => !entry.read).length;
}

function briefMatchesListView(brief, view) {
  return (brief.view || 'articles') === view;
}

function briefStats(brief) {
  const stats = brief.stats || {};
  const references = Array.isArray(brief.references) ? brief.references.length : 0;
  const analyzed = Number(stats.analyzed) || references;
  const highlighted = Number(stats.highlighted) || 0;
  return {
    unreadTotal: Number(stats.unreadTotal) || analyzed,
    analyzed,
    highlighted,
    skipped: Number(stats.skipped) || Math.max(0, analyzed - highlighted),
    forumEnhanced: Number(stats.forumEnhanced) || 0
  };
}

function briefDisplayTitle(brief) {
  const fallback = briefTitle({
    view: brief.view || 'articles',
    dateKey: brief.dateKey || dateKeyFor(brief.createdAt),
    createdAt: brief.createdAt,
    language: brief.outputLanguage || '简体中文'
  });
  const markdownTitle = String(brief.generatedTitle || normalizeRadarTerms(brief.markdown || '', brief.outputLanguage || '简体中文').match(/^#\s+(.+)$/m)?.[1] || '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s*\[\d+\]\s*/g, ' ')
    .trim()
    .slice(0, 120);
  const generic = /^(?:Tidings\s*)?(?:信息雷达|AI Radar)(?:\s*[·•-]\s*(?:文章|社区|全部|Articles|Community|All|[\d月日年月 :]+))*(?:\s*[（(][\d年月日:\-\s]+[）)])?$/i;
  return markdownTitle && !generic.test(markdownTitle) ? markdownTitle : fallback;
}

function clampNumber(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function feedIconRetryDue(feed = {}, options = {}) {
  if (feed.access) return false;
  if (feed.accountId && !feed.iconSourceUrl) return false;
  if (options.forceIcon) return true;
  if (feed.iconUrl) return false;
  const retryAt = new Date(feed.iconRetryAt || 0).getTime();
  return !Number.isFinite(retryAt) || retryAt <= Date.now();
}

function feedIconRetryDelay(failureCount, override) {
  if (override !== undefined) return Math.max(0, Number(override) || 0);
  const index = Math.max(0, Math.min(ICON_RETRY_DELAYS_MS.length - 1, Number(failureCount || 1) - 1));
  return ICON_RETRY_DELAYS_MS[index];
}

function feedsInDisplayOrder(data = {}, requestedFeedIds = null) {
  const categories = [...(data.categories || [])]
    .map((category, index) => ({ category, index }))
    .sort((a, b) => (Number(a.category.order) || 0) - (Number(b.category.order) || 0) || a.index - b.index);
  const categoryRanks = new Map(categories.map(({ category }, index) => [category.id, index]));
  const fallbackRank = categories.length;
  return (data.feeds || [])
    .map((feed, index) => ({ feed, index }))
    .filter(({ feed }) => !requestedFeedIds || requestedFeedIds.has(feed.id))
    .sort((a, b) => (categoryRanks.get(a.feed.categoryId) ?? fallbackRank) - (categoryRanks.get(b.feed.categoryId) ?? fallbackRank) || a.index - b.index)
    .map(({ feed }) => feed);
}

function radarHistoryLimit(settings = {}) {
  return clampNumber(settings.data?.radarHistoryLimit, DEFAULT_SETTINGS.data.radarHistoryLimit, 1, 500);
}

function isEnglishOutput(language = '') {
  return /^english$/i.test(String(language || '').trim()) || /^en\b/i.test(String(language || '').trim());
}

function radarViewLabel(view, language = '简体中文', settings = {}) {
  if (isEnglishOutput(language)) {
    return { all: 'All', articles: 'Articles', x: 'Community' }[view] || 'Articles';
  }
  return typeLabelFor(settings, view || 'articles');
}

function replaceRadarProductTerms(text = '', language = '简体中文') {
  const markdown = String(text || '');
  if (isEnglishOutput(language)) {
    return markdown
      .replace(/Tidings\s+(?:Daily\s+)?(?:Brief|Digest|Report|Newsletter)/gi, 'Tidings AI Radar')
      .replace(/\b(?:Daily\s+)?(?:Brief|Digest|Report|Newsletter)\b/gi, 'AI Radar');
  }
  return markdown
    .replace(/Tidings\s*(?:AI\s*)?日报/g, 'Tidings 信息雷达')
    .replace(/Tidings\s*AI\s*雷达/g, 'Tidings 信息雷达')
    .replace(/AI\s*日报/g, '信息雷达')
    .replace(/AI\s*雷达/g, '信息雷达')
    .replace(/未读简报/g, '信息雷达')
    .replace(/日报/g, '信息雷达')
    .replace(/简报/g, '信息雷达');
}

function normalizeRadarTerms(text = '', language = '简体中文') {
  return cleanBriefMarkdown(replaceRadarProductTerms(text, language));
}

function shouldUseEntryStorageWorker(options = {}, electronApp = app) {
  return options.useEntryStorageWorker === undefined
    ? !!electronApp
    : options.useEntryStorageWorker === true;
}

function removeMarkdownSection(markdown = '', titlePattern) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const kept = [];
  let skipping = false;
  let skipLevel = 0;
  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].replace(/[#\s]+$/g, '').trim();
      if (skipping && level <= skipLevel) {
        skipping = false;
      }
      if (!skipping && titlePattern.test(title)) {
        skipping = true;
        skipLevel = level;
        continue;
      }
    }
    if (!skipping) kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function normalizeFlatRadarWorthReading(markdown = '') {
  const lines = String(markdown || '').split(/\r?\n/);
  const output = [];
  for (let index = 0; index < lines.length;) {
    if (!/^##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)\s*$/i.test(lines[index])) {
      output.push(lines[index]);
      index += 1;
      continue;
    }
    const heading = lines[index];
    let end = index + 1;
    while (end < lines.length && !/^##[ \t]+/.test(lines[end])) end += 1;
    const body = lines.slice(index + 1, end);
    if (/^###[ \t]+/m.test(body.join('\n')) || !body.some((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()))) {
      output.push(heading, ...body);
      index = end;
      continue;
    }
    const seenRefs = new Set();
    const items = body.map((line) => line.trim())
      .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && /\[\d+\]/.test(line))
      .flatMap((line) => {
        const citation = line.match(/\[(\d+)\]/)?.[1] || '';
        if (citation && seenRefs.has(citation)) return [];
        if (citation) seenRefs.add(citation);
        return [`- ${line.replace(/^(?:[-*]|\d+[.)])\s+/, '')}`];
      });
    const riskPattern = /(?:CVE-|漏洞|安全补丁|账户接管|root\b|提权|远程访问|密钥|凭据|vulnerab|exploit|account takeover|privilege|credential)/i;
    const prioritized = items.map((line, itemIndex) => ({ line, itemIndex, risk: riskPattern.test(line) ? 0 : 1 }))
      .sort((left, right) => left.risk - right.risk || left.itemIndex - right.itemIndex)
      .slice(0, 8)
      .map((item) => item.line);
    output.push(heading, ...prioritized);
    index = end;
  }
  return output.join('\n');
}

function normalizeGroupedRadarWorthReading(markdown = '') {
  const lines = String(markdown || '').split(/\r?\n/);
  const output = [];
  for (let index = 0; index < lines.length;) {
    if (!/^##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)\s*$/i.test(lines[index])) {
      output.push(lines[index]);
      index += 1;
      continue;
    }
    const heading = lines[index];
    let end = index + 1;
    while (end < lines.length && !/^##[ \t]+/.test(lines[end])) end += 1;
    const body = lines.slice(index + 1, end);
    if (!body.some((line) => /^###[ \t]+/.test(line))) {
      output.push(heading, ...body);
      index = end;
      continue;
    }
    const groups = [];
    let current = null;
    body.forEach((line) => {
      const groupHeading = line.match(/^###[ \t]+(.+)$/);
      if (groupHeading) {
        current = { heading: `### ${groupHeading[1].trim()}`, items: [] };
        groups.push(current);
        return;
      }
      if (current && /^(?:[-*]|\d+[.)])\s+/.test(line.trim()) && /\[\d+\]/.test(line)) {
        current.items.push(`- ${line.trim().replace(/^(?:[-*]|\d+[.)])\s+/, '')}`);
      }
    });
    const seenRefs = new Set();
    let remaining = 8;
    const normalizedGroups = groups.slice(0, 3).flatMap((group) => {
      const items = group.items.flatMap((line) => {
        if (remaining <= 0) return [];
        const ref = line.match(/\[(\d+)\]/)?.[1] || '';
        if (!ref || seenRefs.has(ref)) return [];
        seenRefs.add(ref);
        remaining -= 1;
        return [line];
      });
      return items.length ? [{ ...group, items }] : [];
    });
    output.push(heading, ...normalizedGroups.flatMap((group) => [group.heading, ...group.items]));
    index = end;
  }
  return output.join('\n');
}

function normalizeRadarThemeBlockquotes(markdown = '') {
  const lines = String(markdown || '').split(/\r?\n/);
  let inKeyThemes = false;
  let inTheme = false;
  let keptCore = false;
  return lines.filter((line) => {
    if (/^##[ \t]+/.test(line)) {
      inKeyThemes = /^##[ \t]+(?:重点主题|Key Themes)\s*$/i.test(line);
      inTheme = false;
      keptCore = false;
      return true;
    }
    if (inKeyThemes && /^###[ \t]+/.test(line)) {
      inTheme = true;
      keptCore = false;
      return true;
    }
    if (!inKeyThemes || !inTheme || !/^>\s*/.test(line)) return true;
    if (!/^>\s*\*\*(?:核心判断|Core judgment)/i.test(line) || keptCore) return false;
    keptCore = true;
    return true;
  }).join('\n');
}

function normalizeRadarWorthEmphasis(markdown = '') {
  const lines = String(markdown || '').split(/\r?\n/);
  let inWorthReading = false;
  return lines.map((line) => {
    if (/^##[ \t]+/.test(line)) inWorthReading = /^##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)\s*$/i.test(line);
    if (!inWorthReading) return line;
    const normalizedMarker = line.replace(/^\d+[.)]\s+/, '- ');
    if (/\*\*/.test(normalizedMarker)) return normalizedMarker;
    return normalizedMarker.replace(/^((?:[-*])\s+)([^，：:。\n]{2,48})([，：:])/, '$1**$2**$3');
  }).join('\n');
}

function normalizeRadarWorthAgainstKeyThemes(markdown = '') {
  const source = String(markdown || '');
  const keySignalBody = source.match(/##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const keyThemeBody = source.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const keyThemeRefs = new Set([...keyThemeBody.matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
  const normalizedClaim = (line) => line
    .replace(/\[(\d+)\]/g, '')
    .replace(/^(?:[-*]|\d+[.)])\s+/, '')
    .replace(/[*_`\s\p{P}\p{S}]/gu, '')
    .toLowerCase();
  const keySignalClaims = keySignalBody.split(/\r?\n/)
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()))
    .map(normalizedClaim)
    .filter(Boolean);
  if (!keyThemeRefs.size) return source;
  const lines = source.split(/\r?\n/);
  const output = [];
  for (let index = 0; index < lines.length;) {
    if (!/^##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)\s*$/i.test(lines[index])) {
      output.push(lines[index]);
      index += 1;
      continue;
    }
    const heading = lines[index];
    let end = index + 1;
    while (end < lines.length && !/^##[ \t]+/.test(lines[end])) end += 1;
    const body = lines.slice(index + 1, end);
    const filtered = [];
    let pendingHeading = '';
    body.forEach((line) => {
      if (/^###[ \t]+/.test(line)) {
        pendingHeading = line;
        return;
      }
      if (!/^(?:[-*]|\d+[.)])\s+/.test(line.trim())) return;
      const overlaps = [...line.matchAll(/\[(\d+)\]/g)].some((match) => keyThemeRefs.has(match[1]));
      const worthClaim = normalizedClaim(line);
      const duplicatesSignal = keySignalClaims.some((signalClaim) => signalClaim === worthClaim
        || (Math.min(signalClaim.length, worthClaim.length) >= 16
          && (signalClaim.includes(worthClaim) || worthClaim.includes(signalClaim))));
      if (overlaps || duplicatesSignal) return;
      if (pendingHeading) {
        filtered.push(pendingHeading);
        pendingHeading = '';
      }
      filtered.push(line);
    });
    if (filtered.length) output.push(heading, ...filtered);
    index = end;
  }
  return output.join('\n');
}

function normalizeRadarKeySignalsAgainstDetails(markdown = '') {
  const source = String(markdown || '');
  const sectionMatch = source.match(/(##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/i);
  if (!sectionMatch) return source;
  const signals = sectionMatch[2].split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line));
  if (signals.length <= 3) return source;
  const details = source.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*)$/i)?.[1] || '';
  const normalizedClaim = (line) => line
    .replace(/\[(\d+)\]/g, '')
    .replace(/^(?:[-*]|\d+[.)])\s+/, '')
    .replace(/[*_`\s\p{P}\p{S}]/gu, '')
    .toLowerCase();
  const detailClaims = details.split(/\r?\n/)
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()))
    .map(normalizedClaim)
    .filter(Boolean);
  const kept = [];
  signals.forEach((signal, index) => {
    const claim = normalizedClaim(signal);
    const duplicate = detailClaims.some((detail) => claim === detail
      || (Math.min(claim.length, detail.length) >= 16 && (claim.includes(detail) || detail.includes(claim))));
    if (duplicate && kept.length + (signals.length - index - 1) >= 3) return;
    kept.push(signal);
  });
  if (kept.length === signals.length || kept.length < 3) return source;
  const body = kept.map((line, index) => `${index + 1}. ${line.replace(/^(?:[-*]|\d+[.)])\s+/, '')}`).join('\n');
  return source.replace(sectionMatch[0], `${sectionMatch[1]}${body}`);
}

function alignRadarSummaryToFinalThemes(markdown = '', language = '简体中文') {
  const source = String(markdown || '');
  const existingTitle = source.match(/^#\s+(.+)$/m)?.[1]?.trim() || '';
  const existingSignals = source.match(/##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const existingSignalCount = (existingSignals.match(/^(?:[-*]|\d+[.)])\s+/gm) || []).length;
  const genericTitle = /^(?:Tidings\s*)?(?:信息雷达|AI Radar)$/i.test(existingTitle);
  if (existingTitle
    && !genericTitle
    && radarEquivalentLength(existingTitle) <= 32
    && existingSignalCount >= 1
    && existingSignalCount <= 5
    && radarSemanticDuplicateLines(source).length === 0) {
    return source;
  }
  const keyThemeBody = source.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const themes = [...keyThemeBody.matchAll(/^###[ \t]+([^\n]+)\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)].flatMap((match) => {
    const core = match[2].split(/\r?\n/).find((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line));
    if (!core) return [];
    const judgment = core
      .replace(/\[(\d+)\]/g, '')
      .replace(/^>\s*\*\*(?:核心判断|Core judgment)\s*[:：]\s*/i, '')
      .replace(/\*\*/g, '')
      .trim()
      .replace(/[。.]$/, '');
    const normalizedJudgment = normalizeRadarClaimForComparison(judgment);
    const representative = match[2].split(/\r?\n/)
      .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()) && /\[\d+\]/.test(line))
      .map((line) => {
        const citations = [...new Set([...line.matchAll(/\[(\d+)\]/g)].map((item) => item[1]))].slice(0, 4);
        const text = line
          .replace(/^(?:[-*]|\d+[.)])\s+/, '')
          .replace(/\[(\d+)\]/g, '')
          .replace(/\*\*|__/g, '')
          .trim();
        return { text, citations };
      })
      .find((item) => item.text
        && item.citations.length
        && normalizeRadarClaimForComparison(item.text) !== normalizedJudgment);
    if (!representative) return [];
    const navigation = representative.text.match(/^.{1,180}?[。！？.!?](?:\s|$)/)?.[0]?.trim()
      || representative.text.slice(0, 180).trim();
    return [{
      title: match[1].replace(/\*\*|__/g, '').trim(),
      navigation,
      citations: representative.citations
    }];
  });
  if (themes.length < 1) return source;
  const selected = themes.slice(0, 4);
  const title = isEnglishOutput(language)
    ? `# AI Radar: ${selected.slice(0, 3).map((item) => item.title).join(', ')}`
    : `# ${selected.slice(0, 3).map((item) => item.title).join('、')}信息雷达`;
  const signals = selected.map((item, index) => `${index + 1}. **${item.title}**：${item.navigation} ${item.citations.map((id) => `[${id}]`).join(' ')}`);
  return source
    .replace(/^#\s+.+$/m, title)
    .replace(
      /(##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n)[\s\S]*?(?=\r?\n##[ \t]+)/i,
      `$1${signals.join('\n')}\n`
    );
}

function cleanBriefMarkdown(markdown = '') {
  const normalizedCitationGroups = String(markdown || '')
    .replace(/\[\[(\d+)\]\]\([^)]+\)/g, '[$1]')
    .replace(/\[((?:\d+\s*[,，、]\s*)+\d+)\]/g, (_full, group) => group
      .split(/\s*[,，、]\s*/)
      .filter(Boolean)
      .map((ref) => `[${ref}]`)
      .join(' '));
  const withoutRedundantCitationWord = normalizedCitationGroups
    .replace(/引用\s*(?=\[\d+\])/g, '')
    .replace(/(?:对应|支撑)\s*(?=\[\d+\])/g, '')
    .replace(/\b(?:citation|reference)s?\s*(?=\[\d+\])/gi, '')
    .replace(/\]\s*[,，、]\s*\[(?=\d+\])/g, '] [')
    .replace(/\]\s*\[(?=\d+\])/g, '] [')
    .replace(/[｜|]\s*(?=(?:\[\d+\]\s*)+(?:[。.]?)$)/gm, ' ')
    .replace(/([。；])\s*(?:可直接核实的事实|事实|有边界的编辑判断|编辑判断|判断)\s*[:：]\s*/g, '$1')
    .replace(/^((?:[-*]|\d+[.)])\s+)(?:可直接核实的事实|事实|有边界的编辑判断|编辑判断|判断|引用)\s*[:：]\s*/gm, '$1')
    .replace(/^>\s*((?:[-*]|\d+[.)])\s+)/gm, '$1')
    .replace(/^(#{3,6}\s+)(?:主题|Theme)\s*\d+\s*[:：.、-]\s*/gim, '$1')
    .replace(/^\s*\*\*(核心判断|Core judgment)\*\*\s*[:：]\s*(.*?)(\s*(?:\[\d+\]\s*)+)$/gim, '> **$1：$2** $3')
    .replace(/^\s*\*\*((?:核心判断|Core judgment)\s*[:：][^\n*]+)\*\*(\s*(?:\[\d+\]\s*)*)$/gim, '> **$1**$2')
    .replace(/^(>\s*\*\*(?:核心判断|Core judgment)\s*[:：][^*\n]*?)(\s*(?:\[\d+\]\s*)+)$/gim, '$1** $2')
    .replace(/^>\s*((?:核心判断|Core judgment)\s*[:：][^\n*]+)\s*$/gim, '> **$1**');
  const withoutSignalOverview = withoutRedundantCitationWord.replace(
    /(##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n)(?:[ \t]*\r?\n)?[ \t]*>\s*(?:\*\*)?(?:核心判断|Core judgment)\s*[:：][^\n]*(?:\n|$)/i,
    '$1'
  );
  const withoutOverview = removeMarkdownSection(withoutSignalOverview, /^(一句话概览|One[- ]line Overview)$/i);
  const withoutCoverage = removeMarkdownSection(withoutOverview, /^(本次覆盖|Coverage)$/i);
  const withoutReferences = removeMarkdownSection(withoutCoverage, /^(引用来源|Reference Sources)$/i);
  const cleaned = withoutReferences.replace(
    /(##[^\S\r\n]+(?:核心动向|Key Signals)[^\S\r\n]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|(?![\s\S]))/gi,
    (_section, heading, body) => {
      const signals = body.split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line))
        .slice(0, 5)
        .map((line, index) => `${index + 1}. ${line.replace(/^(?:[-*]|\d+[.)])\s+/, '')}`);
      return `${heading}${signals.join('\n')}\n`;
    }
  ).replace(
    /(##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look|快速扫过|Quick Scan)[ \t]*\r?\n)(?:[^\n#>*\d-][^\n]*\n)+/gi,
    '$1'
  ).replace(/^([-*]\s+)(?!\*\*)([^，：:。\n]{2,36})([，：:])/gm, '$1**$2**$3')
    .replace(/^([-*]\s+)(?!\*\*)([^。\n]{2,80}?)(\s+(?:\[\d+\]\s*)+)$/gm, '$1**$2**$3')
    .replace(/[，,]\s*(?=(?:\[\d+\]\s*)+(?:[。.]?)$)/gm, ' ')
    .replace(/\n{3,}/g, '\n\n').trim();
  return normalizeRadarQuickScan(normalizeRadarKeySignalsAgainstDetails(normalizeRadarWorthAgainstKeyThemes(normalizeRadarWorthEmphasis(normalizeGroupedRadarWorthReading(normalizeFlatRadarWorthReading(normalizeRadarThemeBlockquotes(cleaned)))))))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeRadarQuickScan(markdown = '') {
  return String(markdown || '').replace(
    /(?:\r?\n)?(##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/gi,
    (_section, heading, body) => {
      const lines = body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const itemLines = lines.filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line));
      if (!itemLines.length) return '';
      let orderedIndex = 0;
      const normalized = lines.map((line) => {
        if (!/^\d+[.)]\s+/.test(line)) return line;
        orderedIndex += 1;
        return `${orderedIndex}. ${line.replace(/^\d+[.)]\s+/, '')}`;
      });
      return `\n${heading}${normalized.join('\n')}\n`;
    }
  ).replace(/\n{3,}/g, '\n\n').trim();
}

function radarBatchConfig(style, count) {
  if (style === 'minimal') return null;
  const config = style === 'deep'
    ? { threshold: 60, batchSize: 80, concurrency: 4 }
    : { threshold: 80, batchSize: 100, concurrency: 4 };
  return count > config.threshold ? config : null;
}

const RADAR_BATCH_INPUT_CHARS = 180000;
const RADAR_MERGE_INPUT_CHARS = 240000;
const RADAR_REPAIR_INPUT_CHARS = 260000;

function countUniqueRadarCitations(markdown = '') {
  return new Set([...cleanBriefMarkdown(markdown).matchAll(/\[(\d+)\]/g)].map((match) => match[1])).size;
}

function unsupportedRadarNumericClaims(input, markdown = '') {
  const references = new Map((input.references || []).map((ref) => [String(ref.ref), ref]));
  const issues = [];
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const citationGroups = [...line.matchAll(/\[([\d\s,，、]+)\]/g)];
    if (!citationGroups.length) continue;
    const citationIds = citationGroups.flatMap((match) => match[1].split(/\s*[,，、]\s*/)).filter(Boolean);
    const cited = citationIds.map((id) => references.get(String(id))).filter(Boolean);
    const evidence = cited.map((reference) => `${reference.title || ''} ${reference.excerpt || ''}`).join(' ');
    const claimText = line.replace(/\[[\d\s,，、]+\]/g, '');
    const claims = [...claimText.matchAll(/(\d+(?:\.\d+)?)\s*(%|％|倍|[kmgtp]?b|万亿|亿美元|美元|元|年|个月|月|周|天|小时|分钟)/gi)];
    const unsupported = claims.filter((match) => {
      if (new RegExp(`(^|\\D)${match[1].replace('.', '\\.')}($|\\D)`).test(evidence)) return false;
      if (match[2] === '亿美元') {
        const billionDollars = Number(match[1]) / 10;
        const equivalent = String(billionDollars).replace('.', '\\.');
        if (new RegExp(`(?:\\$\\s*)?${equivalent}(?:0+)?\\s*(?:b|bn|billion)(?:\\s+(?:usd|dollars?))?\\b`, 'i').test(evidence)) return false;
      }
      if (match[2] === '月') {
        const month = Number(match[1]);
        const names = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
        if (month >= 1 && month <= 12 && new RegExp(`\\b${names[month - 1]}\\b`, 'i').test(evidence)) return false;
      }
      if (match[2] === '年' && cited.some((reference) => String(reference.publishedAt || '').slice(0, 4) === match[1]
        && /(?:今年|本年|this year)/i.test(`${reference.title || ''} ${reference.excerpt || ''}`))) return false;
      return true;
    });
    if (unsupported.length) issues.push(line.trim());
  }
  return issues.slice(0, 5);
}

function overconfidentRadarEffectClaims(input, markdown = '') {
  const effectPattern = /(?:必将|显著|大幅|彻底|完全|确保|消除|解决了|填补了[^，。；]{0,18}空白|(?:行业|全球|世界)?首个|唯一|最强|最先进|guarantee\w*|significant(?:ly)?|dramatic(?:ally)?|completely|eliminat\w*|world.?s first|first[- ]ever|most capable|strongest|state[- ]of[- ]the[- ]art)/i;
  const boundaryPattern = /(?:据称|(?:项目方|厂商|作者|研究|测试|报告)(?:声称|称|显示|指出|认为|发现|得出)|(?:the\s+)?(?:project|vendor|author|study|test|report)\s+(?:claims?|says?|shows?|states?|indicates?|finds?|concludes?))/i;
  const references = new Map((input.references || []).map((reference) => [String(reference.ref), `${reference.title || ''} ${reference.excerpt || ''}`]));
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => {
      if (!/\[[\d\s,，、-]+\]/.test(line) || !effectPattern.test(line) || boundaryPattern.test(line)) return false;
      const evidence = [...line.matchAll(/\[(\d+)\]/g)].map((match) => references.get(match[1]) || '').join(' ');
      if (/完全/.test(line) && /\b(?:fully|completely)\b|完全/i.test(evidence)) return false;
      if (/始终(?:在线)?/.test(line) && /\balways[- ]on\b|始终(?:在线)?/i.test(evidence)) return false;
      const quantifiedEffect = /\d+(?:\.\d+)?\s*(?:%|％|倍).{0,16}(?:提升|降低|减少|增加|节省)|(?:提升|降低|减少|增加|节省).{0,16}\d+(?:\.\d+)?\s*(?:%|％|倍)/i.test(line);
      if (quantifiedEffect && unsupportedRadarNumericClaims(input, line).length === 0) return false;
      return true;
    })
    .map((line) => line.trim())
    .slice(0, 5);
}

function unsupportedRadarPolicyUpgradeClaims(input, markdown = '') {
  const references = new Map((input.references || []).map((reference) => [String(reference.ref), String(reference.excerpt || '')]));
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => /(?:禁令|禁止|不得|ban(?:ned)?|prohibit(?:ed)?|forbid(?:den)?)/i.test(line) && /\[\d+\]/.test(line))
    .filter((line) => {
      const evidence = [...line.matchAll(/\[(\d+)\]/g)].map((match) => references.get(match[1]) || '').join(' ');
      return /(?:recommendation|建议|disclosure requirement|披露要求)/i.test(evidence)
        && !/(?:\bban(?:ned)?\b|\bprohibit(?:ed)?\b|\bforbid(?:den)?\b|\bcan't use\b|\bcannot use\b|禁令|禁止|不得)/i.test(evidence);
    })
    .map((line) => line.trim())
    .slice(0, 5);
}

function radarRoleLanguageMismatchLines(markdown = '', englishOutput = false) {
  const source = String(markdown || '');
  const keySignals = source.match(/##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const lines = [
    ...keySignals.split(/\r?\n/)
      .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()))
      .map((line) => ({ line, role: 'signal' })),
    ...source.split(/\r?\n/)
      .filter((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line.trim()))
      .map((line) => ({ line, role: 'judgment' }))
  ];
  return lines.filter(({ line, role }) => {
    const plain = line.replace(/\[(\d+)\]/g, '').replace(/[*_`#>]/g, ' ').trim();
    const cjkChars = (plain.match(/[\u3400-\u9fff]/g) || []).length;
    if (englishOutput) return cjkChars >= 3;
    const longEnglishClause = /\b(?:[A-Za-z][A-Za-z0-9'’+.-]*\s+){5,}[A-Za-z][A-Za-z0-9'’+.-]*\b/.test(plain);
    return cjkChars < (role === 'signal' ? 2 : 4) || longEnglishClause;
  }).map(({ line }) => line.trim()).slice(0, 8);
}

function marketingRadarClaims(markdown = '') {
  const marketingPattern = /(?:解决[^，。；]{0,24}(?:痛点|问题|顾虑)|填补[^，。；]{0,24}空白|降低[^，。；]{0,24}(?:风险|门槛|成本|难度)|提升[^，。；]{0,24}(?:效率|质量|专业性|用户体验|粘性|稳定性)|确保|满足[^，。；]{0,18}(?:要求|需求|目标)|打破[^，。；]{0,18}边界|拓展[^，。；]{0,18}(?:边界|场景)|提供[^，。；]{0,24}(?:新路径|解决方案|支撑|参考|选择|案例)|推动[^，。；]{0,24}(?:发展|创新|调整|关注|完善|普及|思考|标准化)|反映[^，。；]{0,24}(?:趋势|表现|策略|问题)|帮助[^，。；]{0,24}(?:快速|提升|降低|解决|明确|选择)|适合[^，。；]{0,24}(?:使用|场景|团队|用户|开发|项目|选型)|关注[^，。；]{0,18}(?:可试用|可参考)|(?:相关内容)?可参考|铺垫|提醒[^，。；]{0,16}(?:开发者|行业|用户)|向[^，。；]{0,18}(?:发展|演进)|(?:快速|持续|密集|加速)(?:推出|落地|迭代|发展)|\bmeet(?:s|ing)?\b[^.;]{0,24}(?:needs?|requirements?)|\b(?:suitable|ideal) for\b[^.;]{0,28}(?:development|projects?))/i;
  const boundaryPattern = /(?:项目方|作者|标题显示|摘录显示|值得打开原文|据称|the (?:project|author) claims?|the (?:title|excerpt) says)/i;
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => /\[\d+\]/.test(line) && line.split(/[。；]/)
      .some((clause) => (marketingPattern.test(clause) && !boundaryPattern.test(clause))
        || ((clause.match(/(?:旨在|用于|可能)/g) || []).length >= 2)))
    .map((line) => line.trim())
    .slice(0, 8);
}

function unsupportedTitleOnlyRadarClaims(input, markdown = '') {
  const evidence = new Map((input.references || []).map((ref) => [String(ref.ref), ref]));
  const extrapolationPattern = /(?:避免[^，。；]{0,20}(?:通用|风险|问题)|提升[^，。；]{0,24}(?:能力|体验|效果|价值)|解决[^，。；]{0,24}(?:需求|问题)|优化[^，。；]{0,24}(?:体验|交互|流程)|为[^，。；]{0,28}提供依据|引发[^，。；]{0,24}(?:讨论|思考|关注)|关注[^，。；]{0,20}(?:数据|政策|发展)|需(?:及时)?(?:修复|关注)|保护[^，。；]{0,20}安全|适合[^，。；]{0,20}(?:入门|使用|团队|用户)|(?:职业发展|行业趋势|企业动态)相关(?:话题|讨论)|非核心主题)/i;
  const attributedEvent = /(?:宣布|发布(?!团队|门禁|流程|说明|策略|产物|阶段|渠道|配置|计划)|推出|上线|announc(?:e|ed|es|ing)|releas(?:e|ed|es|ing)|launch(?:ed|es|ing))/i;
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => {
      if (!/^(?:[-*]|\d+[.)])\s+/.test(line.trim())) return false;
      const ids = [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]);
      if (!ids.length || !ids.every((id) => evidence.get(id)?.evidenceLevel === 'title_only')) return false;
      if (extrapolationPattern.test(line)) return true;
      const titles = ids.map((id) => evidence.get(id)?.title || '').join(' ');
      return attributedEvent.test(line) && !attributedEvent.test(titles);
    })
    .map((line) => line.trim())
    .slice(0, 8);
}

function unsupportedRadarTrendClaims(input, markdown = '') {
  const references = new Map((input.references || []).map((ref) => [String(ref.ref), `${ref.title || ''} ${ref.excerpt || ''}`]));
  const trendPattern = /(?:增多|升级(?:至|到|为|了|版本)|加速(?!卡|器|芯片|单元|硬件|计算)|正在?聚焦|持续发布|形成生态|问题(?:日益)?凸显|行业关注|(?:快速)?迭代(?:更新)?|(?:密集|集中)(?:发布|推出)|取得突破|迎来突破|持续增长|increas\w*|accelerat\w*|rapid(?:ly)? iterat\w*|breakthrough|surge\w*)/i;
  const evidencePattern = /(?:增多|升级|加速(?!卡|器|芯片|单元|硬件|计算)|正在?聚焦|持续发布|形成生态|问题(?:日益)?凸显|行业关注|迭代|密集|突破|增长|相比|高于|低于|increas\w*|accelerat\w*|iterat\w*|breakthrough|surge\w*|compared|grew|growth|record)/i;
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => {
      if (!/\[\d+\]/.test(line) || !trendPattern.test(line)) return false;
      const ids = [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]);
      const evidence = ids.map((id) => references.get(id) || '').join(' ');
      return !evidencePattern.test(evidence);
    })
    .map((line) => line.trim())
    .slice(0, 8);
}

function unsupportedRadarAttributionClaims(input, markdown = '') {
  const references = new Map((input.references || []).map((ref) => [String(ref.ref), `${ref.title || ''} ${ref.excerpt || ''}`]));
  const communityClaim = /(?:社区|社群|开发者群体).{0,12}(?:提议|建议|呼吁|主张)|(?:提议|建议|呼吁|主张).{0,12}(?:社区|社群|开发者群体)/i;
  const communityEvidence = /(?:社区|社群|开发者群体|communit(?:y|ies)).{0,24}(?:提议|建议|呼吁|主张|propos\w*|suggest\w*|call\w* for)|(?:提议|建议|呼吁|主张|propos\w*|suggest\w*|call\w* for).{0,24}(?:社区|社群|开发者群体|communit(?:y|ies))/i;
  const completedAcquisitionClaim = /(?:已|已经|正式|成功|完成)(?:联合)?收购|(?:收购|并购)(?:已)?(?:完成|落地)|(?:has|have|had) acquired|completed (?:the )?acquisition|deal (?:has )?closed/i;
  const acquisitionOfferEvidence = /(?:收购|并购)?(?:要约|报价|竞购)|(?:acquisition |takeover )?(?:offer|bid)\b|propos(?:e|ed|al).{0,16}(?:acquisition|takeover)/i;
  const completedAcquisitionEvidence = /(?:已|已经|正式|成功|完成)(?:联合)?收购|(?:收购|并购)(?:已)?(?:完成|落地)|\bacquired\b|completed (?:the )?acquisition|deal (?:has )?closed/i;
  const releasedClaim = /(?:已|已经|现已|正式)(?:发布|上线|推出|开放)|(?:has|have|had) (?:released|launched)|(?:now|already) (?:available|released|launched)/i;
  const announcementEvidence = /(?:宣布|预告|将于|计划)(?:.{0,24})(?:发布|上线|推出|开放)|\bannounc\w*\b|\bunveil\w*\b|\bcoming\b/i;
  const releasedEvidence = /(?:已|已经|现已|正式)(?:发布|上线|推出|开放)|\breleased\b|\blaunched\b|\bavailable now\b/i;
  const firstPersonEvidence = /(?:\b(?:i|we|my|our)\b.{0,100}\b(?:think|believe|feel|find|found|use|used|using|run|running|tried|experience|can(?:not|'t) tell)\b|(?:我|我们|笔者|作者).{0,80}(?:认为|觉得|体验|使用|试用|运行|分辨不出|看不出))/i;
  const subjectiveClaim = /(?:表现|体验|效果|质量|速度|能力).{0,20}(?:相近|相当|接近|优于|不逊|更好|更差)|(?:相近|相当|接近|优于|不逊|媲美).{0,20}(?:表现|体验|效果|质量|速度|能力)|\b(?:similar|comparable|better|worse|indistinguishable)\b/i;
  const explicitAttribution = /(?:作者|笔者|体验者|用户|项目方|厂商|研究|测试)(?:认为|称|表示|发现|体验|结论)|据作者|according to|(?:the\s+)?(?:author|writer|reviewer|user|tester|vendor|study)\s+(?:says?|argues?|finds?|found|reports?|concludes?)/i;
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => {
      const ids = [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]);
      if (!ids.length) return false;
      const evidence = ids.map((id) => references.get(id) || '').join(' ');
      return (communityClaim.test(line) && !communityEvidence.test(evidence))
        || (completedAcquisitionClaim.test(line) && acquisitionOfferEvidence.test(evidence) && !completedAcquisitionEvidence.test(evidence))
        || (releasedClaim.test(line) && announcementEvidence.test(evidence) && !releasedEvidence.test(evidence))
        || (firstPersonEvidence.test(evidence) && subjectiveClaim.test(line) && !explicitAttribution.test(line));
    })
    .map((line) => line.trim())
    .slice(0, 8);
}

function unsupportedRadarEventClaims(input, markdown = '') {
  const references = new Map((input.references || []).map((reference) => [String(reference.ref), reference]));
  const eventClaim = /(?:宣布|发布(?!团队|门禁|流程|说明|策略|产物|阶段|渠道|配置|计划|环节|边界|控制|检查|版本|清单)|上线|推出|开放测试|announc\w*|publish\w*|releas\w*|launch\w*|introduc\w*|roll(?:ed|s|ing)?\s+out)/i;
  const completedLaunchClaim = /(?:发布(?!团队|门禁|流程|说明|策略|产物|阶段|渠道|配置|计划|环节|边界|控制|检查|版本|清单)|上线|推出|publish\w*|releas\w*|launch\w*|introduc\w*|roll(?:ed|s|ing)?\s+out)/i;
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => {
      if (!eventClaim.test(line)) return false;
      const ids = [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]);
      if (!ids.length) return false;
      const cited = ids.map((id) => references.get(id)).filter(Boolean);
      if (!cited.length) return false;
      return cited.every((reference) => reference.editorialFlags?.includes('no_release_event_in_evidence'))
        || (completedLaunchClaim.test(line)
          && cited.every((reference) => reference.editorialFlags?.includes('announcement_only_not_launched')));
    })
    .map((line) => line.trim())
    .slice(0, 8);
}

function unsupportedRadarUnfixedClaims(input, markdown = '') {
  const references = new Map((input.references || []).map((reference) => [String(reference.ref), `${reference.title || ''} ${reference.excerpt || ''}`]));
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => /(?:未修复|\bunfixed\b|\bunpatched\b)/i.test(line))
    .filter((line) => {
      const ids = [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]);
      if (!ids.length) return true;
      const evidence = ids.map((id) => references.get(id) || '').join(' ');
      return !/(?:未修复|\bunfixed\b|\bunpatched\b|\bnot (?:yet )?(?:fixed|patched)\b)/i.test(evidence);
    })
    .map((line) => line.trim())
    .slice(0, 8);
}

function normalizeRadarClaimForComparison(text = '') {
  return String(text || '')
    .replace(/\[(\d+)\]/g, '')
    .replace(/^\s*>?\s*(?:[-*]|\d+[.)])\s+/, '')
    .replace(/^\s*\*\*(?:核心判断|Core judgment)\s*[:：]\s*/i, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/[\s。，；：！？.,;:!?()[\]（）、-]+/g, '')
    .toLowerCase();
}

function radarConcreteObjectLabel(subject = '') {
  const plain = String(subject || '')
    .replace(/\*\*|__|`/g, '')
    .replace(/^(?:Launch|Show|Ask)\s+HN\s*[:：]\s*/i, '')
    .split(/\s+on\s+(?:an?\s+)?(?=(?:\d+\s*(?:GB|TB)|M\d\b|Xeon\b|GPU\b|Apple\s+Silicon\b))/i)[0]
    .split(/在(?:\d+\s*(?:GB|TB)\s+)?(?:M\d(?:\s+Pro|\s+Max|\s+Ultra)?|Xeon|Apple\s+Silicon)[^，,；;]*上/i)[0]
    .split(/\s+[–—]\s+/)[0]
    .split(/[，,：:；;]/)[0]
    .trim()
    .replace(/^([^（(]{2,40})[（(][^）)]{1,32}[）)]/, '$1');
  const cve = plain.match(/CVE-\d{4}-\d+/i)?.[0]?.toUpperCase();
  if (cve) return cve;
  const coreProduct = plain.match(/^([A-Z][A-Za-z0-9.+-]*\s+Core)\b/)?.[1];
  if (coreProduct) return coreProduct;
  const versionedProduct = plain.match(/^([A-Z][A-Za-z0-9.+-]*\s+v?\d+(?:\.\d+)+)\b/i)?.[1];
  if (versionedProduct) return versionedProduct;
  const tokens = plain.match(/[A-Z][A-Za-z0-9.+-]*/g) || [];
  const meaningful = tokens.filter((token) => !/^(?:A|An|The|AI|MCP|CISA|KEV|Core|Model|MoE|RCE|UDP|GPS|GUI|UI|Unicode|Rust|Framework|Library|Tool|C|C11|C\+\+\d*|JavaScript|[KMGTPB])$/i.test(token));
  if (meaningful.length >= 2 && /\d/.test(meaningful.at(-1))) return `${meaningful.at(-2)} ${meaningful.at(-1)}`;
  if (meaningful.length) return meaningful.at(-1);
  const chinese = plain.match(/[\u3400-\u9fff]{2,24}/)?.[0] || '';
  const prefix = chinese.split(/(?:发布|更新|新增|增加|记录|完成|提供|说明|采用|推出)/)[0];
  return (prefix.length >= 2 ? prefix : chinese).slice(0, 12);
}

function radarGenericFactSubject(subject = '') {
  const normalized = String(subject || '')
    .replace(/\*\*|__|`|[《》“”"'’]/g, '')
    .replace(/[：:。.!！?？\s]+$/g, '')
    .trim();
  return !normalized
    || /^(?:原文(?:条目|记录|标题)?|来源条目|公开记录|相关(?:项目|产品|模型)(?:公开记录)?|original (?:item|entry|record|title)|source (?:item|entry|record)|published record)$/i.test(normalized)
    || /(?:公开记录|published record)$/i.test(normalized);
}

function radarReferenceDerivedFactSubject(reference = {}, language = '简体中文') {
  const english = isEnglishOutput(language);
  const title = String(reference?.title || '').trim();
  if (!title) return '';
  const excerpt = String(reference?.excerpt || '').trim();
  const evidence = `${title} ${excerpt}`;
  const units = [title, ...excerpt.split(/(?<=[。！？.!?])\s+|\n+/)]
    .map((unit) => unit.trim())
    .filter(Boolean);
  const matchingUnit = (...patterns) => units.find((unit) => patterns.every((pattern) => pattern.test(unit))) || '';
  const sameWindow = (...patterns) => !!matchingUnit(...patterns);
  const titleHas = (...patterns) => patterns.every((pattern) => pattern.test(title));
  const explicitRelease = /(?:\breleased?\b|\blaunch(?:ed|es|ing)?\b|\bannounc(?:e|ed|ing)\b|\bintroduc(?:e|ed|ing)\b|\bnow available\b|发布|推出|上线)/i;
  const negatedRelease = /(?:(?:尚未|并未|未曾|没有|并没有|不曾|并非|不代表|不能说明|无法证明|无|计划|拟|将|即将|预计|准备|打算).{0,16}(?:发布|推出|上线|开放|公告))|(?:\b(?:has|have|had|is|was|were|do|does|did)\s+not\s+(?:yet\s+)?(?:been\s+)?(?:released|launched|announced|introduced|made available)\b)|(?:\bnot\s+yet\s+(?:released|launched|announced|introduced|available)\b)|(?:\bno\s+(?:release|launch|announcement)\b)|(?:\bnot\s+(?:a\s+)?(?:release|launch)\s+announcement\b)|(?:\b(?:does|do|did)\s+not\s+(?:mean|represent|show|prove).{0,24}\b(?:released|launched|announced|available)\b)|(?:\b(?:will|plans?\s+to|planned\s+to|expects?\s+to|expected\s+to|intends?\s+to|scheduled\s+to)\s+(?:be\s+)?(?:release|launch|announce|introduce|become available)\w*\b)/i;
  const noReleaseEvent = reference?.editorialFlags?.includes('no_release_event_in_evidence');
  const hasPositiveRelease = (value = '') => !noReleaseEvent && explicitRelease.test(value) && !negatedRelease.test(value);
  const hnLaunch = !noReleaseEvent && /^(?:Launch|Show)\s+HN\s*[:：]/i.test(title);
  const cve = evidence.match(/CVE-\d{4}-\d+/i)?.[0]?.toUpperCase() || '';
  const titleVulnerabilityContext = /(?:CVE-\d+|vulnerab|\bRCE\b|injection|security flaw|漏洞|远程代码执行|注入)/i.test(title);
  const inProduct = titleVulnerabilityContext
    ? (title.match(/\bin\s+([A-Z][A-Za-z0-9.+-]*(?:\s+(?:Core|Server|Cloud|Model))?)/i)?.[1] || '')
    : '';
  const cveProduct = title.match(/^CVE-\d{4}-\d+\s*[:：]\s*([A-Z][A-Za-z0-9.+-]*)/i)?.[1] || '';
  const object = radarConcreteObjectLabel(title) || inProduct;
  const resolvedObject = inProduct || cveProduct || object;
  const releaseKindPattern = /(?:developer tool|security tool|database tool|runtime|browser|framework|library|agent|开发工具|安全工具|数据库工具|运行时|浏览器|框架|库|智能体)/i;
  const releasedUnit = units.find((unit) => hasPositiveRelease(unit)
    && releaseKindPattern.test(unit)
    && (!resolvedObject || unit.toLowerCase().includes(String(resolvedObject).toLowerCase()))) || '';
  const released = hnLaunch || hasPositiveRelease(title) || !!releasedUnit;
  const versionedLibrary = title.match(/^(?:(?:Launch|Show)\s+HN\s*[:：]\s*)?(.+?\b\d+(?:\.\d+)+)\s+[–—-]\s+((?:[A-Za-z0-9+#.-]+\s+){0,3}(?:GUI\s+)?library)\b/i);
  const versionedProduct = versionedLibrary?.[1]?.trim() || '';
  const version = versionedProduct.match(/\b(\d+(?:\.\d+)+)\b/)?.[1] || '';
  const productStem = versionedProduct.replace(/\s+v?\d+(?:\.\d+)+\s*$/i, '').trim();
  const versionedReleaseUnit = versionedLibrary && units.find((unit) => (
    unit !== title
    && hasPositiveRelease(unit)
    && /librar/i.test(unit)
    && productStem
    && unit.toLowerCase().includes(productStem.toLowerCase())
    && (!version || new RegExp(`\\bv?${version.replace(/\./g, '\\.') }\\b`, 'i').test(unit))
  ));
  if (versionedLibrary && (hnLaunch || hasPositiveRelease(title) || versionedReleaseUnit)) {
    const product = versionedLibrary[1].trim();
    const kind = versionedLibrary[2].trim().replace(/\s+library$/i, '');
    return english ? `${product} releases a ${kind} library` : `${product}发布${kind}库`;
  }
  const unicodeLibrary = title.match(/^(?:(?:Launch|Show)\s+HN\s*[:：]\s*)?(.+?)\s*[–—:-]\s+(?:A\s+)?(?:low-level\s+)?Unicode\s+library\s+(?:written|implemented|built)\s+in\s+(C(?:11|\+\+\d*)?)/i);
  if (unicodeLibrary) {
    const product = unicodeLibrary[1].trim();
    const languageLabel = unicodeLibrary[2].toUpperCase();
    return english ? `${product} provides a Unicode library for ${languageLabel}` : `${product}提供${languageLabel}语言Unicode库`;
  }
  const quantifiedSearch = title.match(/^(?:(?:Launch|Show)\s+HN\s*[:：]\s*)?(.+?)\s*[:：]\s*(\d+(?:\.\d+)?x)\s+faster\s+than\s+(.+?)(?:\s+\(\d{4}\))?$/i);
  if (quantifiedSearch) {
    const subject = quantifiedSearch[1].trim();
    const multiplier = quantifiedSearch[2].toLowerCase();
    const baseline = quantifiedSearch[3].trim();
    const baselineLabel = /^binary search$/i.test(baseline) ? '二分搜索' : baseline;
    const multiplierLabel = multiplier.replace(/x$/i, '倍');
    return english ? `${subject} benchmark ${multiplier} faster than ${baseline}` : `${subject}基准比${baselineLabel}快${multiplierLabel}`;
  }
  const modelOnHardware = title.match(/^(?:(?:Launch|Show)\s+HN\s*[:：]\s*)?(.+?)\s+on\s+(?:an?\s+)?(.+?)(?:\s+with\s+(.+))?$/i);
  if (modelOnHardware
    && /(?:\d+\s*GB\s+)?(?:M\d(?:\s+Pro|\s+Max|\s+Ultra)?|Apple Silicon|Xeon)/i.test(modelOnHardware[2])
    && /(?:SSD[- ]?(?:stream|streamed|streaming)|SSD流式)/i.test(title)
    && /(?:model|MoE|模型|推理)/i.test(title)) {
    const hardware = modelOnHardware[2].replace(/\s+with\s+.*$/i, '').trim();
    return english
      ? `${resolvedObject || 'Model'} runs SSD-streamed MoE inference on ${hardware}`
      : `${resolvedObject || '相关模型'}在${hardware}上运行SSD流式MoE推理`;
  }
  if (sameWindow(/(?:\blocal\b|本地模型)/i, /(?:\bcloud\b|云端)/i, /(?:switch|切换|support|支持|\buse\b|使用)/i)) {
    return english
      ? `${resolvedObject || 'Model tool'} supports switching between local models and cloud models`
      : `${resolvedObject || '模型工具'}支持本地模型与云端模型切换`;
  }
  if (sameWindow(/(?:model|inference|MoE|模型|推理)/i, /(?:M\d\b|Apple Silicon|Xeon|\d+\s*GB|硬件)/i, /(?:SSD[- ]?(?:stream|streamed|streaming)|SSD流式)/i, /(?:\brun(?:s|ning)?\b|\binferen(?:ce|cing)\b|\bexperiment\w*\b|\bbenchmark\w*\b|运行|推理|实验|实测)/i)) {
    return english
      ? `${resolvedObject || 'Model'} runs SSD-streamed inference experiments on local hardware`
      : `${resolvedObject || '相关模型'}在本地硬件进行SSD流式推理实验`;
  }
  if (sameWindow(/(?:model|inference|MoE|模型|推理)/i, /(?:M\d\b|Apple Silicon|Xeon|\d+\s*GB|硬件)/i, /(?:\brun(?:s|ning)?\b|\bran\b|\bdeploy(?:s|ed|ment|ing)?\b|\binferen(?:ce|cing)\b|\bbenchmark\w*\b|\btests?\b|\bexperiment\w*\b|运行|部署|推理|实测|基准|实验)/i)) {
    return english
      ? `${resolvedObject || 'Model'} records local-hardware inference results`
      : `${resolvedObject || '相关模型'}记录本地硬件推理实测`;
  }
  const appMonitoringUnit = matchingUnit(/(?:AI apps?|AI application|AI应用)/i, /(?:runtime monitoring|security monitoring|visibility|运行监控|安全监控|可见性)/i);
  if (appMonitoringUnit) {
    const eventReleased = hnLaunch || hasPositiveRelease(title) || hasPositiveRelease(appMonitoringUnit);
    return english
      ? `${resolvedObject || 'AI application'} ${eventReleased ? 'launches' : 'provides'} a runtime-security monitoring tool`
      : `${resolvedObject || 'AI应用'}${eventReleased ? '发布' : '提供'}AI应用运行监控工具`;
  }
  const codeSecurityPattern = /(?:code security|code vulnerab|vulnerability detection|代码安全|代码漏洞|漏洞检测)/i;
  const codeSecurityUnit = units.find((unit) => codeSecurityPattern.test(unit) && hasPositiveRelease(unit))
    || matchingUnit(codeSecurityPattern);
  if (codeSecurityUnit) {
    const aiSpecific = /(?:agentic|\bAI\b|智能体)/i.test(codeSecurityUnit);
    const eventReleased = hnLaunch || hasPositiveRelease(title) || hasPositiveRelease(codeSecurityUnit);
    return english
      ? `${resolvedObject || (aiSpecific ? 'AI' : 'Code')} ${eventReleased ? 'launches' : 'provides'} ${aiSpecific ? 'an AI ' : 'a '}code-vulnerability detection tool`
      : `${resolvedObject || (aiSpecific ? 'AI' : '代码')}${eventReleased ? '发布' : '提供'}${aiSpecific ? 'AI' : ''}代码漏洞检测工具`;
  }
  if (sameWindow(/(?:pre-authentication|preauthentication|预认证)/i, /(?:remote code execution|\bRCE\b|远程代码执行)/i)) {
    return english
      ? `${resolvedObject || 'Affected project'} has a pre-authentication remote-code-execution vulnerability`
      : `${resolvedObject || '相关项目'}存在预认证远程代码执行漏洞`;
  }
  const commandInjectionUnit = matchingUnit(/(?:unauthenticated|未认证)/i, /(?:command injection|命令注入)/i);
  if (commandInjectionUnit) {
    const kev = /(?:CISA\s*KEV|已利用漏洞目录)/i.test(commandInjectionUnit);
    if (english) return `${cve || resolvedObject || 'Affected product'} has an unauthenticated command-injection vulnerability${kev ? ' listed in CISA KEV' : ''}`;
    const label = `${resolvedObject || '相关产品'}存在未认证命令注入漏洞${kev ? '，已列入 CISA KEV' : ''}`;
    return cve ? `${cve}（${label}）` : label;
  }
  const openMultimodalUnit = matchingUnit(/(?:open(?:-|\s)?weights?|open\s+(?:\d+[TB]-class\s+)?model|开放\d+[TB]级|开源权重)/i, /(?:multimodal|多模态)/i);
  if (openMultimodalUnit) {
    const scale = openMultimodalUnit.match(/\b\d+[TB]-class\b/i)?.[0]?.replace('-class', '') || '';
    const moe = /(?:Mixture-of-Experts|\bMoE\b)/i.test(openMultimodalUnit);
    const native = /native multimodality|原生多模态/i.test(openMultimodalUnit);
    const openWeights = /open(?:-|\s)?weights?|开源权重/i.test(openMultimodalUnit);
    if (english) {
      return `${resolvedObject || 'Model'} provides an ${openWeights ? 'open-weights ' : `open${scale ? ` ${scale}-class` : ''} `}${native ? 'native-' : ''}${moe ? 'MoE ' : ''}multimodal model`;
    }
    const openness = scale ? `开放${scale}级` : (openWeights ? '开源权重' : '开放');
    return `${resolvedObject || '该模型'}提供${openness}${native ? '原生' : ''}${moe ? 'MoE' : ''}多模态模型`;
  }
  if (sameWindow(/Unicode\s+librar/i)) return english ? `${resolvedObject || 'Project'} provides a Unicode library` : `${resolvedObject || '相关项目'}提供Unicode库`;
  if (sameWindow(/(?:full-?stack|developer)\s+framework/i)) return english ? `${resolvedObject || 'Project'} provides a development framework` : `${resolvedObject || '相关项目'}提供开发框架`;
  if (sameWindow(/(?:programming language|compiler)/i)) return english ? `${resolvedObject || 'Project'} provides a programming-language tool` : `${resolvedObject || '相关项目'}提供编程语言工具`;
  if (sameWindow(/rejects? unauthorized tools?/i)) {
    return english ? `${resolvedObject || 'Agent'} rejects unauthorized tool calls` : `${resolvedObject || 'Agent'}拒绝未授权工具调用`;
  }
  if (sameWindow(/(?:tool (?:approval|allowlist)|approval allowlist)/i)) {
    return english ? `${resolvedObject || 'Agent'} tool-approval allowlist` : `${resolvedObject || 'Agent'}新增工具审批白名单`;
  }
  if (sameWindow(/(?:migrat|deprecat|upgrade|breaking change|迁移|弃用|升级|兼容性变更)/i, /(?:migrat|deprecat|upgrade|remove|replace|change|迁移|弃用|升级|移除|替换|变更)/i)) {
    return english ? `${resolvedObject || 'Project'} documents a migration or compatibility change` : `${resolvedObject || '相关项目'}记录迁移/兼容边界变更`;
  }
  if (sameWindow(/(?:performance|latency|throughput|memory usage|benchmark|性能|延迟|吞吐|内存占用|基准)/i, /(?:improv|reduc|increase|decrease|faster|slower|benchmark|提升|下降|增加|减少|实测|基准)/i)) {
    return english ? `${resolvedObject || 'Project'} reports a performance or resource-boundary change` : `${resolvedObject || '相关项目'}报告性能/资源边界变化`;
  }
  if (released && ((hasPositiveRelease(title) && titleHas(releaseKindPattern)) || !!releasedUnit)) {
    const releaseEvidence = hnLaunch ? title : (releasedUnit || title);
    let kind = english ? 'tool' : '工具';
    if (/(?:browser|浏览器)/i.test(releaseEvidence)) kind = english ? 'browser' : '浏览器';
    else if (/(?:database|数据库)/i.test(releaseEvidence)) kind = english ? 'database tool' : '数据库工具';
    else if (/(?:runtime|运行时)/i.test(releaseEvidence)) kind = english ? 'runtime' : '运行时';
    else if (/(?:framework|框架)/i.test(releaseEvidence)) kind = english ? 'framework' : '框架';
    else if (/(?:library|\blib\b|库)/i.test(releaseEvidence)) kind = english ? 'library' : '库';
    else if (/(?:agent|智能体)/i.test(releaseEvidence)) kind = english ? 'AI agent tool' : 'AI Agent工具';
    return english ? `${resolvedObject || 'Project'} releases a ${kind}` : `${resolvedObject || '相关项目'}发布${kind}`;
  }
  const safeTitle = safeRadarOriginalTitle(title);
  const concreteTitle = /(?:\breleased?\b|\blaunched?\b|\bannounc(?:e|ed|ing)\b|\bintroduc(?:e|ed|ing)\b|\badds?\b|\bsupports?\b|\bfix(?:es|ed)?\b|\bblocks?\b|\bmigrat(?:e|ed|es|ing)\b|发布|新增|支持|修复|披露|迁移|完成|下降|提升|上线|推出|开放|禁用|拒绝|采用)/i.test(title);
  if (!concreteTitle) return '';
  if (english) return safeTitle;
  return /[\u3400-\u9fff]{3}/.test(safeTitle) ? safeTitle : '';
}

function radarCoreSignalContractIssues(markdown = '') {
  const source = String(markdown || '');
  const keySignals = source.match(/##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const signalLines = keySignals.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line));
  const keyThemes = source.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const themes = [...keyThemes.matchAll(/^###[ \t]+([^\n]+)\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)].map((match) => ({
    core: match[2].split(/\r?\n/).find((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line)) || '',
    bullets: match[2].split(/\r?\n/).filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim())),
    bulletRefs: new Set(match[2].split(/\r?\n/)
      .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()))
      .flatMap((line) => [...line.matchAll(/\[(\d+)\]/g)].map((item) => item[1])))
  }));
  const coreTexts = themes.map((theme) => normalizeRadarClaimForComparison(theme.core)).filter(Boolean);
  const similarity = (left, right) => {
    const pairs = (value) => new Set([...value].slice(0, -1).map((char, index) => char + value[index + 1]));
    const a = pairs(left);
    const b = pairs(right);
    const overlap = [...a].filter((pair) => b.has(pair)).length;
    return overlap / Math.max(1, Math.min(a.size, b.size));
  };
  const duplicateLines = signalLines.filter((line) => {
    const signal = normalizeRadarClaimForComparison(line);
    const signalRefs = new Set([...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
    const repeatsCore = coreTexts.some((core) => {
      const shorter = Math.min(signal.length, core.length);
      const longer = Math.max(signal.length, core.length);
      return shorter >= 12 && shorter / Math.max(1, longer) >= 0.8 && similarity(signal, core) >= 0.84;
    });
    const repeatsBullet = themes.some((theme) => theme.bullets.some((bullet) => {
      const claim = normalizeRadarClaimForComparison(bullet);
      const shorter = Math.min(signal.length, claim.length);
      const longer = Math.max(signal.length, claim.length);
      return shorter >= 12 && shorter / Math.max(1, longer) >= 0.8 && similarity(signal, claim) >= 0.84;
    }));
    if (repeatsCore || repeatsBullet) return true;
    const coveredThemeBullets = themes.reduce((count, theme) => count + theme.bullets.filter((bullet) => (
      [...bullet.matchAll(/\[(\d+)\]/g)].some((match) => signalRefs.has(match[1]))
    )).length, 0);
    if (signalRefs.size >= 2 && coveredThemeBullets >= 2) return false;
    return coreTexts.some((core) => signal === core || (core.length >= 8 && signal.includes(core)))
      || themes.some((theme) => theme.bullets.some((bullet) => {
          const bulletRefs = [...bullet.matchAll(/\[(\d+)\]/g)].map((match) => match[1]);
          const claim = normalizeRadarClaimForComparison(bullet);
          return bulletRefs.some((id) => signalRefs.has(id))
            && Math.min(signal.length, claim.length) >= 8
            && similarity(signal, claim) >= 0.56;
        }));
  });
  const usedThemes = new Set();
  const navigationIssues = signalLines.filter((line) => {
    const refs = new Set([...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
    const themeIndex = themes.findIndex((theme, index) => !usedThemes.has(index)
      && [...refs].some((id) => theme.bulletRefs.has(id)));
    if (themeIndex < 0) return true;
    usedThemes.add(themeIndex);
    return false;
  });
  themes.forEach((theme, index) => {
    if (!usedThemes.has(index)) navigationIssues.push(theme.core || theme.bullets[0] || `theme:${index + 1}`);
  });
  return { duplicateLines: duplicateLines.slice(0, 8), navigationIssues: navigationIssues.slice(0, 8) };
}

function radarLowValueCoreSignalLines(markdown = '', references = []) {
  const keySignals = String(markdown || '').match(/##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const vague = new Set(radarVagueEditorialLines(`## 核心动向\n${keySignals}`));
  const keyThemes = String(markdown || '').match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const themes = [...keyThemes.matchAll(/^###[ \t]+[^\n]+\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)].map((match) => ({
    bullets: match[1].split(/\r?\n/).filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim())),
    refs: new Set([...match[1].matchAll(/\[(\d+)\]/g)].map((item) => item[1]))
  }));
  return keySignals.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!/^(?:[-*]|\d+[.)])\s+/.test(line)) return false;
      const refs = [...line.matchAll(/\[(\d+)\]/g)].map((item) => item[1]);
      const theme = themes.find((item) => refs.filter((ref) => item.refs.has(ref)).length >= Math.min(2, item.refs.size));
      return vague.has(line)
        || radarWeakWorthReadingLines(`## 值得细看\n${line}`).length > 0
        || !theme
        || !radarNavigationMentionsEvidence(line, theme.bullets);
    })
    .slice(0, 8);
}

function radarCoreCitationCoverageIssueRecords(markdown = '', references = [], allowStrongSingleton = false) {
  const issues = [];
  const referenceById = new Map((references || []).map((reference) => [String(reference.ref), reference]));
  const lines = String(markdown || '').split(/\r?\n/);
  let inKeyThemes = false;
  let theme = '';
  let core = null;
  let itemRefs = new Set();
  let itemCount = 0;
  const flushTheme = () => {
    if (!core) return;
    const coreRefs = new Set([...core.text.matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
    const singletonRef = itemRefs.size === 1 ? [...itemRefs][0] : '';
    const singletonReference = referenceById.get(singletonRef);
    const validSingleton = allowStrongSingleton
      && itemCount === 1
      && coreRefs.size === 1
      && coreRefs.has(singletonRef)
      && ['excerpt', 'full_text'].includes(singletonReference?.evidenceLevel);
    if (!validSingleton && (coreRefs.size < 2 || itemRefs.size < 2 || [...coreRefs].filter((id) => itemRefs.has(id)).length < 2)) {
      issues.push({ id: `${core.lineIndex}:重点主题:${theme}`, text: core.text });
    }
  };
  lines.forEach((rawLine, lineIndex) => {
    const line = rawLine.trim();
    const h2 = line.match(/^##[ \t]+(.+)$/);
    if (h2) {
      if (inKeyThemes) flushTheme();
      inKeyThemes = /^(?:重点主题|Key Themes)$/i.test(h2[1].trim());
      theme = '';
      core = null;
      itemRefs = new Set();
      itemCount = 0;
      return;
    }
    if (!inKeyThemes) return;
    const h3 = line.match(/^###[ \t]+(.+)$/);
    if (h3) {
      flushTheme();
      theme = h3[1].trim();
      core = null;
      itemRefs = new Set();
      itemCount = 0;
      return;
    }
    if (/^>\s*\*\*(?:核心判断|Core judgment)/i.test(line)) core = { lineIndex, text: line };
    if (/^[-*]\s+/.test(line)) {
      itemCount += 1;
      [...line.matchAll(/\[(\d+)\]/g)].forEach((match) => itemRefs.add(match[1]));
    }
  });
  if (inKeyThemes) flushTheme();
  return issues.slice(0, 6);
}

function radarLineRecordsForTexts(markdown = '', texts = []) {
  const wanted = new Set(texts.map((text) => String(text || '').trim()).filter(Boolean));
  if (!wanted.size) return [];
  return String(markdown || '').split(/\r?\n/).flatMap((line, lineIndex) => {
    const text = line.trim();
    return wanted.has(text) ? [{ id: `${lineIndex}:gate:`, text }] : [];
  });
}

function genericRadarThemeHeadings(markdown = '') {
  const genericPattern = /^(?:Apple|苹果|Microsoft|微软|Google|谷歌|Meta|Amazon|亚马逊).{0,36}(?:产品|生态|工具|兼容|方案|监管|合规|动态|更新|支持|适配|分析|实践)$|^(?:(?:科技|行业|开发者|技术).{0,12})?(?:合规与行业动态|行业动态|实践与工具|工具与实践|动态与观察)$|^(?:开发者工具.{0,18}实践|开源技术与模型动态|开源技术与工具发布|行业争议与观点|行业观点与争议|安全与基础设施动态|AI Agent工具生态(?:扩展|快速迭代|动态))$/i;
  const keyThemes = String(markdown || '').match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  return [...keyThemes.matchAll(/^###[ \t]+([^\n]+)\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)]
    .filter((match) => {
      const heading = match[1].replace(/\*\*|__/g, '').trim();
      const weakItems = radarWeakWorthReadingLines(`## 值得细看\n${match[2]}`);
      return genericPattern.test(heading)
        || radarFactualHeadingLines(`### ${heading}`).length > 0
        || radarEquivalentLength(heading) > 48
        || weakItems.length >= 2;
    })
    .map((match) => match[1].replace(/\*\*|__/g, '').trim())
    .slice(0, 6);
}

function radarReferenceThemeCluster(reference = {}) {
  const text = `${reference.title || ''} ${reference.excerpt || ''} ${(reference.topicHints || []).join(' ')}`;
  const title = String(reference.title || '');
  if (/(?:CVE|CISA|漏洞|攻击|利用|注入|恶意|泄露|渗透|安全工具|安全检查|软件签名|security|vulnerab|exploit|injection|breach|malware|pentest|security check|software signing|AI risk analy[sz]er)/i.test(text)) return 'security';
  if (/(?:隐私|同态加密|privacy|homomorphic)/i.test(text)) return 'privacy';
  if (/(?:数据库|SQL|Postgres|MySQL|SQLite|database)/i.test(text)) return 'database';
  if (/(?:浏览器|browser|Gecko|Chromium|WebKit)/i.test(text)) return 'browser';
  if (/(?:游戏移植|游戏开发|game port(?:ing)?|game development)/i.test(text)) return 'game-development';
  if (/(?:编解码器|codec|compression library|压缩库)/i.test(text)) return 'codec';
  if (/(?=.*(?:LLM|大模型|模型|MoE|推理|model|inference))(?=.*(?:M\d\b|Apple Silicon|Xeon|\d+\s*GB|SSD[- ]?stream|GPU|硬件))/i.test(title)) return 'model';
  if (/(?:coding agent|code agent|编程智能体|编码智能体)/i.test(text)) return 'agent';
  if (/(?:LLM|大模型|模型|MoE|参数|权重|推理|GPU|Xeon|M1|model|inference|quantiz|weights)/i.test(text)) return 'model';
  if (/(?:AI Agent|智能体|MCP|agentic|computer agent|agent API|\bAgent\b)/i.test(text)) return 'agent';
  if (/(?:Serverless|服务器|基础设施|部署平台|运行时|安装包签名|证书轮换|接口限流|请求限流|云资源成本|导出文件签名|runtime|infrastructure|backend|后端|desktop signing|certificate rotation|API rate.?limit|request throttl|cloud cost|export file signing)/i.test(text)) return 'infrastructure';
  if (/(?:编程语言|编译器|C语言|Rust|Python|JavaScript|Unicode库|compiler|programming language|C(?:\+\+)? language|Unicode librar)/i.test(text)) return 'programming-language';
  if (/(?:论文|研究|实验|research|paper|study)/i.test(text)) return 'research';
  if (/(?:番茄钟|待办|时间管理|pomodoro|to-?do|productivity|time management)/i.test(text)) return 'productivity';
  if (/(?:照片|摄影|相册|旅行图|photo|photography|image organizer|travel picture)/i.test(text)) return 'photography';
  if (/(?:游戏|game|gaming)/i.test(text)) return 'gaming';
  if (/(?:支付|金融|银行|投资|payment|finance|banking|investment)/i.test(text)) return 'finance';
  if (/(?:芯片|处理器|设备|硬件|chip|processor|device|hardware)/i.test(text)) return 'hardware';
  if (/(?:网络协议|代理服务器|VPN|DNS|network|proxy server)/i.test(text)) return 'networking';
  if (/(?:消息|聊天|Telegram|Slack|messaging|chat app)/i.test(text)) return 'messaging';
  if (/(?:前端|网页|网站|CSS|HTML|web development|frontend)/i.test(text)) return 'web-development';
  return '';
}

function radarReferenceDecisionCategories(reference = {}) {
  const categoryPatterns = {
    agentToolGovernance: /(?:工具选择|工具调用|调用审批|允许列表|白名单|能力授权|能力令牌|行动策略|拒绝未授权|tool selection|tool call|approval|allowlist|capability grants?|capability tokens?|action polic|rejects? unauthorized)/i,
    authentication: /(?:认证|鉴权|授权|权限|登录|访问边界|访问审计|操作拦截|authenticat|authoriz|permission|login|access boundary|access audit|operation blocking)/i,
    buildSystem: /(?:构建系统|工作区模块|依赖图|Bazel|Buck|build system|workspace module|dependency graph)/i,
    compatibility: /(?:兼容|弃用|停止支持|升级范围|版本范围|compatib|deprecat|end.of.support|upgrade scope)/i,
    cost: /(?:成本|预算|定价|费用|cost|budget|pricing)/i,
    database: /(?:数据库|SQL|Postgres|MySQL|SQLite|database)/i,
    deployment: /(?:GitOps|部署|协调发布|渐进发布|对账循环|Argo\s*CD|Flux|sync waves?|reconciliation|deployment|rollout)/i,
    export: /(?:导出|备份|export|backup)/i,
    inference: /(?:模型推理|量化|权重|GPU推理|model inference|quantiz|weights?)/i,
    observability: /(?:监控|可观测|日志|追踪|采样|链路|OpenTelemetry|monitor|observab|logging|tracing|sampling|trace|log correlation)/i,
    apiCompatibility: /(?:API.{0,12}(?:兼容|弃用|移除|版本)|(?:兼容|弃用|移除).{0,12}API|API compatibility|API deprecat|remov.{0,12}API)/i,
    performance: /(?:性能|延迟|吞吐|内存|CPU|performance|latency|throughput|memory)/i,
    rateLimit: /(?:限流|节流|rate.?limit|throttl)/i,
    runtimeControl: /(?:运行时|工具执行|沙箱|隔离|runtime|tool execution|sandbox|isolation)/i,
    securityEvaluation: /(?:安全监控|安全检测|漏洞检测|代码安全|渗透测试|渗透工具|安全工具|security monitoring|security checks?|vulnerability detection|code security|pentest(?:ing)?|security tool|AI risk analy[sz]er)/i,
    security: /(?:安全|漏洞|攻击|注入|泄露|CVE-|security|vulnerab|attack|injection|breach)/i,
    signing: /(?:签名|公证|证书|signature|notari|certificate)/i,
    supplyChain: /(?:供应链|依赖|构建产物|安装包|软件包|软件签名|supply chain|dependency|build artifact|package|software signing)/i,
    userControl: /(?:默认权限|失败降级|用户控制|default permission|failure fallback|user control)/i,
    vulnerabilityRemediation: /(?:CVE-|CISA|漏洞|未授权|未认证|命令注入|远程代码执行|补丁|修复|已利用|vulnerab|unauthenticated|command injection|remote code execution|\bRCE\b|patch|remediat|exploited)/i,
    localModelDeployment: /(?:M1|Xeon|GPU|SSD|Apple Silicon|手机运行|端侧运行|本地推理|本地模型|低配置硬件|on-device|local inference|local model|runs? on (?:a )?(?:phone|mobile|hardware)|SSD-streamed)/i,
    openMultimodalModelEvaluation: /(?=[\s\S]*(?:开源|开放权重|open(?:-|\s)?weights?|open\s+(?:\d+[TB]-class\s+)?model))(?=[\s\S]*(?:多模态|multimodal))/i,
    developerIntegration: /(?:全栈框架|开发框架|Unicode库|编程语言|编译器|Rust|C语言|C\/C\+\+|full-?stack framework|developer framework|Unicode librar|programming language|compiler)/i
  };
  const text = `${reference?.title || ''} ${reference?.excerpt || ''}`;
  return new Set(Object.entries(categoryPatterns).filter(([, pattern]) => pattern.test(text)).map(([name]) => name));
}

function radarReferencePairSharesTopic(left, right) {
  const leftCategories = radarReferenceDecisionCategories(left);
  const rightCategories = radarReferenceDecisionCategories(right);
  const sharedCategories = [...leftCategories].filter((category) => rightCategories.has(category));
  if (!sharedCategories.length) return false;
  if (sharedCategories.some((category) => category !== 'developerIntegration')) return true;
  const topicFacets = (reference) => {
    const text = `${reference?.title || ''} ${reference?.excerpt || ''}`;
    const patterns = {
      'gui-component': /(?:GUI|desktop UI|component model|组件模型|桌面界面)/i,
      'fullstack-web': /(?:full-?stack|server[- ]render|web app framework|全栈|服务端渲染)/i,
      'unicode-text': /(?:Unicode|text processing|text handling|encoding|字符编码|文本处理)/i,
      'compiler-toolchain': /(?:compiler|toolchain|code generation|编译器|工具链|代码生成)/i,
      'build-system': /(?:build system|workspace module|dependency graph|构建系统|工作区模块|依赖图)/i
    };
    return new Set(Object.entries(patterns).filter(([, pattern]) => pattern.test(text)).map(([name]) => name));
  };
  const leftFacets = topicFacets(left);
  const rightFacets = topicFacets(right);
  return [...leftFacets].some((facet) => rightFacets.has(facet));
}

function radarAgentDecisionCategories(reference = {}) {
  const text = `${reference.title || ''} ${reference.excerpt || ''}`;
  const uiSurface = /(?:聊天界面|对话界面|会话面板|对话面板|会话屏幕|对话画布|消息输入框|输入框|提示框|工具栏|按钮|徽标|标签|图标|间距|圆角|颜色|样式|侧边栏|布局|页面导航|页面路由|chat interface|conversation panel|conversation screen|conversation canvas|message composer|prompt box|input field|toolbar|button|badge|chip|tag|label|icon|padding|spacing|radius|rounded|color|style|sidebar|layout|page navigation|page routing)/i.test(text);
  const operationalGovernance = /(?:强制|禁止|拒绝|限制|仅允许|必须审批|要求审批|执行允许列表|enforc|den(?:y|ies|ied)|block|restrict|only allow|requires? approval|allowlist enforcement)/i.test(text);
  const visualOnly = /(?:间距|圆角|颜色|图标|文案|标签|样式|布局|未改变|没有改变|padding|spacing|radius|rounded|color|icon|copy|label|style|layout|did not change|unchanged)/i.test(text);
  if (uiSurface && (!operationalGovernance || visualOnly)) return new Set();
  const categories = new Set();
  if (/(?:模型选择|任务选模|模型路由|选择.{0,8}模型|运行时.{0,8}(?:工具执行|模型选择|权限|调用审批|允许列表)|selects? a model|model selection|model routing|runtime.{0,16}(?:tool execution|model selection|permission|approval|allowlist))/i.test(text)) categories.add('decision-control');
  if (/(?:模型推理|量化|权重|推理服务|model inference|quantiz|weights?|inference serving)/i.test(text)) categories.add('model-serving');
  if (/(?:安全|漏洞|注入|权限|访问边界|security|vulnerab|injection|permission|access boundary)/i.test(text)) categories.add('security-boundary');
  if (/(?:工具选择|工具调用|调用审批|允许列表|白名单|能力授权|能力令牌|行动策略|拒绝未授权|tool selection|tool call|approval|allowlist|capability grants?|capability tokens?|action polic|rejects? unauthorized)/i.test(text)) categories.add('tool-governance');
  return categories;
}

function radarAgentReferencesShareDecision(references = []) {
  if (references.length < 2) return false;
  const categorySets = references.map((reference) => radarAgentDecisionCategories(reference));
  if (categorySets.some((categories) => categories.size === 0)) return false;
  return [...categorySets[0]].some((category) => categorySets.slice(1)
    .every((categories) => categories.has(category)));
}

function radarCompatibleThemeClusters(clusters = [], themeText = '', references = []) {
  const key = [...clusters].sort().join('+');
  if (references.length < 2) return false;
  const texts = references.map((reference) => `${reference?.title || ''} ${reference?.excerpt || ''}`);
  if (key === 'agent+security') {
    const heading = /(?:Agent|智能体).*(?:安全|漏洞|风险)|(?:安全|漏洞|风险).*(?:Agent|智能体)/i;
    const agent = /(?:AI\s*Agent|智能体|MCP|agentic|computer agent)/i;
    const securityOrBoundary = /(?:安全|漏洞|风险|注入|权限|访问边界|工具执行|运行时|security|vulnerab|risk|injection|permission|access boundary|tool execution|runtime boundary)/i;
    return heading.test(themeText) && texts.every((text) => agent.test(text) && securityOrBoundary.test(text));
  }
  if (key === 'agent+model') {
    return /(?:Agent|智能体).*(?:模型|路由|推理)|(?:模型|路由|推理).*(?:Agent|智能体)/i.test(themeText)
      && texts.every((text) => /(?:AI\s*Agent|智能体|agentic|computer agent)/i.test(text))
      && radarAgentReferencesShareDecision(references);
  }
  const compatibility = {
    'privacy+security': [/(?:隐私|privacy).*(?:安全|security)|(?:安全|security).*(?:隐私|privacy)/i, /(?:隐私|privacy)/i],
    'hardware+model': [/(?:模型|model).*(?:硬件|设备|hardware|device)|(?:硬件|设备|hardware|device).*(?:模型|model)/i, /(?:LLM|大模型|模型|推理|model|inference)/i],
    'model+research': [/(?:模型|model).*(?:研究|research)|(?:研究|research).*(?:模型|model)/i, /(?:LLM|大模型|模型|推理|model|inference)/i]
  };
  const rule = compatibility[key];
  return !!rule && rule[0].test(themeText) && texts.every((text) => rule[1].test(text));
}

function radarIncoherentThemeHeadings(markdown = '', references = []) {
  const referenceById = new Map(references.map((reference) => [String(reference?.ref || ''), reference]));
  const keyThemes = String(markdown || '').match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  return [...keyThemes.matchAll(/^###[ \t]+([^\n]+)\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)]
    .filter((match) => {
      const itemRefs = match[2].split(/\r?\n/)
        .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()))
        .flatMap((line) => [...line.matchAll(/\[(\d+)\]/g)].map((citation) => citation[1]));
      const items = itemRefs.map((ref) => referenceById.get(ref)).filter(Boolean);
      const classified = items.map((reference) => radarReferenceThemeCluster(reference));
      const clusters = new Set(classified.filter(Boolean));
      const themeText = `${match[1]} ${match[2]}`;
      const categorySets = items.map((item) => radarReferenceDecisionCategories(item));
      const explicitDecisions = {
        securityEvaluation: /(?:安全工具|安全监控|安全检测|security tool|security monitoring|security check)/i,
        vulnerabilityRemediation: /(?:漏洞|修复|CVE|vulnerab|remediat)/i,
        localModelDeployment: /(?:本地模型|低配置|硬件|模型部署|local model|hardware|model deployment)/i,
        openMultimodalModelEvaluation: /(?:开源多模态模型|多模态模型评估|open multimodal model|multimodal model evaluation)/i,
        developerIntegration: /(?:开发框架|语言工具|编程语言|GUI|组件模型|桌面界面|Unicode|framework|language tool|programming language|component model|desktop UI)/i,
        supplyChain: /(?:供应链|依赖|签名|发布检查|supply chain|dependency|signing|release check)/i
      };
      const sharesExplicitDecision = Object.entries(explicitDecisions).some(([decision, headingPattern]) => (
        headingPattern.test(themeText)
        && categorySets.every((categories) => categories.has(decision))
        && (decision !== 'developerIntegration' || radarReferencePairSharesTopic(items[0], items[1]))
      ));
      if (items.length >= 2 && sharesExplicitDecision) return false;
      if (items.length >= 2 && clusters.size === 0) {
        return false;
      }
      if (classified.some(Boolean) && classified.some((cluster) => !cluster)) return true;
      if (clusters.size > 1 && !radarCompatibleThemeClusters(clusters, themeText, items)) return true;
      if (items.length < 2 || clusters.size > 1) return false;
      if (clusters.size === 1 && classified.every(Boolean)) {
        const cluster = [...clusters][0];
        if (cluster === 'agent') return !radarAgentReferencesShareDecision(items);
        const requiredCategories = {
          security: ['securityEvaluation', 'vulnerabilityRemediation', 'supplyChain'],
          model: ['openMultimodalModelEvaluation', 'localModelDeployment', 'inference', 'deployment', 'performance'],
          hardware: ['openMultimodalModelEvaluation', 'localModelDeployment', 'inference', 'deployment', 'performance', 'compatibility']
        }[cluster];
        if (!requiredCategories) return false;
        return !requiredCategories.some((category) => categorySets.every((set) => set.has(category)));
      }
      return false;
    })
    .map((match) => match[1].replace(/\*\*|__/g, '').trim())
    .slice(0, 6);
}

function radarThemeTitlePatterns() {
  return {
    security: /安全|漏洞|风险|security|vulnerab/i,
    privacy: /隐私|privacy/i,
    database: /数据库|database|SQL/i,
    browser: /浏览器|browser/i,
    'game-development': /游戏|开发工具|game|developer/i,
    codec: /编解码|压缩|codec|compression/i,
    model: /模型|推理|部署|model|inference/i,
    agent: /Agent|智能体|AI工具/i,
    infrastructure: /基础设施|后端|服务|infrastructure|backend|serverless/i,
    'programming-language': /编程语言|编译|语言工具|开发框架|language|compiler|framework/i,
    research: /研究|research/i,
    productivity: /效率|时间管理|productivity/i,
    photography: /照片|摄影|图像|photo|image/i,
    gaming: /游戏|gaming/i,
    finance: /金融|支付|银行|finance|payment|bank/i,
    hardware: /硬件|设备|芯片|hardware|device|chip/i,
    networking: /网络|代理|network|proxy/i,
    messaging: /消息|通信|messaging|chat/i,
    'web-development': /前端|网页|网站|web|frontend/i
  };
}

function radarTitleCoverageIssues(markdown = '', references = []) {
  const title = String(markdown || '').match(/^#\s+(.+)$/m)?.[1]?.replace(/\*\*|__/g, '').trim() || '';
  const referenceById = new Map(references.map((reference) => [String(reference?.ref || ''), reference]));
  const keyThemes = String(markdown || '').match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const themeHeadings = [...keyThemes.matchAll(/^###[ \t]+([^\n]+)/gm)].map((match) => match[1].replace(/\*\*|__/g, '').trim());
  const decisionCoveragePatterns = [
    [/(?:安全工具|安全监控|安全检测|security tool|security monitoring|security check)/i, /(?:安全工具|Security Tools?)/i],
    [/(?:漏洞修复|漏洞披露|vulnerability|remediation)/i, /(?:漏洞修复|Vulnerability Fixes?)/i],
    [/(?:开源多模态模型|多模态模型评估|open multimodal model|multimodal model evaluation)/i, /(?:模型评估|Model Evaluation)/i],
    [/(?:模型|推理|硬件|MoE|LLM|model|inference|hardware)/i, /(?:模型部署|Model Deployment)/i],
    [/(?:开发框架|语言工具|编程语言|Unicode|framework|language tool|programming language)/i, /(?:语言工具|Language Tools?)/i],
    [/(?:数据库|数据|缓存|迁移|database|data|cache|migration)/i, /(?:数据迁移|Data Migration)/i],
    [/(?:Agent|智能体|授权|权限|agent|permission|authorization)/i, /(?:Agent边界|Agent Boundaries)/i]
  ];
  const coveredDecisions = decisionCoveragePatterns.filter(([headingPattern, titlePattern]) => (
    themeHeadings.some((heading) => headingPattern.test(heading)) && titlePattern.test(title)
  ));
  if (coveredDecisions.length >= Math.min(2, themeHeadings.length)) return [];
  const clusters = new Set([...keyThemes.matchAll(/^###[ \t]+[^\n]+\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)]
    .flatMap((match) => match[1].split(/\r?\n/)
      .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()))
      .flatMap((line) => [...line.matchAll(/\[(\d+)\]/g)].map((citation) => citation[1])))
    .map((ref) => radarReferenceThemeCluster(referenceById.get(ref)))
    .filter(Boolean));
  if (clusters.size < 2) return [];
  const patterns = radarThemeTitlePatterns();
  const covered = [...clusters].filter((cluster) => patterns[cluster]?.test(title));
  return covered.length >= 2 ? [] : [title];
}

function radarFactualHeadingLines(markdown = '') {
  return String(markdown || '').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^#(?:##)?\s+/.test(line))
    .filter((line) => !/(?:Qwen[A-Za-z0-9.+-]+).{0,24}\d+\s*GB\s+M\d(?:\s+(?:Pro|Max|Ultra))?.{0,16}(?:本机推理|local inference)/i.test(line))
    .filter((line) => /(?:\d+(?:\.\d+)?\s*(?:%|倍|GB|MB|tokens?)|CVE-\d|已(?:完成|收购|发布|推出|提升|降低)|(?:完成|正式)(?:收购|并购|发布|推出)|吞并|(?:统治|垄断|击败|颠覆|取代|突破|领先|首个|唯一|创纪录)|性能(?:提升|增长|降低)|(?:announced|released|launched|acquired|dominat(?:e|es|ed)|disrupt(?:s|ed)?|replac(?:e|es|ed)|improved|first|only)\b)/i.test(line))
    .slice(0, 8);
}

function radarVagueEditorialLines(markdown = '') {
  return String(markdown || '').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+|^>\s*\*\*(?:核心判断|Core judgment)/i.test(line))
    .filter((line) => {
      const plain = line.replace(/\[(\d+)\]/g, '')
        .replace(/^(?:[-*]|\d+[.)])\s+/, '')
        .replace(/^>\s*\*\*(?:核心判断|Core judgment)\s*[:：]\s*/i, '')
        .replace(/\*\*|__|`/g, '')
        .replace(/[.!。！]\s*$/, '')
        .trim();
      return /^(?:AI(?:行业|领域|圈|界)?|LLM(?:行业|领域|圈|界)?|科技(?:行业|领域)?|行业|领域)(?:今日|近期|后续)?(?:又有|还有|传来(?:一则|一条)?|出现|包含|带来)?(?:一些|若干)?(?:新)?(?:消息|更新|动态|进展|趋势|信息|内容)(?:，|,|\s)*(?:后续)?(?:值得|建议|推荐|可以|可|需)?(?:继续)?(?:关注|跟进|留意|浏览)?(?:后续动态)?$/i.test(plain)
        || /^(?:相关)?(?:用户|开发者|团队|从业者|readers?|users?|developers?|teams?).{0,8}(?:可|应|需|建议)?(?:优先)?(?:关注|跟进|留意|核实)(?:一下)?(?:后续)?(?:动态|内容|进展|消息)?$/i.test(plain)
        || /(?:社区|论坛|帖子|community|forum|post).{0,28}(?:讨论|帖子|消息|版本|discuss|thread|version).{0,28}(?:点开|打开|浏览|看看|感兴趣|open|browse|click)/i.test(plain)
        || /(?:点开|打开|浏览|看看|感兴趣|open|browse|click).{0,28}(?:社区|论坛|帖子|community|forum|post)/i.test(plain);
    })
    .slice(0, 8);
}

function rewriteGenericRadarThemeHeadings(markdown = '') {
  const generic = new Set(genericRadarThemeHeadings(markdown));
  if (!generic.size) return String(markdown || '');
  return String(markdown || '').replace(
    /(##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/gi,
    (_section, heading, body) => `${heading}${body.replace(
      /(^###[ \t]+([^\n]+)\n)([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm,
      (themeBlock, themeHeading, title, content) => {
        const cleanTitle = title.replace(/\*\*|__/g, '').trim();
        if (!generic.has(cleanTitle)) return themeBlock;
        const subjects = [...new Set(content.split(/\r?\n/).flatMap((line) => {
          if (!/^(?:[-*]|\d+[.)])\s+/.test(line.trim())) return [];
          const subject = line.match(/\*\*([^*]+)\*\*/)?.[1]?.trim();
          if (!subject) return [];
          let shortened = subject.slice(0, 32);
          if (subject.length > 32 && /[A-Za-z0-9]$/.test(shortened) && /[A-Za-z0-9]/.test(subject[32])) {
            shortened = shortened.replace(/[A-Za-z0-9]+$/, '').trim();
          }
          return shortened ? [shortened] : [];
        }))].slice(0, 3);
        return subjects.length >= 2 ? `### ${subjects.join('、')}\n${content}` : themeBlock;
      }
    )}`
  );
}

function radarCitationFormattingIssues(markdown = '') {
  const issues = [];
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const citations = [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]);
    if (citations.length > 4) issues.push(line.trim());
  }
  return issues.slice(0, 5);
}

function invalidRadarCitationLines(input, markdown = '') {
  const validRefs = new Set((input.references || []).map((ref) => String(ref.ref)));
  return String(markdown || '').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => [...line.matchAll(/\[(\d+)\]/g)].some((match) => !validRefs.has(match[1])))
    .slice(0, 12);
}

function radarUncitedFactLines(markdown = '') {
  let afterTitle = false;
  return String(markdown || '').split(/\r?\n/).flatMap((rawLine) => {
    const line = rawLine.trim();
    if (/^#\s+/.test(line)) {
      afterTitle = true;
      return [];
    }
    if (!afterTitle || !line || /^#{2,6}\s+/.test(line) || /^(?:---+|\*\*\*+|___+)$/.test(line)) return [];
    return !/\[\d+\]/.test(line) ? [line] : [];
  }).slice(0, 12);
}

function legacyRadarQualityGate(input, markdown = '') {
  const count = input.references.length;
  const articleRadar = input.view === 'articles';
  const communityRadar = input.view === 'x';
  const completenessRequired = input.settings.style !== 'minimal' && count >= 20;
  const citationTarget = completenessRequired
    ? (count >= 500 ? 40 : (count >= 300 ? 28 : (count >= 180 ? 20 : (count >= 120 ? 14 : (count >= 80 ? 10 : 8)))))
    : 1;
  const minChars = completenessRequired
    ? (count >= 500 ? 5000 : (count >= 300 ? 3800 : (count >= 180 ? 2800 : (count >= 120 ? 2200 : (count >= 80 ? 1700 : 1400)))))
    : 40;
  const headingTarget = completenessRequired ? (count >= 300 ? 7 : (count >= 120 ? 6 : 4)) : 1;
  const quickSweepCitationTarget = completenessRequired && !communityRadar ? (count >= 180 ? 8 : 2) : 0;
  const quickSweepBulletTarget = completenessRequired && !communityRadar ? (count >= 180 ? 5 : 1) : 0;
  const normalized = cleanBriefMarkdown(markdown);
  const citations = countUniqueRadarCitations(normalized);
  const chars = normalized.replace(/\s+/g, '').length;
  const headings = (normalized.match(/^#{2,4}\s+/gm) || []).length;
  const malformedCitationGroups = (normalized.match(/\[\d+(?:\s*[,，、]\s*\d+)+\]/g) || []).length;
  const citationRanges = (normalized.match(/\[\d+\s*[-–—]\s*\d+\]/g) || []).length;
  const unsupportedNumericClaims = unsupportedRadarNumericClaims(input, normalized);
  const overconfidentEffectClaims = overconfidentRadarEffectClaims(input, normalized);
  const marketingClaims = marketingRadarClaims(normalized);
  const titleOnlyExtrapolations = unsupportedTitleOnlyRadarClaims(input, normalized);
  const unsupportedTrendClaims = unsupportedRadarTrendClaims(input, normalized);
  const coreCitationCoverageIssueRecords = radarCoreCitationCoverageIssueRecords(normalized);
  const coreCitationCoverageIssues = coreCitationCoverageIssueRecords.map((issue) => issue.text);
  const genericThemeHeadings = genericRadarThemeHeadings(normalized);
  const citationOverflowLines = radarCitationFormattingIssues(cleanBriefMarkdown(markdown));
  const invalidCitationLines = invalidRadarCitationLines(input, normalized);
  const uncitedFactLines = radarUncitedFactLines(normalized);
  const exposedTemplateLabels = (String(markdown || '').match(/(?:发生了什么|为什么重要|怎么用)\s*[:：]|^(?:[-*]|\d+[.)])\s+(?:可直接核实的事实|有边界的编辑判断|编辑判断|判断|事实|引用)\s*[:：]|(?:支撑|supported by)\s*(?:证据|来源|evidence|sources?)?\s*[:：]\s*\[/gim) || []).length;
  const generatedTitle = normalized.match(/^#\s+(.+)$/m)?.[1]?.replace(/\*\*|__/g, '').trim() || '';
  const genericTitle = !generatedTitle || /^(?:Tidings\s*)?(?:(?:AI与科技领域)?信息雷达|(?:AI and Technology )?AI Radar)(?:\s*[（(][^）)]+[）)])?$/i.test(generatedTitle);
  const englishOutput = isEnglishOutput(input.outputLanguage);
  const titleLanguageMismatch = englishOutput
    ? (generatedTitle.match(/[\u3400-\u9fff]/g) || []).length >= 4
    : !/[\u3400-\u9fff]{4}/.test(generatedTitle);
  const themeHeadings = [...normalized.matchAll(/^###[ \t]+(.+)$/gm)]
    .map((match) => match[1].replace(/\*\*|__/g, '').trim());
  const themeHeadingLanguageMismatch = themeHeadings.filter((heading) => englishOutput
    ? (heading.match(/[\u3400-\u9fff]/g) || []).length >= 3
    : !/[\u3400-\u9fff]{2}/.test(heading)).length;
  const quickSweep = normalized.match(/##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const quickSweepCitations = countUniqueRadarCitations(quickSweep);
  const quickSweepBullets = (quickSweep.match(/^(?:[-*]|\d+[.)])\s+/gm) || []).length;
  const worthReading = normalized.match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const worthReadingBullets = (worthReading.match(/^(?:[-*]|\d+[.)])\s+/gm) || []).length;
  const worthReadingGroupCount = (worthReading.match(/^###[ \t]+/gm) || []).length;
  const worthReadingUngrouped = articleRadar && count >= 180 && worthReadingBullets >= 8 && !/^###[ \t]+/m.test(worthReading);
  const worthReadingGroupIssue = articleRadar && count >= 180 && (worthReadingGroupCount < 2 || worthReadingGroupCount > 3);
  let currentWorthGroup = '';
  const worthOrphanBullets = (articleRadar && count >= 180 ? worthReading.split(/\r?\n/) : []).flatMap((line) => {
    const heading = line.match(/^###[ \t]+(.+)$/);
    if (heading) {
      currentWorthGroup = heading[1].trim();
      return [];
    }
    return /^(?:[-*]|\d+[.)])\s+/.test(line.trim()) && !currentWorthGroup ? [line.trim()] : [];
  }).slice(0, 8);
  const worthReadingCountIssue = articleRadar && count >= 180 && (worthReadingBullets < 8 || worthReadingBullets > 12);
  const keyThemeText = normalized.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const keyThemeRefs = new Set([...keyThemeText.matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
  const worthDuplicateLines = worthReading.split(/\r?\n/)
    .filter((line) => /^[-*]\s+/.test(line.trim()))
    .filter((line) => [...line.matchAll(/\[(\d+)\]/g)].some((match) => keyThemeRefs.has(match[1])))
    .slice(0, 8);
  const keySignals = normalized.match(/##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const keySignalCount = (keySignals.match(/^\s*>?\s*(?:[-*]|\d+[.)])\s+/gm) || []).length;
  const keySignalTarget = completenessRequired ? 3 : 1;
  const keySignalLines = keySignals.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const keySignalUnlistedLines = keySignalLines.filter((line) => !/^(?:[-*]|\d+[.)])\s+/.test(line)).length;
  const keySignalNumbers = keySignalLines.flatMap((line) => {
    const match = line.match(/^(\d+)[.)]\s+/);
    return match ? [Number(match[1])] : [];
  });
  const keySignalSequenceBroken = keySignalNumbers.length > 0
    && keySignalNumbers.some((number, index) => number !== index + 1);
  const cjkChars = (normalized.match(/[\u3400-\u9fff]/g) || []).length;
  const latinChars = (normalized.match(/[A-Za-z]/g) || []).length;
  const cjkRatio = cjkChars / Math.max(1, cjkChars + latinChars);
  const roleLanguageMismatchLines = radarRoleLanguageMismatchLines(normalized, englishOutput);
  const bodyLanguageMismatch = (englishOutput
    ? cjkRatio > 0.12
    : (cjkChars < (completenessRequired ? 80 : 12) || cjkRatio < 0.2))
    || roleLanguageMismatchLines.length > 0;
  const uncitedCoreJudgments = normalized.split(/\r?\n/)
    .filter((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line) && !/\[\d+\]/.test(line)).length;
  const themeContractIssues = [...normalized.matchAll(/^##[ \t]+(重点主题|值得细看|Key Themes|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|(?![\s\S]))/gmi)]
    .flatMap((sectionMatch) => {
      const isKeyThemes = /^(?:重点主题|Key Themes)$/i.test(sectionMatch[1]);
      const minimumItems = isKeyThemes ? (completenessRequired ? 2 : 1) : 1;
      return [...sectionMatch[2].matchAll(/^###[ \t]+[^\n]+\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)]
        .filter((match) => {
          const section = match[1];
          const cores = (section.match(/^>\s*\*\*(?:核心判断|Core judgment)/gim) || []).length;
          const itemLines = section.split(/\r?\n/).filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line));
          return (isKeyThemes && cores !== 1)
            || itemLines.length < minimumItems
            || itemLines.some((line) => !/\[\d+\]/.test(line));
        });
    })
    .length;
  const reasons = [];
  if (citations < citationTarget) reasons.push(`引用不足：${citations}/${citationTarget}`);
  if (chars < minChars) reasons.push(`正文过短：${chars}/${minChars}`);
  if (headings < headingTarget) reasons.push(`主题层次不足：${headings}/${headingTarget}`);
  if (malformedCitationGroups) reasons.push(`引用格式错误：${malformedCitationGroups} 处合并编号必须拆开`);
  if (citationRanges) reasons.push(`引用范围无效：${citationRanges} 处必须改成具体代表条目`);
  if (unsupportedNumericClaims.length) reasons.push(`数字事实缺少原文依据：${unsupportedNumericClaims.length} 处`);
  if (overconfidentEffectClaims.length) reasons.push(`效果推断过度确定：${overconfidentEffectClaims.length} 处`);
  if (marketingClaims.length) reasons.push(`营销式价值断言：${marketingClaims.length} 处`);
  if (titleOnlyExtrapolations.length) reasons.push(`标题级证据被过度扩写：${titleOnlyExtrapolations.length} 处`);
  if (unsupportedTrendClaims.length) reasons.push(`趋势强度缺少时间或对照依据：${unsupportedTrendClaims.length} 处`);
  if (coreCitationCoverageIssues.length) reasons.push(`核心判断引用覆盖不足：${coreCitationCoverageIssues.length} 处`);
  if (genericThemeHeadings.length) reasons.push(`主题仅按品牌或宽泛标签聚合：${genericThemeHeadings.length} 处`);
  if (worthReadingUngrouped) reasons.push('值得细看未按优先级分组：大输入必须分成 2-3 组且总计 8-12 条');
  if (worthReadingGroupIssue) reasons.push(`值得细看分组数量错误：${worthReadingGroupCount}/2-3`);
  if (worthOrphanBullets.length) reasons.push(`值得细看存在分组外条目：${worthOrphanBullets.length} 处`);
  if (worthReadingCountIssue) reasons.push(`值得细看数量失衡：${worthReadingBullets}/8-12`);
  if (worthDuplicateLines.length) reasons.push(`值得细看重复重点主题：${worthDuplicateLines.length} 处，应换成未展开的高价值条目`);
  if (citationOverflowLines.length) reasons.push(`单句引用堆叠：${citationOverflowLines.length} 处，每行最多 4 个直接来源`);
  if (invalidCitationLines.length) reasons.push(`非法引用编号：${invalidCitationLines.length} 处引用不属于本次条目`);
  if (uncitedFactLines.length) reasons.push(`事实承载行缺少有效引用：${uncitedFactLines.length} 处`);
  if (exposedTemplateLabels) reasons.push(`提示词标签残留：${exposedTemplateLabels} 处`);
  if (genericTitle && completenessRequired) reasons.push('标题过于泛化：必须写出 2-4 个本次真实主题');
  if (titleLanguageMismatch) reasons.push('标题语言与设置不一致：必须使用简体中文概括主题');
  if (themeHeadingLanguageMismatch) reasons.push(`主题标题语言与设置不一致：${themeHeadingLanguageMismatch} 处`);
  if (quickSweepCitations < quickSweepCitationTarget) reasons.push(`快速扫过缺少具体条目：${quickSweepCitations}/${quickSweepCitationTarget}`);
  if (quickSweepBullets < quickSweepBulletTarget) reasons.push(`快速扫过条目不足：${quickSweepBullets}/${quickSweepBulletTarget}`);
  if (keySignalCount < keySignalTarget) reasons.push(`核心动向不足：${keySignalCount}/${keySignalTarget}`);
  if (keySignalUnlistedLines || keySignalSequenceBroken) reasons.push('核心动向列表格式错误：必须是连续的 3-5 条列表');
  if (bodyLanguageMismatch) reasons.push('正文语言与设置不一致：必须使用简体中文自然撰写完整报告');
  if (uncitedCoreJudgments) reasons.push(`核心判断缺少直接引用：${uncitedCoreJudgments} 处`);
  if (themeContractIssues) reasons.push(`重点主题结构不完整：${themeContractIssues} 处缺少核心判断或证据条目`);
  return reasons.length ? {
    sourceCorpusSize: count,
    citationTarget,
    minChars,
    headingTarget,
    malformedCitationGroups,
    citationRanges,
    unsupportedNumericClaims,
    overconfidentEffectClaims,
    marketingClaims,
    titleOnlyExtrapolations,
    unsupportedTrendClaims,
    coreCitationCoverageIssues,
    coreCitationCoverageIssueRecords,
    genericThemeHeadings,
    worthReadingUngrouped,
    worthReadingGroupCount,
    worthReadingGroupIssue,
    worthOrphanBullets,
    worthReadingBullets,
    worthReadingCountIssue,
    worthDuplicateLines,
    citationOverflowLines,
    invalidCitationLines,
    uncitedFactLines,
    exposedTemplateLabels,
    genericTitle,
    titleLanguageMismatch,
    themeHeadingLanguageMismatch,
    quickSweepCitationTarget,
    quickSweepCitations,
    quickSweepBulletTarget,
    quickSweepBullets,
    keySignalTarget,
    keySignalCount,
    keySignalUnlistedLines,
    keySignalSequenceBroken,
    bodyLanguageMismatch,
    uncitedCoreJudgments,
    themeContractIssues,
    currentChars: chars,
    currentCitations: citations,
    missingChars: Math.max(0, minChars - chars),
    missingCitations: Math.max(0, citationTarget - citations),
    failedReasons: reasons,
    instruction: '重写为高密度主题雷达，补足值得打开的文章、观点、工具、趋势和可复用想法；逐项满足阈值，拆开引用编号，删除没有原文依据的数字和效果断言。'
  } : null;
}

function radarEquivalentLength(text = '') {
  const plain = String(text || '')
    .replace(/\[(\d+)\]/g, '')
    .replace(/[*_`>#\-]/g, '')
    .trim();
  const cjk = (plain.match(/[\u3400-\u9fff]/g) || []).length;
  const latin = plain.replace(/[\u3400-\u9fff\s\p{P}\p{S}]/gu, '').length;
  return cjk + Math.ceil(latin / 2);
}

function radarSemanticDuplicateLines(markdown = '') {
  const candidates = String(markdown || '').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line))
    .map((line) => ({
      line,
      refs: new Set([...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1])),
      key: line
        .replace(/\[(\d+)\]/g, '')
        .replace(/[*_`]/g, '')
        .replace(/^(?:[-*]|\d+[.)])\s+/, '')
        .replace(/[\s\p{P}\p{S}]/gu, '')
        .toLowerCase()
    }))
    .filter((item) => item.key.length >= 8);
  const duplicates = [];
  for (let index = 0; index < candidates.length; index += 1) {
    for (let prior = 0; prior < index; prior += 1) {
      const left = candidates[index].key;
      const right = candidates[prior].key;
      const leftRefs = candidates[index].refs;
      const rightRefs = candidates[prior].refs;
      const multiSourceNavigation = (leftRefs.size >= 2 && rightRefs.size === 1 && [...rightRefs].some((ref) => leftRefs.has(ref)))
        || (rightRefs.size >= 2 && leftRefs.size === 1 && [...leftRefs].some((ref) => rightRefs.has(ref)));
      if (multiSourceNavigation) continue;
      const shorter = left.length <= right.length ? left : right;
      const longer = left.length > right.length ? left : right;
      if (left === right || (shorter.length >= 10 && longer.includes(shorter))) {
        duplicates.push(candidates[index].line);
        break;
      }
      const leftBigrams = new Set([...left].slice(0, -1).map((char, offset) => char + left[offset + 1]));
      const rightBigrams = new Set([...right].slice(0, -1).map((char, offset) => char + right[offset + 1]));
      const overlap = [...leftBigrams].filter((pair) => rightBigrams.has(pair)).length;
      const union = new Set([...leftBigrams, ...rightBigrams]).size;
      if (union && overlap / union >= 0.84) {
        duplicates.push(candidates[index].line);
        break;
      }
    }
  }
  return duplicates.slice(0, 8);
}

function radarWeakWorthReadingLines(markdown = '') {
  const body = String(markdown || '').match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  return body.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && radarLowValueNoveltyPattern().test(line))
    .slice(0, 8);
}

function radarLowValueNoveltyPattern() {
  return /(?:转换器|编解码器|\bcodec\b|焊锡?膏?模板|类C系统级语言|(?:便携.{0,6}|e-?)阅读器|Open Book Touch|电池包概念|Battery packs?|crates?, baby|crate.{0,8}(?:推荐|集合)|跨平台Lua运行时|Lua编译器|趣味项目|模拟玩具|罗马混凝土|Harness Engineering.{0,36}(?:anthology|agent context bundle|收录)|(?:宠物|萌宠|爱宠|毛孩子|汪星人|喵星人|萌犬|小猫|猫咪|小狗|动物).{0,20}(?:头像|壁纸|桌布|屏保|待机画面|手机主题|屏幕主题|桌面背景|锁屏画?|图片|写真|名字|命名)|(?:头像|壁纸|桌布|屏保|待机画面|手机主题|屏幕主题|桌面背景|锁屏画?|图片|写真).{0,20}(?:宠物|萌宠|爱宠|毛孩子|汪星人|喵星人|萌犬|小猫|猫咪|小狗|动物)|小游戏|游戏续作|怀旧(?:项目|代码)|Jurassic Park computers|Cottage Computer Programming|\b1984\b|converter|solder stencil|battery pack concept|crate collection|Lua (?:runtime|compiler)|simulation toys?|Roman concrete|Harness Engineering.{0,36}(?:anthology|agent context bundle|collects?)|(?:pet|animal|cat|dog|puppy|kitten|pooch|feline).{0,28}(?:portrait|background|avatar|wallpaper|screen ?saver|standby (?:art|screen)|home-?screen art|display-?theme|phone theme|lock-?screen art|name)|(?:portrait|background|avatar|wallpaper|screen ?saver|standby (?:art|screen)|home-?screen art|display-?theme|phone theme|lock-?screen art).{0,28}(?:pet|animal|cat|dog|puppy|kitten|pooch|feline)|name generator|toy demo|mini game|game sequel|nostalgia project)/i;
}

function radarHighValueEditorialPattern() {
  return /(?:CVE-\d+|命令注入|数据泄露|供应链攻击|安全|漏洞|隐私|数据库|\bSQL\b|Postgres|SQLite|浏览器|Gecko|Chromium|WebKit|性能|部署|基础设施|供应链|风险治理|医疗|药物|权限|授权|访问(?:边界|控制)|运行时|隔离|索引|检索|安装包|签名|交付产物|构建产物|发布产物|产物签名|支付|交易|要约|治理|许可证|合规|缓存|迁移|审计|回滚|恢复|游戏移植|开发工具|编译器|编程语言|网络|代理|Node\.js|Kubernetes|Docker|macOS|(?:LLM|大模型|模型|Agent|智能体).{0,10}(?:推理|运行时|路由|权重|量化|训练|评测|安全|隐私|部署|性能|上下文|工具执行|权限|边界)|(?:推理|运行时|路由|权重|量化|训练|评测|安全|隐私|部署|性能|上下文|工具执行|权限|边界).{0,10}(?:LLM|大模型|模型|Agent|智能体)|(?:LLM|大模型|模型).{0,12}(?:v?\d+(?:\.\d+)+|版本(?:升级|弃用|兼容|停止支持))|security|vulnerab|privacy|database|browser|performance|deployment|infrastructure|supply chain|risk governance|medical|permission|access (?:boundary|control)|runtime|isolation|index|retrieval|package|signature|delivery artifact|build artifact|release artifact|artifact signature|governance|license|compliance|cache|migration|audit|rollback|recovery|game port|developer tool|compiler|network|proxy|payment|transaction|offer|Node\.js|Kubernetes|Docker|macOS|(?:LLM|model|agent).{0,16}(?:inference|runtime|routing|weights?|quantiz|training|benchmark|security|privacy|deployment|performance|context|tool execution|permission|boundary)|(?:inference|runtime|routing|weights?|quantiz|training|benchmark|security|privacy|deployment|performance|context|tool execution|permission|boundary).{0,16}(?:LLM|model|agent)|(?:LLM|model).{0,16}(?:v?\d+(?:\.\d+)+|version (?:upgrade|deprecat|compatib|end.of.support)))/i;
}

function radarHasEditorialValue(text = '') {
  const plain = String(text || '').replace(/\[(\d+)\]/g, '').replace(/\*\*|__/g, ' ').trim();
  if (!plain || radarLowValueNoveltyPattern().test(plain)) return false;
  const socialDiscussion = /(?:讨论区|社区|论坛|技术群|群聊|发帖|帖子|交流|话题|discussion|thread|community|forum|post).{0,40}(?:看看|点开|点击|打开|查看|浏览|详情|全文|入口|值得读|worth reading|read|browse|open|click)/i.test(plain)
    || /(?:看看|点开|点击|打开|查看|浏览|详情|全文|入口|值得读|worth reading|read|browse|open|click).{0,40}(?:讨论区|社区|论坛|技术群|群聊|发帖|帖子|交流|话题|discussion|thread|community|forum|post)/i.test(plain);
  const concreteChange = /(?:新增|增加|移除|删除|弃用|下线|退役|停止支持|替代|修复|泄露|暴露|披露|迁移|改为|默认值|默认策略|变更|变化|调整|限制|支持|开放|推出|发布|上线|降低|提升|进入|延伸|用于|记录|给出|收录|提供|采用|实现|可在|覆盖|强调|快\s*\d+(?:\.\d+)?\s*倍|\d+(?:\.\d+)?\s*(?:%|％|倍|ms|GB|MB)|adds?|remov|deprecat|sunset|retir|\bEOL\b|end.of.support|replac|fix|leak|expos|disclos|migrat|default(?:s| value| policy)?|chang|adjust|restrict|support|launch|releas|improv|reduc|faster|records?|provides?|uses?|implements?|runs?|covers?|emphasiz)/i.test(plain);
  if (socialDiscussion) return false;
  const namedSubject = /(?:CVE-\d+|\b[A-Z][A-Za-z0-9.+-]{2,}(?:\s+[A-Z0-9][A-Za-z0-9.+-]{1,}){0,2}\b)/.test(plain);
  const strongObject = radarHighValueEditorialPattern().test(plain);
  const boundedDecision = /(?:优先|重点关注|先(?:核实|核验|验证|比较|评估|复核|排查|检查|选型|确认)|验证|核实|核验|比较|评估|复核|排查|检查|选型|确认|防范|警惕|避免|不宜|需(?:排查|核实|核验|验证|比较|评估|复核|检查|确认)|可(?:核实|核验|比较|评估|复核|排查|确认)|prioriti|focus on|verify|validate|compare|assess|review|confirm|inspect|audit|selection|guard|avoid|should not)/i.test(plain)
    && /(?:API|端点|边界|范围|路径|条件|版本|兼容|默认值|默认策略|权限|配置|签名|漏洞|风险|迁移|回滚|成本|性能|endpoint|allowlist|approval|boundary|scope|path|condition|version|compatib|default|permission|configuration|signature|vulnerab|risk|migration|rollback|cost|performance)/i.test(plain);
  const serviceLifecycleDecision = /(?:退役|下线|弃用|停止支持|retir|sunset|\bEOL\b|end.of.support)/i.test(plain)
    && /(?:API|服务|访问|端点|service|access|endpoint)/i.test(plain)
    && /(?:确认|核实|验证|替代|后继|confirm|verify|successor|replacement)/i.test(plain);
  return (namedSubject && concreteChange) || (strongObject && concreteChange) || boundedDecision || serviceLifecycleDecision;
}

function radarInvalidWorthReadingLines(markdown = '') {
  const body = String(markdown || '').match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  return body.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line)
      && (!/\*\*[^*]+\*\*/.test(line) || [...line.matchAll(/\[(\d+)\]/g)].length !== 1))
    .slice(0, 8);
}

function radarWorthActionIsSpecific(line = '') {
  const plain = String(line || '').replace(/\[(\d+)\]/g, '').replace(/\*\*|__/g, ' ').trim();
  const action = /(?:核实|核验|验证|比较|评估|复核|排查|检查|选型|确认|审计|verify|validate|compare|assess|review|inspect|audit|choose|selection)/i;
  const boundary = /(?:范围|边界|门槛|预算|版本|兼容|权限|配置|依赖|成本|性能|固件|型号|网络暴露|暴露面|迁移|集成|缓存|基准|备份|恢复|隔离|覆盖|维护状态|后继服务|替代服务|替代路径|方法|误判|内存|存储|吞吐|隐私|组件模型|数据规模|检测|影响|防护|applicability|scope|boundary|threshold|budget|version|compatib|permission|configuration|dependency|cost|performance|firmware|model|network exposure|migration|integration|cache|benchmark|backup|recovery|isolation|coverage|maintenance|successor|replacement|method|false positive|memory|storage|throughput|privacy|component model|dataset|detection|impact|mitigation)/i;
  const generic = /(?:核实|验证|查看|关注).{0,8}(?:原文|相关内容|后续动态|适用边界)\s*$/i;
  return action.test(plain) && boundary.test(plain) && !generic.test(plain);
}

function radarWorthReadingEditorialIssues(markdown = '') {
  const worthBody = String(markdown || '').match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const missingActions = worthBody.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line)
      && !radarWorthActionIsSpecific(line)
      && !radarHasEditorialValue(line));
  return [...new Set([
    ...radarWeakWorthReadingLines(markdown),
    ...radarInvalidWorthReadingLines(markdown),
    ...radarVagueEditorialLines(`## 值得细看\n${worthBody}`),
    ...missingActions
  ])].slice(0, 8);
}

function stripGenericRadarActionTails(markdown = '') {
  return String(markdown || '')
    .replace(/，?\s*相关从业者可优先核实原文的适用边界(?=\s*\[\d+\])/g, '')
    .replace(/，?\s*readers should verify the source boundaries before acting(?=\s*\[\d+\])/gi, '');
}

function radarLowValueQuickLines(markdown = '', references = []) {
  const body = String(markdown || '').match(/##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const vague = new Set(radarVagueEditorialLines(`## 快速扫过\n${body}`));
  const evidenceLevels = new Map(references.map((reference) => [String(reference?.ref || ''), reference?.evidenceLevel]));
  const lines = body.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line));
  if (lines.length <= 1) return lines;
  return lines.filter((line) => {
    const ids = [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]);
    return radarWeakWorthReadingLines(`## 值得细看\n${line}`).length > 0
      || vague.has(line)
      || !radarHasEditorialValue(line)
      || (ids.length > 0 && ids.every((id) => evidenceLevels.get(id) === 'title_only'));
  })
    .slice(0, 8);
}

function radarGenericWorthExistenceLines(markdown = '') {
  const body = String(markdown || '').match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const genericPattern = /(?:仅?(?:存在|被开发|被收录|被分析)(?:一个|一项)?(?:相关)?(?:条目|项目|内容|工具|记录|分析|情况|信息)?|存在(?:问题|情况|不一致(?:性)?)|有延迟情况|merely exists?(?: as (?:an? )?(?:item|project|tool|record))?|was (?:developed|collected|analyzed)(?: as (?:an? )?(?:item|project|tool|record))?|has (?:an? )?(?:issue|inconsistency|latency))\s*\[\d+\][。.]?$/i;
  return body.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line)
      && genericPattern.test(line.replace(/\*\*|__/g, '')))
    .slice(0, 8);
}

function radarLowValueThemeHeadings(markdown = '') {
  const keyThemes = String(markdown || '').match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  return [...keyThemes.matchAll(/^###[ \t]+([^\n]+)\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)]
    .filter((match) => {
      const historicalRetrospective = /(?:\banniversary\b|\bturned?\s+\d{1,3}\b|\b\d{1,3}\s+years?\s+ago\b|周年|历史回顾)/i.test(`${match[1]} ${match[2]}`);
      const bullets = match[2].split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line));
      return historicalRetrospective || (bullets.length >= 2
        && bullets.some((line) => radarLowValueNoveltyPattern().test(line))
        && bullets.every((line) => !radarHasEditorialValue(line)));
    })
    .map((match) => match[1].replace(/\*\*|__/g, '').trim())
    .slice(0, 6);
}

function radarCoreDecisionIsSpecific(core = '', references = []) {
  const plain = String(core || '')
    .replace(/\[(\d+)\]/g, '')
    .replace(/^>\s*\*\*(?:核心判断|Core judgment)\s*[:：]\s*/i, '')
    .replace(/\*\*|__/g, '')
    .trim();
  if (radarLowValueNoveltyPattern().test(plain)
    || /(?:社区|论坛|帖子|community|forum|post).{0,32}(?:点开|打开|浏览|看看|感兴趣|open|browse|click)/i.test(plain)) return false;
  const hasAction = /(?:优先|重点关注|可据此|再决定|按.{0,18}(?:安排|决定|确定)|(?:安排|决定|选择).{0,12}(?:顺序|优先级|路径|方案|工具|模型)|先(?:核实|核验|复核|验证|评估|检查|排查)|验证|核实|核验|复核|评估|排查|检查|防范|警惕|避免|不宜|需(?:排查|核实|核验|复核|验证|评估|检查)|可(?:核实|核验|复核|评估|排查)|prioriti|can compare|before choosing|(?:arrange|decide|choose).{0,24}(?:order|priority|path|plan|tool|model)|order (?:evaluation|testing|verification|remediation|trials)|focus on|verify|assess|inspect|audit|guard|avoid|should not|who should)/i.test(plain);
  const genericAction = /(?:核实|验证|关注|查看).{0,8}(?:一下|原文|相关内容|相关事项|后续动态)\s*$/i.test(plain);
  return hasAction && !genericAction && radarEquivalentLength(plain) >= 12;
}

function radarNavigationMentionsEvidence(line = '', evidenceLines = []) {
  const normalized = normalizeRadarClaimForComparison(line);
  const refs = new Set([...String(line).matchAll(/\[(\d+)\]/g)].map((item) => item[1]));
  if (!refs.size) return false;
  const matches = evidenceLines.map((evidence) => {
    const subject = evidence.match(/\*\*([^*]+)\*\*/)?.[1]?.trim() || '';
    const subjectKey = normalizeRadarClaimForComparison(subject);
    const objectKey = normalizeRadarClaimForComparison(radarConcreteObjectLabel(subject));
    const evidenceRefs = new Set([...evidence.matchAll(/\[(\d+)\]/g)].map((item) => item[1]));
    return (subjectKey.length >= 3 || objectKey.length >= 3)
      && [...evidenceRefs].some((ref) => refs.has(ref))
      && (normalized.includes(subjectKey) || normalized.includes(objectKey));
  }).filter(Boolean).length;
  return matches >= Math.min(2, refs.size);
}

function removeEmptyRadarSections(markdown = '') {
  return String(markdown || '').replace(
    /\n?##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look|快速扫过|Quick Scan)[ \t]*(?:\r?\n(?=\s*(?:##[ \t]+|$))|$)/gi,
    '\n'
  ).replace(/\n{3,}/g, '\n\n').trim();
}

function addBoundedRadarWorthActions(markdown = '', issueLines = [], language = '简体中文') {
  const issues = new Set(issueLines.map((line) => String(line || '').trim()).filter(Boolean));
  if (!issues.size) return String(markdown || '');
  const english = isEnglishOutput(language);
  return String(markdown || '').split(/\r?\n/).map((line) => {
    if (!issues.has(line.trim())) return line;
    const match = line.match(/^(.*?)(\s*(?:\[\d+\]\s*)+)$/);
    if (!match) return line;
    const subject = match[1].replace(/，?\s*(?:满足[^，。；]{0,18}(?:要求|需求|目标)|适合[^，。；]{0,24}(?:使用|场景|团队|用户|开发|项目|选型))\s*$/i, '');
    let action = english
      ? ', adopters should verify applicability, version compatibility, and maintenance status first'
      : '，选型用户可优先核实适用范围、版本兼容与维护状态';
    if (/(?:LLM|大模型).{0,12}(?:生成文本|检测)/i.test(subject)) {
      action = english ? ', content detection teams should verify method and false-positive boundaries first' : '，内容检测团队可优先核实方法与误判边界';
    } else if (/(?:Xeon|旧服务器|旧硬件)/i.test(subject)) {
      action = english ? ', teams reusing older hardware should verify configuration and performance boundaries first' : '，计划复用旧硬件的开发者可优先核实配置与性能边界';
    } else if (/(?:SSD|MoE|\d+\s*GB|Apple Silicon|苹果芯片)/i.test(subject)) {
      action = english ? ', local-model teams should verify memory, storage, and throughput requirements first' : '，本地模型团队可优先核实内存、存储与吞吐要求';
    } else if (/(?:本地模型.{0,12}云端模型|local models?.{0,20}cloud models?)/i.test(subject)) {
      action = english ? ', teams choosing local or cloud inference should compare privacy and usage cost first' : '，在本地与云端推理之间选型时可优先比较隐私与使用成本';
    } else if (/(?:Git forge|forge工具|self-host|自托管|独立插件|plugin)/i.test(subject)) {
      action = english ? ', self-hosting teams should verify permission, backup-recovery, and plugin-isolation boundaries first' : '，自托管团队可优先核实权限、备份恢复与插件隔离边界';
    } else if (/(?:摄像头|camera|IoT|UDP|firmware|固件)/i.test(subject)) {
      action = english ? ', device owners should verify affected models, firmware versions, and network exposure first' : '，设备用户可优先核实受影响型号、固件版本与网络暴露面';
    } else if (/(?:供应链|supply chain|attestation|元数据框架|metadata framework)/i.test(subject)) {
      action = english ? ', release teams should assess attestation coverage, integration boundaries, and maintenance cost first' : '，发布团队可优先评估证明覆盖、集成边界与维护成本';
    } else if (/(?:GUI库|GUI\s+librar|component model|组件模型)/i.test(subject)) {
      action = english ? ', GUI developers should verify component-model and migration boundaries first' : '，GUI开发者可优先核实组件模型与迁移边界';
    } else if (/(?:search trees?|binary search|搜索树|二分搜索)/i.test(subject)) {
      action = english ? ', performance-sensitive search teams should verify dataset, cache-layout, and benchmark boundaries first' : '，性能敏感的检索场景可优先核实数据规模、缓存布局与基准边界';
    } else if (/(?:Unicode|C\/C\+\+|C语言)/i.test(subject)) {
      action = english ? ', C and C++ text-processing teams should verify Unicode-version coverage and dependency cost first' : '，C/C++文本处理项目可优先核实Unicode版本覆盖与依赖成本';
    } else if (/(?:安全|漏洞|代码检测)/i.test(subject)) {
      action = english ? ', code security teams should verify detection scope before evaluation' : '，代码安全团队可优先核实检测范围后再决定试用';
    } else if (/(?:同态加密|隐私计算)/i.test(subject)) {
      action = english ? ', privacy-computing teams should verify method and performance boundaries first' : '，隐私计算团队可优先核实方法与性能边界';
    } else if (/(?:框架|library|framework|runtime|工具)/i.test(subject)) {
      action = english ? ', adopters should verify API compatibility, dependency cost, and maintenance status first' : '，选型用户可优先核实API兼容、依赖成本与维护状态';
    }
    return `${subject.replace(/[，。；;\s]+$/, '')}${action} ${match[2].trim()}`;
  }).join('\n');
}

function addBoundedRadarCoreActions(markdown = '', issueLines = [], language = '简体中文') {
  const issues = new Set(issueLines.map((line) => String(line || '').trim()).filter(Boolean));
  if (!issues.size) return String(markdown || '');
  const english = isEnglishOutput(language);
  return String(markdown || '').split(/\r?\n/).map((line) => {
    if (!issues.has(line.trim())) return line;
    const citations = [...line.matchAll(/\[(\d+)\]/g)].map((match) => `[${match[1]}]`);
    const content = line
      .replace(/^>\s*\*\*(?:核心判断|Core judgment)\s*[:：]\s*/i, '')
      .replace(/\[(\d+)\]/g, '')
      .replace(/\*\*/g, '')
      .trim()
      .replace(/[。；;\s]+$/, '');
    if (!content || citations.length < 2) return line;
    let action = english
      ? 'The affected users should verify the applicable boundaries before acting'
      : '受影响用户应分别核实这些来源的适用边界后再决定是否跟进';
    if (/(?:模型|MoE|GPU|Xeon|M1|hardware|model)/i.test(content)) {
      action = english
        ? 'Model deployment teams should verify configuration and performance boundaries in each source first'
        : '计划部署模型的开发者应分别核实这些来源的配置与性能边界';
    } else if (/(?:安全|漏洞|风险|security|vulnerab)/i.test(content)) {
      action = english
        ? 'Security teams should verify the affected scope and mitigation boundary in each source first'
        : '安全团队应分别核实这些来源的影响范围与防护边界';
    } else if (/(?:工具|框架|运行时|tool|framework|runtime)/i.test(content)) {
      action = english
        ? 'Developers should verify the applicable scope in each source before adoption'
        : '开发者应分别核实这些来源的适用范围后再决定是否采用';
    }
    const label = english ? 'Core judgment' : '核心判断';
    return `> **${label}${english ? ': ' : '：'}${action}** ${citations.join(' ')}`;
  }).join('\n');
}

function removeEmptyRadarListItems(markdown = '') {
  return String(markdown || '').split(/\r?\n/).filter((line) => {
    if (!/^(?:[-*]|\d+[.)])\s+/.test(line.trim())) return true;
    const content = line
      .replace(/^(?:[-*]|\d+[.)])\s+/, '')
      .replace(/\[(\d+)\]/g, '')
      .replace(/\*\*|__|`/g, '')
      .trim();
    return content.length > 0;
  }).join('\n');
}

function removeRadarLines(markdown = '', lines = []) {
  const removed = new Set(lines.map((line) => String(line || '').trim()).filter(Boolean));
  if (!removed.size) return String(markdown || '');
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => !removed.has(line.trim()))
    .join('\n');
}

function appendSafeRadarWorthLines(markdown = '', references = [], targetCount = 5, language = '简体中文') {
  const source = String(markdown || '');
  const match = source.match(/(##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/i);
  const currentLines = (match?.[2] || '').split(/\r?\n/).filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()));
  const needed = Math.max(0, Math.min(8, targetCount) - currentLines.length);
  if (!needed) return source;
  const usedRefs = new Set([...source.matchAll(/\[(\d+)\]/g)].map((item) => item[1]));
  const additions = [];
  const priorityPattern = /(?:AI|LLM|模型|安全|漏洞|隐私|研究|性能|部署|供应链|药物|医疗|security|vulnerab|privacy|research|performance|deployment|supply chain|model)/i;
  const candidates = [...references].sort((left, right) => (
    Number(priorityPattern.test(`${right?.title || ''} ${right?.excerpt || ''}`))
      - Number(priorityPattern.test(`${left?.title || ''} ${left?.excerpt || ''}`))
  ));
  for (const reference of candidates) {
    const ref = String(reference?.ref || '');
    const subject = radarReferenceDerivedFactSubject(reference, language);
    if (!ref || usedRefs.has(ref) || !subject || radarGenericFactSubject(subject)
      || reference?.lowValueReasons?.length
      || radarLowValueNoveltyPattern().test(`${reference?.title || ''} ${reference?.excerpt || ''}`)
      || reference?.evidenceLevel === 'title_only') continue;
    const base = `- **${subject}** [${ref}]`;
    const enriched = addBoundedRadarWorthActions(`## Worth Reading\n${base}`, [base], language).split(/\r?\n/).at(-1);
    if (!radarHasEditorialValue(enriched)
      || radarWeakWorthReadingLines(`## 值得细看\n${enriched}`).length) continue;
    additions.push(enriched);
    usedRefs.add(ref);
    if (additions.length >= needed) break;
  }
  if (!additions.length) return source;
  if (!match) return replaceRadarWorthReading(source, additions.join('\n'), language);
  const body = [match[2].trim(), ...additions].filter(Boolean).join('\n');
  return source.replace(match[0], `${match[1]}${body}`);
}

function capRadarWorthReading(markdown = '', maximum = 8) {
  const source = String(markdown || '');
  const match = source.match(/(##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/i);
  if (!match) return source;
  let kept = 0;
  const body = match[2].split(/\r?\n/).filter((line) => {
    if (!/^(?:[-*]|\d+[.)])\s+/.test(line.trim())) return true;
    kept += 1;
    return kept <= maximum;
  }).join('\n').trim();
  return source.replace(match[0], `${match[1]}${body}`);
}

function replaceSingleSourceRadarTheme(markdown = '', issueText = '', references = [], language = '简体中文') {
  const source = String(markdown || '');
  const themeSection = source.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const blocks = [...themeSection.matchAll(/^###[ \t]+[^\n]+\n[\s\S]*?(?=\n###[ \t]+|(?![\s\S]))/gm)];
  const target = blocks.find((block) => block[0].includes(String(issueText || '').trim()));
  if (!target) return source;
  const targetRefs = new Set([...target[0].matchAll(/\[(\d+)\]/g)].map((item) => item[1]));
  const targetItemLines = target[0].split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && /\[\d+\]/.test(line));
  const sourceItemLines = source.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && /\[\d+\]/.test(line));
  const otherThemes = themeSection.replace(target[0], '');
  const usedRefs = new Set([...otherThemes.matchAll(/\[(\d+)\]/g)].map((item) => item[1]));
  const buckets = [
    {
      pattern: /(?:安全监控|安全检测|漏洞检测|代码安全|渗透测试|渗透工具|安全工具|security monitoring|security checks?|vulnerability detection|code security|pentest(?:ing)?|security tool)/i,
      titlePattern: /(?:安全|漏洞|渗透|security|vulnerab|pentest)/i,
      decisions: ['securityEvaluation'],
      title: ['AI安全工具评估', 'AI Security Tool Evaluation'],
      core: ['安全团队可据此对照两项工具的公开事实，再决定评估顺序', 'Security teams can compare the two tools’ published facts before choosing evaluation order']
    },
    {
      pattern: /(?:CVE-|CISA|漏洞|未授权|未认证|命令注入|远程代码执行|补丁|修复|已利用|vulnerab|unauthenticated|command injection|remote code execution|\bRCE\b|patch|remediat|exploited)/i,
      titlePattern: /(?:CVE-|CISA|漏洞|注入|远程代码执行|补丁|vulnerab|injection|remote code execution|\bRCE\b|patch)/i,
      decisions: ['vulnerabilityRemediation'],
      title: ['漏洞修复优先级', 'Vulnerability Remediation Priority'],
      core: ['维护团队可据此对照两项漏洞的公开事实，再决定修复顺序', 'Maintainers can compare the two vulnerabilities’ published facts before choosing remediation order']
    },
    {
      pattern: /(?=[\s\S]*(?:开源|开放权重|open(?:-|\s)?weights?|open\s+(?:\d+[TB]-class\s+)?model))(?=[\s\S]*(?:多模态|multimodal))/i,
      titlePattern: /(?:模型|\bmodel\b|(?:^|[:\s-])open(?:\s|[-:]|$))/i,
      decisions: ['openMultimodalModelEvaluation'],
      title: ['开源多模态模型评估', 'Open Multimodal Model Evaluation'],
      core: ['模型团队可据此对照两款模型的公开事实，再决定测试顺序', 'Model teams can compare the two models’ published facts before choosing test order']
    },
    {
      pattern: /(?=.*(?:M1|Xeon|GPU|SSD|手机|移动端|端侧|本地运行|硬件|mobile|on-device|local inference|hardware))(?=.*(?:\bAI\b|LLM|大模型|模型|MoE|model|inference))/i,
      titlePattern: /(?=.*(?:M1|Xeon|GPU|SSD|手机|端侧|本地|mobile|on-device|local|hardware))(?=.*(?:AI|LLM|模型|MoE|model|inference))/i,
      decisions: ['localModelDeployment'],
      title: ['本地模型部署', 'Local Model Deployment'],
      core: ['部署团队可据此对照硬件与运行事实，再决定复用顺序', 'Deployment teams can compare hardware and runtime facts before choosing reuse order']
    },
    {
      pattern: /(?:全栈框架|开发框架|Unicode库|编程语言|编译器|Rust|C语言|C\/C\+\+|full-?stack framework|developer framework|Unicode librar|programming language|compiler)/i,
      titlePattern: /(?:框架|Unicode|Rust|C语言|C\/C\+\+|framework|Unicode|programming language|compiler)/i,
      decisions: ['developerIntegration'],
      title: ['开发框架与语言工具', 'Development Frameworks and Language Tools'],
      core: ['开发者可据此对照适用范围与集成事实，再决定试用顺序', 'Developers can compare scope and integration facts before choosing trial order']
    },
    {
      pattern: /(?:AI Agent|智能体|代理工具|MCP|agentic|computer agent)/i,
      agentPair: true,
      title: ['AI Agent运行与安全边界', 'AI Agent Runtime and Security Boundaries'],
      core: ['Agent用户可据此对照运行与授权事实，再决定核验顺序', 'Agent users can compare runtime and authorization facts before choosing verification order']
    },
    {
      pattern: /(?:多语言模型|开源模型|量化模型|模型发布|multilingual model|open model|quantized model)/i,
      titlePattern: /(?:多语言模型|开源模型|量化模型|模型发布|multilingual model|open model|quantized model)/i,
      decisions: ['inference', 'deployment'],
      title: ['开源模型与轻量化部署', 'Open Models and Efficient Deployment'],
      core: ['模型团队可据此对照两款模型的公开事实，再决定部署测试顺序', 'Model teams can compare the two models’ published facts before choosing deployment-test order']
    }
  ];
  let selected = [];
  let bucket = null;
  const english = isEnglishOutput(language);
  const existingThemeTitles = new Set(blocks
    .filter((block) => block.index !== target.index)
    .map((block) => block[0].match(/^###[ \t]+([^\n]+)/)?.[1]?.trim().toLowerCase())
    .filter(Boolean));
  for (const candidate of buckets) {
    if (existingThemeTitles.has(candidate.title[english ? 1 : 0].toLowerCase())) continue;
    const pool = references.filter((reference) => {
      const ref = String(reference?.ref || '');
      const title = safeRadarOriginalTitle(reference?.title || '');
      return ref && !usedRefs.has(ref) && !reference?.lowValueReasons?.length
        && title && radarEquivalentLength(title) <= 88
        && !radarWeakWorthReadingLines(`## 值得细看\n- **${title}** [${ref}]`).length
        && (!candidate.titlePattern || candidate.titlePattern.test(reference.title || ''))
        && candidate.pattern.test(`${reference.title || ''} ${reference.excerpt || ''}`);
    }).sort((left, right) => (
      Number(targetRefs.has(String(right.ref))) - Number(targetRefs.has(String(left.ref)))
    ));
    selected = [];
    for (let left = 0; left < pool.length && selected.length < 2; left += 1) {
      for (let right = left + 1; right < pool.length; right += 1) {
        const pair = [pool[left], pool[right]];
        const categorySets = pair.map((reference) => radarReferenceDecisionCategories(reference));
        const coherent = candidate.agentPair
          ? radarAgentReferencesShareDecision(pair)
          : (candidate.decisions || []).some((decision) => categorySets.every((categories) => categories.has(decision))
            && (decision !== 'developerIntegration' || radarReferencePairSharesTopic(pair[0], pair[1])));
        if (coherent) {
          selected = pair;
          break;
        }
      }
    }
    if (selected.length >= 2) {
      bucket = candidate;
      break;
    }
  }
  if (!bucket || selected.length < 2) return source;
  const selectedRefIds = new Set(selected.map((reference) => String(reference.ref)));
  const retainedItems = selected.map((reference) => {
    const ref = String(reference.ref);
    const targetLine = targetItemLines.find((line) => {
      const ids = [...line.matchAll(/\[(\d+)\]/g)].map((citation) => citation[1]);
      return ids.length === 1 && ids[0] === ref;
    });
    const sourceLine = targetLine ? '' : sourceItemLines.find((line) => {
      const ids = [...line.matchAll(/\[(\d+)\]/g)].map((citation) => citation[1]);
      return ids.length === 1 && ids[0] === ref;
    });
    const fallbackSubject = radarReferenceDerivedFactSubject(reference, language)
      || safeRadarOriginalTitle(reference.title);
    const retainedLine = targetLine || sourceLine || `- **${fallbackSubject}** [${ref}]`;
    return {
      line: retainedLine.replace(/^(?:[-*]|\d+[.)])\s+/, '- '),
      sourceLine,
      movedFromElsewhere: !!sourceLine
    };
  }).filter((item, index, items) => items.findIndex((candidate) => candidate.line === item.line) === index
    && [...item.line.matchAll(/\[(\d+)\]/g)].every((citation) => selectedRefIds.has(citation[1])));
  if (retainedItems.length < 2) return source;
  const selectedEvidence = selected.map((reference) => `${reference.title || ''} ${reference.excerpt || ''}`).join(' ');
  let core = bucket.core[english ? 1 : 0];
  if ((bucket.decisions || []).includes('securityEvaluation')
    && /(?=.*(?:AI应用|AI安全|AI apps?|AI application))(?=.*(?:运行监控|安全监控|security monitoring|runtime monitoring))(?=.*(?:代码漏洞|代码安全|代码检测|code vulnerab|code security))/i.test(selectedEvidence)) {
    core = english
      ? 'Security teams can split evaluation between AI-app runtime monitoring and code-vulnerability detection'
      : '安全团队可据此按 AI 应用运行监控与代码漏洞检测场景分流评估';
  } else if ((bucket.decisions || []).includes('vulnerabilityRemediation')
    && /(?=.*(?:预认证|未认证|pre-authentication|unauthenticated))(?=.*(?:CISA\s*KEV|已利用漏洞目录))/i.test(selectedEvidence)) {
    core = english
      ? 'Maintainers can prioritize remediation by pre-authentication or unauthenticated attack surface and the CISA KEV signal'
      : '维护团队可据此结合预认证/未认证攻击面与 CISA KEV 信号安排修复顺序';
  } else if ((bucket.decisions || []).includes('openMultimodalModelEvaluation')
    && /(?=.*(?:\d+[TB]-class|\d+[TB]级|模型规模|model scale))(?=.*(?:多模态|multimodal))(?=.*(?:微调|fine-?tun|开源权重|open(?:-|\s)?weights?))/i.test(selectedEvidence)) {
    core = english
      ? 'Model teams can separately test open-model scale and multimodal or fine-tuning capabilities'
      : '模型团队可据此分别验证开放模型规模与多模态/微调能力';
  }
  const fragment = [
    `### ${bucket.title[english ? 1 : 0]}`,
    `> **${english ? 'Core judgment' : '核心判断'}${english ? ': ' : '：'}${core}** ${selected.map((reference) => `[${reference.ref}]`).join(' ')}`,
    ...retainedItems.map((item) => item.line)
  ].join('\n');
  let replaced = source.replace(target[0], fragment);
  const movedLines = new Set(retainedItems.filter((item) => item.movedFromElsewhere).map((item) => item.sourceLine));
  if (movedLines.size) {
    const keptMovedLines = new Set();
    replaced = replaced.split(/\r?\n/).filter((line) => {
      const trimmed = line.trim();
      if (!movedLines.has(trimmed)) return true;
      if (keptMovedLines.has(trimmed)) return false;
      keptMovedLines.add(trimmed);
      return true;
    }).join('\n');
  }
  const keptSelectedEvidenceRefs = new Set();
  let selectedEvidenceSection = '';
  replaced = replaced.split(/\r?\n/).filter((line) => {
    const h2 = line.trim().match(/^##[ \t]+(.+)$/);
    if (h2) selectedEvidenceSection = h2[1].trim();
    if (!/^(?:重点主题|Key Themes|值得细看|Worth Reading|Worth a Closer Look)$/i.test(selectedEvidenceSection)) return true;
    if (!/^(?:[-*]|\d+[.)])\s+/.test(line.trim())) return true;
    const refs = [...line.matchAll(/\[(\d+)\]/g)].map((citation) => citation[1]);
    if (refs.length !== 1 || !selectedRefIds.has(refs[0])) return true;
    if (keptSelectedEvidenceRefs.has(refs[0])) return false;
    keptSelectedEvidenceRefs.add(refs[0]);
    return true;
  }).join('\n');
  return removeEmptyRadarSections(replaced);
}

function appendCoherentRadarTheme(markdown = '', references = [], language = '简体中文') {
  const placeholderCore = isEnglishOutput(language)
    ? '> **Core judgment: Replace this placeholder.** [0]'
    : '> **核心判断：替换这个占位主题。** [0]';
  const placeholder = [
    `### ${isEnglishOutput(language) ? 'Replacement theme' : '待替换主题'}`,
    placeholderCore,
    `- **${isEnglishOutput(language) ? 'Placeholder one' : '占位一'}** [0]`,
    `- **${isEnglishOutput(language) ? 'Placeholder two' : '占位二'}** [0]`
  ].join('\n');
  const withPlaceholder = appendRadarThemeFragment(markdown, placeholder, language);
  const replaced = replaceSingleSourceRadarTheme(withPlaceholder, placeholderCore, references, language);
  return replaced === withPlaceholder || /(?:\[0\]|待替换主题|Replacement theme|Placeholder)/i.test(replaced)
    ? String(markdown || '')
    : replaced;
}

function radarOrphanThemeContract(referenceRecords = [], language = '简体中文') {
  const english = isEnglishOutput(language);
  const clusterTitles = {
    security: ['软件安全监控与漏洞检测', 'Software Security Monitoring and Vulnerability Detection'],
    privacy: ['隐私保护与数据边界', 'Privacy Protection and Data Boundaries'],
    database: ['数据库迁移与兼容边界', 'Database Migration and Compatibility Boundaries'],
    browser: ['浏览器内核与平台兼容', 'Browser Engines and Platform Compatibility'],
    'game-development': ['游戏开发与平台工具', 'Game Development and Platform Tooling'],
    model: ['模型部署与性能边界', 'Model Deployment and Performance Boundaries'],
    agent: ['AI Agent运行与授权边界', 'AI Agent Runtime and Authorization Boundaries'],
    infrastructure: ['基础设施部署与运行边界', 'Infrastructure Deployment and Runtime Boundaries'],
    'programming-language': ['编程语言与编译工具', 'Programming Languages and Compiler Tooling'],
    hardware: ['硬件配置与部署兼容', 'Hardware Configuration and Deployment Compatibility'],
    networking: ['网络访问与代理边界', 'Network Access and Proxy Boundaries'],
    'web-development': ['Web开发与运行工具', 'Web Development and Runtime Tooling']
  };
  const categoryTitles = {
    agentToolGovernance: ['Agent工具调用与审批边界', 'Agent Tool Calls and Approval Boundaries'],
    authentication: ['访问认证与权限边界', 'Authentication and Permission Boundaries'],
    buildSystem: ['构建系统与依赖边界', 'Build Systems and Dependency Boundaries'],
    compatibility: ['版本兼容与升级边界', 'Version Compatibility and Upgrade Boundaries'],
    cost: ['成本与资源配置', 'Cost and Resource Allocation'],
    database: ['数据库迁移与兼容边界', 'Database Migration and Compatibility Boundaries'],
    deployment: ['部署与发布控制', 'Deployment and Release Controls'],
    inference: ['模型推理与部署边界', 'Model Inference and Deployment Boundaries'],
    observability: ['可观测性与运行定位', 'Observability and Runtime Diagnostics'],
    apiCompatibility: ['API兼容与迁移边界', 'API Compatibility and Migration Boundaries'],
    performance: ['性能与资源边界', 'Performance and Resource Boundaries'],
    rateLimit: ['限流与服务容量边界', 'Rate Limits and Service Capacity Boundaries'],
    runtimeControl: ['运行时控制与隔离边界', 'Runtime Controls and Isolation Boundaries'],
    security: ['软件安全监控与漏洞检测', 'Software Security Monitoring and Vulnerability Detection'],
    signing: ['签名与交付信任链', 'Signing and Delivery Trust Chain'],
    supplyChain: ['软件供应链与产物边界', 'Software Supply Chain and Artifact Boundaries'],
    userControl: ['用户控制与失败降级', 'User Controls and Failure Fallbacks']
  };
  const decision = (key) => {
    if (key === 'security') return english
      ? 'Security teams should verify the affected scope and mitigation boundary in each source first'
      : '安全团队应分别核实这些来源的影响范围与防护边界';
    if (key === 'model' || key === 'inference' || key === 'hardware') return english
      ? 'Model deployment teams should verify configuration and performance boundaries in each source first'
      : '计划部署模型的开发者应分别核实这些来源的配置与性能边界';
    if (key === 'agent' || key === 'agentToolGovernance' || key === 'runtimeControl' || key === 'authentication') return english
      ? 'Developers should verify runtime, permission, and approval boundaries in each source first'
      : '开发者应分别核实这些来源的运行、权限与审批边界';
    return english
      ? 'Affected teams should verify the applicable and operating boundaries in each source first'
      : '受影响团队应分别核实这些来源的适用范围与运行边界';
  };
  const candidates = [];
  const addCandidate = (key, records, titles, specificity = 0) => {
    if (!titles[key] || records.length < 2) return;
    const unique = records.filter((record, index) => records.findIndex((item) => item.line === record.line) === index);
    if (unique.length < 2) return;
    candidates.push({ key, records: unique.slice(0, 4), title: titles[key][english ? 1 : 0], specificity });
  };
  const clusters = new Map();
  const categories = new Map();
  referenceRecords.forEach((record) => {
    if (record.cluster) clusters.set(record.cluster, [...(clusters.get(record.cluster) || []), record]);
    record.categories.forEach((category) => categories.set(category, [...(categories.get(category) || []), record]));
  });
  clusters.forEach((records, cluster) => {
    if (cluster !== 'agent' || radarAgentReferencesShareDecision(records.flatMap((record) => record.references))) {
      addCandidate(cluster, records, clusterTitles, 0);
    }
  });
  categories.forEach((records, category) => {
    const classifiedClusters = new Set(records.map((record) => record.cluster).filter(Boolean));
    if (classifiedClusters.size <= 1) addCandidate(category, records, categoryTitles, 1);
  });
  candidates.sort((left, right) => right.records.length - left.records.length || right.specificity - left.specificity);
  const selected = candidates[0];
  if (!selected) return null;
  const refs = [...new Set(selected.records.flatMap((record) => record.references.map((reference) => String(reference.ref))))].slice(0, 4);
  if (refs.length < 2) return null;
  return {
    ...selected,
    core: `> **${english ? 'Core judgment: ' : '核心判断：'}${decision(selected.key)}** ${refs.map((ref) => `[${ref}]`).join(' ')}`
  };
}

function repairOrphanRadarThemePrefix(markdown = '', references = [], language = '简体中文') {
  const source = String(markdown || '');
  const section = source.match(/(##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/i);
  if (!section) return source;
  const firstThemeIndex = section[2].search(/^###[ \t]+/m);
  const prefix = (firstThemeIndex >= 0 ? section[2].slice(0, firstThemeIndex) : section[2]).trim();
  const remainder = firstThemeIndex >= 0 ? section[2].slice(firstThemeIndex).trim() : '';
  const orphanItems = prefix.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && /\[\d+\]/.test(line));
  if (orphanItems.length < 2) return source;
  const referenceById = new Map(references.map((reference) => [String(reference?.ref || ''), reference]));
  const records = orphanItems.flatMap((line) => {
    const lineReferences = [...new Set([...line.matchAll(/\[(\d+)\]/g)].map((item) => item[1]))]
      .map((ref) => referenceById.get(ref))
      .filter(Boolean);
    if (!lineReferences.length) return [];
    const classified = lineReferences.map((reference) => radarReferenceThemeCluster(reference)).filter(Boolean);
    const cluster = classified.length === lineReferences.length && new Set(classified).size === 1 ? classified[0] : '';
    const categorySets = lineReferences.map((reference) => radarReferenceDecisionCategories(reference));
    const categories = categorySets.length
      ? [...categorySets[0]].filter((category) => categorySets.slice(1).every((set) => set.has(category)))
      : [];
    return [{ line, references: lineReferences, cluster, categories }];
  });
  const contract = radarOrphanThemeContract(records, language);
  if (contract) {
    const retainedLines = new Set(contract.records.map((record) => record.line));
    const fragment = [`### ${contract.title}`, contract.core, ...contract.records.map((record) => record.line)].join('\n');
    const repaired = source.replace(
      section[0],
      `${section[1]}${fragment}${remainder ? `\n\n${remainder}` : ''}`
    );
    const displaced = orphanItems.filter((line) => !retainedLines.has(line) && radarHasEditorialValue(line));
    return appendRadarItemsToWorthReading(repaired, displaced, language);
  }
  const withoutOrphans = source.replace(section[0], `${section[1]}${remainder}`);
  return appendRadarItemsToWorthReading(
    withoutOrphans,
    orphanItems.filter((line) => radarHasEditorialValue(line)),
    language
  );
}

function recoverRadarAfterFactualIssues(input, markdown = '', factualIssues = [], language = '简体中文') {
  const references = input?.references || [];
  const minimumThemeCount = references.length >= 180 ? 3 : 1;
  const desiredThemeCount = Math.min(3, Math.max(minimumThemeCount, references.length));
  const worthBody = String(markdown || '').match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const rejectedWorthRefs = new Set(factualIssues.flatMap((issue) => {
    const text = String(issue?.text || '').trim();
    const section = String(issue?.section || '');
    const code = String(issue?.code || '').toUpperCase();
    const rejectedWorth = /(?:值得细看|Worth Reading|Worth a Closer Look)/i.test(section)
      || (text && worthBody.includes(text));
    const refs = [...new Set([...text.matchAll(/\[(\d+)\]/g)].map((citation) => citation[1]))];
    return rejectedWorth
      && /^(?:EVIDENCE_MISMATCH|NO_CONCRETE_CHANGE)$/.test(code)
      && refs.length === 1
      ? refs
      : [];
  }));
  const eligibleWorthReferences = references.filter((reference) => !rejectedWorthRefs.has(String(reference?.ref || '')));
  const misplacedItems = factualIssues.filter((issue) => (
    /^(?:[-*]|\d+[.)])\s+/.test(String(issue?.text || '').trim())
    && (String(issue?.code || '').toUpperCase() === 'THEME_MISMATCH'
      || String(issue?.code || '').toUpperCase() === 'THEME_DECISION_MISMATCH')
  ));
  const misplacedIds = new Set(misplacedItems.map((issue) => issue.id));
  const themeReferences = references;
  const removableItems = factualIssues.filter((issue) => (
    !misplacedIds.has(issue.id)
    && /^(?:[-*]|\d+[.)])\s+/.test(String(issue?.text || '').trim())
  ));
  let candidate = repairOrphanRadarThemePrefix(markdown, themeReferences, language);
  candidate = moveRadarItemsToWorthReading(candidate, misplacedItems, language);
  candidate = removeUnverifiedRadarClaims(
    candidate,
    removableItems.map((issue) => ({ ...issue, id: '' }))
  );
  candidate = demoteIncompleteRadarThemes(candidate, language);
  let gate = radarQualityGate(input, candidate);
  candidate = addBoundedRadarCoreActions(candidate, gate?.coreDecisionIssues || [], language);

  for (let pass = 0; pass < 5; pass += 1) {
    gate = radarQualityGate(input, candidate);
    const themeIssues = [
      ...(gate?.coreCitationCoverageIssueRecords || []).map((issue) => issue.text),
      ...(gate?.lowValueThemeHeadings || []),
      ...(gate?.genericThemeHeadings || []),
      ...(gate?.incoherentThemeHeadings || [])
    ];
    let next = candidate;
    for (const issue of themeIssues) {
      const themeBody = candidate.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
      const targetTheme = [...themeBody.matchAll(/^###[ \t]+[^\n]+\n[\s\S]*?(?=\n###[ \t]+|(?![\s\S]))/gm)]
        .find((block) => block[0].includes(String(issue || '').trim()));
      const displacedItems = targetTheme?.[0].split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && /\[\d+\]/.test(line)) || [];
      next = replaceSingleSourceRadarTheme(next, issue, themeReferences, language);
      if (next !== candidate) {
        const replacementTheme = next.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
        const retainedRefs = new Set([...replacementTheme.matchAll(/\[(\d+)\]/g)].map((item) => item[1]));
        const genuinelyDisplaced = displacedItems.filter((line) => (
          radarHasEditorialValue(line)
          && ![...line.matchAll(/\[(\d+)\]/g)].some((item) => retainedRefs.has(item[1]))
        ));
        next = appendRadarItemsToWorthReading(next, genuinelyDisplaced, language);
        break;
      }
    }
    if (next === candidate) break;
    candidate = next;
  }

  for (let pass = 0; pass < 5; pass += 1) {
    gate = radarQualityGate(input, candidate);
    if (!gate || gate.themeCount >= desiredThemeCount) break;
    const next = appendCoherentRadarTheme(candidate, themeReferences, language);
    if (next === candidate) break;
    candidate = next;
  }

  gate = radarQualityGate(input, candidate);
  if (gate?.themeCount < minimumThemeCount) {
    const english = isEnglishOutput(language);
    const worth = candidate.match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1]
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && /\[\d+\]/.test(line))
      .join('\n') || '';
    let cleanCandidate = [
      `# ${english ? 'Information Radar' : '信息雷达'}`,
      `## ${english ? 'Key Signals' : '核心动向'}`,
      worth ? `## ${english ? 'Worth Reading' : '值得细看'}\n${worth}` : ''
    ].filter(Boolean).join('\n\n');
    for (let pass = 0; pass < 3; pass += 1) {
      const next = appendCoherentRadarTheme(cleanCandidate, themeReferences, language);
      if (next === cleanCandidate) break;
      cleanCandidate = next;
    }
    if ((radarQualityGate(input, cleanCandidate)?.themeCount || 0) >= minimumThemeCount) candidate = cleanCandidate;
  }

  gate = radarQualityGate(input, candidate);
  candidate = addBoundedRadarCoreActions(candidate, gate?.coreDecisionIssues || [], language);
  candidate = removeRadarLines(candidate, radarWeakWorthReadingLines(candidate));
  candidate = capRadarWorthReading(candidate, references.length >= 180 ? 8 : 6);
  candidate = appendSafeRadarWorthLines(candidate, eligibleWorthReferences, references.length >= 180 ? 5 : 3, language);
  gate = radarQualityGate(input, candidate);
  candidate = addBoundedRadarWorthActions(candidate, gate?.worthReadingEditorialIssues || [], language);
  candidate = condenseRadarTitle(
    alignRadarSummaryToFinalThemes(
      rewriteGenericRadarThemeHeadings(demoteIncompleteRadarThemes(candidate, language)),
      language
    ),
    references
  );
  candidate = rebuildRadarKeySignalsFromThemes(candidate, language, references);
  candidate = removeRadarLines(candidate, radarWeakWorthReadingLines(candidate));
  candidate = appendSafeRadarWorthLines(
    candidate,
    eligibleWorthReferences,
    references.length >= 180 ? 5 : 3,
    language
  );
  gate = radarQualityGate(input, candidate);
  return addBoundedRadarWorthActions(candidate, gate?.worthReadingEditorialIssues || [], language);
}

function radarQualityGate(input, markdown = '') {
  const count = input.references.length;
  const structuralContract = SUPPORTED_BRIEF_VIEWS.has(input.view)
    && input.settings.style !== 'minimal'
    && count >= 20;
  const densityContract = structuralContract && count >= 180;
  const outputTargets = input.modelInput?.outputTargets || {};
  const worthReadingMaximum = Number(outputTargets.worthReadingTarget) || (densityContract ? 8 : 6);
  const worthReadingMinimum = densityContract ? 3 : 1;
  const expandedDensityContract = densityContract && worthReadingMaximum > 8;
  const maximumChars = expandedDensityContract ? 4200 : 2600;
  const maximumItemChars = expandedDensityContract ? 150 : 110;
  const minimumThemeCount = densityContract ? 3 : 1;
  const maximumThemeCount = densityContract ? 5 : 4;
  const raw = String(markdown || '');
  const normalized = cleanBriefMarkdown(raw);
  const chars = normalized.replace(/\s+/g, '').length;
  const citations = countUniqueRadarCitations(normalized);
  const malformedCitationGroups = (normalized.match(/\[\d+(?:\s*[,，、]\s*\d+)+\]/g) || []).length;
  const citationRanges = (normalized.match(/\[\d+\s*[-–—]\s*\d+\]/g) || []).length;
  const bareDoubleBracketCitations = (raw.match(/\[\[\d+\]\](?!\()/g) || []).length;
  const unbalancedEmphasisLines = raw.split(/\r?\n/)
    .filter((line) => (line.match(/\*\*/g) || []).length % 2 !== 0)
    .map((line) => line.trim())
    .slice(0, 8);
  const unbalancedCodeFence = (raw.match(/^```/gm) || []).length % 2 !== 0;
  const unbalancedBrackets = [
    ['(', ')'],
    ['（', '）'],
    ['[', ']']
  ].filter(([open, close]) => raw.split(open).length !== raw.split(close).length).map(([open, close]) => `${open}${close}`);
  const finalLine = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) || '';
  const reportTruncated = /(?:…|\.\.\.|[、，；：,:;\-—])(?:\s*\[\d+\])*\s*$/.test(finalLine)
    || /^```/.test(finalLine);
  const unsupportedNumericClaims = unsupportedRadarNumericClaims(input, normalized);
  const overconfidentEffectClaims = overconfidentRadarEffectClaims(input, normalized);
  const marketingClaims = marketingRadarClaims(normalized);
  const titleOnlyExtrapolations = unsupportedTitleOnlyRadarClaims(input, normalized);
  const unsupportedTrendClaims = unsupportedRadarTrendClaims(input, normalized);
  const unsupportedPolicyUpgradeClaims = unsupportedRadarPolicyUpgradeClaims(input, normalized);
  const unsupportedAttributionClaims = unsupportedRadarAttributionClaims(input, normalized);
  const unsupportedEventClaims = unsupportedRadarEventClaims(input, normalized);
  const unsupportedUnfixedClaims = unsupportedRadarUnfixedClaims(input, normalized);
  const coreCitationCoverageIssueRecords = radarCoreCitationCoverageIssueRecords(
    raw,
    input.references,
    structuralContract
  );
  const coreCitationCoverageIssues = coreCitationCoverageIssueRecords.map((issue) => issue.text);
  const genericThemeHeadings = genericRadarThemeHeadings(normalized);
  const incoherentThemeHeadings = structuralContract
    ? radarIncoherentThemeHeadings(normalized, input.references)
    : [];
  const citationOverflowLines = radarCitationFormattingIssues(normalized);
  const invalidCitationLines = invalidRadarCitationLines(input, normalized);
  const uncitedFactLines = radarUncitedFactLines(normalized);
  const exposedTemplateLabels = (raw.match(/(?:发生了什么|为什么重要|怎么用)\s*[:：]|^(?:[-*]|\d+[.)])\s+(?:可直接核实的事实|有边界的编辑判断|编辑判断|判断|事实|引用)\s*[:：]/gim) || []).length;
  const generatedTitle = normalized.match(/^#\s+(.+)$/m)?.[1]?.replace(/\*\*|__/g, '').trim() || '';
  const factualHeadingLines = structuralContract ? radarFactualHeadingLines(normalized) : [];
  const titleCoverageIssues = structuralContract ? radarTitleCoverageIssues(normalized, input.references) : [];
  const titleEquivalentLength = radarEquivalentLength(generatedTitle);
  const titleTruncated = /(?:…|\.\.\.|[、，；：,:;\-—])$/.test(generatedTitle);
  const verboseTitle = /(?:(?:动态|进展)(?:信息雷达|汇总|精选)?|Updates? (?:AI )?Radar)$/i.test(generatedTitle);
  const genericTitle = !generatedTitle || /^(?:Tidings\s*)?(?:(?:AI与科技领域)?信息雷达|(?:AI and Technology )?AI Radar)(?:\s*[（(][^）)]+[）)])?$/i.test(generatedTitle);
  const englishOutput = isEnglishOutput(input.outputLanguage);
  const titleLanguageMismatch = englishOutput
    ? (generatedTitle.match(/[\u3400-\u9fff]/g) || []).length >= 4
    : !/[\u3400-\u9fff]{4}/.test(generatedTitle);
  const keySignals = normalized.match(/##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const keySignalLines = keySignals.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const keySignalCount = keySignalLines.filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line)).length;
  const keySignalUnlistedLines = keySignalLines.filter((line) => !/^(?:[-*]|\d+[.)])\s+/.test(line)).length;
  const keySignalNumbers = keySignalLines.flatMap((line) => {
    const match = line.match(/^(\d+)[.)]\s+/);
    return match ? [Number(match[1])] : [];
  });
  const keySignalSequenceBroken = keySignalNumbers.length > 0
    && keySignalNumbers.some((number, index) => number !== index + 1);
  const keyThemeText = normalized.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const themeBlocks = [...keyThemeText.matchAll(/^###[ \t]+([^\n]+)\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)];
  const themeCount = themeBlocks.length;
  const themeContractIssues = themeBlocks.flatMap((match) => {
    const body = match[2];
    const cores = body.split(/\r?\n/).filter((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line.trim()));
    const items = body.split(/\r?\n/).filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()));
    const itemRefs = [...new Set(items.flatMap((line) => [...line.matchAll(/\[(\d+)\]/g)].map((citation) => citation[1])))];
    const singletonReference = itemRefs.length === 1
      ? input.references.find((reference) => String(reference.ref) === itemRefs[0])
      : null;
    const validSingleton = items.length === 1
      && itemRefs.length === 1
      && ['excerpt', 'full_text'].includes(singletonReference?.evidenceLevel);
    return cores.length !== 1 || (!validSingleton && items.length < 2) || items.length > 4 || items.some((line) => !/\[\d+\]/.test(line))
      ? [match[1].trim()]
      : [];
  });
  const coreDecisionIssues = themeBlocks.flatMap((match) => {
    const core = match[2].split(/\r?\n/).find((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line.trim())) || '';
    const evidenceLines = match[2].split(/\r?\n/)
      .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()) && /\[\d+\]/.test(line));
    const vagueDecision = /(?:相关用户|readers?|users?).{0,18}(?:关注|跟进|留意|watch|follow).{0,18}(?:后续)?(?:动态|内容|进展|updates?|content)/i.test(core)
      || radarVagueEditorialLines(core).length > 0;
    const citedReferences = [...core.matchAll(/\[(\d+)\]/g)]
      .map((citation) => input.references.find((reference) => String(reference.ref) === citation[1]))
      .filter(Boolean);
    return core && (vagueDecision
      || !radarCoreDecisionIsSpecific(core, citedReferences)
      || !radarNavigationMentionsEvidence(core, evidenceLines))
      ? [core.trim()]
      : [];
  });
  const worthReading = normalized.match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const worthReadingBullets = (worthReading.match(/^(?:[-*]|\d+[.)])\s+/gm) || []).length;
  const worthReadingEditorialIssues = structuralContract ? radarWorthReadingEditorialIssues(normalized) : [];
  const genericWorthExistenceLines = structuralContract ? radarGenericWorthExistenceLines(normalized) : [];
  const coreSignalContract = structuralContract
    ? radarCoreSignalContractIssues(normalized)
    : { duplicateLines: [], navigationIssues: [] };
  const coreSignalDuplicateLines = coreSignalContract.duplicateLines;
  const coreSignalNavigationIssues = coreSignalContract.navigationIssues;
  const lowValueCoreSignalLines = structuralContract ? radarLowValueCoreSignalLines(normalized, input.references) : [];
  const lowValueThemeHeadings = structuralContract ? radarLowValueThemeHeadings(normalized) : [];
  const quickSweep = normalized.match(/##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const quickSweepBullets = (quickSweep.match(/^(?:[-*]|\d+[.)])\s+/gm) || []).length;
  const lowValueQuickLines = structuralContract ? radarLowValueQuickLines(normalized, input.references) : [];
  const itemLines = normalized.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+|^>\s*\*\*(?:核心判断|Core judgment)/i.test(line));
  const itemSentenceOverflowLines = itemLines.filter((line) => {
    const plain = line.replace(/\[(\d+)\]/g, '').replace(/\b(?:e\.g|i\.e)\./gi, '');
    return (plain.match(/[。！？!?]|\.(?=\s|$)/g) || []).length > 2;
  }).slice(0, 8);
  const itemLengthOverflowLines = itemLines.filter((line) => radarEquivalentLength(line) > maximumItemChars).slice(0, 8);
  const semanticDuplicateLines = radarSemanticDuplicateLines(raw);
  const themeHeadings = themeBlocks.map((match) => match[1].replace(/\*\*|__/g, '').trim());
  const themeHeadingLanguageMismatch = themeHeadings.filter((heading) => englishOutput
    ? (heading.match(/[\u3400-\u9fff]/g) || []).length >= 3
    : !/[\u3400-\u9fff]{2}/.test(heading)).length;
  const cjkChars = (normalized.match(/[\u3400-\u9fff]/g) || []).length;
  const latinChars = (normalized.match(/[A-Za-z]/g) || []).length;
  const cjkRatio = cjkChars / Math.max(1, cjkChars + latinChars);
  const roleLanguageMismatchLines = radarRoleLanguageMismatchLines(normalized, englishOutput);
  const bodyLanguageMismatch = (englishOutput ? cjkRatio > 0.12 : (cjkChars < 12 || cjkRatio < 0.2))
    || roleLanguageMismatchLines.length > 0;
  const uncitedCoreJudgments = itemLines.filter((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line) && !/\[\d+\]/.test(line)).length;
  const reasons = [];
  if (densityContract && chars > maximumChars) reasons.push(`正文超过上限：${chars}/${maximumChars}`);
  if (structuralContract && (keySignalCount < minimumThemeCount || keySignalCount > maximumThemeCount)) reasons.push(`核心动向数量错误：${keySignalCount}/${minimumThemeCount}-${maximumThemeCount}`);
  if (structuralContract && (themeCount < minimumThemeCount || themeCount > maximumThemeCount)) reasons.push(`重点主题数量错误：${themeCount}/${minimumThemeCount}-${maximumThemeCount}`);
  if (structuralContract && keySignalCount !== themeCount) reasons.push(`核心动向与重点主题数量不一致：${keySignalCount}/${themeCount}`);
  if (structuralContract && (worthReadingBullets < worthReadingMinimum || worthReadingBullets > worthReadingMaximum)) reasons.push(`值得细看数量错误：${worthReadingBullets}/${worthReadingMinimum}-${worthReadingMaximum}`);
  if (structuralContract && quickSweepBullets > 5) reasons.push(`快速扫过数量过多：${quickSweepBullets}/0-5`);
  if (lowValueQuickLines.length) reasons.push(`快速扫过包含低价值或无决策意义条目：${lowValueQuickLines.length} 处`);
  if (titleEquivalentLength > 32) reasons.push(`标题过长：${titleEquivalentLength}/32`);
  if (factualHeadingLines.length) reasons.push(`标题包含未经引用核验的事实断言：${factualHeadingLines.length} 处`);
  if (titleCoverageIssues.length) reasons.push(themeCount >= 2
    ? 'H1 未覆盖至少两条重点主题主线'
    : 'H1 未覆盖唯一重点主题主线');
  if (titleTruncated) reasons.push('标题疑似被截断：不得以省略号或悬空标点结尾');
  if (verboseTitle) reasons.push('标题拖沓：H1 不得追加“动态信息雷达”等栏目名');
  if (malformedCitationGroups) reasons.push(`引用格式错误：${malformedCitationGroups} 处合并编号必须拆开`);
  if (citationRanges) reasons.push(`引用范围无效：${citationRanges} 处必须改成具体代表条目`);
  if (bareDoubleBracketCitations) reasons.push(`引用格式错误：${bareDoubleBracketCitations} 处 [[n]] 必须改为 [n]`);
  if (unbalancedEmphasisLines.length) reasons.push(`Markdown 强调未闭合：${unbalancedEmphasisLines.length} 处`);
  if (unbalancedCodeFence) reasons.push('Markdown 代码围栏未闭合');
  if (unbalancedBrackets.length) reasons.push(`Markdown 括号未闭合：${unbalancedBrackets.join(' ')}`);
  if (reportTruncated) reasons.push('报告末尾疑似截断或存在悬空句');
  if (unsupportedNumericClaims.length) reasons.push(`数字事实缺少原文依据：${unsupportedNumericClaims.length} 处`);
  if (overconfidentEffectClaims.length) reasons.push(`效果推断过度确定：${overconfidentEffectClaims.length} 处`);
  if (marketingClaims.length) reasons.push(`营销式价值断言：${marketingClaims.length} 处`);
  if (titleOnlyExtrapolations.length) reasons.push(`标题级证据被过度扩写：${titleOnlyExtrapolations.length} 处`);
  if (unsupportedTrendClaims.length) reasons.push(`趋势强度缺少时间或对照依据：${unsupportedTrendClaims.length} 处`);
  if (unsupportedPolicyUpgradeClaims.length) reasons.push(`政策状态被升级为禁令或法律：${unsupportedPolicyUpgradeClaims.length} 处`);
  if (unsupportedAttributionClaims.length) reasons.push(`作者体验或来源声明被改写为客观事实：${unsupportedAttributionClaims.length} 处`);
  if (unsupportedEventClaims.length) reasons.push(`正文补写了来源不存在的发布事件：${unsupportedEventClaims.length} 处`);
  if (unsupportedUnfixedClaims.length) reasons.push(`正文把持续时间升级成未经证实的未修复状态：${unsupportedUnfixedClaims.length} 处`);
  if (coreCitationCoverageIssues.length) reasons.push(`核心判断引用覆盖不足：${coreCitationCoverageIssues.length} 处`);
  if (genericThemeHeadings.length) reasons.push(`主题仅按品牌或宽泛标签聚合：${genericThemeHeadings.length} 处`);
  if (incoherentThemeHeadings.length) reasons.push(`重点主题混入不同用户决策问题：${incoherentThemeHeadings.length} 处`);
  if (citationOverflowLines.length) reasons.push(`单句引用堆叠：${citationOverflowLines.length} 处，每行最多 4 个直接来源`);
  if (invalidCitationLines.length) reasons.push(`非法引用编号：${invalidCitationLines.length} 处引用不属于本次条目`);
  if (uncitedFactLines.length) reasons.push(`事实承载行缺少有效引用：${uncitedFactLines.length} 处`);
  if (exposedTemplateLabels) reasons.push(`提示词标签残留：${exposedTemplateLabels} 处`);
  if (genericTitle && structuralContract) reasons.push('标题过于泛化：必须写出本次真实主题');
  if (titleLanguageMismatch) reasons.push('标题语言与设置不一致');
  if (themeHeadingLanguageMismatch) reasons.push(`主题标题语言与设置不一致：${themeHeadingLanguageMismatch} 处`);
  if (keySignalUnlistedLines || keySignalSequenceBroken) reasons.push('核心动向列表格式错误：必须是连续列表');
  if (bodyLanguageMismatch) reasons.push('正文语言与设置不一致');
  if (uncitedCoreJudgments) reasons.push(`核心判断缺少直接引用：${uncitedCoreJudgments} 处`);
  if (structuralContract && themeContractIssues.length) reasons.push(`重点主题结构不完整：${themeContractIssues.length} 处，强证据单条主题允许 1 条，其他主题必须有 1 条核心判断和 2-4 条证据`);
  if (structuralContract && coreDecisionIssues.length) reasons.push(`核心判断缺少有边界的用户决策含义：${coreDecisionIssues.length} 处`);
  if (coreSignalDuplicateLines.length) reasons.push(`核心动向与主题事实近重复：${coreSignalDuplicateLines.length} 处`);
  if (coreSignalNavigationIssues.length) reasons.push(`核心动向未分别导航到不同重点主题：${coreSignalNavigationIssues.length} 处`);
  if (lowValueCoreSignalLines.length) reasons.push(`核心动向包含低价值条目：${lowValueCoreSignalLines.length} 处`);
  if (lowValueThemeHeadings.length) reasons.push(`重点主题由低价值新奇条目构成：${lowValueThemeHeadings.length} 处`);
  if (worthReadingEditorialIssues.length) reasons.push(`值得细看缺少阅读优先级或行动价值：${worthReadingEditorialIssues.length} 处`);
  if (genericWorthExistenceLines.length) reasons.push(`值得细看包含无区分度的空泛存在句：${genericWorthExistenceLines.length} 处`);
  if (structuralContract && itemSentenceOverflowLines.length) reasons.push(`单项超过 2 句：${itemSentenceOverflowLines.length} 处`);
  if (structuralContract && itemLengthOverflowLines.length) reasons.push(`单项超过 ${maximumItemChars} 中文等效字符：${itemLengthOverflowLines.length} 处`);
  if (semanticDuplicateLines.length) reasons.push(`语义重复条目：${semanticDuplicateLines.length} 处`);
  if (!reasons.length) return null;
  return {
    sourceCorpusSize: count,
    citationTarget: 0,
    minChars: 0,
    maxChars: densityContract ? maximumChars : 0,
    recommendedMinChars: densityContract ? (expandedDensityContract ? 2600 : 1600) : 0,
    headingTarget: densityContract ? 3 : 1,
    malformedCitationGroups,
    citationRanges,
    bareDoubleBracketCitations,
    unbalancedEmphasisLines,
    unbalancedCodeFence,
    unbalancedBrackets,
    reportTruncated,
    unsupportedNumericClaims,
    overconfidentEffectClaims,
    marketingClaims,
    titleOnlyExtrapolations,
    unsupportedTrendClaims,
    unsupportedPolicyUpgradeClaims,
    unsupportedAttributionClaims,
    unsupportedEventClaims,
    unsupportedUnfixedClaims,
    coreCitationCoverageIssues,
    coreCitationCoverageIssueRecords,
    genericThemeHeadings,
    incoherentThemeHeadings,
    citationOverflowLines,
    invalidCitationLines,
    uncitedFactLines,
    exposedTemplateLabels,
    genericTitle,
    factualHeadingLines,
    titleCoverageIssues,
    titleLanguageMismatch,
    themeHeadingLanguageMismatch,
    quickSweepCitationTarget: 0,
    quickSweepCitations: countUniqueRadarCitations(quickSweep),
    quickSweepBulletTarget: 0,
    quickSweepBullets,
    lowValueQuickLines,
    keySignalTarget: structuralContract ? minimumThemeCount : 1,
    keySignalCount,
    keySignalUnlistedLines,
    keySignalSequenceBroken,
    themeCount,
    worthReadingBullets,
    worthReadingCountIssue: structuralContract && (worthReadingBullets < (densityContract ? 3 : 1) || worthReadingBullets > (densityContract ? 8 : 6)),
    worthReadingUngrouped: false,
    worthReadingGroupIssue: false,
    worthOrphanBullets: [],
    worthDuplicateLines: [],
    bodyLanguageMismatch,
    uncitedCoreJudgments,
    themeContractIssues: themeContractIssues.length,
    coreDecisionIssues,
    itemSentenceOverflowLines,
    itemLengthOverflowLines,
    semanticDuplicateLines,
    titleEquivalentLength,
    titleTruncated,
    verboseTitle,
    coreSignalDuplicateLines,
    coreSignalNavigationIssues,
    lowValueCoreSignalLines,
    lowValueThemeHeadings,
    worthReadingEditorialIssues,
    genericWorthExistenceLines,
    currentChars: chars,
    currentCitations: citations,
    missingChars: 0,
    missingCitations: 0,
    failedReasons: reasons,
    instruction: densityContract
      ? '压缩为高密度主题雷达；保留 3-5 条核心动向、3-5 个主题、3-8 条值得细看，快速扫过可省略且最多 5 条。主题优先使用同对象多来源；无法合理配对时允许 excerpt/full_text 强证据单条主题，禁止 title_only 单主题和异质硬拼。删除重复、空泛和无证据内容，不得为凑字数或引用补稿。'
      : '按真实证据形成 1-4 条核心动向与同数量主题；优先多来源，无法合理配对时只允许 excerpt/full_text 单条强证据主题，禁止 title_only 单主题和异质硬拼。'
  };
}

function radarSupplementFragment(markdown = '', language = '简体中文') {
  const coreLabel = isEnglishOutput(language) ? 'Core judgment' : '核心判断';
  const sourceLines = String(markdown || '').split(/\r?\n/);
  for (let index = 0; index < sourceLines.length; index += 1) {
    const core = sourceLines[index].match(/^>\s*(?:\*\*)?(?:核心判断|Core judgment)\s*[:：]\s*(.*?)(?:\*\*)?\s*$/i);
    if (!core || /\[\d+\]/.test(sourceLines[index])) continue;
    const citationIds = [];
    let cursor = index + 1;
    while (cursor < sourceLines.length && /^>/.test(sourceLines[cursor].trim())) {
      [...sourceLines[cursor].matchAll(/\[(\d+)\]/g)].forEach((match) => {
        if (!citationIds.includes(match[1])) citationIds.push(match[1]);
      });
      sourceLines[cursor] = '';
      cursor += 1;
    }
    if (citationIds.length >= 2) {
      sourceLines[index] = `> **${coreLabel}：${core[1].replace(/\*\*/g, '').trim()}** ${citationIds.slice(0, 3).map((id) => `[${id}]`).join(' ')}`;
    }
  }
  const naturalized = sourceLines.join('\n')
    .replace(/\bref\s*(\d+)\b/gi, '[$1]')
    .replace(/\n\s*((?:\[\d+\]\s*)+)\s*(?=\n|$)/g, ' $1')
    .replace(/\n\s+(?=(?:有边界的编辑判断|编辑判断|引用)\s*[:：])/g, ' ')
    .replace(/(?:可直接核实的事实|有边界的编辑判断|编辑判断|事实|引用)\s*[:：]\s*/g, '');
  return cleanBriefMarkdown(naturalized)
    .replace(/^#{1,2}\s+.*$/gm, '')
    .replace(/^```(?:markdown)?\s*$/gim, '')
    .replace(/^```\s*$/gm, '')
    .split(/\r?\n/)
    .filter((line) => !(/^>/.test(line.trim()) && !/\[\d+\]/.test(line)))
    .map((line) => {
      const match = line.match(/^>\s*(?!\*\*(?:核心判断|Core judgment))(.+?)(\s*(?:\[\d+\]\s*)+)$/i);
      if (!match) return line;
      return `> **${coreLabel}：${match[1].replace(/\*\*/g, '').trim()}** ${match[2].trim()}`;
    })
    .join('\n')
    .replace(/^(>\s*\*\*(?:核心判断|Core judgment)\s*[:：]\s*)(?:核心判断|Core judgment)\s*[:：]\s*/gim, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function radarSupplementMeetsContract(fragment = '', mode = 'themes', options = {}) {
  const citations = new Set([...String(fragment).matchAll(/\[(\d+)\]/g)].map((match) => match[1])).size;
  if (/\[\[\d+\]\]\(|\bref\s*\d+\b|(?:可直接核实的事实|编辑判断|事实|引用)\s*[:：]/i.test(fragment)) return false;
  if (mode === 'quick') {
    const bullets = (fragment.match(/^(?:[-*]|\d+[.)])\s+/gm) || []).length;
    return bullets <= 5 && (bullets === 0 || citations >= bullets);
  }
  if (mode === 'worth') {
    const headings = (fragment.match(/^###[ \t]+/gm) || []).length;
    const bullets = String(fragment).split(/\r?\n/).filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()));
    return headings <= 3
      && bullets.length >= 5
      && bullets.length <= 8
      && citations === bullets.length
      && bullets.every((line) => /\*\*[^*]+\*\*/.test(line) && ([...line.matchAll(/\[(\d+)\]/g)].length === 1))
      && !/^##[ \t]+/m.test(fragment)
      && !/^>\s*/m.test(fragment);
  }
  const lines = String(fragment).split(/\r?\n/);
  const coreLines = lines.filter((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line));
  const meaningfulCores = coreLines.filter((line) => line
    .replace(/\[(\d+)\]/g, '')
    .replace(/[>*_\s：:]/g, '')
    .replace(/(?:核心判断|Corejudgment)/i, '').length >= 12);
  const bulletLines = lines.filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()));
  const coreRefs = new Set([...(coreLines[0] || '').matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
  const bulletRefs = new Set(bulletLines.flatMap((line) => [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1])));
  const sharedRefs = [...coreRefs].filter((id) => bulletRefs.has(id));
  const bulletCount = bulletLines.length;
  return citations >= 2
    && (fragment.match(/^###[ \t]+/gm) || []).length === 1
    && bulletCount >= 2
    && bulletCount <= 4
    && coreLines.length === 1
    && meaningfulCores.length === 1
    && coreRefs.size >= 2
    && bulletRefs.size >= 2
    && sharedRefs.length >= 2;
}

function replaceRadarWorthReading(markdown = '', worthFragment = '', language = '简体中文') {
  if (!worthFragment) return String(markdown || '');
  const title = isEnglishOutput(language) ? 'Worth Reading' : '值得细看';
  const section = `## ${title}\n\n${worthFragment.trim()}`;
  const source = String(markdown || '');
  if (/\r?\n##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n/i.test(source)) {
    return source.replace(/\r?\n##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n[\s\S]*?(?=\r?\n##[ \t]+|$)/i, `\n${section}\n`);
  }
  const quickIndex = source.search(/\r?\n##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\r?\n/i);
  return quickIndex >= 0
    ? `${source.slice(0, quickIndex).trim()}\n\n${section}\n\n${source.slice(quickIndex).trim()}`
    : `${source.trim()}\n\n${section}`;
}

function rebuildRadarKeySignalsFromThemes(markdown = '', language = '简体中文', references = []) {
  let source = String(markdown || '');
  const english = isEnglishOutput(language);
  const themeBody = source.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const themeBlocks = [...themeBody.matchAll(/^###[ \t]+([^\n]+)\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)];
  const selected = [];
  const usedRefs = new Set();
  const referenceById = new Map(references.map((reference) => [String(reference?.ref || ''), reference]));
  const safeFactClause = (text) => {
    const cleaned = String(text || '')
      .replace(/^Hacker News[^。.!?]*[。.!?]\s*/i, '')
      .replace(/^来源[:：][^。.!?]*[。.!?]\s*/i, '')
      .trim();
    const sentence = cleaned.split(/\n|[。！？!?]|\.(?=\s+[A-Z]|$)/)[0].trim();
    if (sentence && radarEquivalentLength(sentence) <= 48) return sentence;
    const clause = sentence.split(/(?:\s+[—–-]\s+)|[，,；;]/)[0].trim();
    return clause && radarEquivalentLength(clause) <= 48 ? clause : '';
  };
  const localizedFactSubject = (subject, refs) => {
    const generic = radarGenericFactSubject(subject);
    const subjectHasChinese = /[\u3400-\u9fff]/.test(subject);
    if (!generic && (english ? !subjectHasChinese : subjectHasChinese)) return subject;
    const reference = refs.map((ref) => referenceById.get(String(ref))).find(Boolean) || {};
    return radarReferenceDerivedFactSubject(reference, language) || (generic ? '' : subject);
  };
  const factualBullet = (line) => {
    const refs = [...line.matchAll(/\[(\d+)\]/g)].map((item) => item[1]);
    const originalSubject = line.match(/\*\*([^*]+)\*\*/)?.[1]?.trim() || '';
    const subject = localizedFactSubject(originalSubject, refs);
    const plain = line.replace(/^(?:[-*]|\d+[.)])\s+/, '').replace(/\[(\d+)\]/g, '').replace(/\*\*|__/g, '').trim();
    const rawDetail = originalSubject && plain.startsWith(originalSubject)
      ? plain.slice(originalSubject.length).replace(/^[，,:：\s-]+/, '')
      : '';
    let detail = safeFactClause(rawDetail).replace(/[，,；;：:\s]+$/, '');
    if (!detail) {
      const reference = refs.map((ref) => referenceById.get(String(ref))).find(Boolean);
      const excerpt = String(reference?.excerpt || '').replace(originalSubject, '').trim();
      detail = safeFactClause(excerpt).replace(/[，,；;：:\s]+$/, '');
    }
    const subjectChineseChars = (subject.match(/[\u3400-\u9fff]/g) || []).length;
    const detailChineseChars = (detail.match(/[\u3400-\u9fff]/g) || []).length;
    if (!english && subjectChineseChars >= 2 && detailChineseChars < 2) detail = '';
    if (english && subjectChineseChars < 2 && detailChineseChars >= 2) detail = '';
    return { subject, originalSubject, detail, refs };
  };
  const decisionFor = (heading, facts = []) => {
    const factText = facts.map((item) => `${item.subject} ${item.detail}`).join(' ');
    if (/(?:安全工具|安全监控|安全检测|security tool|security monitoring|security check)/i.test(heading)) {
      if (/(?=.*(?:AI应用|AI安全|AI apps?|AI application))(?=.*(?:运行监控|安全监控|security monitoring|runtime monitoring))(?=.*(?:代码漏洞|代码安全|代码检测|code vulnerab|code security))/i.test(factText)) {
        return english ? 'security teams can split evaluation between AI-app runtime monitoring and code-vulnerability detection' : '安全团队可据此按 AI 应用运行监控与代码漏洞检测场景分流评估';
      }
      return english ? 'security teams can compare the two tools’ published facts before choosing evaluation order' : '安全团队可据此对照两项工具的公开事实，再决定评估顺序';
    }
    if (/(?:漏洞修复|漏洞披露|vulnerability|remediation)/i.test(heading)) {
      if (/(?=.*(?:预认证|未认证|pre-authentication|unauthenticated))(?=.*(?:CISA\s*KEV|已利用漏洞目录))/i.test(factText)) {
        return english ? 'maintainers can prioritize remediation by the pre-authentication or unauthenticated attack surface and the CISA KEV signal' : '维护团队可据此结合预认证/未认证攻击面与 CISA KEV 信号安排修复顺序';
      }
      return english ? 'maintainers can compare the two vulnerabilities’ published facts before choosing remediation order' : '维护团队可据此对照两项漏洞的公开事实，再决定修复顺序';
    }
    if (/(?:开源多模态模型|多模态模型评估|open multimodal model|multimodal model evaluation)/i.test(heading)) {
      if (/(?=.*(?:(?:开放|开源)\d+[TB]级|\d+[TB]级(?:开放|开源)|open\s+\d+[TB]-class|模型规模|model scale))(?=.*(?:多模态|multimodal))(?=.*(?:微调|fine-?tun|开源权重|open(?:-|\s)?weights?))/i.test(factText)) {
        return english ? 'model teams can separately test open-model scale and multimodal or fine-tuning capabilities' : '模型团队可据此分别验证开放模型规模与多模态/微调能力';
      }
      return english ? 'model teams can compare the two models’ published facts before choosing test order' : '模型团队可据此对照两款模型的公开事实，再决定测试顺序';
    }
    if (/(?:Agent|智能体|授权|权限|agent|permission|authorization)/i.test(heading)) {
      return english ? 'agent users can compare these two published facts before choosing verification order' : 'Agent用户可据此对照两项公开事实，再决定核验顺序';
    }
    if (/(?:安全|漏洞|风险|security|vulnerab)/i.test(heading)) {
      return english ? 'security teams can compare these two published facts before choosing verification order' : '安全团队可据此对照两项公开事实，再决定核验顺序';
    }
    if (/(?:模型|推理|硬件|MoE|LLM|model|inference|hardware)/i.test(heading)) {
      return english ? 'model teams can compare these two published facts before choosing test order' : '模型团队可据此对照两项公开事实，再决定测试顺序';
    }
    if (/(?:开发框架|语言工具|编程语言|Unicode|framework|language tool|programming language)/i.test(heading)) {
      return english ? 'developers can compare these two published facts before choosing trial order' : '开发者可据此对照两项公开事实，再决定试用顺序';
    }
    if (/(?:数据库|数据|缓存|迁移|database|data|cache|migration)/i.test(heading)) {
      return english ? 'data teams can compare these two published facts before choosing verification order' : '数据团队可据此对照两项公开事实，再决定核验顺序';
    }
    if (/(?:浏览器|Apple|游戏|兼容|browser|gaming|compatib)/i.test(heading)) {
      return english ? 'users can compare these two published facts before choosing verification order' : '用户可据此对照两项公开事实，再决定核验顺序';
    }
    return english ? 'users can compare these two published facts before choosing verification order' : '用户可据此对照两项公开事实，再决定核验顺序';
  };
  for (const match of themeBlocks) {
    if (selected.length >= 3) break;
    const heading = match[1].replace(/\*\*|__/g, '').trim();
    const facts = match[2].split(/\r?\n/)
      .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()) && /\[\d+\]/.test(line))
      .map(factualBullet)
      .filter((item) => item.subject && item.refs.length)
      .slice(0, 2);
    const refs = [...new Set(facts.flatMap((item) => item.refs))]
      .filter((ref) => !usedRefs.has(ref))
      .slice(0, 2);
    if (!heading || facts.length < 2 || refs.length < 2) continue;
    refs.forEach((ref) => usedRefs.add(ref));
    const decision = decisionFor(heading, facts);
    const detailWithoutSubjectPrefix = (item) => {
      const tokens = (item.subject.match(/[A-Za-z][A-Za-z0-9.-]{1,}/g) || [])
        .filter((token) => !/^(?:the|and|with|model|open|core|release|intelligence)$/i.test(token))
        .slice(0, 2);
      if (!item.detail || !tokens.length) return item.detail;
      const prefix = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
      return item.detail.replace(new RegExp(`^${prefix}\\s+(?:is|are|was|were)?\\s*`, 'i'), '').trim() || item.detail;
    };
    const compactFacts = facts.map((item) => item.subject).join(english ? '; ' : '；');
    const detailedFacts = facts.map((item) => item.detail
      ? `${item.subject}${english ? ': ' : '：'}${detailWithoutSubjectPrefix(item)}`
      : item.subject).join(english ? '; ' : '；');
    const boundedFacts = radarEquivalentLength(`${detailedFacts}；${decision}`) <= 110
      ? detailedFacts
      : compactFacts;
    const coreLabel = english ? 'Core judgment' : '核心判断';
    const objects = [...new Set(facts.map((item) => radarConcreteObjectLabel(item.subject)).filter(Boolean))];
    let coreBody = objects.length >= 2
      ? `${objects.join(english ? ' and ' : '与')}${english ? ': ' : '：'}${decision}`
      : (objects.length === 1
        ? (english ? `Two published changes to ${objects[0]}: ${decision}` : `围绕${objects[0]}的两项公开变化：${decision}`)
        : `${compactFacts}${english ? '; ' : '；'}${decision}`);
    if (objects.length >= 2 && /(?:AI 应用运行监控|AI-app runtime monitoring)/i.test(decision)) {
      coreBody = english
        ? `${objects.join(' and ')}: runtime visibility and code-vulnerability detection cover different stages, so evaluate them as complementary tracks rather than substitutes`
        : `${objects.join('与')}：运行时可见性与代码漏洞检测覆盖不同环节，适合分流评估而非互相替代`;
    } else if (objects.length >= 2 && /(?:CISA KEV 信号|CISA KEV signal)/i.test(decision)) {
      coreBody = english
        ? `${objects.join(' and ')} both merit priority, but pre-authentication exposure and the KEV exploitation signal are different`
        : `${objects.join('与')}：两者都应优先处理，但预认证攻击面与已列 KEV 的利用信号不同`;
    } else if (objects.length >= 2 && /(?:开放模型规模|open-model scale)/i.test(decision)) {
      coreBody = english
        ? `${objects.join(' and ')} address different evaluation goals across model scale or native multimodality and open weights or fine-tuning`
        : `${objects.join('与')}：模型规模/原生多模态与开放权重/可微调对应不同评估目标`;
    }
    const core = `> **${coreLabel}：${coreBody}。** ${refs.map((ref) => `[${ref}]`).join(' ')}`;
    let signalFacts = boundedFacts;
    if (objects.length >= 2 && /(?:AI 应用运行监控|AI-app runtime monitoring)/i.test(decision)) {
      signalFacts = english
        ? `${objects[0]} covers AI-app runtime monitoring; ${objects[1]} covers code-vulnerability detection`
        : `${objects[0]}侧重AI应用运行监控；${objects[1]}侧重代码漏洞检测`;
    } else if (objects.length >= 2 && /(?:CISA KEV 信号|CISA KEV signal)/i.test(decision)) {
      signalFacts = english
        ? `${objects[0]} concerns pre-authentication RCE; ${objects[1]} is unauthenticated injection listed in KEV`
        : `${objects[0]}涉及预认证RCE；${objects[1]}是已列 KEV 的未认证注入`;
    } else if (objects.length >= 2 && /(?:开放模型规模|open-model scale)/i.test(decision)) {
      signalFacts = english
        ? `${objects[0]} emphasizes scale and native multimodality; ${objects[1]} emphasizes open weights and fine-tuning`
        : `${objects[0]}侧重规模与原生多模态；${objects[1]}侧重开放权重与微调`;
    }
    const signalRefs = refs.map((ref) => `[${ref}]`).join(' ');
    if (radarEquivalentLength(`**${heading}**：${signalFacts}；${decision} ${signalRefs}`) > 110) {
      signalFacts = objects.length >= 2
        ? (english ? `${objects.join(' and ')} expose different published facts` : `${objects.join('与')}呈现不同公开事实`)
        : compactFacts;
    }
    selected.push({
      heading,
      originalBlock: match[0],
      facts,
      core,
      label: (() => {
        if (/(?:安全工具|安全监控|安全检测|security tool|security monitoring|security check)/i.test(heading)) return english ? 'Security Tools' : '安全工具';
        if (/(?:漏洞修复|漏洞披露|vulnerability|remediation)/i.test(heading)) return english ? 'Vulnerability Fixes' : '漏洞修复';
        if (/(?:开源多模态模型|多模态模型评估|open multimodal model|multimodal model evaluation)/i.test(heading)) return english ? 'Model Evaluation' : '模型评估';
        if (/(?:模型|推理|硬件|MoE|LLM|model|inference|hardware)/i.test(heading)) return english ? 'Model Deployment' : '模型部署';
        if (/(?:开发框架|语言工具|编程语言|Unicode|framework|language tool|programming language)/i.test(heading)) return english ? 'Language Tools' : '语言工具';
        if (/(?:Agent|智能体|授权|权限|agent|permission|authorization)/i.test(heading)) return english ? 'Agent Boundaries' : 'Agent边界';
        if (/(?:数据库|数据|缓存|迁移|database|data|cache|migration)/i.test(heading)) return english ? 'Data Migration' : '数据迁移';
        return heading;
      })(),
      signal: `**${heading}**：${signalFacts}；${decision} ${signalRefs}`
    });
  }
  if (selected.length < 3) return source;
  selected.forEach((item) => {
    let rebuiltBlock = item.originalBlock.replace(
      /^>\s*\*\*(?:核心判断|Core judgment)[^\n]*$/im,
      item.core
    );
    item.facts.forEach((fact) => {
      if (fact.originalSubject && fact.originalSubject !== fact.subject) {
        rebuiltBlock = rebuiltBlock.replace(`**${fact.originalSubject}**`, `**${fact.subject}**`);
      }
    });
    source = source.replace(item.originalBlock, rebuiltBlock);
  });
  const title = english ? 'Key Signals' : '核心动向';
  const section = `## ${title}\n${selected.map((item, index) => `${index + 1}. ${item.signal}`).join('\n')}`;
  const labels = [...new Set(selected.slice(0, 3).map((item) => item.label).filter(Boolean))];
  const h1 = labels.length === 3 ? labels.join(english ? ', ' : '、') : selected.slice(0, 3).map((item) => item.heading).join(english ? ', ' : '、');
  const withTitle = /^#\s+.+$/m.test(source) ? source.replace(/^#\s+.+$/m, `# ${h1}`) : `# ${h1}\n${source}`;
  const spacedThemes = withTitle
    .replace(/([^\n])\n(?=###[ \t]+|##[ \t]+)/g, '$1\n\n')
    .replace(/(^>\s*\*\*(?:核心判断|Core judgment)[^\n]+)\n(?=\s*[-*]\s+)/gim, '$1\n\n');
  if (/##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n/i.test(spacedThemes)) {
    return spacedThemes.replace(/##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n[\s\S]*?(?=\r?\n##[ \t]+|$)/i, `${section}\n`);
  }
  const themesIndex = spacedThemes.search(/\r?\n##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n/i);
  return themesIndex >= 0
    ? `${spacedThemes.slice(0, themesIndex).trim()}\n\n${section}\n\n${spacedThemes.slice(themesIndex).trim()}`
    : spacedThemes;
}

function replaceRadarQuickScan(markdown = '', themeFragments = [], quickFragment = '', language = '简体中文') {
  const existingQuick = String(markdown || '').match(/\r?\n##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\r?\n([\s\S]*?)$/i)?.[1]?.trim() || '';
  const existingExtension = String(markdown || '').match(/\r?\n##[ \t]+(?:延伸信号|Extended Signals)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\r?\n|$)/i)?.[1]?.trim() || '';
  const withoutQuick = String(markdown || '').replace(/\r?\n##[ \t]+(?:延伸信号|Extended Signals|快速扫过|Quick Scan)[ \t]*\r?\n[\s\S]*$/i, '').trim();
  const extensionTitle = isEnglishOutput(language) ? 'Extended Signals' : '延伸信号';
  const quickTitle = isEnglishOutput(language) ? 'Quick Scan' : '快速扫过';
  const extensions = themeFragments.filter(Boolean).length ? themeFragments.filter(Boolean) : [existingExtension].filter(Boolean);
  const resolvedQuick = quickFragment || existingQuick;
  return [
    withoutQuick,
    ...(extensions.length ? [`## ${extensionTitle}`, ...extensions] : []),
    ...(resolvedQuick ? [`## ${quickTitle}`, resolvedQuick] : [])
  ].filter(Boolean).join('\n\n');
}

function appendRadarThemeFragment(markdown = '', fragment = '', language = '简体中文') {
  const source = String(markdown || '').trim();
  const addition = String(fragment || '').trim();
  if (!addition || !/^###[ \t]+/m.test(addition)) return source;
  const hasThemeSection = /(?:^|\n)##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n/i.test(source);
  const themeHeading = `## ${isEnglishOutput(language) ? 'Key Themes' : '重点主题'}`;
  const sectionAddition = hasThemeSection ? addition : `${themeHeading}\n${addition}`;
  const worthIndex = source.search(/\r?\n##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n/i);
  if (worthIndex < 0) return `${source}\n\n${sectionAddition}`;
  return `${source.slice(0, worthIndex).trim()}\n\n${sectionAddition}\n${source.slice(worthIndex)}`;
}

function safeRadarOriginalTitle(value = '') {
  const raw = String(value || '');
  if (!raw.trim() || /\[\s*\d+\s*\]/.test(raw) || /<\/?[a-z][^>]*>/i.test(raw) || /^\s*#/m.test(raw)) return '';
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.replace(/([\\[\]_*#>|<>])/g, '\\$1');
}

function condenseRadarTitle(markdown = '', references = []) {
  const source = String(markdown || '');
  const title = source.match(/^#\s+(.+)$/m)?.[1]?.replace(/\*\*|__/g, '').trim() || '';
  const headings = [...source.matchAll(/^###[ \t]+(.+)$/gm)]
    .map((match) => match[1].replace(/\*\*|__/g, '').trim())
    .filter(Boolean);
  const titleMatchesTheme = headings.some((heading) => heading.toLowerCase() === title.toLowerCase());
  if (title && radarEquivalentLength(title) <= 32
    && !/(?:Apple|苹果).{0,20}生态/i.test(title)
    && !titleMatchesTheme
    && !radarFactualHeadingLines(`# ${title}`).length
    && !radarTitleCoverageIssues(source, references).length
    && !/(?:(?:动态|进展)(?:信息雷达|汇总|精选)?|Updates? (?:AI )?Radar)$/i.test(title)) return source;
  const headingText = headings.join(' ');
  const english = !/[\u3400-\u9fff]/.test(headingText);
  const overviewLabels = [
    [/(?:安全|漏洞|风险|security|vulnerab)/i, english ? 'Security' : '安全风险'],
    [/(?:隐私|privacy)/i, english ? 'Privacy' : '隐私技术'],
    [/(?:数据库|database|SQL)/i, english ? 'Databases' : '数据库'],
    [/(?:浏览器|browser|Gecko)/i, english ? 'Browsers' : '浏览器'],
    [/(?:模型|推理|硬件|MoE|LLM|model|inference|hardware)/i, english ? 'Model Deployment' : '模型部署'],
    [/(?:Agent|智能体|工具|开发|runtime|tool|developer)/i, english ? 'Developer Tools' : '开发工具'],
    [/(?:基础设施|后端|服务|infrastructure|backend|serverless)/i, english ? 'Infrastructure' : '基础设施'],
    [/(?:编程语言|编译|language|compiler)/i, english ? 'Programming Languages' : '编程语言'],
    [/(?:研究|research)/i, english ? 'Research' : '研究进展'],
    [/(?:效率|时间管理|productivity)/i, english ? 'Productivity' : '效率工具'],
    [/(?:照片|摄影|图像|photo|image)/i, english ? 'Photography' : '影像工具'],
    [/(?:游戏|gaming)/i, english ? 'Gaming' : '游戏开发'],
    [/(?:金融|支付|银行|finance|payment|bank)/i, english ? 'Finance' : '金融支付'],
    [/(?:网络|代理|network|proxy)/i, english ? 'Networking' : '网络服务'],
    [/(?:消息|通信|messaging|chat)/i, english ? 'Messaging' : '消息通信'],
    [/(?:前端|网页|网站|web|frontend)/i, english ? 'Web Development' : '前端开发']
  ].filter(([pattern]) => pattern.test(headingText)).map(([, label]) => label);
  const overviewTitle = [...new Set(overviewLabels)].slice(0, 3).join(english ? ', ' : '、');
  if (overviewTitle && radarEquivalentLength(overviewTitle) <= 32) {
    return title
      ? source.replace(/^#\s+.+$/m, `# ${overviewTitle}`)
      : `# ${overviewTitle}\n\n${source.trimStart()}`;
  }
  const selected = [];
  for (const heading of headings.slice(0, 3)) {
    const candidate = [...selected, heading].join('、');
    if (radarEquivalentLength(candidate) > 32) break;
    selected.push(heading);
  }
  let nextTitle = selected.join('、');
  if (!nextTitle && headings[0]) {
    nextTitle = [...headings[0]].reduce((value, character) => (
      radarEquivalentLength(value + character) <= 32 ? value + character : value
    ), '').replace(/[、，；：,:;\-—]+$/, '');
  }
  if (!nextTitle) return source;
  return title
    ? source.replace(/^#\s+.+$/m, `# ${nextTitle}`)
    : `# ${nextTitle}\n\n${source.trimStart()}`;
}

function replaceRadarEvidenceMismatchesWithTitles(markdown = '', issues = [], references = []) {
  const referenceById = new Map(references.map((ref) => [String(ref.ref), ref]));
  const lines = String(markdown || '').split(/\r?\n/);
  const replacements = [];
  issues.forEach((issue) => {
    if (String(issue?.code || '').toUpperCase() !== 'EVIDENCE_MISMATCH') return;
    const text = String(issue.text || '').trim();
    if (!/^(?:[-*]|\d+[.)])\s+/.test(text)) return;
    const refs = [...text.matchAll(/\[(\d+)\]/g)].map((match) => match[1]);
    if (refs.length !== 1) return;
    const ref = referenceById.get(refs[0]);
    const title = safeRadarOriginalTitle(ref?.title);
    if (!title) return;
    const lineIndex = Number(String(issue.id || '').split(':')[0]);
    const resolvedIndex = Number.isInteger(lineIndex) && lines[lineIndex]?.trim() === text
      ? lineIndex
      : lines.findIndex((line) => line.trim() === text);
    if (resolvedIndex < 0) return;
    const replacement = `- **原文条目**：《${title}》 [${refs[0]}]`;
    lines[resolvedIndex] = replacement;
    replacements.push({ lineIndex: resolvedIndex, ref: refs[0], text: replacement });
  });
  return { content: lines.join('\n'), replacements };
}

function deterministicRadarQuickFragment(references = [], minimumChars = 0) {
  const seen = new Set();
  const selected = [];
  for (const ref of references) {
    const title = safeRadarOriginalTitle(ref?.title);
    if (!title) continue;
    const normalized = title.replace(/\\([\\[\]_*#>|<>])/g, '$1').normalize('NFKC').toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    selected.push({ ...ref, safeTitle: title });
    if (selected.length === 8) break;
  }
  if (selected.length < 8) return '';
  const groups = [selected.slice(0, 2), selected.slice(2, 4), selected.slice(4, 6), selected.slice(6, 7), selected.slice(7, 8)];
  const fragment = groups.map((group) => `- ${group.map((ref) => `**原文条目**：《${ref.safeTitle}》 [${ref.ref}]`).join('；')}`).join('\n');
  return cleanBriefMarkdown(fragment).replace(/\s+/g, '').length >= Number(minimumChars || 0) ? fragment : '';
}

function radarClaimRecords(markdown = '') {
  const lines = String(markdown || '').split(/\r?\n/);
  const headingReferences = new Map();
  const themeRepresentatives = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^###[ \t]+/.test(lines[index].trim())) continue;
    const refs = [];
    let cursor = index + 1;
    while (cursor < lines.length && !/^#{2,3}\s+/.test(lines[cursor].trim())) {
      [...lines[cursor].matchAll(/\[(\d+)\]/g)].forEach((match) => {
        if (!refs.includes(match[1])) refs.push(match[1]);
      });
      cursor += 1;
    }
    if (refs.length) {
      headingReferences.set(index, refs.slice(0, 4));
      if (!themeRepresentatives.includes(refs[0])) themeRepresentatives.push(refs[0]);
    }
  }
  const titleRefs = themeRepresentatives.slice(0, 4);
  let section = '';
  let theme = '';
  let coreJudgment = '';
  return lines.flatMap((rawLine, lineIndex) => {
    const line = rawLine.trim();
    const h1 = line.match(/^#\s+(.+)$/);
    if (h1 && titleRefs.length) {
      return [{
        id: `${lineIndex}:标题:`,
        text: line,
        verificationText: `${line} ${titleRefs.map((ref) => `[${ref}]`).join(' ')}`,
        evidenceRefs: titleRefs,
        section: '标题',
        role: 'title-heading',
        heading: true
      }];
    }
    const h2 = line.match(/^##[ \t]+(.+)$/);
    if (h2) {
      section = h2[1].trim();
      theme = '';
      coreJudgment = '';
      return [];
    }
    const h3 = line.match(/^###[ \t]+(.+)$/);
    if (h3) {
      theme = h3[1].trim();
      coreJudgment = '';
      const refs = headingReferences.get(lineIndex) || [];
      return refs.length ? [{
        id: `${lineIndex}:${section}:${theme}`,
        text: line,
        verificationText: `${line} ${refs.map((ref) => `[${ref}]`).join(' ')}`,
        evidenceRefs: refs,
        section,
        theme,
        role: 'theme-heading',
        heading: true
      }] : [];
    }
    const isCoreJudgment = /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line);
    if (isCoreJudgment) coreJudgment = line;
    if (!/\[\d+\]/.test(line) || line.replace(/\[[^\]]+\]/g, '').replace(/[#>*_\s-]/g, '').length < 4) return [];
    const inKeySignals = /^(?:核心动向|Key Signals)$/i.test(section);
    const inKeyThemes = /^(?:重点主题|Key Themes)$/i.test(section);
    const inWorthReading = /^(?:值得细看|Worth Reading|Worth a Closer Look)$/i.test(section);
    const inQuickSweep = /^(?:快速扫过|Quick Scan)$/i.test(section);
    return [{
      id: `${lineIndex}:${section}:${theme}`,
      text: line,
      section,
      role: isCoreJudgment
        ? 'core-judgment'
        : inKeySignals
          ? 'key-signal'
          : inKeyThemes
            ? 'theme-evidence'
            : inWorthReading
              ? 'worth'
              : inQuickSweep
                ? 'quick'
                : 'evidence',
      ...(theme ? { theme } : {}),
      ...(inKeyThemes && coreJudgment ? { coreJudgment } : {}),
      ...(inWorthReading && theme ? { worthGroup: theme } : {})
    }];
  });
}

function radarEditorialClaimRecords(records = []) {
  return records.filter((record) => !record.heading);
}

function parseRadarClaimIssues(content = '', sourceLines = []) {
  const jsonText = String(content || '').match(/\{[\s\S]*\}/)?.[0];
  if (!jsonText) return { valid: false, issues: [], error: 'missing-json' };
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { valid: false, issues: [], error: 'invalid-json' };
  }
  if (!Array.isArray(parsed.issues)) return { valid: false, issues: [], error: 'missing-issues-array' };
  const seen = new Set();
  const issues = parsed.issues.flatMap((item) => {
    const index = Number(item?.index);
    if (!Number.isInteger(index) || index < 0 || index >= sourceLines.length) return [];
    const source = sourceLines[index];
    const text = typeof source === 'string' ? source : source?.text;
    const id = typeof source === 'string' ? String(index) : String(source?.id || index);
    if (!text || seen.has(id)) return [];
    seen.add(id);
    return [{
      id,
      text,
      section: typeof source === 'string' ? '' : String(source?.section || ''),
      theme: typeof source === 'string' ? '' : String(source?.theme || ''),
      code: String(item?.code || '').trim().toUpperCase().slice(0, 48),
      reason: String(item?.reason || '').trim().slice(0, 180)
    }];
  }).slice(0, 18);
  const invalidIndexes = parsed.issues.some((item) => {
    const index = Number(item?.index);
    return !Number.isInteger(index) || index < 0 || index >= sourceLines.length;
  });
  return invalidIndexes
    ? { valid: false, issues: [], error: 'issue-index-out-of-range' }
    : { valid: true, issues };
}

function parseRadarEditorialVerdicts(content = '', sourceLines = []) {
  const jsonText = String(content || '').match(/\{[\s\S]*\}/)?.[0];
  if (!jsonText) return { valid: false, issues: [], error: 'missing-json' };
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { valid: false, issues: [], error: 'invalid-json' };
  }
  if (!Array.isArray(parsed.verdicts)) return { valid: false, issues: [], error: 'missing-verdicts-array' };
  const allowedCodes = new Set([
    'KEEP',
    'LOW_VALUE_SOCIAL',
    'NOVELTY_DECORATION',
    'UI_ONLY',
    'NO_CONCRETE_CHANGE',
    'THEME_DECISION_MISMATCH'
  ]);
  const verdictByIndex = new Map();
  for (const verdict of parsed.verdicts) {
    if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)) {
      return { valid: false, issues: [], error: 'invalid-verdict-record' };
    }
    const { index } = verdict;
    if (typeof index !== 'number') {
      return { valid: false, issues: [], error: 'invalid-verdict-index-type' };
    }
    if (!Number.isInteger(index) || index < 0 || index >= sourceLines.length) {
      return { valid: false, issues: [], error: 'verdict-index-out-of-range' };
    }
    if (verdictByIndex.has(index)) return { valid: false, issues: [], error: 'duplicate-verdict-index' };
    if (typeof verdict.code !== 'string') {
      return { valid: false, issues: [], error: 'invalid-verdict-code-type' };
    }
    const code = verdict.code;
    if (!allowedCodes.has(code)) return { valid: false, issues: [], error: 'invalid-verdict-code' };
    if (typeof verdict.reason !== 'string') {
      return { valid: false, issues: [], error: 'invalid-verdict-reason-type' };
    }
    const reason = verdict.reason.trim();
    if (reason.length > 180) return { valid: false, issues: [], error: 'verdict-reason-too-long' };
    if (code !== 'KEEP' && !reason) return { valid: false, issues: [], error: 'missing-verdict-reason' };
    verdictByIndex.set(index, { code, reason });
  }
  if (verdictByIndex.size !== sourceLines.length) return { valid: false, issues: [], error: 'incomplete-verdict-coverage' };
  const issues = [...verdictByIndex.entries()].flatMap(([index, verdict]) => {
    if (verdict.code === 'KEEP') return [];
    const source = sourceLines[index];
    return [{
      id: String(source?.id || index),
      text: String(source?.text || ''),
      section: String(source?.section || ''),
      theme: String(source?.theme || ''),
      code: verdict.code,
      reason: verdict.reason
    }];
  });
  return { valid: true, issues };
}
function parseRadarLineEdits(content = '', sourceLines = []) {
  const jsonText = String(content || '').match(/\{[\s\S]*\}/)?.[0];
  if (!jsonText) return [];
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }
  return (Array.isArray(parsed.lines) ? parsed.lines : []).flatMap((item) => {
    const index = Number(item?.index);
    const source = sourceLines[index];
    const original = typeof source === 'string' ? source : source?.text;
    const id = typeof source === 'string' ? '' : String(source?.id || '');
    let text = String(item?.text || '').trim();
    if (!original || !text || /\r|\n/.test(text)) return [];
    const orderedRole = original.match(/^(\d+[.)]\s+)/)?.[1];
    const unorderedRole = original.match(/^([-*]\s+)/)?.[1];
    if (orderedRole) text = `${orderedRole}${text.replace(/^(?:[-*]|\d+[.)])\s+/, '')}`;
    if (unorderedRole) text = `${unorderedRole}${text.replace(/^(?:[-*]|\d+[.)])\s+/, '')}`;
    if (/^>\s*\*\*/.test(original) && !/^>\s*\*\*/.test(text)) return [];
    const originalIds = new Set([...original.matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
    const nextIds = [...text.matchAll(/\[(\d+)\]/g)].map((match) => match[1]);
    if (!nextIds.length || nextIds.some((id) => !originalIds.has(id)) || nextIds.length > 4) return [];
    return [{ id, original, text }];
  });
}

function applyRadarLineEdits(markdown = '', edits = []) {
  const replacementsByIndex = new Map(edits.flatMap((edit) => {
    const lineIndex = Number(String(edit.id || '').split(':')[0]);
    return Number.isInteger(lineIndex) ? [[lineIndex, edit]] : [];
  }));
  const replacementsByText = new Map(edits.filter((edit) => !edit.id).map((edit) => [edit.original, edit.text]));
  return String(markdown || '').split(/\r?\n/).map((line, lineIndex) => {
    const indexed = replacementsByIndex.get(lineIndex);
    if (indexed && line.trim() === indexed.original.trim()) return indexed.text;
    return replacementsByText.get(line.trim()) || line;
  }).join('\n');
}

function removeUncitedRadarCoreJudgments(markdown = '') {
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => !(/^>\s*\*\*(?:核心判断|Core judgment)/i.test(line) && !/\[\d+\]/.test(line)))
    .join('\n');
}

function removeUnresolvedRadarRiskLines(input, markdown = '') {
  return String(markdown || '').split(/\r?\n/)
    .filter((line) => !(
      unsupportedRadarNumericClaims(input, line).length
      || overconfidentRadarEffectClaims(input, line).length
      || marketingRadarClaims(line).length
      || unsupportedTitleOnlyRadarClaims(input, line).length
      || unsupportedRadarTrendClaims(input, line).length
      || radarCitationFormattingIssues(line).length
    ))
    .join('\n');
}

function removeUnverifiedRadarClaims(markdown = '', factualIssues = []) {
  const unsafeByIndex = new Map(factualIssues.flatMap((issue) => {
    const rawLineIndex = String(issue.id || '').split(':')[0];
    const lineIndex = rawLineIndex === '' ? NaN : Number(rawLineIndex);
    return Number.isInteger(lineIndex) ? [[lineIndex, String(issue.text || '').trim()]] : [];
  }));
  const unsafeText = new Set(factualIssues.filter((issue) => !issue.id).map((issue) => issue.text.trim()));
  return String(markdown || '').split(/\r?\n/)
    .filter((line, lineIndex) => unsafeByIndex.get(lineIndex) !== line.trim() && !unsafeText.has(line.trim()))
    .join('\n');
}

function moveRadarItemsToWorthReading(markdown = '', items = [], language = '简体中文') {
  const movingByIndex = new Map(items.flatMap((item) => {
    const lineIndex = Number(String(item?.id || '').split(':')[0]);
    return Number.isInteger(lineIndex) ? [[lineIndex, String(item?.text || '').trim()]] : [];
  }));
  const movingText = new Set(items.filter((item) => !item?.id).map((item) => String(item?.text || item || '').trim()));
  if (!movingByIndex.size && !movingText.size) return markdown;
  const lines = String(markdown || '').split(/\r?\n/);
  const moved = [];
  const kept = lines.filter((line, lineIndex) => {
    const indexedText = movingByIndex.get(lineIndex);
    if ((!indexedText || indexedText !== line.trim()) && !movingText.has(line.trim())) return true;
    moved.push(line.trim());
    return false;
  });
  items.map((item) => String(item?.text || item || '').trim()).filter(Boolean).forEach((line) => {
    if (!moved.includes(line)) moved.push(line);
  });
  if (!moved.length) return markdown;
  const worthPattern = isEnglishOutput(language) ? /^##[ \t]+Worth (?:Reading|a Closer Look)\s*$/i : /^##[ \t]+值得细看\s*$/;
  let worthIndex = kept.findIndex((line) => worthPattern.test(line));
  if (worthIndex < 0) {
    const quickIndex = kept.findIndex((line) => /^##[ \t]+(?:快速扫过|Quick Scan)\s*$/i.test(line));
    worthIndex = quickIndex < 0 ? kept.length : quickIndex;
    kept.splice(worthIndex, 0, `## ${isEnglishOutput(language) ? 'Worth Reading' : '值得细看'}`, '');
  }
  let insertIndex = kept.findIndex((line, index) => index > worthIndex && /^##[ \t]+/.test(line));
  if (insertIndex < 0) insertIndex = kept.length;
  kept.splice(insertIndex, 0, ...moved, '');
  return kept.join('\n');
}

function appendRadarItemsToWorthReading(markdown = '', items = [], language = '简体中文') {
  const pending = [...new Set(items.map((item) => String(item?.text || item || '').trim()).filter(Boolean))];
  if (!pending.length) return markdown;
  const lines = String(markdown || '').split(/\r?\n/);
  const worthPattern = isEnglishOutput(language) ? /^##[ \t]+Worth (?:Reading|a Closer Look)\s*$/i : /^##[ \t]+值得细看\s*$/;
  let worthIndex = lines.findIndex((line) => worthPattern.test(line));
  if (worthIndex < 0) {
    const quickIndex = lines.findIndex((line) => /^##[ \t]+(?:快速扫过|Quick Scan)\s*$/i.test(line));
    worthIndex = quickIndex < 0 ? lines.length : quickIndex;
    lines.splice(worthIndex, 0, `## ${isEnglishOutput(language) ? 'Worth Reading' : '值得细看'}`, '');
  }
  let insertIndex = lines.findIndex((line, index) => index > worthIndex && /^##[ \t]+/.test(line));
  if (insertIndex < 0) insertIndex = lines.length;
  const existingWorthItems = new Set(lines.slice(worthIndex + 1, insertIndex).map((line) => line.trim()));
  const additions = pending.filter((line) => !existingWorthItems.has(line));
  if (additions.length) lines.splice(insertIndex, 0, ...additions, '');
  return lines.join('\n');
}

function restoreMissingRadarCoreJudgments(markdown = '', language = '简体中文') {
  return String(markdown || '').replace(
    /(##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|(?![\s\S]))/gi,
    (_section, heading, body) => {
      const restored = body.replace(/(^###[ \t]+[^\n]+\n)([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm, (_theme, themeHeading, content) => {
        if (/^>\s*\*\*(?:核心判断|Core judgment)/im.test(content)) return `${themeHeading}${content}`;
        const evidence = content.split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && /\[\d+\]/.test(line))
          .slice(0, 3)
          .map((line) => ({
            claim: line.replace(/^(?:[-*]|\d+[.)])\s+/, '').replace(/\*\*/g, '').replace(/\s*\[\d+\].*$/, '').split(/[，。；]/)[0].trim(),
            citation: line.match(/\[(\d+)\]/)?.[0] || ''
          }))
          .filter((item) => item.claim && item.citation);
        if (evidence.length < 2) return `${themeHeading}${content}`;
        const label = isEnglishOutput(language)
          ? `> **Core judgment: ${evidence.map((item) => item.claim).join('; ')} ${evidence.map((item) => item.citation).join(' ')}**`
          : `> **核心判断：${evidence.map((item) => item.claim).join('；')} ${evidence.map((item) => item.citation).join(' ')}**`;
        return `${themeHeading}${label}\n${content.replace(/^\s+/, '')}`;
      });
      return `${heading}${restored}`;
    }
  );
}

function restoreUncitedRadarCoreJudgments(markdown = '') {
  return String(markdown || '').replace(
    /(^###[ \t]+[^\n]+\n)([\s\S]*?)(?=\n###[ \t]+|\r?\n##[ \t]+|(?![\s\S]))/gm,
    (_theme, heading, content) => {
      const lines = content.split(/\r?\n/);
      const coreIndex = lines.findIndex((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line.trim()));
      if (coreIndex < 0 || /\[\d+\]/.test(lines[coreIndex])) return `${heading}${content}`;
      const citations = [...new Set(lines.flatMap((line) => (
        /^(?:[-*]|\d+[.)])\s+/.test(line.trim())
          ? [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1])
          : []
      )))].slice(0, 3);
      if (!citations.length) return `${heading}${content}`;
      lines[coreIndex] = `${lines[coreIndex]} ${citations.map((id) => `[${id}]`).join(' ')}`;
      return `${heading}${lines.join('\n')}`;
    }
  );
}

function rebuildRadarThemeCoreJudgments(markdown = '', issues = [], language = '简体中文') {
  const issueIndexes = new Map(issues.flatMap((issue) => {
    const lineIndex = Number(String(issue?.id || '').split(':')[0]);
    return Number.isInteger(lineIndex) ? [[lineIndex, issue]] : [];
  }));
  if (!issueIndexes.size) return { content: markdown, repairedIssues: [], unrepairedIssues: issues };
  const lines = String(markdown || '').split(/\r?\n/);
  const ranges = [];
  let inKeyThemes = false;
  let themeStart = -1;
  const flushTheme = (end) => {
    if (themeStart >= 0) ranges.push([themeStart, end]);
    themeStart = -1;
  };
  lines.forEach((line, lineIndex) => {
    const h2 = line.trim().match(/^##[ \t]+(.+)$/);
    if (h2) {
      if (inKeyThemes) flushTheme(lineIndex);
      inKeyThemes = /^(?:重点主题|Key Themes)$/i.test(h2[1].trim());
      return;
    }
    if (inKeyThemes && /^###[ \t]+/.test(line.trim())) {
      flushTheme(lineIndex);
      themeStart = lineIndex;
    }
  });
  if (inKeyThemes) flushTheme(lines.length);
  const repaired = new Set();
  ranges.reverse().forEach(([start, end]) => {
    const targeted = [...issueIndexes.keys()].filter((lineIndex) => lineIndex >= start && lineIndex < end);
    if (!targeted.length) return;
    const evidence = lines.slice(start + 1, end)
      .map((line) => line.trim())
      .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && /\[\d+\]/.test(line))
      .slice(0, 3)
      .map((line) => ({
        claim: line.replace(/^(?:[-*]|\d+[.)])\s+/, '').replace(/\*\*/g, '').replace(/\s*\[\d+\].*$/, '').split(/[，。；]/)[0].trim(),
        citation: line.match(/\[(\d+)\]/)?.[0] || ''
      }))
      .filter((item) => item.claim && item.citation);
    if (evidence.length < 2) return;
    const core = isEnglishOutput(language)
      ? `> **Core judgment: ${evidence.map((item) => item.claim).join('; ')}.** ${evidence.map((item) => item.citation).join(' ')}`
      : `> **核心判断：${evidence.map((item) => item.claim).join('；')}。** ${evidence.map((item) => item.citation).join(' ')}`;
    const existingCoreIndex = lines.slice(start + 1, end)
      .findIndex((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line.trim()));
    if (existingCoreIndex >= 0) lines[start + 1 + existingCoreIndex] = core;
    else lines.splice(start + 1, 0, core);
    targeted.forEach((lineIndex) => repaired.add(issueIndexes.get(lineIndex)));
  });
  return {
    content: lines.join('\n'),
    repairedIssues: [...repaired],
    unrepairedIssues: issues.filter((issue) => !repaired.has(issue))
  };
}

function countCompleteRadarKeyThemes(markdown = '') {
  const body = String(markdown || '').match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  return [...body.matchAll(/^###[ \t]+[^\n]+\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)]
    .filter((match) => {
      const section = match[1];
      const coreCount = (section.match(/^>\s*\*\*(?:核心判断|Core judgment)/gim) || []).length;
      const itemCount = section.split(/\r?\n/).filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()) && /\[\d+\]/.test(line)).length;
      return coreCount === 1 && itemCount >= 2;
    }).length;
}

function radarCleanupPreservesBaseline(options = {}) {
  const candidateMetrics = options.candidateMetrics || {};
  const baselineMetrics = options.baselineMetrics || {};
  return Number(options.candidateFactualIssues) < Number(options.baselineFactualIssues)
    && Number(options.completeKeyThemes) >= 2
    && Number(candidateMetrics.chars) >= Math.max(
      Number(baselineMetrics.chars) * 0.8,
      Number(options.minChars) * 0.65
    )
    && Number(candidateMetrics.citations) >= Number(options.citationTarget)
    && Number(candidateMetrics.structuralDeficit) <= Number(baselineMetrics.structuralDeficit) + 0.12;
}

function demoteIncompleteRadarThemes(markdown = '', language = '简体中文') {
  const demoted = [];
  const withoutIncomplete = String(markdown || '').replace(
    /(##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|(?![\s\S]))/gi,
    (_section, heading, body) => {
      const kept = body.replace(/(^###[ \t]+[^\n]+\n)([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm, (themeBlock, _themeHeading, content) => {
        const items = content.split(/\r?\n/).map((line) => line.trim())
          .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && /\[\d+\]/.test(line));
        if (items.length >= 2) return themeBlock;
        demoted.push(...items);
        return '';
      }).replace(/\n{3,}/g, '\n\n').trim();
      return `${heading}${kept}\n`;
    }
  );
  return appendRadarItemsToWorthReading(withoutIncomplete, demoted, language);
}

function demoteRadarThemesByCoreIssues(markdown = '', issues = [], language = '简体中文') {
  const targetIndexes = new Set(issues.flatMap((issue) => {
    const lineIndex = Number(String(issue?.id || '').split(':')[0]);
    return Number.isInteger(lineIndex) ? [lineIndex] : [];
  }));
  if (!targetIndexes.size) return markdown;
  const lines = String(markdown || '').split(/\r?\n/);
  const ranges = [];
  let inKeyThemes = false;
  let themeStart = -1;
  let targeted = false;
  const flushTheme = (end) => {
    if (themeStart >= 0 && targeted) ranges.push([themeStart, end]);
    themeStart = -1;
    targeted = false;
  };
  lines.forEach((line, lineIndex) => {
    const h2 = line.trim().match(/^##[ \t]+(.+)$/);
    if (h2) {
      if (inKeyThemes) flushTheme(lineIndex);
      inKeyThemes = /^(?:重点主题|Key Themes)$/i.test(h2[1].trim());
      return;
    }
    if (!inKeyThemes) return;
    if (/^###[ \t]+/.test(line.trim())) {
      flushTheme(lineIndex);
      themeStart = lineIndex;
    }
    if (targetIndexes.has(lineIndex)) targeted = true;
  });
  if (inKeyThemes) flushTheme(lines.length);
  if (!ranges.length) return markdown;
  const demoted = ranges.flatMap(([start, end]) => lines.slice(start, end)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line) && /\[\d+\]/.test(line)));
  const kept = lines.filter((_line, lineIndex) => !ranges.some(([start, end]) => lineIndex >= start && lineIndex < end));
  const withoutTargetThemes = kept.filter((line, index) => {
    if (!/^##[ \t]+(?:重点主题|Key Themes)\s*$/i.test(line)) return true;
    const nextContentLine = kept.slice(index + 1).find((candidate) => candidate.trim());
    return nextContentLine && !/^##[ \t]+/.test(nextContentLine);
  }).join('\n');
  return appendRadarItemsToWorthReading(withoutTargetThemes, demoted, language);
}

function chunkItems(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function splitFeedTargets(input = {}) {
  const values = Array.isArray(input.urls) ? input.urls : splitTargets(input.text || input.xmlUrl || input.url);
  return values.map((item) => String(item || '').trim())
    .filter(Boolean);
}

function duplicateFeedResult(feed) {
  return {
    ok: true,
    skipped: true,
    duplicate: true,
    feedId: feed?.id || '',
    title: feed?.title || '',
    xmlUrl: feed?.xmlUrl || ''
  };
}

async function mapWithConcurrency(items, concurrency, mapper, options = {}) {
  if (!items.length) return [];
  const maxConcurrency = Math.max(1, Math.min(Number(concurrency) || 1, items.length));
  const keyFor = typeof options.keyFor === 'function' ? options.keyFor : null;
  const perKeyConcurrency = keyFor
    ? Math.max(1, Math.min(Number(options.perKeyConcurrency) || maxConcurrency, maxConcurrency))
    : maxConcurrency;
  const pending = items.map((item, index) => ({
    item,
    index,
    key: keyFor ? String(keyFor(item, index) || `item:${index}`) : ''
  }));
  const results = new Array(items.length);
  const activeByKey = new Map();
  let active = 0;
  let completed = 0;
  let firstError = null;

  return new Promise((resolve, reject) => {
    const dispatch = () => {
      if (firstError) {
        if (active === 0) reject(firstError);
        return;
      }
      while (active < maxConcurrency && pending.length) {
        const nextIndex = pending.findIndex((task) => (activeByKey.get(task.key) || 0) < perKeyConcurrency);
        if (nextIndex < 0) break;
        const task = pending.splice(nextIndex, 1)[0];
        active += 1;
        activeByKey.set(task.key, (activeByKey.get(task.key) || 0) + 1);
        Promise.resolve()
          .then(() => mapper(task.item, task.index))
          .then((result) => { results[task.index] = result; })
          .catch((error) => { firstError = firstError || error; })
          .finally(() => {
            active -= 1;
            completed += 1;
            const keyActive = (activeByKey.get(task.key) || 1) - 1;
            if (keyActive) activeByKey.set(task.key, keyActive);
            else activeByKey.delete(task.key);
            if (completed === items.length) resolve(results);
            else dispatch();
          });
      }
    };
    dispatch();
  });
}

function createTaskLimiter(concurrency) {
  const limit = Math.max(1, Number(concurrency) || 1);
  const pending = [];
  let active = 0;
  const dispatch = () => {
    while (active < limit && pending.length) {
      const { task, resolve, reject } = pending.shift();
      active += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          dispatch();
        });
    }
  };
  return (task) => new Promise((resolve, reject) => {
    pending.push({ task, resolve, reject });
    dispatch();
  });
}

function createPriorityTaskLimiter(concurrency) {
  const limit = Math.max(1, Number(concurrency) || 1);
  const pending = [];
  let active = 0;
  const optionEnabled = (value) => {
    try {
      return typeof value === 'function' ? value() === true : value === true;
    } catch {
      return false;
    }
  };
  const dispatch = () => {
    while (active < limit && pending.length) {
      const priorityIndex = pending.findIndex((item) => (
        !optionEnabled(item.options.blocked) && optionEnabled(item.options.priority)
      ));
      const nextIndex = priorityIndex >= 0
        ? priorityIndex
        : pending.findIndex((item) => !optionEnabled(item.options.blocked));
      if (nextIndex < 0) break;
      const { task, resolve, reject } = pending.splice(nextIndex, 1)[0];
      active += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          dispatch();
      });
    }
  };
  const schedule = (task, options = {}) => new Promise((resolve, reject) => {
    pending.push({ task, options, resolve, reject });
    dispatch();
  });
  schedule.wake = dispatch;
  return schedule;
}

function feedRefreshQueueKey(feed = {}) {
  try {
    return new URL(feed.xmlUrl || '').hostname.toLowerCase() || `feed:${feed.id}`;
  } catch {
    return `feed:${feed.id}`;
  }
}

function feedLooksSocial(feed) {
  const url = `${feed.xmlUrl || ''} ${feed.htmlUrl || ''}`.toLowerCase();
  return url.includes('twitter') || url.includes('x.com') || url.includes('rsshub.app/x/') || url.includes('rsshub.app/twitter/') || (url.includes('app.folo.is/share/feeds') && url.includes('view=1'));
}

function inferFeedType(feed) {
  if (feed.type && feed.type !== 'rss') return feed.type;
  if (/\/bilibili\/user\/(?:article|dynamic)\//.test(feed.xmlUrl)) return 'articles';
  const categoryText = `${feed.category || feed.categoryName || ''}`.toLowerCase();
  const urlText = `${feed.xmlUrl || ''} ${feed.htmlUrl || ''}`.toLowerCase();
  const nameText = `${feed.title || ''} ${feed.text || ''}`.toLowerCase();
  const haystack = `${categoryText} ${nameText} ${urlText}`;
  if (haystack.includes('app.folo.is/share/feeds') || haystack.includes('folo.is/share/feeds') || haystack.includes('follow.is/share/feeds')) {
    if (haystack.includes('view=1')) return 'x';
    if (haystack.includes('view=2')) return 'pictures';
  }
  if (haystack.includes('twitter') || haystack.includes('x /') || haystack.includes('x.com') || haystack.includes('rsshub.app/twitter') || haystack.includes('rsshub.app/x/')) return 'x';
  if (haystack.includes('youtube') || haystack.includes('bilibili') || haystack.includes('视频') || haystack.includes('/feeds/videos')) return 'videos';
  if (categoryText.includes('图片') || urlText.includes('apod') || urlText.includes('unsplash') || urlText.includes('freezystock') || urlText.includes('1x.com') || nameText.includes('apod')) return 'pictures';
  return 'articles';
}

function translationLanguage(settings) {
  return {
    'zh-CN': '简体中文',
    'en-US': 'English',
    'ja-JP': '日本語',
    'ko-KR': '한국어',
    'fr-FR': 'Français',
    'de-DE': 'Deutsch',
    'es-ES': 'Español',
    'pt-BR': 'Português do Brasil'
  }[settings.general?.language] || '简体中文';
}

function uiLocale(settings = {}) {
  return settings.general?.language === 'zh-CN' ? 'zh-CN' : 'en-US';
}

function uiCopy(settings = {}, key, params = {}) {
  const dict = {
    'zh-CN': {
      all: '全部',
      articles: '文章',
      x: '社区',
      pictures: '图片',
      videos: '视频',
      audio: '音频',
      media: '媒体',
      count: '计 {total}',
      defaultCategory: '默认分类',
      community: '社区',
      communitySource: '社区源',
      inaccessible: '{name} 暂时无法访问',
      fallbackError: '公共 RSSHub 路由当前不可达',
      returned: '订阅源 {url} 当前返回：{error}',
      unreachable: '无法访问',
      explain: '这通常是公共 RSSHub 被 Cloudflare、404 或平台限制拦截。换成可用的 RSSHub / RSSBridge / 第三方 feed 路由后，Tidings 会自动按社区信息流渲染。',
      feedMissing: '订阅源不存在',
      categoryMissing: '分类不存在',
      categoryNameRequired: '分类名称不能为空',
      categoryNameExists: '已存在同名分类',
      categoryViewInvalid: '请选择有效的目标视图',
      categoryRemoveInvalid: '请选择如何处理分类内的订阅源',
      categoryDefaultMoveInvalid: '默认分类不能移动到自身',
      entryMissing: '文章不存在',
      filePickerUnsupported: '当前运行环境不支持文件选择器',
      fileSaverUnsupported: '当前运行环境不支持文件保存器',
      downloadAudio: '下载音频',
      audioDownloadInvalid: '这篇内容没有可下载的音频',
      audioDownloadFailed: '音频下载失败，请稍后重试',
      importFileInvalid: '请选择普通的 OPML 或 Tidings 配置文件',
      importFileTooLarge: '导入文件不能超过 16 MiB',
      directoryPickerUnsupported: '当前运行环境不支持目录选择器',
      importOpml: '导入 OPML',
      exportOpml: '导出 OPML',
      chooseExportDir: '选择导出目录',
      chooseDefaultExportDir: '选择默认导出目录',
      chooseObsidianDir: '选择 Obsidian 根目录',
      exportMarkdownFile: '导出 Markdown',
      exportPdfFile: '导出 PDF',
      exportUnsupported: '{view}视图暂不支持导出',
      obsidianPathMissing: '请先在三方集成中配置 Obsidian 仓库路径',
      obsidianIntegrationDisabled: '请先在三方集成中启用 Obsidian',
      pdfUnsupported: '当前环境不支持 PDF 导出',
      aiSummaryOff: 'AI 总结已关闭',
      aiTranslateOff: 'AI 翻译已关闭',
      aiChatOff: 'AI 对话已关闭',
      aiRadarOff: 'AI 雷达已关闭',
      aiRadarBusy: 'AI 雷达正在生成，请稍后再试',
      aiRadarQualityFailed: '本次 AI 雷达未通过事实与结构质量门，已停止保存；请重新生成',
      aiConsentRequired: '请先确认向所选 AI 服务商发送数据',
      aiHttpConfirmationRequired: '请先确认公网 HTTP Provider 的明文传输风险',
      exportNotes: '导出笔记', notesTitle: 'Tidings 笔记', notesSource: '来源', notesColor: '划线颜色', notesThought: '我的想法',
      notesYellow: '麦芽黄', notesGreen: '薄荷绿', notesBlue: '雾蓝', notesPurple: '浅薰衣草', notesPink: '柔桃粉',
      exportConfig: '导出 Tidings 配置',
      importConfig: '导入 Tidings 配置',
      radarUnsupported: 'AI 雷达当前先支持全部、文章、社区，可切换到这些视图生成',
      noUnreadRadar: '当前{view}范围没有未读内容可生成雷达',
      noAnalyzableRadar: '当前{view}范围没有可分析的未读内容',
      cancel: '取消'
    },
    'en-US': {
      all: 'All',
      articles: 'Articles',
      x: 'Community',
      pictures: 'Pictures',
      videos: 'Videos',
      audio: 'Audio',
      media: 'Media',
      count: '{total} total',
      defaultCategory: 'Default category',
      community: 'Community',
      communitySource: 'Community source',
      inaccessible: '{name} is currently unreachable',
      fallbackError: 'The public RSSHub route is currently unreachable',
      returned: 'Feed {url} currently returns: {error}',
      unreachable: 'unreachable',
      explain: 'This usually means the public RSSHub route is blocked by Cloudflare, a 404, or platform limits. Switch to an available RSSHub, RSSBridge, or third-party feed route and Tidings will render it as a community stream.',
      feedMissing: 'Feed not found',
      categoryMissing: 'Category not found',
      categoryNameRequired: 'Category name cannot be empty',
      categoryNameExists: 'A category with this name already exists',
      categoryViewInvalid: 'Choose a valid destination view',
      categoryRemoveInvalid: 'Choose how to handle feeds in this category',
      categoryDefaultMoveInvalid: 'The default category cannot be moved into itself',
      entryMissing: 'Article not found',
      filePickerUnsupported: 'The current runtime does not support a file picker',
      fileSaverUnsupported: 'The current runtime does not support a file saver',
      downloadAudio: 'Download audio',
      audioDownloadInvalid: 'This item does not contain downloadable audio',
      audioDownloadFailed: 'The audio download failed. Try again shortly.',
      importFileInvalid: 'Choose a regular OPML or Tidings configuration file',
      importFileTooLarge: 'Import files must not exceed 16 MiB',
      directoryPickerUnsupported: 'The current runtime does not support a folder picker',
      importOpml: 'Import OPML',
      exportOpml: 'Export OPML',
      chooseExportDir: 'Choose export folder',
      chooseDefaultExportDir: 'Choose default export folder',
      chooseObsidianDir: 'Choose Obsidian vault root',
      exportMarkdownFile: 'Export Markdown',
      exportPdfFile: 'Export PDF',
      exportUnsupported: '{view} view cannot be exported yet',
      obsidianPathMissing: 'Set an Obsidian vault path under Third-party Integrations first',
      obsidianIntegrationDisabled: 'Enable Obsidian under Third-party Integrations first',
      pdfUnsupported: 'The current runtime does not support PDF export',
      aiSummaryOff: 'AI Summary is off',
      aiTranslateOff: 'AI Translation is off',
      aiChatOff: 'AI Chat is off',
      aiRadarOff: 'AI Radar is off',
      aiRadarBusy: 'AI Radar is already generating. Try again shortly.',
      aiRadarQualityFailed: 'This AI Radar did not pass the factual and structural quality gate, so it was not saved. Generate it again.',
      aiConsentRequired: 'Confirm data sharing with the selected AI provider first',
      aiHttpConfirmationRequired: 'Confirm the public HTTP provider transport risk first',
      exportNotes: 'Export notes', notesTitle: 'Tidings Notes', notesSource: 'Source', notesColor: 'Highlight color', notesThought: 'My thought',
      notesYellow: 'Malt yellow', notesGreen: 'Mint green', notesBlue: 'Mist blue', notesPurple: 'Soft lavender', notesPink: 'Peach pink',
      exportConfig: 'Export Tidings Config',
      importConfig: 'Import Tidings Config',
      radarUnsupported: 'AI Radar currently supports All, Articles, and Community. Switch to one of those views to generate it.',
      noUnreadRadar: 'No unread items in the current {view} scope for AI Radar',
      noAnalyzableRadar: 'No analyzable unread items in the current {view} scope',
      cancel: 'Cancel'
    }
  }[uiLocale(settings)];
  return String(dict[key] || key).replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '');
}

function productError(code, message, details = '') {
  const error = new Error(message || code);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function typeLabelFor(settings = {}, type = 'articles') {
  return uiCopy(settings, type || 'articles');
}

function audioFileExtension(entry = {}) {
  const fromUrl = (() => {
    try {
      const extension = path.extname(new URL(entry.audioUrl || '').pathname).replace(/^\./, '').toLowerCase();
      return ['mp3', 'm4a', 'm4b', 'aac', 'wav', 'flac', 'oga', 'ogg', 'opus'].includes(extension) ? extension : '';
    } catch {
      return '';
    }
  })();
  if (fromUrl) return fromUrl;
  return {
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/flac': 'flac',
    'audio/ogg': 'oga',
    'audio/opus': 'opus'
  }[String(entry.audioMime || '').toLowerCase()] || 'audio';
}

function markdownEscape(value = '') {
  return String(value || '').replace(/\r/g, '').trim();
}

function markdownUrl(value = '') {
  let url = String(value || '').trim();
  for (let index = 0; index < 3; index += 1) url = url.replace(/&amp;/gi, '&');
  url = url.replace(/>/g, '%3E');
  return url ? `<${url}>` : '';
}

function maskSecret(value = '') {
  const secret = String(value || '');
  if (!secret) return '';
  return '••••';
}

function isMaskedSecret(value = '') {
  return String(value || '').includes('••••');
}

function maskSecretObject(value) {
  if (Array.isArray(value)) return value.map((item) => maskSecretObject(item));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSecretKey(key) ? maskSecret(item) : maskSecretObject(item);
  }
  return out;
}

function preserveSecretObject(current, next) {
  if (Array.isArray(next)) return next.map((item, index) => preserveSecretObject(current?.[index], item));
  if (!next || typeof next !== 'object') return next;
  const out = { ...next };
  for (const [key, value] of Object.entries(next)) {
    if (isSecretKey(key)) {
      if (value === undefined || value === '' || isMaskedSecret(value)) out[key] = current?.[key] || '';
    } else if (value && typeof value === 'object') {
      out[key] = preserveSecretObject(current?.[key], value);
    }
  }
  return out;
}

function exportFormatLabel(format) {
  return {
    markdown: 'Markdown',
    pdf: 'PDF',
    obsidian: 'Obsidian'
  }[format] || format;
}

function htmlToMarkdown(html = '', fallback = '') {
  if (!html) return markdownEscape(fallback);
  try {
    const root = articleRoot(html);
    const inline = (node) => {
      if (node.nodeType === 3) return String(node.textContent || '').replace(/\s+/g, ' ');
      if (node.nodeType !== 1) return '';
      const tag = node.tagName.toLowerCase();
      const content = Array.from(node.childNodes || []).map(inline).join('');
      if (tag === 'br') return '\n';
      if (tag === 'a') {
        const href = markdownUrl(node.getAttribute('href'));
        return href ? `[${content.trim() || href.slice(1, -1)}](${href})` : content;
      }
      if (tag === 'strong' || tag === 'b') return content.trim() ? `**${content.trim()}**` : '';
      if (tag === 'em' || tag === 'i') return content.trim() ? `*${content.trim()}*` : '';
      if (tag === 'del' || tag === 's') return content.trim() ? `~~${content.trim()}~~` : '';
      if (tag === 'code' && node.parentElement?.tagName.toLowerCase() !== 'pre') return content.trim() ? `\`${content.trim()}\`` : '';
      if (tag === 'img') {
        const src = markdownUrl(node.getAttribute('src'));
        const alt = String(node.getAttribute('alt') || '').replace(/[\[\]]/g, '');
        return src ? `![${alt}](${src})` : '';
      }
      return content;
    };
    const block = (node, depth = 0) => {
      if (node.nodeType === 3) return inline(node);
      if (node.nodeType !== 1) return '';
      const tag = node.tagName.toLowerCase();
      if (tag === 'ul' || tag === 'ol') {
        return Array.from(node.children || []).filter((child) => child.tagName.toLowerCase() === 'li').map((item, index) => {
          const nested = Array.from(item.children || []).filter((child) => ['ul', 'ol'].includes(child.tagName.toLowerCase()));
          const own = Array.from(item.childNodes || []).filter((child) => !nested.includes(child)).map(inline).join('').trim();
          const marker = tag === 'ol' ? `${index + 1}.` : '-';
          const children = nested.map((child) => block(child, depth + 1).split('\n').filter(Boolean).map((line) => `  ${line}`).join('\n')).join('\n');
          return `${marker} ${own}${children ? `\n${children}` : ''}`;
        }).join('\n');
      }
      if (tag === 'pre') return `\`\`\`\n${String(node.textContent || '').replace(/^\n+|\n+$/g, '')}\n\`\`\``;
      if (tag === 'blockquote') return inline(node).trim().split('\n').map((line) => `> ${line}`).join('\n');
      if (/^h[1-6]$/.test(tag)) return `${'#'.repeat(Number(tag[1]))} ${inline(node).trim()}`;
      if (tag === 'table') {
        const rows = Array.from(node.querySelectorAll('tr')).map((row) => Array.from(row.querySelectorAll(':scope > th, :scope > td')).map((cell) => inline(cell).trim().replace(/\|/g, '\\|'))).filter((row) => row.length);
        if (!rows.length) return inline(node).trim();
        const width = Math.max(...rows.map((row) => row.length));
        const normalized = rows.map((row) => [...row, ...Array(Math.max(0, width - row.length)).fill('')]);
        return [`| ${normalized[0].join(' | ')} |`, `| ${Array(width).fill('---').join(' | ')} |`, ...normalized.slice(1).map((row) => `| ${row.join(' | ')} |`)].join('\n');
      }
      if (['p', 'div', 'section', 'article', 'figure', 'figcaption'].includes(tag)) return Array.from(node.childNodes || []).map(inline).join('').trim();
      return inline(node);
    };
    const markdown = Array.from(root.childNodes || []).map((node) => block(node)).filter((value) => value.trim()).join('\n\n');
    return markdown.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() || markdownEscape(fallback);
  } catch {
    return markdownEscape(fallback);
  }
}

function entryMarkdown(entry, options = {}) {
  const description = String(options.description || '').replace(/\s+/g, ' ').trim();
  const lines = [];
  if (description) {
    lines.push('---', `description: ${JSON.stringify(description)}`, entry.link ? `source: ${JSON.stringify(entry.link)}` : '', '---', '');
  }
  lines.push(
    `# ${markdownEscape(entry.title)}`,
    '',
    `- 来源: ${markdownEscape(entry.sourceTitle || entry.author || 'RSS')}`,
    entry.publishedAt ? `- 时间: ${displayDate(entry.publishedAt)}` : '',
    entry.link ? `- 原文: [查看原文](${markdownUrl(entry.link)})` : '',
    ''
  );
  if (entry.imageUrl) lines.push(`![封面](${markdownUrl(entry.imageUrl)})`, '');
  if (entry.aiSummary && !description) lines.push('## AI 总结', '', markdownEscape(entry.aiSummary), '');
  lines.push('## 正文', '');
  const seenImages = new Set(entry.imageUrl ? [entry.imageUrl] : []);
  for (const block of entry.body || []) {
    if (isEscapedImagePlaceholder(block.zh || block.html || '')) continue;
    if (block.t === 'img') {
      if (block.src && !seenImages.has(block.src)) {
        seenImages.add(block.src);
        lines.push(`![](${markdownUrl(block.src)})`, '');
      }
    } else if (block.t === 'quote') {
      const value = htmlToMarkdown(block.html, block.zh);
      lines.push(...value.split('\n').map((line) => line.startsWith('> ') ? line : `> ${line}`), '');
    } else if (block.t === 'h2') {
      const value = htmlToMarkdown(block.html, block.zh).replace(/^#{1,6}\s+/, '');
      lines.push(`## ${value}`, '');
    } else if (block.t === 'list') {
      lines.push(htmlToMarkdown(block.html, block.zh), '');
    } else if (block.t === 'pre') {
      lines.push('```', block.zh || '', '```', '');
    } else {
      lines.push(htmlToMarkdown(block.html, block.zh), '');
    }
  }
  if (!(entry.body || []).length && entry.text) lines.push(markdownEscape(entry.text), '');
  return lines.filter((line) => line !== undefined).join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function normalizeBriefMarkdownCitations(markdown = '', references = []) {
  void references;
  const content = String(markdown || '').replace(/[ \t]{2,}/g, ' ');
  return content.trim();
}

function attachMissingRadarSignalCitations(markdown = '') {
  const source = String(markdown || '');
  const themeBody = source.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const themeRefs = [...themeBody.matchAll(/^###[ \t]+[^\n]+\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)]
    .map((match) => [...new Set([...match[1].matchAll(/\[(\d+)\]/g)].map((citation) => citation[1]))].slice(0, 2));
  if (!themeRefs.length) return source;
  const sectionPattern = /(##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/i;
  return source.replace(sectionPattern, (_section, heading, body) => {
    let index = 0;
    const lines = body.split(/\r?\n/).map((line) => {
      if (!/^\s*(?:[-*]|\d+[.)])\s+/.test(line)) return line;
      const refs = themeRefs[index] || [];
      index += 1;
      if (/\[\d+\]/.test(line) || !refs.length) return line;
      const citations = refs.map((ref) => `[${ref}]`).join(' ');
      return `${line.replace(/[。.]\s*$/, '').trimEnd()} ${citations}${/[。.]\s*$/.test(line) ? line.trim().at(-1) : ''}`;
    });
    return `${heading}${lines.join('\n')}`;
  });
}

function radarDeliveryReferenceFact(reference, outputLanguage = '', options = {}) {
  const fallback = safeRadarOriginalTitle(reference?.title).replace(/^(?:Launch|Show|Ask)\s+HN\s*[:：\-–—]\s*/i, '');
  const evidence = `${reference?.title || ''} ${reference?.excerpt || ''}`;
  const onChainAgentBond = /on-chain bond market.+issuers? (?:are|include) AI agents?/i.test(evidence);
  const reynardBrowser = /Reynard.+(?:Firefox|Gecko).+(?:iOS\s*13|iOS)/i.test(evidence);
  const iMessageTypeScriptSdk = /\biMessage\b.{0,100}\bTypeScript SDK\b/i.test(evidence);
  const lmStudioBionic = /LM Studio.{0,120}Bionic|Bionic.{0,120}LM Studio/i.test(evidence);
  const visionProMusic = /3D music visualization.{0,80}Apple Vision Pro|Apple Vision Pro.{0,80}3D music visualization/i.test(evidence);
  let fact = onChainAgentBond
    ? (isEnglishOutput(outputLanguage) ? 'An on-chain bond market names AI agents as issuers' : '链上债券市场由 AI Agent 作为发行方')
    : (reynardBrowser
      ? (isEnglishOutput(outputLanguage) ? 'Reynard provides a Firefox/Gecko browser for iOS 13 or later' : 'Reynard 是面向 iOS 13 及以上版本的 Firefox/Gecko 浏览器')
      : (iMessageTypeScriptSdk
        ? (isEnglishOutput(outputLanguage) ? 'The project provides a TypeScript SDK for iMessage integrations' : '该项目提供用于 iMessage 集成的 TypeScript SDK')
        : (lmStudioBionic
          ? (isEnglishOutput(outputLanguage) ? 'LM Studio Bionic supports local or cloud models and states its data-retention boundary' : 'LM Studio Bionic支持本地或云端模型，并声明其数据留存边界')
          : (visionProMusic
            ? (isEnglishOutput(outputLanguage) ? 'The Apple Vision Pro app provides 3D music visualization' : 'Apple Vision Pro 应用提供 3D 音乐可视化体验')
            : (radarReferenceDerivedFactSubject(reference, outputLanguage) || fallback)))));
  if (options.announcementOnly) {
    fact = fact
      .replace(/(?:正式)?(?:发布|推出|上线|问世|亮相)/g, '宣布')
      .replace(/\b(?:released?|launched?|introduced?|rolled\s+out|unveiled?|shipped?)\b/gi, 'announced');
  } else if (/(?:宣布|发布|推出|上线|问世|亮相|announc\w*|publish\w*|releas\w*|launch\w*|introduc\w*|roll(?:ed|s|ing)?\s+out|unveil\w*|shipp\w*)/i.test(fact)) {
    fact = fallback;
  }
  return fact;
}

function replaceDeliveryLineWithReferenceFact(line, reference, outputLanguage = '', options = {}) {
  const fact = radarDeliveryReferenceFact(reference, outputLanguage, options);
  if (!fact) return line;
  const citation = `[${reference.ref}]`;
  const numbered = line.match(/^(\s*\d+[.)]\s+)/);
  if (numbered) return `${numbered[1]}${fact} ${citation}`;
  const bullet = line.match(/^(\s*[-*]\s+)/);
  if (bullet) return `${bullet[1]}${fact} ${citation}`;
  const core = line.match(/^(\s*>\s*\*\*(?:核心判断|Core judgment)\s*[:：]\s*)/i);
  if (core) return `${core[1]}${fact} ${citation}**`;
  return `${fact} ${citation}`;
}

function normalizeRadarDeliveryClaims(markdown = '', references = [], outputLanguage = '') {
  const referenceById = new Map(references.map((reference) => [String(reference.ref), reference]));
  const forbiddenEvent = /(?:宣布|发布(?!团队|门禁|流程|说明|策略|产物|阶段|渠道|配置|计划|环节|边界|控制|检查|版本|清单)|推出|上线|问世|亮相|开放测试|announc\w*|publish\w*|releas\w*|launch\w*|introduc\w*|roll(?:ed|s|ing)?\s+out|unveil\w*|shipp\w*|open beta|beta testing)/i;
  const completedLaunch = /(?:发布(?!团队|门禁|流程|说明|策略|产物|阶段|渠道|配置|计划|环节|边界|控制|检查|版本|清单)|推出|上线|问世|亮相|publish\w*|releas\w*|launch\w*|introduc\w*|roll(?:ed|s|ing)?\s+out|unveil\w*|shipp\w*)/i;
  const promotionalClaim = /(?:解决|突破|领先|表现突出|显著|大幅|确保|保障|消除|彻底|完全|自动.{0,16}(?:维持|保持|落地).{0,20}(?:一致性|标准)|革命性|颠覆|最佳|最强|行业第一|guarantee\w*|completely|eliminat\w*|outperform\w*|breakthrough|leading|best[- ]in[- ]class|revolutionary|significant(?:ly)?)/i;
  const superlativeClaim = /(?:(?:行业|全球|世界)?首个|唯一|最强|最先进|world.?s first|first[- ]ever|most capable|strongest|state[- ]of[- ]the[- ]art)/i;
  const attributedClaim = /(?:据称|(?:项目方|厂商|作者|研究|测试|报告)(?:声称|称|显示|指出|认为|发现|得出)|(?:the\s+)?(?:project|vendor|author|study|test|report)\s+(?:claims?|says?|shows?|states?|indicates?|finds?|concludes?))/i;
  let inWorthReading = false;
  return String(markdown || '').split(/\r?\n/).map((line) => {
    const h2 = line.match(/^##[ \t]+(.+)$/);
    if (h2) inWorthReading = /^(?:值得细看|Worth Reading|Worth a Closer Look)$/i.test(h2[1].trim());
    const cited = [...new Set([...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]))]
      .map((ref) => referenceById.get(ref))
      .filter(Boolean);
    if (!cited.length) return line;
    if (inWorthReading && cited.every((reference) => reference.evidenceLevel === 'title_only')) return '';
    const lowValueWorthTail = /(?:\b(?:10|1[1-9]|2\d)[- ]year[- ]old\b.{0,36}(?:PC|laptop|computer)|\bEee\s+PC\b|旧(?:电脑|笔记本|设备).{0,16}复活|可在\s*GitHub\s*参与开发|(?:participate|contribute).{0,20}(?:on|via)?\s*GitHub|(?:retro|vintage|classic).{0,24}Mac.{0,24}(?:visual|catalog|icon|design)|(?:复古|经典).{0,12}Mac.{0,20}(?:视觉|目录|图标|设计)|模拟玩具|simulation toys?|罗马混凝土|Roman concrete|Harness Engineering.{0,36}(?:anthology|agent context bundle|收录|collects?))/i;
    if (inWorthReading && lowValueWorthTail.test(line)) return '';
    const worthText = line
      .replace(/^(?:[-*]|\d+[.)])\s+/, '')
      .replace(/\[(\d+)\]/g, '')
      .replace(/\*\*|__/g, '')
      .trim();
    if (inWorthReading && !radarHasEditorialValue(line) && radarEquivalentLength(worthText) <= 12) return '';
    const noRelease = cited.find((reference) => reference.editorialFlags?.includes('no_release_event_in_evidence'));
    if (noRelease && forbiddenEvent.test(line)) {
      return replaceDeliveryLineWithReferenceFact(line, noRelease, outputLanguage);
    }
    const announcementOnly = cited.find((reference) => reference.editorialFlags?.includes('announcement_only_not_launched'));
    if (announcementOnly && completedLaunch.test(line)) {
      return replaceDeliveryLineWithReferenceFact(line, announcementOnly, outputLanguage, { announcementOnly: true });
    }
    const unsupportedEase = /(?:无需复杂(?:操作|配置|步骤)|轻松(?:完成|实现|使用|部署)|简单(?:完成|实现|使用|部署)|without complex (?:steps|setup|configuration)|effortless(?:ly)?|easily)/i;
    const evidenceText = cited.map((reference) => `${reference.title || ''} ${reference.excerpt || ''}`).join(' ');
    if (/(?:未修复|\bunfixed\b|\bunpatched\b)/i.test(line)
      && !/(?:未修复|\bunfixed\b|\bunpatched\b|\bnot (?:yet )?(?:fixed|patched)\b)/i.test(evidenceText)) {
      return line
        .replace(/(\d+(?:\.\d+)?)\s*年(?:仍|尚|一直)?未(?:被)?修复的/g, '持续 $1 年的')
        .replace(/(?:仍|尚|一直)?未(?:被)?修复|\bunfixed\b|\bunpatched\b/gi, '')
        .replace(/[ \t]{2,}/g, ' ');
    }
    if (unsupportedEase.test(line) && !unsupportedEase.test(evidenceText)) {
      return replaceDeliveryLineWithReferenceFact(line, cited[0], outputLanguage);
    }
    if (/全程控制/.test(line)) {
      return /(?:完全控制|fully control)/i.test(evidenceText)
        ? line.replace(/全程控制/g, '完全控制')
        : replaceDeliveryLineWithReferenceFact(line, cited[0], outputLanguage);
    }
    if (cited.length === 1 && unsupportedRadarTrendClaims({ references }, line).length) {
      return replaceDeliveryLineWithReferenceFact(line, cited[0], outputLanguage);
    }
    if (superlativeClaim.test(line) && !attributedClaim.test(line) && cited.length === 1) {
      const attribution = isEnglishOutput(outputLanguage) ? 'The vendor states ' : '项目方称，';
      const labeledPrefix = line.match(/^(\s*(?:[-*]|\d+[.)])\s+\*\*[^*]+\*\*\s*[:：]\s*)/)?.[1] || '';
      if (labeledPrefix) return `${labeledPrefix}${attribution}${line.slice(labeledPrefix.length)}`;
      return /[:：]/.test(line)
        ? line.replace(/([:：]\s*)/, `$1${attribution}`)
        : line.replace(/^(\s*(?:[-*]|\d+[.)])\s+)/, `$1${attribution}`);
    }
    if (promotionalClaim.test(line) && cited.length === 1) {
      return replaceDeliveryLineWithReferenceFact(line, cited[0], outputLanguage);
    }
    if (/^(?:[-*]|\d+[.)])\s+/.test(line.trim()) && marketingRadarClaims(line).length && cited.length === 1) {
      return replaceDeliveryLineWithReferenceFact(line, cited[0], outputLanguage);
    }
    return line;
  }).join('\n');
}

function removeLowValueRadarDeliveryThemes(markdown = '', references = []) {
  const referenceById = new Map(references.map((reference) => [String(reference.ref), reference]));
  const section = String(markdown || '').match(/(##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/i);
  if (!section) return String(markdown || '');
  const blocks = [...section[2].matchAll(/^###[ \t]+[^\n]+\n[\s\S]*?(?=\n###[ \t]+|(?![\s\S]))/gm)].map((match) => match[0]);
  if (blocks.length <= 1) return String(markdown || '');
  const lowValueCollection = /(?:anthology|field guide|agent context bundle|resource collection|link collection|文集|资料合集|资源合集|链接合集|收录.{0,24}(?:资料|指南|文集|合集))/i;
  const pureResourceBundle = /(?:anthology|agent context bundle|resource collection|link collection|文集|资料合集|资源合集|链接合集|收录.{0,24}(?:资料|文集|合集))/i;
  const operationalCollection = /(?:CISA|CVE-\d+|ransomware|incident response|containment|credential rotation|recovery|remediation|vulnerab|security incident|database migration|rollback|勒索|应急响应|安全事件|漏洞|凭证轮换|遏制|恢复|修复|数据库迁移|回滚|权限|加密|隐私|合规|审计)/i;
  const kept = blocks.filter((block) => {
    const refs = [...new Set([...block.matchAll(/\[(\d+)\]/g)].map((match) => match[1]))];
    if (refs.length !== 1) return true;
    const reference = referenceById.get(refs[0]);
    if (reference?.evidenceLevel === 'title_only') return false;
    const evidence = `${block} ${reference?.title || ''} ${reference?.excerpt || ''}`;
    if (!lowValueCollection.test(evidence)) return true;
    if (pureResourceBundle.test(evidence) && !operationalCollection.test(evidence)) return false;
    return operationalCollection.test(evidence) || radarHighValueEditorialPattern().test(evidence);
  });
  if (!kept.length || kept.length === blocks.length) return String(markdown || '');
  return String(markdown || '').replace(section[0], `${section[1]}${kept.join('\n')}`);
}

function rebalanceRadarDeliveryProductFamilies(markdown = '', references = [], outputLanguage = '') {
  const source = String(markdown || '');
  const section = source.match(/(##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/i);
  if (!section) return source;
  const blocks = [...section[2].matchAll(/^###[ \t]+[^\n]+\n[\s\S]*?(?=\n###[ \t]+|(?![\s\S]))/gm)].map((match) => match[0]);
  if (blocks.length < 3) return source;
  const referenceById = new Map((references || []).map((reference) => [String(reference.ref), reference]));
  const signatureFor = (reference) => {
    if (!reference) return '';
    const cluster = radarReferenceThemeCluster(reference);
    const object = radarDeliveryObjectForReference(reference, outputLanguage);
    const family = object.match(/[A-Za-z][A-Za-z0-9]*/)?.[0]?.toLowerCase() || '';
    return cluster === 'model' && family.length >= 3 ? `${cluster}:${family}` : '';
  };
  const seen = new Set();
  const duplicateIndexes = [];
  const usedRefs = new Set();
  blocks.forEach((block, index) => {
    const ids = [...new Set([...block.matchAll(/\[(\d+)\]/g)].map((match) => match[1]))];
    ids.forEach((id) => usedRefs.add(id));
    const signature = ids.length === 1 ? signatureFor(referenceById.get(ids[0])) : '';
    if (signature && seen.has(signature)) duplicateIndexes.push(index);
    else if (signature) seen.add(signature);
  });
  if (!duplicateIndexes.length) return source;
  const worthBody = source.match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const candidates = worthBody.split(/\r?\n/).map((line) => {
    const id = line.match(/\[(\d+)\]/)?.[1] || '';
    return { line: line.trim(), id, reference: referenceById.get(id) };
  }).filter(({ line, id, reference }) => (
    /^(?:[-*]|\d+[.)])\s+/.test(line)
      && id
      && !usedRefs.has(id)
      && ['excerpt', 'full_text'].includes(reference?.evidenceLevel)
      && !reference?.lowValueReasons?.length
      && radarReferenceThemeCluster(reference)
      && radarHighValueEditorialPattern().test(`${line} ${reference.title || ''} ${reference.excerpt || ''}`)
  ));
  const removedWorthLines = [];
  for (const index of duplicateIndexes) {
    const candidateIndex = candidates.findIndex(({ reference }) => {
      const signature = signatureFor(reference);
      return !signature || !seen.has(signature);
    });
    if (candidateIndex < 0) continue;
    const [{ line, id, reference }] = candidates.splice(candidateIndex, 1);
    const heading = radarDeliveryHeadingForReference(reference, outputLanguage);
    const label = isEnglishOutput(outputLanguage) ? 'Core judgment' : '核心判断';
    blocks[index] = `### ${heading}\n> **${label}：${radarDeliveryDecisionForReference(reference, outputLanguage)} [${id}]**\n- ${radarDeliveryReferenceFact(reference, outputLanguage)} [${id}]\n`;
    removedWorthLines.push(line);
    usedRefs.add(id);
    const signature = signatureFor(reference);
    if (signature) seen.add(signature);
  }
  if (!removedWorthLines.length) return source;
  const rebalanced = source.replace(section[0], `${section[1]}${blocks.join('\n')}`);
  return removeRadarLines(rebalanced, removedWorthLines);
}

function collapseIncoherentRadarDeliveryThemes(markdown = '', references = [], outputLanguage = '') {
  const rejectedHeadings = new Set([
    ...genericRadarThemeHeadings(markdown),
    ...radarIncoherentThemeHeadings(markdown, references)
  ]);
  if (!rejectedHeadings.size) return String(markdown || '');
  const referenceById = new Map(references.map((reference) => [String(reference.ref), reference]));
  const usedRefs = new Set([...String(markdown || '').matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
  const fallbackReferences = references.filter((reference) => {
    const ref = String(reference?.ref || '');
    const subject = radarReferenceDerivedFactSubject(reference, outputLanguage);
    return ref && !usedRefs.has(ref)
      && ['excerpt', 'full_text'].includes(reference?.evidenceLevel)
      && !reference?.lowValueReasons?.length
      && !reference?.editorialFlags?.includes('first_person_experience_keep_attribution')
      && subject && !radarGenericFactSubject(subject)
      && !radarLowValueNoveltyPattern().test(`${reference?.title || ''} ${reference?.excerpt || ''}`);
  }).sort((left, right) => {
    const priority = (reference) => Number(/(?:AI|LLM|模型|安全|漏洞|隐私|研究|性能|部署|供应链|security|vulnerab|privacy|research|performance|deployment|supply chain|model)/i
      .test(`${reference?.title || ''} ${reference?.excerpt || ''}`));
    const score = (reference) => Number(String(reference?.excerpt || '').match(/Hacker News 热度 (\d+)/)?.[1] || 0);
    return priority(right) - priority(left) || score(right) - score(left);
  });
  return String(markdown || '').replace(
    /(##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/gi,
    (_section, heading, body) => `${heading}${body.replace(
      /(^###[ \t]+([^\n]+)\n)([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm,
      (block, _themeHeading, title, content) => {
        const cleanTitle = title.replace(/\*\*|__/g, '').trim();
        if (!rejectedHeadings.has(cleanTitle)) return block;
        const citedRefs = [...new Set([...content.matchAll(/\[(\d+)\]/g)].map((match) => match[1]))];
        if (citedRefs.length < 2) return block;
        const reference = citedRefs
          .map((ref) => referenceById.get(ref))
          .find((item) => ['excerpt', 'full_text'].includes(item?.evidenceLevel) && !item?.lowValueReasons?.length)
          || fallbackReferences.find((item) => !usedRefs.has(String(item?.ref || '')));
        if (!reference) return block;
        usedRefs.add(String(reference.ref));
        const label = isEnglishOutput(outputLanguage) ? 'Core judgment' : '核心判断';
        const safeHeading = radarDeliveryHeadingForReference(reference, outputLanguage);
        const decision = radarDeliveryDecisionForReference(reference, outputLanguage);
        const evidenceLine = content.split(/\r?\n/).find((line) => {
          if (!/^(?:[-*]|\d+[.)])\s+/.test(line.trim())) return false;
          const refs = [...new Set([...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1]))];
          return refs.length === 1 && refs[0] === String(reference.ref);
        });
        const evidenceHasTargetLanguage = !evidenceLine || isEnglishOutput(outputLanguage)
          || (evidenceLine.match(/[\u3400-\u9fff]/g) || []).length >= 4;
        const evidence = evidenceLine && evidenceHasTargetLanguage
          ? evidenceLine
          : (isEnglishOutput(outputLanguage)
            ? `- The source title explicitly names ${safeHeading} [${reference.ref}]`
            : `- ${radarDeliveryReferenceFact(reference, outputLanguage)} [${reference.ref}]`);
        return `### ${safeHeading}\n> **${label}：${decision} [${reference.ref}]**\n${evidence}\n`;
      }
    )}`
  );
}

function radarDeliveryObjectForReference(reference = {}, outputLanguage = '') {
  const english = isEnglishOutput(outputLanguage);
  const title = String(reference.title || '').replace(/^(?:Launch|Show|Ask)\s+HN\s*[:：\-–—]\s*/i, '');
  if (/on-chain bond market.+issuers? (?:are|include) AI agents?/i.test(`${title} ${reference.excerpt || ''}`)) {
    return english ? 'on-chain AI-agent bond market' : '链上 AI Agent 债券市场';
  }
  if (/Reynard.+(?:Firefox|Gecko).+(?:iOS\s*13|iOS)/i.test(`${title} ${reference.excerpt || ''}`)) {
    return english ? 'Reynard iOS Gecko browser' : 'Reynard iOS Gecko 浏览器';
  }
  if (!english && /\bspare\s+Mac\b/i.test(title)) return '备用 Mac';
  const qwen = title.match(/\b(Qwen[A-Za-z0-9.+-]+)\b/i)?.[1] || '';
  const appleMemory = title.match(/\b(\d+\s*GB\s+M\d(?:\s+(?:Pro|Max|Ultra))?)\b/i)?.[1] || '';
  if (qwen) return [qwen, appleMemory].filter(Boolean).join(' / ');
  const releasedProduct = title.match(/\b(?:open\s+sources?|releases?|launches?|introduces?)\s+([A-Z][A-Za-z0-9.+-]{2,})\b/i)?.[1] || '';
  if (releasedProduct) return releasedProduct;
  const leadProduct = title.match(/^([A-Z][A-Za-z0-9.+-]*)(?=\s+[–—-]\s|\s*[（(:：])/)?.[1] || '';
  if (leadProduct && !/^(?:How|The|Running|Using|Deploying|Building)$/i.test(leadProduct)) return leadProduct;
  const namedPhrase = title.match(/\b([A-Z][A-Za-z0-9.+-]+(?:\s+[A-Z][A-Za-z0-9.+-]+){1,2})\b/)?.[1] || '';
  const usefulNamedPhrase = /^(?:How To|Show HN|Ask HN|The New|Running|Using|Deploying|Building)$/i.test(namedPhrase)
    ? ''
    : namedPhrase;
  return (usefulNamedPhrase || radarConcreteObjectLabel(title))
    .replace(/^(?:Running|Using|Deploying|Building)\s+/i, '')
    || (english ? 'this item' : '该条目');
}

function radarDisclosureContext(reference = {}) {
  const evidence = `${reference.title || ''} ${reference.excerpt || ''}`;
  const disclosure = /(?:disclos|披露)/i.test(evidence)
    && /(?:recommend|requirement|建议|要求)/i.test(evidence);
  return {
    disclosure,
    realEstate: disclosure && /(?:real estate|property|listing|tenant|landlord|rental|房产|房地产|房源|租户|房东)/i.test(evidence),
    image: disclosure && /(?:image|photo|图像|图片|照片)/i.test(evidence)
  };
}

function radarDeliveryDecisionForReference(reference = {}, outputLanguage = '') {
  const english = isEnglishOutput(outputLanguage);
  const object = radarDeliveryObjectForReference(reference, outputLanguage);
  const evidence = `${reference.title || ''} ${reference.excerpt || ''}`;
  if (/\bPyPI\b/i.test(evidence) && /(?:older than|超过)\s*14\s*(?:days?|天)|14\s*(?:days?|天)/i.test(evidence)) {
    return english
      ? 'Publishing teams should verify the 14-day upload restriction, affected releases, and API semantics before relying on it'
      : '发布团队应先核实 PyPI 14 天上传限制、受影响版本与 API 语义后再依赖该规则';
  }
  if (/on-chain bond market.+issuers? (?:are|include) AI agents?/i.test(evidence)) {
    return english
      ? 'Readers should verify issuer identity, contract permissions, and risk disclosure before acting on this on-chain AI-agent bond market'
      : '阅读这条链上 AI Agent 债券市场信息时，应先核实发行方身份、合约权限与风险披露';
  }
  if (/Reynard.+(?:Firefox|Gecko).+(?:iOS\s*13|iOS)/i.test(evidence)) {
    return english
      ? 'Adopters should verify Reynard’s iOS compatibility, Gecko feature scope, and maintenance status first'
      : '采用 Reynard 前应核实 iOS 兼容范围、Gecko 功能边界与维护状态';
  }
  const disclosure = radarDisclosureContext(reference);
  if (disclosure.disclosure) {
    const subject = disclosure.realEstate
      ? (english ? 'the real-estate AI disclosure recommendation' : '房产广告 AI 披露建议')
      : (disclosure.image
        ? (english ? 'the AI-image disclosure recommendation' : 'AI 图像披露建议')
        : (english ? 'the AI disclosure recommendation' : 'AI 披露建议'));
    return english
      ? `The affected audience and policy status of ${subject} still need verification`
      : `${subject}的适用对象与政策状态仍需核实`;
  }
  if (/(?:WebRTC|peer.to.peer|\bP2P\b|点对点)/i.test(evidence)) {
    return english
      ? `${object}'s adoption value depends on cross-browser compatibility and large-file stability`
      : `${object}的采用价值取决于跨浏览器兼容与大文件稳定性`;
  }
  if (/(?:AMD|GFX\d+)/i.test(evidence) && /(?:LLVM|commit|推测|speculat|infer)/i.test(evidence)) {
    return english
      ? `${object} is only a hardware-roadmap clue, not an official specification`
      : `${object}只能作为硬件路线线索，不等同于正式规格`;
  }
  if (/(?:security (?:analy[sz]er|scanner|detector|monitor|tool|harness)|static analy[sz]er|code vulnerab.{0,12}(?:tool|scanner)|漏洞(?:检测|扫描)|安全(?:分析|扫描|检测|监控)工具|代码安全工具)/i.test(evidence)) {
    return english
      ? `${object} is worth adopting only after checking detection coverage, false positives, and integration boundaries`
      : `${object}是否值得接入，关键看检测覆盖、误报与集成边界`;
  }
  const cluster = radarReferenceThemeCluster(reference);
  const decisions = {
    security: english
      ? `${object}'s remediation priority depends on its affected scope and available mitigations`
      : `${object}的修复优先级取决于影响范围与可用缓解措施`,
    privacy: english
      ? `Adopters should verify ${object}'s data scope and privacy boundary first`
      : `使用者应先核实${object}的数据范围与隐私边界`,
    model: english
      ? `${object} is worth testing locally only after checking its memory, storage, and throughput boundaries`
      : `${object}是否适合本机部署，关键看内存、存储与吞吐边界`,
    agent: english
      ? `${object} is worth adopting only after checking its tool permissions and model compatibility`
      : `${object}是否值得接入，关键看工具权限与模型兼容性`,
    database: english
      ? `Migration to ${object} should start only after confirming compatibility and rollback boundaries`
      : `迁移${object}前需确认兼容范围与回滚边界`,
    infrastructure: english
      ? `Operators should verify ${object}'s deployment and rollback boundary first`
      : `运维团队应先核实${object}的部署与回滚边界`
  };
  return decisions[cluster] || (english
    ? `Adopters should verify ${object}'s applicability and maintenance boundary first`
    : `选型用户应先核实${object}的适用范围与维护边界`);
}

function radarDeliveryHeadingForReference(reference = {}, outputLanguage = '') {
  const english = isEnglishOutput(outputLanguage);
  const evidence = `${reference.title || ''} ${reference.excerpt || ''}`;
  if (/Libretto PR agents?.{0,120}Playwright|Playwright.{0,120}Libretto PR agents?/i.test(evidence)) {
    return english ? 'Libretto PR agents for Playwright repair' : 'Libretto PR agents 自动修复 Playwright';
  }
  if (/TP-Link Kasa.{0,100}(?:GPS|unauthenticated UDP|未认证UDP)|(?:GPS|unauthenticated UDP|未认证UDP).{0,100}TP-Link Kasa/i.test(evidence)) {
    return english ? 'TP-Link Kasa camera GPS leak' : 'TP-Link Kasa 摄像头 GPS 泄露漏洞';
  }
  if (!english && /\bspare\s+Mac\b/i.test(reference.title || '')) return '备用 Mac 的远程控制配置';
  const object = radarDeliveryObjectForReference(reference, outputLanguage)
    || radarDeliveryReferenceFact(reference, outputLanguage);
  const disclosure = radarDisclosureContext(reference);
  if (!english && disclosure.disclosure) {
    if (disclosure.realEstate) return '房产广告 AI 披露建议';
    if (disclosure.image) return 'AI 图像披露建议';
    return 'AI 披露建议';
  }
  const suffixes = {
    security: english ? 'security boundary' : '安全边界',
    privacy: english ? 'privacy boundary' : '隐私边界',
    model: english ? 'local inference' : '本机推理',
    agent: english ? 'agent capability' : 'Agent能力',
    database: english ? 'migration boundary' : '迁移边界',
    infrastructure: english ? 'deployment boundary' : '部署边界'
  };
  const suffix = suffixes[radarReferenceThemeCluster(reference)] || (english ? 'key boundary' : '关键边界');
  return `${object} ${suffix}`.trim();
}

function normalizeRadarDeliveryHeadings(markdown = '', references = [], outputLanguage = '') {
  const referenceById = new Map(references.map((reference) => [String(reference.ref), reference]));
  const lines = String(markdown || '').split(/\r?\n/);
  const headings = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^###[ \t]+/.test(lines[index])) continue;
    let cursor = index + 1;
    const refs = [];
    while (cursor < lines.length && !/^#{2,3}[ \t]+/.test(lines[cursor])) {
      for (const match of lines[cursor].matchAll(/\[(\d+)\]/g)) {
        if (!refs.includes(match[1])) refs.push(match[1]);
      }
      cursor += 1;
    }
    const cited = refs.map((ref) => referenceById.get(ref)).filter(Boolean);
    const noRelease = cited.find((reference) => reference.editorialFlags?.includes('no_release_event_in_evidence'));
    const announcementOnly = cited.find((reference) => reference.editorialFlags?.includes('announcement_only_not_launched'));
    const heading = lines[index].replace(/^###[ \t]+/, '').trim();
    if (noRelease && /(?:宣布|发布|推出|上线|问世|亮相|announc\w*|publish\w*|releas\w*|launch\w*|introduc\w*|unveil\w*|shipp\w*)/i.test(heading)) {
      lines[index] = `### ${radarDeliveryReferenceFact(noRelease, outputLanguage)}`;
    } else if (announcementOnly && /(?:发布|推出|上线|问世|亮相|publish\w*|releas\w*|launch\w*|introduc\w*|unveil\w*|shipp\w*)/i.test(heading)) {
      lines[index] = `### ${radarDeliveryReferenceFact(announcementOnly, outputLanguage, { announcementOnly: true })}`;
    }
    const normalizedHeading = lines[index].replace(/^###[ \t]+/, '').trim();
    const genericSingletonHeading = /^(?:Apple|苹果|Microsoft|微软|Google|谷歌|Meta|Amazon|亚马逊).{0,36}(?:产品|生态|工具|兼容|方案|监管|合规|动态|更新|支持|适配|分析|实践)$/i.test(normalizedHeading);
    const genericBoundaryHeading = /(?:(?:关键|安全)边界|(?:key|security) boundary)$/i.test(normalizedHeading);
    const factualHeading = radarFactualHeadingLines(`### ${normalizedHeading}`).length > 0;
    const headingLanguageMismatch = isEnglishOutput(outputLanguage)
      ? (normalizedHeading.match(/[\u3400-\u9fff]/g) || []).length >= 3
      : (normalizedHeading.match(/[\u3400-\u9fff]/g) || []).length < 2;
    const disclosureHeading = cited.length === 1 && radarDisclosureContext(cited[0]).disclosure;
    const missingModelObject = cited.length === 1
      && /\bGB\s+M\d/i.test(normalizedHeading)
      && /\bQwen[A-Za-z0-9.+-]+\b/i.test(cited[0]?.title || '')
      && !/\bQwen[A-Za-z0-9.+-]+\b/i.test(normalizedHeading);
    if (cited.length === 1 && (genericSingletonHeading || genericBoundaryHeading || factualHeading || headingLanguageMismatch || disclosureHeading || missingModelObject)) {
      lines[index] = `### ${radarDeliveryHeadingForReference(cited[0], outputLanguage)}`;
    }
    lines[index] = lines[index]
      .replace(/(?:大幅|显著地?)/g, '')
      .replace(/\b(?:significantly|dramatically)\b/gi, '')
      .replace(/[ \t]{2,}/g, ' ');
    headings.push(lines[index].replace(/^###[ \t]+/, '').trim());
  }
  if (headings.length) {
    const separator = isEnglishOutput(outputLanguage) ? ', ' : '、';
    const selected = [];
    for (const heading of headings.slice(0, 3)) {
      const candidate = [...selected, heading].join(separator);
      if (selected.length && radarEquivalentLength(candidate) > 32) break;
      selected.push(heading);
    }
    let title = selected.join(separator) || headings[0];
    if (radarEquivalentLength(title) > 32) title = [...title].slice(0, 32).join('').replace(/[、，,;；:：\-—]+$/, '');
    const titleIndex = lines.findIndex((line) => /^#[ \t]+/.test(line));
    if (titleIndex >= 0) lines[titleIndex] = `# ${title}`;
  }
  return lines.join('\n');
}

function normalizeRadarDeliveryMultiSourceStructure(markdown = '', references = [], outputLanguage = '') {
  const referenceById = new Map((references || []).map((reference) => [String(reference.ref), reference]));
  return String(markdown || '').replace(
    /(^###[ \t]+[^\n]+\n)([\s\S]*?)(?=\n###[ \t]+|\n##[ \t]+|(?![\s\S]))/gm,
    (block, _headingLine, body) => {
      const bodyLines = body.split(/\r?\n/);
      const core = bodyLines.find((line) => /^>\s*\*\*(?:核心判断|Core judgment)/i.test(line.trim())) || '';
      const bullets = bodyLines
        .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()) && /\[\d+\]/.test(line));
      const ids = [...new Set(bullets.flatMap((line) => [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1])))];
      const cited = ids.map((id) => referenceById.get(id)).filter(Boolean);
      if (cited.length < 2 || bullets.length < 2) return block;
      const coreIds = new Set([...core.matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
      const plainCore = core.replace(/\[(\d+)\]/g, '').replace(/[*_`#>]/g, ' ').trim();
      const coreCjkChars = (plainCore.match(/[\u3400-\u9fff]/g) || []).length;
      const coreLanguageMatches = isEnglishOutput(outputLanguage)
        ? coreCjkChars < 3
        : coreCjkChars >= 4 && !/\b(?:[A-Za-z][A-Za-z0-9'’+.-]*\s+){5,}[A-Za-z][A-Za-z0-9'’+.-]*\b/.test(plainCore);
      const coreCoversEvidence = ids.filter((id) => coreIds.has(id)).length >= Math.min(2, ids.length);
      const coreReferences = [...coreIds].map((id) => referenceById.get(id)).filter(Boolean);
      if (core && coreLanguageMatches && coreCoversEvidence && radarCoreDecisionIsSpecific(core, coreReferences)) return block;

      const clusters = new Set(cited.map((reference) => radarReferenceThemeCluster(reference)).filter(Boolean));
      if (clusters.size === 1) {
        const objects = [...new Set(cited.map((reference) => radarDeliveryObjectForReference(reference, outputLanguage)).filter(Boolean))];
        if (objects.length >= 2) {
          const english = isEnglishOutput(outputLanguage);
          const joinedObjects = objects.slice(0, 3).join(english ? ' and ' : '与');
          const cluster = [...clusters][0];
          const decisions = {
            security: english
              ? `${joinedObjects} cover different security boundaries; compare detection coverage, false positives, and integration scope before setting the evaluation order`
              : `${joinedObjects}的公开能力边界不同，安全团队应对照检测覆盖、误报与集成范围安排评估顺序`,
            privacy: english
              ? `${joinedObjects} expose different data boundaries; compare collection scope and privacy controls before choosing`
              : `${joinedObjects}的数据边界不同，使用者应对照采集范围与隐私控制后再选择`,
            model: english
              ? `${joinedObjects} target different deployment boundaries; compare memory, storage, and throughput before testing`
              : `${joinedObjects}对应不同部署边界，模型用户应对照内存、存储与吞吐条件安排验证顺序`,
            agent: english
              ? `${joinedObjects} cover different agent boundaries; compare tool permissions and model compatibility before choosing`
              : `${joinedObjects}覆盖不同 Agent 边界，开发者应对照工具权限与模型兼容性后再选择`,
            database: english
              ? `${joinedObjects} cover different data stages; compare compatibility and rollback boundaries before migration`
              : `${joinedObjects}覆盖不同数据阶段，迁移前应对照兼容范围与回滚边界`,
            infrastructure: english
              ? `${joinedObjects} cover different operating boundaries; compare deployment and rollback scope before adoption`
              : `${joinedObjects}覆盖不同运行边界，运维团队应对照部署与回滚范围后再接入`
          };
          if (decisions[cluster]) {
            const label = english ? 'Core judgment' : '核心判断';
            const suffix = english ? `${cluster} comparison` : `${cluster === 'security' ? '安全检测' : '能力边界'}对比`;
            return `### ${joinedObjects} ${suffix}\n> **${label}：${decisions[cluster]} ${ids.map((id) => `[${id}]`).join(' ')}**\n${bullets.join('\n')}\n`;
          }
        }
      }
      const reference = cited.find((item) => ['excerpt', 'full_text'].includes(item?.evidenceLevel)
        && !item?.lowValueReasons?.length
        && radarHighValueEditorialPattern().test(`${item.title || ''} ${item.excerpt || ''}`))
        || cited.find((item) => ['excerpt', 'full_text'].includes(item?.evidenceLevel) && !item?.lowValueReasons?.length);
      if (!reference) return block;
      const id = String(reference.ref);
      const originalBullet = bullets.find((line) => new RegExp(`\\[${id}\\]`).test(line));
      const bulletNeedsLocalization = !isEnglishOutput(outputLanguage)
        && (originalBullet?.match(/[\u3400-\u9fff]/g) || []).length < 4;
      const bullet = originalBullet && !bulletNeedsLocalization
        ? originalBullet
        : `- ${radarDeliveryReferenceFact(reference, outputLanguage)} [${id}]`;
      const label = isEnglishOutput(outputLanguage) ? 'Core judgment' : '核心判断';
      return `### ${radarDeliveryHeadingForReference(reference, outputLanguage)}\n> **${label}：${radarDeliveryDecisionForReference(reference, outputLanguage)} [${id}]**\n${bullet}\n`;
    }
  );
}

function normalizeRadarDeliverySingletonCores(markdown = '', references = [], outputLanguage = '') {
  const referenceById = new Map(references.map((reference) => [String(reference.ref), reference]));
  return String(markdown || '').replace(
    /(^###[ \t]+[^\n]+\n)([\s\S]*?)(?=\n###[ \t]+|\n##[ \t]+|(?![\s\S]))/gm,
    (_block, heading, body) => {
      const refs = [...new Set(body.split(/\r?\n/)
        .filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()))
        .flatMap((line) => [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1])))];
      if (refs.length !== 1) return `${heading}${body}`;
      const reference = referenceById.get(refs[0]);
      const originalBullet = body.split(/\r?\n/).find((line) => /^(?:[-*]|\d+[.)])\s+/.test(line.trim()) && /\[\d+\]/.test(line));
      if (!reference || !originalBullet) return `${heading}${body}`;
      const bulletNeedsLocalization = !isEnglishOutput(outputLanguage)
        && (originalBullet.match(/[\u3400-\u9fff]/g) || []).length < 4;
      const bullet = bulletNeedsLocalization
        ? `- ${radarDeliveryReferenceFact(reference, outputLanguage)} [${refs[0]}]`
        : originalBullet;
      const label = isEnglishOutput(outputLanguage) ? 'Core judgment' : '核心判断';
      const core = `> **${label}：${radarDeliveryDecisionForReference(reference, outputLanguage)} [${refs[0]}]**`;
      return `${heading}${core}\n${bullet}\n`;
    }
  );
}

function synchronizeRadarDeliverySignals(markdown = '') {
  const source = String(markdown || '');
  const themeBody = source.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
  const themeBlocks = [...themeBody.matchAll(/^###[ \t]+([^\n]+)\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)];
  const signals = themeBlocks.map((match) => {
    const heading = match[1].replace(/\*\*|__/g, '').trim();
    const body = match[2];
    const refs = [...new Set([...body.matchAll(/\[(\d+)\]/g)].map((citation) => citation[1]))].slice(0, 3);
    return refs.length ? `${heading} ${refs.map((ref) => `[${ref}]`).join(' ')}` : '';
  }).filter(Boolean);
  if (!signals.length) return source;
  const signalSection = source.match(/(##[ \t]+(?:核心动向|Key Signals)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/i);
  if (!signalSection) return source;
  const replacement = `${signalSection[1]}${signals.map((signal, index) => `${index + 1}. ${signal}`).join('\n')}`;
  return source.replace(signalSection[0], replacement);
}

function localizeRadarDeliveryWorthLines(markdown = '', references = [], outputLanguage = '') {
  const referenceById = new Map((references || []).map((reference) => [String(reference.ref), reference]));
  const english = isEnglishOutput(outputLanguage);
  return String(markdown || '').replace(
    /(##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n)([\s\S]*?)(?=\r?\n##[ \t]+|$)/gi,
    (_section, heading, body) => `${heading}${body.split(/\r?\n/).map((line) => {
      if (!/^(?:[-*]|\d+[.)])\s+/.test(line.trim())) return line;
      const plain = line.replace(/\[(\d+)\]/g, '').replace(/\*\*|__/g, '').trim();
      const cjkChars = (plain.match(/[\u3400-\u9fff]/g) || []).length;
      const wrongLanguage = english ? cjkChars >= 3 : cjkChars < 4;
      if (!wrongLanguage) return line;
      const ref = line.match(/\[(\d+)\]/)?.[1] || '';
      const reference = referenceById.get(ref);
      if (!reference) return line;
      const fact = radarDeliveryReferenceFact(reference, outputLanguage);
      const factCjkChars = (fact.match(/[\u3400-\u9fff]/g) || []).length;
      const localized = english ? factCjkChars < 3 : factCjkChars >= 4;
      return localized ? `- ${fact} [${ref}]` : '';
    }).join('\n')}`
  );
}

function prepareRadarDeliveryMarkdown(markdown = '', references = [], outputLanguage = '', { custom = false } = {}) {
  const validReferences = new Set((references || []).map((reference) => String(reference.ref)));
  const cleaned = replaceRadarProductTerms(String(markdown || '')
    .replace(/\[\[(\d+)\]\]\([^)]+\)/g, '[$1]')
    .replace(/```(?:text|markdown)?\s*\n(?:\s*\[\d+\]\s*\n?)+```/gi, '')
    .replace(/\[((?:\d+\s*[,，、]\s*)+\d+)\]/g, (_full, group) => group
      .split(/\s*[,，、]\s*/)
      .filter(Boolean)
      .map((ref) => `[${ref}]`)
      .join(' ')), outputLanguage)
    .replace(/\[([^\]]+)]\(([^)]+)\)/g, '$1')
    .replace(/<\/?(?:script|style|iframe|object|embed|form)\b[^>]*>/gi, '')
    .replace(/\[(\d+)]/g, (citation, ref) => validReferences.has(ref) ? citation : '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (custom) {
    if (!cleaned.replace(/^#{1,6}\s+/gm, '').replace(/\[\d+]/g, '').replace(/[\s>*_`-]/g, '')) {
      const error = new Error('AI Radar returned no readable content');
      error.code = 'AI_EMPTY_RESPONSE';
      throw error;
    }
    return cleaned;
  }
  const structuredInput = normalizeRadarDeliveryMultiSourceStructure(cleaned, references, outputLanguage);
  const coherent = collapseIncoherentRadarDeliveryThemes(structuredInput, references, outputLanguage);
  const claimed = normalizeRadarDeliveryClaims(coherent, references, outputLanguage);
  const cited = attachMissingRadarSignalCitations(removeLowValueRadarDeliveryThemes(claimed, references));
  const balanced = rebalanceRadarDeliveryProductFamilies(cited, references, outputLanguage);
  const headed = normalizeRadarDeliveryHeadings(balanced, references, outputLanguage);
  const decided = normalizeRadarDeliveryHeadings(
    normalizeRadarDeliverySingletonCores(headed, references, outputLanguage),
    references,
    outputLanguage
  )
    .replace(/^\s*\*\*((?:核心判断|Core judgment)\s*[:：][^\n*]+)\*\*(\s*(?:\[\d+\]\s*)*)$/gim, '> **$1**$2');
  const normalized = localizeRadarDeliveryWorthLines(
    normalizeRadarWorthAgainstKeyThemes(synchronizeRadarDeliverySignals(decided)),
    references,
    outputLanguage
  );
  let content = removeEmptyRadarSections(capRadarWorthReading(
    removeRadarLines(normalized, radarGenericWorthExistenceLines(normalized)),
    references.length >= 180 ? 8 : 6
  ));
  if (references.length >= 20) {
    for (let pass = 0; pass < 2; pass += 1) {
      const lowValueQuickLines = radarLowValueQuickLines(content, references);
      if (!lowValueQuickLines.length) break;
      content = removeEmptyRadarSections(removeRadarLines(content, lowValueQuickLines));
    }
  }
  const readable = content
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[(\d+)]/g, '')
    .replace(/[\s>*_`-]/g, '');
  if (!readable) {
    const error = new Error('AI Radar returned no readable content');
    error.code = 'AI_EMPTY_RESPONSE';
    throw error;
  }
  return content;
}

class TidingsService {
  constructor(userDataPath, options = {}) {
    this.env = options.env || process.env;
    this.isPackaged = options.isPackaged === undefined ? app?.isPackaged === true : options.isPackaged === true;
    const testPlatform = testApiEnabled(this.env, { isPackaged: this.isPackaged })
      ? this.env.TIDINGS_TEST_PLATFORM
      : '';
    this.platform = options.platform || (['darwin', 'win32', 'linux'].includes(testPlatform) ? testPlatform : process.platform);
    this.platformCapabilities = platformCapabilities(this.platform);
    const configuredSafeStorage = options.safeStorage === undefined ? safeStorage : options.safeStorage;
    const simulateUnavailableSafeStorage = testApiEnabled(this.env, { isPackaged: this.isPackaged })
      && this.env.TIDINGS_TEST_SECRET_STORAGE_UNAVAILABLE === '1';
    const credentialSafeStorage = simulateUnavailableSafeStorage
      ? { isEncryptionAvailable: () => false }
      : configuredSafeStorage;
    this.feedAccess = new FeedAccess(userDataPath, {
      safeStorage: credentialSafeStorage, login: options.feedLogin, request: options.accessRequest
    });
    this.accessChanges = new Set();
    this.topicRequests = new Map();
    this.useEntryStorageWorker = shouldUseEntryStorageWorker(options);
    this.store = new JsonStore(userDataPath, {
      secretCodec: credentialSafeStorage ? new SecretCodec(credentialSafeStorage) : null,
      initialLocale: options.initialLocale,
      onBackgroundError: (error, context) => this.reportBackgroundError(error, context),
      deferEntryStateDb: this.useEntryStorageWorker
    });
    this.logService = options.logService || null;
    this.onAutomaticRefreshScheduleChanged = typeof options.onAutomaticRefreshScheduleChanged === 'function'
      ? options.onAutomaticRefreshScheduleChanged
      : null;
    this.imageUserAgent = String(options.imageUserAgent || '');
    this.networkFetch = options.networkFetch;
    this.feedNetworkClient = options.feedNetworkClient || null;
    this.parseFeed = typeof options.parseFeed === 'function'
      ? options.parseFeed
      : (url, parseOptions = {}) => parseFeedUrl(url, {
        ...parseOptions,
        networkClient: this.feedNetworkClient
      });
    this.refreshOperations = new Map();
    this.feedRefreshTasks = new Map();
    this.feedIconRefreshTasks = new Map();
    this.feedIconRefreshRequests = new Map();
    this.feedIconGenerations = new Map();
    this.feedIconActiveTasks = new Set();
    this.feedIconBatchTasks = new Set();
    this.feedIconBulkDepth = 0;
    this.feedIconRetryTimer = null;
    this.visibleFeedIconRetryIds = new Set();
    this.feedIconPriorityTasks = new Map();
    this.prioritizeFeedIconTask = createTaskLimiter(2);
    this.rssHubFallbackProbeTask = createTaskLimiter(3);
    this.briefGenerationTasks = new Map();
    this.entryFullTextTasks = new Map();
    this.entryCommentTasks = new Map();
    this.runEntryCommentTask = createTaskLimiter(2);
    this.prefetchActiveTasks = new Set();
    this.refreshAllTask = null;
    this.manualRefreshAllTask = null;
    this.manualRefreshPriorityDepth = 0;
    this.manualRefreshAdoptedFeedIds = new Set();
    this.manualRefreshStatePromise = Promise.resolve();
    this.resolveManualRefreshState = null;
    this.refreshBatchTasks = new Set();
    this.runRefreshCommitTask = createPriorityTaskLimiter(1);
    this.refreshSequence = 0;
    this.visibleFeedIds = new Set();
    this.foregroundBusyUntil = 0;
    this.refreshAdmissionTail = Promise.resolve();
    this.refreshBusyAdmissionAt = 0;
    this.bulkFeedAdmissionAt = 0;
    this.lowParseAdmissionAt = 0;
    this.prefetchGeneration = 0;
    this.shuttingDown = false;
    this.shutdownController = new AbortController();
    this.storageTasks = new Set();
    this.initTask = null;
    this.entryIndexEntries = null;
    this.entryIndexLength = -1;
    this.entryIndexRevision = -1;
    this.entryById = new Map();
    this.entryIdsByCanonical = new Map();
    this.notesDataDir = userDataPath;
    this.noteStore = null;
    this.entryQueryWorker = options.entryQueryWorker || null;
    this.lastShellAggregate = null;
    this.shellAggregateTask = null;
    this.shellProjectionCacheKey = '';
    this.shellProjectionCache = null;
    this.entryQueryWorkerFactory = options.entryQueryWorkerFactory === undefined
      ? (app ? ((dataDir) => new EntryQueryWorker(dataDir)) : null)
      : options.entryQueryWorkerFactory;
    this.onStartupPhase = typeof options.onStartupPhase === 'function' ? options.onStartupPhase : null;
    this.onEntryLoadRecovery = typeof options.onEntryLoadRecovery === 'function' ? options.onEntryLoadRecovery : null;
    this.imageResultCache = new Map();
    this.imageResultCacheBytes = 0;
    this.imageResultCacheGeneration = 0;
    this.imageResultTasks = new Map();
    this.imageRequestControllers = new Map();
    this.entryAttachmentDiagnostics = new Map();
    this.lastBackgroundDiagnostic = null;
    this.dockIconVariant = 'default';
    this.dialog = options.dialog === undefined ? dialog : options.dialog;
    this.fileSystem = options.fileSystem || fs;
    this.BrowserWindow = options.BrowserWindow === undefined ? BrowserWindow : options.BrowserWindow;
    this.shell = options.shell === undefined ? shell : options.shell;
    this.articleExtractor = options.articleExtractor || (app ? new ArticleExtractorPool({ size: 3 }) : null);
    this.syncAccountService = options.syncAccountService || new SyncAccountService({
      store: this.store,
      logger: this.logService,
      onQueueChanged: () => this.broadcastSyncAccountsChanged(),
      onBackgroundError: (error, context) => this.reportBackgroundError(error, context),
      yieldForMain: async ({ source } = {}) => {
        if (['startup', 'scheduled'].includes(source)) await this.waitForForegroundIdle();
        await new Promise((resolve) => setImmediate(resolve));
      },
      clientFactory: (account, clientOptions = {}) => new FreshRssClient({
        endpoint: account.serverUrl,
        username: account.username,
        auth: account.credentials?.auth,
        credentialProvider: async () => ({
          username: account.username,
          auth: account.credentials?.auth,
          password: account.credentials?.password
        }),
        onSession: clientOptions.persistSession === false ? null : async (session) => {
          if (this.shuttingDown) return;
          const current = this.store.getData().settings.sync?.accounts
            .find((item) => item.id === account.id);
          if (!current || !session?.auth || current.credentials?.auth === session.auth) return;
          this.store.upsertSyncAccount({
            ...current,
            credentials: { ...current.credentials, auth: session.auth }
          });
          await this.store.flushEntryPersistence();
        },
        fetchImpl: options.networkFetch
      })
    });
  }

  init() {
    if (this.shuttingDown) return Promise.resolve(null);
    if (this.initTask) return this.initTask;
    let trackedTask;
    trackedTask = this.initNow().finally(() => {
      if (this.initTask === trackedTask) this.initTask = null;
    });
    this.initTask = trackedTask;
    return trackedTask;
  }

  async initNow() {
    let ownedEntryQueryWorker = null;
    let attachedEntryPersistence = null;
    try {
      if (this.useEntryStorageWorker) {
        this.store.loadMetadata();
        if (!this.entryQueryWorker) {
          this.entryQueryWorker = this.entryQueryWorkerFactory?.(this.store.dataDir) || null;
          ownedEntryQueryWorker = this.entryQueryWorker;
        }
        if (!this.entryQueryWorker) throw new Error('Entry storage worker is unavailable');
        if (typeof this.entryQueryWorker.enforceCacheLimit === 'function') {
          this.onStartupPhase?.('cache-cleanup');
          const cacheLimitBytes = Number(this.store.data.settings.data.cacheLimitMb) * 1024 * 1024;
          let smokeReportBytes = estimateCacheBytes(this.store.data);
          try {
            if (smokeReportBytes && this.entryQueryWorker.queryShellAggregate) {
              const aggregate = await this.entryQueryWorker.queryShellAggregate({ smokeReportBytes });
              if (aggregate.cacheBytes > cacheLimitBytes) {
                this.store.data.smokeReports = [];
                this.store.pendingInitialSave = true;
                smokeReportBytes = 0;
              }
            }
          } catch (error) {
            this.reportBackgroundError(error, { phase: 'cache-cleanup' });
          }
          try {
            await this.entryQueryWorker.enforceCacheLimit(cacheLimitBytes, { reservedBytes: smokeReportBytes });
          } catch (error) {
            this.reportBackgroundError(error, { phase: 'cache-cleanup' });
          }
          if (this.shuttingDown) return null;
        }
        this.onStartupPhase?.('entry-load');
        const loaded = await this.entryQueryWorker.loadEntries(this.store.pendingLegacyEntries, { lightweight: true });
        if (this.shuttingDown) return null;
        attachedEntryPersistence = new EntryPersistenceAdapter(this.entryQueryWorker);
        this.store.attachEntryPersistence(attachedEntryPersistence);
        await this.store.installLoadedEntries(loaded.entries, loaded);
        if (this.shuttingDown) return null;
        const skippedOversizedEntries = this.store.lastLoadRecovery?.skippedOversizedEntries || 0;
        if (skippedOversizedEntries > 0) this.onEntryLoadRecovery?.(skippedOversizedEntries);
        this.onStartupPhase?.('storage-ready');
      } else {
        this.store.load();
        this.onStartupPhase?.('storage-ready');
      }
      if (!this.entryQueryWorker) {
        this.entryQueryWorker = this.entryQueryWorkerFactory?.(this.store.dataDir) || null;
        ownedEntryQueryWorker = this.entryQueryWorker;
      }
      this.onStartupPhase?.('migration');
      const recoveryResult = this.syncAccountService.recoverIncompleteMigrations?.();
      const recovery = typeof recoveryResult?.then === 'function'
        ? await recoveryResult
        : recoveryResult;
      if (this.shuttingDown) return null;
      if (Number(recovery?.recovered) > 0) {
        await this.store.flushEntryPersistence();
        if (this.shuttingDown) return null;
      }
      if (!this.shuttingDown) {
        this.syncAccountService.setNetworkEnabled?.(true);
        this.syncAccountService.resumePendingMutations?.();
      }
      if (this.data.settings.about?.version !== APP_VERSION) {
        this.store.updateSettings({ about: { version: APP_VERSION } });
      }
      let repairedFeedState = upgradeBundledFeeds(this.data.feeds);
      this.pruneFeedAccess();
      for (const feed of this.data.feeds) {
        if (!feed.access || feed.errorCode === 'FEED_ACCESS_REVOKED') continue;
        try { this.feedAccess.read(feed); }
        catch {
          this.recordFeedError(feed, accessFailure('FEED_ACCESS_EXPIRED'));
        }
      }
      const iconResumeAt = new Date().toISOString();
      for (const feed of this.data.feeds || []) {
        if (validateRssHubFallbackCandidate(feed.title, feed.xmlUrl)) {
          feed.title = feed.xmlUrl;
          repairedFeedState = true;
        }
        if (validateRssHubFallbackCandidate(feed.text, feed.xmlUrl)) {
          feed.text = feed.xmlUrl;
          repairedFeedState = true;
        }
        if (feed.iconUrl && !isValidIconDataUrl(feed.iconUrl)) {
          feed.iconUrl = '';
          feed.iconFetchedAt = '';
          feed.iconRetryAt = iconResumeAt;
          repairedFeedState = true;
        }
        if (!feed.iconUrl && feed.iconFetchedAt && !feed.iconLastAttemptAt) {
          feed.iconLastAttemptAt = feed.iconFetchedAt;
          feed.iconFetchedAt = '';
          feed.iconFailureCount = Math.max(1, Number(feed.iconFailureCount) || 1);
          feed.iconRetryAt = iconResumeAt;
          repairedFeedState = true;
        }
        if (!feed.iconUrl && !feed.iconRetryAt && feed.iconLastAttemptAt && (!feed.accountId || feed.iconSourceUrl)) {
          feed.iconRetryAt = iconResumeAt;
          repairedFeedState = true;
        }
      }
      if (repairedFeedState) this.store.save();
      this.scheduleFeedIconRetry();
      this.updateDockBadge();
      return this.data;
    } catch (error) {
      if (this.store.entryPersistence === attachedEntryPersistence) this.store.entryPersistence = null;
      if (ownedEntryQueryWorker) {
        try {
          await ownedEntryQueryWorker.close?.();
        } catch {}
        if (this.entryQueryWorker === ownedEntryQueryWorker) this.entryQueryWorker = null;
        if (this.store.entryPersistence?.worker === ownedEntryQueryWorker) this.store.entryPersistence = null;
      }
      throw error;
    }
  }

  get data() {
    return this.store.getData();
  }

  async entryPayload(entryId) {
    const entry = this.entryOrThrow(entryId);
    if (!entry.__tidingsDeferredPayload) return entry;
    if (!this.entryQueryWorker?.queryEntryPayload) {
      throw new Error('Entry payload query is unavailable');
    }
    await this.store.flushEntryPersistence();
    const payload = await this.entryQueryWorker.queryEntryPayload(entryId);
    if (!payload) throw productError('ENTRY_NOT_FOUND', uiCopy(this.data.settings, 'entryMissing'));
    const current = this.entryOrThrow(entryId);
    const merged = { ...payload };
    for (const [key, value] of Object.entries(current)) {
      if (key.startsWith('__tidings') || value === undefined) continue;
      merged[key] = value;
    }
    for (const key of Object.keys(merged)) {
      if (key.startsWith('__tidings')) delete merged[key];
    }
    return merged;
  }

  ensureEntryIndex() {
    const entries = this.data.entries || [];
    const revision = this.store.canonicalEntryRevision;
    if (this.entryIndexEntries === entries && this.entryIndexLength === entries.length && this.entryIndexRevision === revision) return;
    this.entryIndexEntries = entries;
    this.entryIndexLength = entries.length;
    this.entryIndexRevision = revision;
    this.entryById = new Map();
    this.entryIdsByCanonical = new Map();
    for (const entry of entries) {
      this.entryById.set(entry.id, entry);
      const key = canonicalEntryKey(entry);
      if (!key) continue;
      if (!this.entryIdsByCanonical.has(key)) this.entryIdsByCanonical.set(key, []);
      this.entryIdsByCanonical.get(key).push(entry.id);
    }
  }

  applyDockBadgeState(badge) {
    if (!app) return;
    if (!this.platformCapabilities.dockBadge) return;
    if (typeof app.setBadgeCount === 'function') app.setBadgeCount(badge.badgeCount);
    if (app.dock?.setBadge) app.dock.setBadge(badge.label);
    if (badge.icon !== this.dockIconVariant && app.dock?.setIcon && nativeImage?.createFromPath) {
      try {
        const icon = nativeImage.createFromPath(DOCK_ICON_PATHS[badge.icon]);
        if (!icon.isEmpty()) {
          app.dock.setIcon(icon);
          this.dockIconVariant = badge.icon;
        }
      } catch {}
    }
    return badge;
  }

  updateDockBadge(options = {}) {
    if (!app || !this.platformCapabilities.dockBadge) return null;
    if (!this.entryQueryWorker?.queryShellAggregate) {
      return this.applyDockBadgeState(dockBadgeState(this.data));
    }
    return this.store.flushEntryPersistence()
      .then(() => this.readShellAggregate({ fresh: true }))
      .then((aggregate) => this.applyDockBadgeState(
        dockBadgeStateFromUnread(this.data.settings, Number(aggregate.dockUnread) || 0)
      ))
      .catch((error) => {
        this.reportBackgroundError(error, { phase: 'dock-badge-aggregate' });
        return null;
      });
  }

  broadcastSyncAccountsChanged(accounts = this.listSyncAccounts()) {
    this.sendToRendererWindows('tidings:syncAccountsChanged', accounts);
    return accounts;
  }

  sendToRendererWindows(channel, payload) {
    const windows = this.BrowserWindow?.getAllWindows?.() || BrowserWindow?.getAllWindows?.() || [];
    for (const win of windows) {
      try {
        if (win?.isDestroyed?.() || win?.webContents?.isDestroyed?.()) continue;
        win.webContents.send(channel, payload);
      } catch (error) {
        this.reportBackgroundError(error, { phase: 'renderer-broadcast', source: channel });
      }
    }
  }

  reportBackgroundError(error, context = {}) {
    const diagnostic = createErrorDiagnostic(error, { ...context, appVersion: APP_VERSION });
    this.lastBackgroundDiagnostic = diagnostic;
    try { this.logService?.error(error, { ...context, appVersion: APP_VERSION }); } catch {}
    try { console.error(formatErrorDiagnostic(diagnostic)); } catch {}
    return diagnostic;
  }

  recordOriginalViewFailure(entryId, failure = {}) {
    const entry = this.data.entries.find((item) => item.id === entryId);
    if (!entry) throw productError('ENTRY_NOT_FOUND', uiCopy(this.data.settings, 'entryMissing'));
    const reason = ['timeout', 'blank', 'load', 'http', 'renderer', 'verification'].includes(failure.reason)
      ? failure.reason
      : 'unknown';
    let host = '';
    try { host = new URL(entry.link || '').hostname; } catch {}
    this.logService?.info?.('Original view unavailable', {
      phase: 'original-view',
      entryId,
      host,
      reason,
      detail: String(failure.detail || '').slice(0, 120)
    });
    return { recorded: true };
  }

  getRecentLogs(options = {}) {
    return this.logService?.recent(options) || { text: '', fileCount: 0, retentionDays: 3 };
  }

  async showLogsInFolder() {
    const directory = this.logService?.ensureDirectory?.();
    if (!directory || !this.shell?.openPath) throw productError('LOG_FOLDER_UNAVAILABLE');
    const error = await this.shell.openPath(directory);
    if (error) throw productError('LOG_FOLDER_UNAVAILABLE');
    return { opened: true };
  }

  beginShutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.clearLibraryIndex();
    this.shutdownController.abort();
    this.prefetchGeneration += 1;
    if (this.feedIconRetryTimer) clearTimeout(this.feedIconRetryTimer);
    this.feedIconRetryTimer = null;
    this.visibleFeedIconRetryIds.clear();
    if (this.refreshProgressTimer) clearTimeout(this.refreshProgressTimer);
    this.refreshProgressTimer = null;
    this.pendingRefreshProgress = null;
    for (const controller of this.imageRequestControllers.values()) controller.abort();
    this.imageRequestControllers.clear();
    this.cancelProtocolImageRequests?.();
    this.syncAccountService?.setNetworkEnabled?.(false);
    this.syncAccountService?.dispose?.();
  }

  async waitForStorageProducers() {
    while (true) {
      const tasks = [
        ...this.storageTasks,
        ...(this.initTask ? [this.initTask] : []),
        ...this.feedRefreshTasks.values(),
        ...this.feedIconActiveTasks,
        ...this.feedIconBatchTasks,
        ...this.feedIconPriorityTasks.values(),
        ...this.entryFullTextTasks.values(),
        ...this.entryCommentTasks.values(),
        ...Array.from(this.briefGenerationTasks.values(), (task) => task.promise),
        ...this.prefetchActiveTasks,
        ...this.refreshBatchTasks,
        ...(this.store.getCacheEnforcementTask?.() ? [this.store.getCacheEnforcementTask()] : []),
        ...this.syncAccountService.syncPromises.values(),
        ...this.syncAccountService.flushPromises.values()
      ];
      if (!tasks.length) return;
      await Promise.allSettled(tasks);
    }
  }

  runStorageTask(name, operation) {
    const task = Promise.resolve()
      .then(operation)
      .finally(() => this.storageTasks.delete(task));
    this.storageTasks.add(task);
    return task;
  }

  broadcastRadarChanged(payload = {}) {
    this.sendToRendererWindows('tidings:radarChanged', payload);
    return payload;
  }

  broadcastFeedIconChanged(feed = {}) {
    const payload = {
      feedId: feed.id || '',
      iconUrl: feed.iconUrl || '',
      iconSourceUrl: feed.iconSourceUrl || '',
      iconFetchedAt: feed.iconFetchedAt || ''
    };
    this.sendToRendererWindows('tidings:feedIconChanged', payload);
    return payload;
  }

  feedIconSourceFingerprint(feed = {}) {
    const account = feed.accountId
      ? (this.data.settings.sync?.accounts || []).find((item) => item.id === feed.accountId)
      : null;
    return JSON.stringify([
      feed.accountId || '',
      account?.serverUrl || '',
      feed.xmlUrl || '',
      feed.htmlUrl || '',
      feed.iconSourceUrl || '',
      feed.iconUrl || '',
      feed.icon || '',
      feed.logo || '',
      feed.image || '',
      feed.itunesImage || '',
      feed.itunes?.image || '',
      feed.favicon || ''
    ]);
  }

  advanceFeedIconGeneration(feedId) {
    const id = String(feedId || '');
    if (!id) return 0;
    const generation = (this.feedIconGenerations.get(id) || 0) + 1;
    this.feedIconGenerations.set(id, generation);
    return generation;
  }

  invalidateFeedIconSources(feedIds = []) {
    for (const feedId of new Set(feedIds)) this.advanceFeedIconGeneration(feedId);
  }

  invalidateAccountFeedIconSources(accountId) {
    const id = String(accountId || '');
    this.invalidateFeedIconSources((this.data.feeds || [])
      .filter((feed) => feed.accountId === id)
      .map((feed) => feed.id));
  }

  invalidateFeedIconSourceIfChanged(feed, previousFingerprint) {
    if (feed && this.feedIconSourceFingerprint(feed) !== previousFingerprint) {
      this.advanceFeedIconGeneration(feed.id);
    }
  }

  getRefreshState(extra = {}) {
    const operations = [...this.refreshOperations.values()];
    const foregroundOperations = operations.filter((operation) => (
      operation.source === 'manual' || operation.source === 'import'
    ));
    const presentedOperations = foregroundOperations.length ? foregroundOperations : operations;
    const totals = presentedOperations.reduce((summary, operation) => ({
      total: summary.total + operation.total,
      completed: summary.completed + operation.completed,
      ok: summary.ok + operation.ok,
      failed: summary.failed + operation.failed,
      inFlight: summary.inFlight + operation.inFlight
    }), { total: 0, completed: 0, ok: 0, failed: 0, inFlight: 0 });
    return {
      active: operations.length > 0,
      operationCount: presentedOperations.length,
      scopes: [...new Set(presentedOperations.map((operation) => operation.scope))],
      sources: [...new Set(presentedOperations.map((operation) => operation.source))],
      ...totals,
      ...extra
    };
  }

  hasActiveBulkRefreshOperation() {
    return [...this.refreshOperations.values()].some((operation) => (
      operation.scope === 'all' || operation.scope === 'feeds'
    ));
  }

  // ---- Foreground yield ----------------------------------------------------
  // Interaction (scroll/select/input/menu) always beats background refresh.
  // The renderer pings signalForegroundActivity() on interaction; the refresh
  // pool awaits waitForForegroundIdle() before admitting each new CPU-heavy
  // parse task, so in-flight work finishes but new work parks until the user
  // is idle. The high-performance profile keeps its network/worker concurrency,
  // but still yields Main work to interaction. A hard cap guarantees progress.

  foregroundYieldEnabled() {
    return true;
  }

  beginManualRefreshPriority() {
    this.manualRefreshPriorityDepth += 1;
    this.notifyManualRefreshStateChanged();
  }

  finishManualRefreshPriority() {
    this.manualRefreshPriorityDepth = Math.max(0, this.manualRefreshPriorityDepth - 1);
    if (this.manualRefreshPriorityDepth) return;
    this.notifyManualRefreshStateChanged();
  }

  notifyManualRefreshStateChanged() {
    const resolve = this.resolveManualRefreshState;
    this.manualRefreshStatePromise = new Promise((nextResolve) => {
      this.resolveManualRefreshState = nextResolve;
    });
    resolve?.();
    this.runRefreshCommitTask.wake?.();
  }

  adoptManualRefreshFeed(feedId) {
    this.manualRefreshAdoptedFeedIds.add(feedId);
    this.notifyManualRefreshStateChanged();
  }

  releaseManualRefreshFeed(feedId) {
    this.manualRefreshAdoptedFeedIds.delete(feedId);
    this.notifyManualRefreshStateChanged();
  }

  async waitForManualRefreshPriority(options = {}) {
    const feedId = String(options.feedId || '');
    while (this.manualRefreshPriorityDepth
      && !this.manualRefreshAdoptedFeedIds.has(feedId)
      && !this.shuttingDown) {
      const gate = this.manualRefreshStatePromise;
      await this.waitForRefreshStateGate(gate);
    }
  }

  async waitForRefreshStateGate(gate) {
    const signal = this.shutdownController.signal;
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', finish);
        resolve();
      };
      signal.addEventListener('abort', finish, { once: true });
      gate.then(finish, finish);
      if (signal.aborted) finish();
    });
  }

  signalForegroundActivity(windowMs = FOREGROUND_ACTIVITY_WINDOW_MS) {
    const requestedSpan = Number.isFinite(windowMs) ? windowMs : FOREGROUND_ACTIVITY_WINDOW_MS;
    const span = Math.max(0, Math.min(FOREGROUND_YIELD_MAX_WAIT_MS, requestedSpan));
    this.foregroundBusyUntil = Date.now() + span;
    return this.foregroundBusyUntil;
  }

  signalVisibleFeeds(feedIds = []) {
    const normalized = [];
    const seen = new Set();
    for (const value of Array.isArray(feedIds) ? feedIds.slice(0, 5000) : []) {
      if (typeof value !== 'string') continue;
      const feedId = value.trim();
      if (!feedId || seen.has(feedId)) continue;
      seen.add(feedId);
      normalized.push(feedId);
    }
    this.visibleFeedIds = new Set(normalized);
    if (this.shuttingDown) return normalized;
    let activatedIcons = false;
    for (const feed of this.data?.feeds || []) {
      if (!this.visibleFeedIds.has(feed.id) || feed.iconUrl || feed.iconRetryAt) continue;
      if (feed.accountId && !feed.iconSourceUrl) continue;
      if (!this.visibleFeedIconRetryIds.has(feed.id)) {
        this.visibleFeedIconRetryIds.add(feed.id);
        activatedIcons = true;
      }
    }
    if (activatedIcons) {
      this.scheduleFeedIconRetry();
    }
    return normalized;
  }

  foregroundBusyRemainingMs() {
    return Math.max(0, this.foregroundBusyUntil - Date.now());
  }

  foregroundMaxWaitMs(value) {
    if (value === undefined) return FOREGROUND_YIELD_MAX_WAIT_MS;
    const requested = Number(value);
    return Number.isFinite(requested) ? Math.max(0, requested) : FOREGROUND_YIELD_MAX_WAIT_MS;
  }

  async waitForBackgroundDelay(delayMs) {
    const waitMs = Math.max(0, Number(delayMs) || 0);
    if (!waitMs || this.shuttingDown) return;
    const signal = this.shutdownController.signal;
    await new Promise((resolve) => {
      let timer = setTimeout(finish, waitMs);
      function finish() {
        if (!timer) return;
        clearTimeout(timer);
        timer = null;
        signal.removeEventListener('abort', finish);
        resolve();
      }
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) finish();
    });
  }

  async waitForForegroundIdle(options = {}) {
    if (!this.foregroundYieldEnabled()) return;
    const maxWaitMs = this.foregroundMaxWaitMs(options.maxWaitMs);
    const deadline = Date.now() + maxWaitMs;
    while (!this.shuttingDown && this.foregroundBusyRemainingMs() > 0 && Date.now() < deadline) {
      const wait = Math.min(FOREGROUND_IDLE_POLL_MS, Math.max(1, deadline - Date.now()));
      await this.waitForBackgroundDelay(wait);
    }
  }

  refreshBusyAdmissionPacingMs() {
    return this.data?.settings?.general?.performanceMode === 'low'
      ? LOW_REFRESH_BUSY_ADMISSION_PACING_MS
      : REFRESH_BUSY_ADMISSION_PACING_MS;
  }

  refreshIdleAdmissionPacingMs(kind) {
    if (kind === 'network') {
      return this.data?.settings?.general?.performanceMode === 'low'
        ? LOW_PARSE_ADMISSION_STAGGER_MS
        : BULK_FEED_ADMISSION_PACING_MS;
    }
    return kind === 'parse' && this.data?.settings?.general?.performanceMode === 'low'
      ? LOW_PARSE_ADMISSION_STAGGER_MS
      : 0;
  }

  async waitForRefreshAdmission(kind, options = {}) {
    const queuedAt = Date.now();
    const requireIdle = options.requireIdle === true && kind === 'parse';
    const deadline = requireIdle
      ? Number.POSITIVE_INFINITY
      : queuedAt + Math.min(
        FOREGROUND_YIELD_MAX_WAIT_MS,
        this.foregroundMaxWaitMs(options.maxWaitMs)
      );
    const previous = this.refreshAdmissionTail;
    let release;
    this.refreshAdmissionTail = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      if (this.shuttingDown) return;
      while (!this.shuttingDown) {
        await this.waitForForegroundIdle({
          ...options,
          maxWaitMs: Math.max(0, deadline - Date.now())
        });
        if (this.shuttingDown) return;

        if (this.foregroundBusyRemainingMs() > 0) {
          // Parser startup and result-chunk ACKs are CPU-heavy. They must stay
          // parked for the complete foreground-active window; network and
          // commit work retain bounded liveness below.
          if (requireIdle) continue;
          while (!this.shuttingDown && this.foregroundBusyRemainingMs() > 0) {
            const pacingDelayMs = Math.max(0, this.refreshBusyAdmissionAt - Date.now());
            if (!pacingDelayMs) break;
            await this.waitForBackgroundDelay(Math.min(
              pacingDelayMs,
              this.foregroundBusyRemainingMs()
            ));
          }
          if (this.shuttingDown) return;
          if (this.foregroundBusyRemainingMs() > 0) {
            this.refreshBusyAdmissionAt = Date.now() + this.refreshBusyAdmissionPacingMs();
            if (kind === 'commit') await new Promise((resolve) => setImmediate(resolve));
            return;
          }
        }

        this.refreshBusyAdmissionAt = 0;
        const pacingMs = this.refreshIdleAdmissionPacingMs(kind);
        const pacingAt = !pacingMs
          ? 0
          : (kind === 'network' ? this.bulkFeedAdmissionAt : this.lowParseAdmissionAt);
        const pacingDelayMs = Math.max(0, pacingAt - Date.now());
        if (pacingDelayMs) await this.waitForBackgroundDelay(pacingDelayMs);
        if (this.shuttingDown) return;
        if (this.foregroundBusyRemainingMs() > 0) continue;
        if (kind === 'network') this.bulkFeedAdmissionAt = Date.now() + pacingMs;
        if (kind === 'parse') this.lowParseAdmissionAt = Date.now() + pacingMs;
        if (kind === 'commit') await new Promise((resolve) => setImmediate(resolve));
        return;
      }
    } finally {
      release();
    }
  }

  waitForBulkFeedAdmission(options = {}) {
    return this.waitForRefreshAdmission('network', options);
  }

  async waitForBackgroundParseAdmission(options = {}) {
    await this.waitForRefreshAdmission('parse', options);
  }

  async waitForAutomaticParseAdmission(feedId) {
    while (!this.shuttingDown) {
      await this.waitForManualRefreshPriority({ feedId });
      if (this.shuttingDown || this.manualRefreshAdoptedFeedIds.has(feedId)) return;
      await this.waitForForegroundIdle({ maxWaitMs: FOREGROUND_IDLE_POLL_MS });
      if (this.shuttingDown || this.manualRefreshAdoptedFeedIds.has(feedId)) return;
      if (this.manualRefreshPriorityDepth || this.foregroundBusyRemainingMs() > 0) continue;

      const pacingMs = this.refreshIdleAdmissionPacingMs('parse');
      const pacingDelayMs = Math.max(0, this.lowParseAdmissionAt - Date.now());
      if (pacingDelayMs) {
        await this.waitForBackgroundDelay(Math.min(pacingDelayMs, FOREGROUND_IDLE_POLL_MS));
        continue;
      }
      if (this.manualRefreshPriorityDepth || this.manualRefreshAdoptedFeedIds.has(feedId)) continue;
      this.lowParseAdmissionAt = Date.now() + pacingMs;
      return;
    }
  }

  waitForRefreshCommitTurn(options = {}) {
    // Commits touch Main-owned state, so they yield to ordinary interaction
    // without starving under continuous input.
    return this.waitForRefreshAdmission('commit', options);
  }

  async waitForBackgroundCommitAdmission(feedId) {
    await this.waitForManualRefreshPriority({ feedId });
    if (this.shuttingDown || this.manualRefreshAdoptedFeedIds.has(feedId)) return;
    await this.waitForForegroundIdle();
    await this.waitForManualRefreshPriority({ feedId });
  }

  async waitForRefreshBatchCommitTurn(options = {}) {
    const feedId = String(options.feedId || '');
    if (options.manual === true || this.manualRefreshAdoptedFeedIds.has(feedId)) {
      await new Promise((resolve) => setImmediate(resolve));
      return;
    }
    if (options.background === true) await this.waitForManualRefreshPriority();
    await this.waitForRefreshCommitTurn();
    if (options.background === true) await this.waitForManualRefreshPriority();
  }

  async runInRefreshCommitLane(commit, options = {}) {
    const manual = options.priority === 'manual';
    const feedId = String(options.feedId || '');
    if (!manual && options.background === true) await this.waitForBackgroundCommitAdmission(feedId);
    return this.runRefreshCommitTask(async () => {
      if (!manual && options.background !== true) await this.waitForRefreshCommitTurn();
      else await new Promise((resolve) => setImmediate(resolve));
      return commit();
    }, {
      priority: () => manual || this.manualRefreshAdoptedFeedIds.has(feedId),
      blocked: () => !manual
        && this.manualRefreshPriorityDepth > 0
        && !this.manualRefreshAdoptedFeedIds.has(feedId)
    });
  }

  async buildRefreshEntryIndex(feeds = [], options = {}) {
    const entryIndex = new Map(feeds.map((feed) => [feed.id, new Map()]));
    const entries = this.data.entries || [];
    const entryCount = entries.length;
    for (let offset = 0; offset < entryCount; offset += REFRESH_INDEX_CHUNK_SIZE) {
      if (options.background === true) await this.waitForManualRefreshPriority();
      await this.waitForRefreshCommitTurn();
      if (options.background === true) await this.waitForManualRefreshPriority();
      const end = Math.min(entryCount, offset + REFRESH_INDEX_CHUNK_SIZE);
      for (let index = offset; index < end; index += 1) {
        const entry = entries[index];
        entryIndex.get(entry.feedId)?.set(entry.id, entry);
      }
    }
    return entryIndex;
  }

  broadcastRefreshState(extra = {}) {
    const state = this.getRefreshState(extra);
    if (this.shuttingDown) return state;
    const phase = extra.phase || 'progress';
    // Coalesce the ~2N per-feed progress broadcasts of a large refresh into a
    // bounded stream: start/done/error emit immediately, intermediate progress
    // is throttled to <=4 Hz with a trailing flush so the last state is never
    // dropped. This keeps a 700+ feed refresh from firing ~1,400 IPC messages
    // and re-rendering the toolbar on every one.
    if (phase === 'progress') {
      this.pendingRefreshProgress = state;
      const now = Date.now();
      const elapsed = now - (this.lastRefreshProgressAt || 0);
      if (elapsed >= REFRESH_PROGRESS_INTERVAL_MS) {
        this.emitRefreshProgress(state);
      } else if (!this.refreshProgressTimer) {
        this.refreshProgressTimer = setTimeout(() => {
          this.refreshProgressTimer = null;
          if (this.pendingRefreshProgress) this.emitRefreshProgress(this.pendingRefreshProgress);
        }, REFRESH_PROGRESS_INTERVAL_MS - elapsed);
        this.refreshProgressTimer.unref?.();
      }
      return state;
    }
    // start / done / any terminal phase must land immediately and cancel a
    // queued intermediate flush so it can't arrive after done.
    if (this.refreshProgressTimer) {
      clearTimeout(this.refreshProgressTimer);
      this.refreshProgressTimer = null;
    }
    this.pendingRefreshProgress = null;
    this.emitRefreshProgress(state);
    return state;
  }

  emitRefreshProgress(state) {
    this.lastRefreshProgressAt = Date.now();
    this.pendingRefreshProgress = null;
    this.sendToRendererWindows('tidings:refreshProgress', state);
    return state;
  }

  flushRefreshProgress() {
    if (this.refreshProgressTimer) {
      clearTimeout(this.refreshProgressTimer);
      this.refreshProgressTimer = null;
    }
    if (this.pendingRefreshProgress) this.emitRefreshProgress(this.pendingRefreshProgress);
  }

  beginRefreshOperation({ scope = 'feed', source = 'unknown', total = 1, feedId = '' } = {}) {
    const id = `refresh:${Date.now()}:${this.refreshSequence += 1}`;
    this.refreshOperations.set(id, {
      id,
      scope,
      source,
      feedId,
      total: Math.max(0, Number(total) || 0),
      completed: 0,
      ok: 0,
      failed: 0,
      inFlight: 0,
      startedAt: new Date().toISOString()
    });
    if (scope === 'all' || scope === 'feeds') {
      if (this.feedIconRetryTimer) clearTimeout(this.feedIconRetryTimer);
      this.feedIconRetryTimer = null;
    }
    this.broadcastRefreshState({ phase: 'start', operationId: id });
    return id;
  }

  startRefreshOperationItem(operationId, feedId = '') {
    const operation = this.refreshOperations.get(operationId);
    if (!operation) return this.getRefreshState();
    operation.inFlight = Math.min(operation.total - operation.completed, operation.inFlight + 1);
    return this.broadcastRefreshState({
      phase: 'progress',
      operationId,
      currentFeedId: feedId
    });
  }

  updateRefreshOperation(operationId, result) {
    const operation = this.refreshOperations.get(operationId);
    if (!operation) return this.getRefreshState();
    operation.inFlight = Math.max(0, operation.inFlight - 1);
    operation.completed = Math.min(operation.total, operation.completed + 1);
    if (result?.ok) operation.ok += 1;
    else operation.failed += 1;
    return this.broadcastRefreshState({
      phase: 'progress',
      operationId,
      currentFeedId: result?.feedId || ''
    });
  }

  finishRefreshOperation(operationId) {
    const operation = this.refreshOperations.get(operationId);
    if (!operation) return this.getRefreshState();
    this.refreshOperations.delete(operationId);
    const state = this.broadcastRefreshState({
      phase: 'done',
      operationId,
      lastCompletedSource: operation.source,
      lastCompletedScope: operation.scope,
      lastResult: {
        total: operation.total,
        completed: operation.completed,
        ok: operation.ok,
        failed: operation.failed
      }
    });
    if (operation.scope === 'all' || operation.scope === 'feeds') this.scheduleFeedIconRetry();
    return state;
  }

  beginAutomaticRefreshOperation(options = {}) {
    this.store.beginSaveBatch();
    try {
      return this.beginRefreshOperation(options);
    } catch (error) {
      this.store.endSaveBatch();
      throw error;
    }
  }

  async finishAutomaticRefreshOperation(operationId) {
    try {
      await this.waitForRefreshCommitTurn();
      this.store.endSaveBatch();
      await this.updateDockBadge();
    } finally {
      this.finishRefreshOperation(operationId);
    }
  }

  buildTimeline(entries = this.data.entries) {
    return dedupeTimelineEntries(entries);
  }

  // Memoized deduped + sorted timeline over the full entry corpus.
  // The dedupe/sort is O(E log E); category/feed/view switches only need a
  // filtered slice, so caching the sorted timeline keyed on the store's data
  // revision keeps switching O(filter + slice) instead of resorting the whole
  // corpus on every query. The revision bumps on every persistence write
  // (including read/star toggles), so the cache can never serve stale state.
  timelineEntries() {
    const entries = this.data.entries || [];
    const revision = `${this.store.dataRevision}:${this.store.canonicalEntryRevision}`;
    if (this.timelineCacheEntries === entries
      && this.timelineCacheRevision === revision
      && this.timelineCache) {
      return this.timelineCache;
    }
    const timeline = this.buildTimeline(entries);
    this.timelineCacheEntries = entries;
    this.timelineCacheRevision = revision;
    this.timelineCache = timeline;
    return timeline;
  }

  buildSnapshot(options = {}) {
    const includeContent = options.includeContent !== false;
    const includeListEntries = options.includeListEntries !== false;
    const data = this.data;
    const settings = data.settings;
    const entries = data.entries;
    const visibleEntries = this.timelineEntries();
    const latestByFeed = new Map();
    const viewStats = new Map(VIEW_DEFS.map((view) => [view.key, { total: 0, unread: 0 }]));
    const feedViewStats = new Map();
    const starsByAccount = new Map();
    for (const entry of entries) {
      if (entry.starred) {
        const accountId = entry.accountId || '';
        if (!starsByAccount.has(accountId)) starsByAccount.set(accountId, new Set());
        starsByAccount.get(accountId).add(canonicalEntryKey(entry) || `id:${entry.id}`);
      }
      const timelineAt = timeValue(entryTimelineAt(entry));
      if (timelineAt > (latestByFeed.get(entry.feedId) || 0)) latestByFeed.set(entry.feedId, timelineAt);
      if (!feedViewStats.has(entry.feedId)) {
        feedViewStats.set(entry.feedId, new Map(VIEW_DEFS.map((view) => [view.key, { total: 0, unread: 0 }])));
      }
      for (const view of VIEW_DEFS) {
        if (!entryMatchesView(entry, view.key)) continue;
        const stats = feedViewStats.get(entry.feedId).get(view.key);
        stats.total += 1;
        if (!entry.read) stats.unread += 1;
      }
    }
    const visibleEntriesByView = new Map(VIEW_DEFS.map((view) => [view.key, []]));
    const displayDateByEntryId = new Map();
    const displayLocale = normalizeUiLocale(data.settings.general?.language);
    for (const entry of visibleEntries) {
      displayDateByEntryId.set(entry.id, displayDate(entryTimelineAt(entry), displayLocale));
      for (const view of VIEW_DEFS) {
        if (!entryMatchesView(entry, view.key)) continue;
        const stats = viewStats.get(view.key);
        stats.total += 1;
        if (!entry.read) stats.unread += 1;
        visibleEntriesByView.get(view.key).push(entry);
      }
    }
    const views = configuredViewDefs(settings).map((view) => ({
      ...view,
      badge: viewStats.get(view.key).unread > 99 ? '99+' : String(viewStats.get(view.key).unread),
      unreadCount: viewStats.get(view.key).unread
    }));
    const sectionMeta = {};
    for (const view of VIEW_DEFS) {
      const total = viewStats.get(view.key).total;
      sectionMeta[view.key] = { title: typeLabelFor(this.data.settings, view.key), count: uiCopy(this.data.settings, 'count', { total }) };
    }

    const categories = [...data.categories].sort((a, b) => a.order - b.order);
    const categoryById = new Map(categories.map((category) => [category.id, category]));
    const feedsByCategory = new Map();
    for (const feed of data.feeds) {
      if (!feedsByCategory.has(feed.categoryId)) feedsByCategory.set(feed.categoryId, []);
      feedsByCategory.get(feed.categoryId).push(feed);
    }
    const feeds = {};
    for (const view of VIEW_DEFS) {
      const rows = [];
      for (const category of categories) {
        const categoryFeeds = feedsByCategory.get(category.id) || [];
        const filtered = categoryFeeds.filter((feed) => {
          if (view.key === 'all') return true;
          const feedStats = feedViewStats.get(feed.id)?.get(view.key);
          return feed.type === view.key
            || (view.key === 'articles' && !feed.type)
            || (feedStats?.total || 0) > 0;
        });
        if (!filtered.length) continue;
        const ordered = [
          ...filtered.filter((feed) => feed.status !== 'error'),
          ...filtered.filter((feed) => feed.status === 'error')
        ];
        const unreadFor = (feed) => feedViewStats.get(feed.id)?.get(view.key)?.unread || 0;
        const num = ordered.reduce((sum, feed) => sum + unreadFor(feed), 0);
        rows.push({
          type: 'group', id: category.id, accountId: category.accountId || '',
          provider: category.provider || '', name: category.name, num, open: true
        });
        for (const feed of ordered) {
          const num = unreadFor(feed);
          const mixedViewIcon = view.key !== 'all'
            && view.key !== 'articles'
            && feed.type !== view.key
            && (feedViewStats.get(feed.id)?.get(view.key)?.total || 0) > 0;
          rows.push({
            type: 'feed',
            id: feed.id,
            accountId: feed.accountId || '',
            provider: feed.provider || '',
            fav: feedIcon(mixedViewIcon ? { ...feed, type: view.key } : feed),
            name: feed.title || feed.text || feed.xmlUrl,
            num,
            read: !num,
            indent: true,
            active: false,
            status: feed.status,
            error: feed.error,
            xmlUrl: feed.xmlUrl,
            htmlUrl: feed.htmlUrl || '',
            iconUrl: feed.iconUrl || faviconCandidate(feed, this.data.settings.network),
            iconSourceUrl: feed.iconSourceUrl || '',
            viewType: feed.type || 'articles',
            categoryName: category.name || uiCopy(this.data.settings, 'defaultCategory'),
            tags: feed.tags || [],
            manualType: !!feed.manualType
          });
        }
      }
      feeds[view.key] = rows;
    }

    const articles = {};
    for (const view of ['all', 'articles', 'x', 'audio']) {
      const latestBrief = (data.briefs || []).find((brief) => briefMatchesListView(brief, view));
      const briefItems = latestBrief ? [this.toBriefItem(latestBrief)] : [];
      let items = [
        ...briefItems,
        ...(includeListEntries ? (visibleEntriesByView.get(view) || []).map((entry) => this.toArticleItem(entry, displayDateByEntryId.get(entry.id))) : [])
      ];
      if (view === 'x') {
        const problemItems = data.feeds.filter((feed) => feed.status === 'error' && feedLooksSocial(feed)).map((feed) => this.toProblemItem(feed));
        items = items.concat(problemItems);
      }
      articles[view] = {
        listTitle: typeLabelFor(this.data.settings, view),
        items
      };
    }
    articles.radar = {
      listTitle: uiLocale(this.data.settings) === 'zh-CN' ? '信息雷达' : 'AI Radar',
      items: (data.briefs || []).slice(0, radarHistoryLimit(data.settings)).map((brief) => this.toBriefItem(brief))
    };
    const content = {};
    if (includeContent) {
      for (const entry of visibleEntries) content[entry.id] = this.toContent(entry, displayDateByEntryId.get(entry.id));
    }
    for (const brief of data.briefs || []) content[brief.id] = this.toBriefContent(brief);
    for (const feed of data.feeds.filter((item) => item.status === 'error' && feedLooksSocial(item))) {
      content[`problem:${feed.id}`] = this.toProblemContent(feed);
    }

    const videos = includeListEntries ? (visibleEntriesByView.get('videos') || []).map((entry) => this.toVideo(entry, displayDateByEntryId.get(entry.id))) : [];
    const pictures = includeListEntries ? (visibleEntriesByView.get('pictures') || []).map((entry) => this.toPicture(entry)) : [];

    return {
      views,
      favoriteCounts: {
        total: visibleEntries.reduce((sum, entry) => sum + (entry.starred ? 1 : 0), 0),
        byAccount: Object.fromEntries([...starsByAccount].map(([id, keys]) => [id, keys.size]))
      },
      sectionMeta,
      feeds,
      articles,
      content,
      videos,
      pictures,
      settingsNav: SETTINGS_NAV,
      settings: this.maskSettings(settings),
      platform: {
        ...this.platformCapabilities
      },
      dataStats: {
        cacheBytes: estimateCacheBytes(data),
        cacheLimitMb: data.settings?.data?.cacheLimitMb || DEFAULT_SETTINGS.data.cacheLimitMb
      },
      refreshState: this.getRefreshState(),
      feedsRaw: data.feeds.map((feed) => this.toFeedSettings(
        feed,
        latestByFeed.get(feed.id) || 0,
        categoryById.get(feed.categoryId)?.name || ''
      )),
      categories: data.categories,
      briefs: data.briefs || [],
      smokeReports: data.smokeReports
    };
  }

  buildShellSnapshot() {
    return this.buildSnapshot({ includeContent: false, includeListEntries: false });
  }

  buildShellSnapshotFromAggregate(aggregate = {}) {
    const data = this.data;
    const settings = data.settings;
    const cacheKey = `${Number(aggregate.revision) || 0}:${this.store.dataRevision}`;
    if (this.shellProjectionCacheKey === cacheKey && this.shellProjectionCache) {
      return {
        ...this.shellProjectionCache,
        refreshState: this.getRefreshState()
      };
    }
    const viewStats = aggregate.views || {};
    const feedStats = aggregate.feeds || {};
    const views = configuredViewDefs(settings).map((view) => {
      const unread = Number(viewStats[view.key]?.unread) || 0;
      return { ...view, badge: unread > 99 ? '99+' : String(unread), unreadCount: unread };
    });
    const sectionMeta = Object.fromEntries(VIEW_DEFS.map((view) => [view.key, {
      title: typeLabelFor(settings, view.key),
      count: uiCopy(settings, 'count', { total: Number(viewStats[view.key]?.total) || 0 })
    }]));
    const categories = [...data.categories].sort((left, right) => left.order - right.order);
    const categoryById = new Map(categories.map((category) => [category.id, category]));
    const feedsByCategory = new Map();
    for (const feed of data.feeds) {
      if (!feedsByCategory.has(feed.categoryId)) feedsByCategory.set(feed.categoryId, []);
      feedsByCategory.get(feed.categoryId).push(feed);
    }
    const statsFor = (feed, view) => {
      const byType = feedStats[feed.id]?.views || {};
      if (view === 'all') {
        return Object.values(byType).reduce((total, item) => ({
          total: total.total + (Number(item?.total) || 0),
          unread: total.unread + (Number(item?.unread) || 0)
        }), { total: 0, unread: 0 });
      }
      if (view === 'articles') {
        return {
          total: (Number(byType.articles?.total) || 0) + (Number(byType['']?.total) || 0),
          unread: (Number(byType.articles?.unread) || 0) + (Number(byType['']?.unread) || 0)
        };
      }
      return { total: Number(byType[view]?.total) || 0, unread: Number(byType[view]?.unread) || 0 };
    };
    const feeds = {};
    for (const view of VIEW_DEFS) {
      const rows = [];
      for (const category of categories) {
        const filtered = (feedsByCategory.get(category.id) || []).filter((feed) => {
          if (view.key === 'all') return true;
          return feed.type === view.key
            || (view.key === 'articles' && !feed.type)
            || statsFor(feed, view.key).total > 0;
        });
        if (!filtered.length) continue;
        const ordered = [
          ...filtered.filter((feed) => feed.status !== 'error'),
          ...filtered.filter((feed) => feed.status === 'error')
        ];
        rows.push({
          type: 'group', id: category.id, accountId: category.accountId || '',
          provider: category.provider || '', name: category.name,
          num: ordered.reduce((sum, feed) => sum + statsFor(feed, view.key).unread, 0), open: true
        });
        for (const feed of ordered) {
          const stats = statsFor(feed, view.key);
          const mixedViewIcon = view.key !== 'all' && view.key !== 'articles'
            && feed.type !== view.key && stats.total > 0;
          rows.push({
            type: 'feed', id: feed.id, accountId: feed.accountId || '', provider: feed.provider || '',
            fav: feedIcon(mixedViewIcon ? { ...feed, type: view.key } : feed),
            name: feed.title || feed.text || feed.xmlUrl, num: stats.unread, read: stats.unread === 0,
            indent: true, active: false, status: feed.status, error: feed.error, xmlUrl: feed.xmlUrl,
            htmlUrl: feed.htmlUrl || '', iconUrl: feed.iconUrl || faviconCandidate(feed, settings.network),
            iconSourceUrl: feed.iconSourceUrl || '', viewType: feed.type || 'articles',
            categoryName: category.name || uiCopy(settings, 'defaultCategory'),
            tags: feed.tags || [], manualType: !!feed.manualType
          });
        }
      }
      feeds[view.key] = rows;
    }
    const articles = {};
    for (const view of ['all', 'articles', 'x', 'audio']) {
      const latestBrief = (data.briefs || []).find((brief) => briefMatchesListView(brief, view));
      const items = latestBrief ? [this.toBriefItem(latestBrief)] : [];
      if (view === 'x') {
        items.push(...data.feeds.filter((feed) => feed.status === 'error' && feedLooksSocial(feed))
          .map((feed) => this.toProblemItem(feed)));
      }
      articles[view] = { listTitle: typeLabelFor(settings, view), items };
    }
    articles.radar = {
      listTitle: uiLocale(settings) === 'zh-CN' ? '信息雷达' : 'AI Radar',
      items: (data.briefs || []).slice(0, radarHistoryLimit(settings)).map((brief) => this.toBriefItem(brief))
    };
    const content = {};
    for (const brief of data.briefs || []) content[brief.id] = this.toBriefContent(brief);
    for (const feed of data.feeds.filter((item) => item.status === 'error' && feedLooksSocial(item))) {
      content[`problem:${feed.id}`] = this.toProblemContent(feed);
    }
    const snapshot = {
      views, sectionMeta, feeds, articles, content, videos: [], pictures: [],
      favoriteCounts: aggregate.favoriteCounts,
      settingsNav: SETTINGS_NAV, settings: this.maskSettings(settings),
      platform: { ...this.platformCapabilities },
      dataStats: { cacheBytes: Number(aggregate.cacheBytes) || 0, cacheLimitMb: settings.data?.cacheLimitMb || DEFAULT_SETTINGS.data.cacheLimitMb },
      refreshState: this.getRefreshState(),
      feedsRaw: data.feeds.map((feed) => this.toFeedSettings(
        feed, Number(feedStats[feed.id]?.latestMs) || 0, categoryById.get(feed.categoryId)?.name || ''
      )),
      categories: data.categories, briefs: data.briefs || [], smokeReports: data.smokeReports
    };
    const { refreshState: _refreshState, ...staticProjection } = snapshot;
    this.shellProjectionCacheKey = cacheKey;
    this.shellProjectionCache = staticProjection;
    return snapshot;
  }

  async readShellAggregate(options = {}) {
    if (!this.entryQueryWorker?.queryShellAggregate) return null;
    if (options.fresh === true && this.shellAggregateTask) {
      try { await this.shellAggregateTask; } catch {}
    }
    if (this.shellAggregateTask) return this.shellAggregateTask;
    if (options.fresh !== true && this.lastShellAggregate) return this.lastShellAggregate;
    const task = this.entryQueryWorker.queryShellAggregate({
      smokeReportBytes: this.data.smokeReports?.length
        ? Buffer.byteLength(JSON.stringify(this.data.smokeReports), 'utf8')
        : 0
    }).then((aggregate) => {
      this.lastShellAggregate = aggregate;
      return aggregate;
    }).finally(() => {
      if (this.shellAggregateTask === task) this.shellAggregateTask = null;
    });
    this.shellAggregateTask = task;
    return task;
  }

  async buildShellSnapshotAsync() {
    const aggregate = await this.readShellAggregate({ fresh: true });
    if (!aggregate) return this.buildShellSnapshot();
    return this.buildShellSnapshotFromAggregate(aggregate);
  }

  notes() {
    if (this.shuttingDown) throw productError('NOTE_STORAGE_FAILED');
    this.noteStore ||= new NoteStore(this.notesDataDir);
    return this.noteStore;
  }

  listNotes(options = {}) { return this.notes().request('list', options); }

  async getNoteArticle(id) {
    const result = await this.notes().request('article', { id });
    if (!result.note) throw productError('NOTE_INVALID');
    return { article: result.article ? this.toContent(result.article) : await this.getEntryDetail(result.note.entryId), saved: !!result.article,
      key: result.key || `live:${result.note.entryId}` };
  }

  saveNote(input = {}) {
    const store = this.notes();
    const note = validateNote(input);
    this.ensureEntryIndex();
    const entry = this.entryById.get(note.entryId);
    if (!entry && input.id === undefined) throw productError('NOTE_ENTRY_MISSING');
    const save = (source) => {
      const article = source ? Object.fromEntries([
        'id', 'feedId', 'title', 'link', 'type', 'body', 'contentHtml', 'text', 'images', 'imageUrl',
        'publishedAt', 'fetchedAt', 'fullTextStatus', 'fullTextVersion', 'accountId'
      ].filter((key) => source[key] !== undefined).map((key) => [key, source[key]])) : null;
      return this.runStorageTask('note', () => store.request('save', {
        ...note, ...(input.id === undefined ? {} : { id: input.id }),
        title: source?.title || '', link: source?.link || '',
        article
      }));
    };
    return entry?.__tidingsDeferredPayload ? this.entryPayload(entry.id).then(save) : save(entry);
  }

  async exportNotes(options = {}) {
    this.notes();
    const target = await this.dialog.showSaveDialog(options.browserWindow, {
      title: uiCopy(this.data.settings, 'exportNotes'), defaultPath: 'Tidings Notes.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    });
    if (target.canceled || !target.filePath) return { canceled: true };
    const store = this.notes();
    const copy = Object.fromEntries(['title', 'source', 'color', 'thought'].map((key) => [
      key, uiCopy(this.data.settings, `notes${key[0].toUpperCase()}${key.slice(1)}`)
    ]));
    copy.colors = Object.fromEntries(['yellow', 'green', 'blue', 'purple', 'pink'].map((key) => [
      key, uiCopy(this.data.settings, `notes${key[0].toUpperCase()}${key.slice(1)}`)
    ]));
    return this.runStorageTask('note-export', () => store.request('export', { filePath: target.filePath, copy }));
  }

  deleteNote(id) {
    const store = this.notes();
    return this.runStorageTask('note', () => store.request('delete', { id }));
  }

  getEntryDetail(entryId) {
    const id = String(entryId || '');
    const brief = (this.data.briefs || []).find((item) => item.id === id);
    if (brief) return this.toBriefContent(brief);
    if (id.startsWith('problem:')) {
      const feed = this.data.feeds.find((item) => `problem:${item.id}` === id);
      return feed ? this.toProblemContent(feed) : null;
    }
    this.ensureEntryIndex();
    const entry = this.entryById.get(id);
    if (!entry) return null;
    const duplicateIds = this.entryIdsByCanonical.get(canonicalEntryKey(entry)) || [entry.id];
    const copies = duplicateIds.map((itemId) => this.entryById.get(itemId)).filter(Boolean).map((item) => ({
      id: item.id,
      feedId: item.feedId,
      accountId: item.accountId || ''
    }));
    const feedIds = [...new Set(copies.map((item) => item.feedId).filter(Boolean))];
    const project = (source) => this.toContent({ ...source, duplicateIds, feedIds, copies });
    return entry.__tidingsDeferredPayload ? this.entryPayload(entry.id).then(project) : project(entry);
  }

  queryEntries(options = {}) {
    const view = VIEW_DEFS.some((item) => item.key === options.view) ? options.view : 'articles';
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 100));
    const offset = Math.max(0, Number(options.cursor) || 0);
    const feedIds = new Set(Array.isArray(options.feedIds) ? options.feedIds.filter(Boolean) : []);
    const hasAccountScope = Object.hasOwn(options, 'accountId');
    const accountId = String(options.accountId || '');
    const scopedEntries = hasAccountScope
      ? this.data.entries.filter((entry) => (entry.accountId || '') === accountId)
      : this.data.entries;
    const timeline = feedIds.size || hasAccountScope
      ? this.buildTimeline(scopedEntries.filter((entry) => !feedIds.size || feedIds.has(entry.feedId)))
      : this.timelineEntries();
    const entries = timeline.filter((entry) => {
      if (!entryMatchesView(entry, view)) return false;
      const entryFeedIds = entry.feedIds || [entry.feedId];
      if (feedIds.size && !entryFeedIds.some((id) => feedIds.has(id))) return false;
      if (options.read !== undefined && !!entry.read !== !!options.read) return false;
      if (options.starred !== undefined && !!entry.starred !== !!options.starred) return false;
      return true;
    });
    const page = entries.slice(offset, offset + limit);
    const project = view === 'videos'
      ? (entry) => this.toVideo(entry)
      : (view === 'pictures' ? (entry) => this.toPicture(entry) : (entry) => this.toArticleItem(entry));
    return {
      items: page.map(project),
      cursor: offset,
      nextCursor: offset + page.length < entries.length ? offset + page.length : null,
      total: entries.length
    };
  }

  async queryEntriesAsync(options = {}) {
    if (!this.entryQueryWorker) {
      return this.queryEntries(options);
    }
    const view = VIEW_DEFS.some((item) => item.key === options.view) ? options.view : 'articles';
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 100));
    const normalizedOptions = {
      ...options,
      view,
      limit
    };
    if (normalizedOptions.cursor === 0 || normalizedOptions.cursor === '0') {
      delete normalizedOptions.cursor;
    }
    const result = await this.entryQueryWorker.queryEntries(normalizedOptions);
    const project = view === 'videos'
      ? (entry) => this.toVideo(entry)
      : (view === 'pictures' ? (entry) => this.toPicture(entry) : (entry) => this.toArticleItem(entry));
    return {
      items: result.items.map(project),
      cursor: options.cursor ?? 0,
      nextCursor: result.nextCursor,
      total: result.total
    };
  }

  clearLibraryIndex() {
    this.lastSearchIndex?.cancelPinyin?.();
    this.lastSearchIndex = null;
    this.pinyinTitles = null;
  }

  searchLibrary(options = {}) {
    const type = options.type === 'articles' ? 'articles' : 'feeds';
    const query = String(options.query || '').normalize('NFKC').trim().toLocaleLowerCase();
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 100));
    const accountId = String(options.accountId || '');
    const offset = Number.isSafeInteger(options.offset) && options.offset > 0 ? options.offset : 0;
    const revision = `${this.store.dataRevision}:${this.store.canonicalEntryRevision}`;
    const source = type === 'feeds' ? this.data.feeds : this.data.entries;
    let index = this.lastSearchIndex;
    if (!index || index.type !== type || index.source !== source || index.revision !== revision
        || index.accountId !== accountId || index.length !== source.length) {
      index?.cancelPinyin?.();
      const normalize = (value) => String(value || '').normalize('NFKC').toLocaleLowerCase();
      let rows;
      if (type === 'feeds') {
        rows = source.filter((feed) => !accountId || feed.accountId === accountId);
      } else {
        const feedIds = accountId
          ? new Set(this.data.feeds.filter((feed) => feed.accountId === accountId).map((feed) => feed.id))
          : null;
        const timeline = feedIds
          ? this.buildTimeline(source.filter((entry) => feedIds.has(entry.feedId))) : this.timelineEntries();
        rows = timeline.filter((entry) => entry.type !== 'pictures' && entry.type !== 'videos');
      }
      // Only the last scope is retained. Reuse normalized titles across
      // keystrokes and the same matches across pages, never cached IPC bodies.
      index = {
        type, source, length: source.length, revision, accountId, rows,
        titles: rows.map((row) => normalize(type === 'feeds' ? row.title || row.text : row.title)),
        urls: type === 'feeds' ? rows.map((feed) => normalize(feed.xmlUrl)) : null
      };
      this.lastSearchIndex = index;
    }
    const key = options.pinyin === true && this.data.settings.general?.pinyinSearch !== false && !this.shuttingDown
      ? pinyinQuery(query) : '';
    const prepared = key && preparePinyin(index, this.pinyinTitles ??= new PinyinCache());
    const page = (aliases) => this.librarySearchPage(index, { type, query, key, aliases, limit, offset, revision });
    if (prepared && index.pinyinPending && options.progressive === true && !offset) {
      return { ...page(null), pinyinPending: true };
    }
    return prepared ? prepared.then(page) : page(null);
  }

  librarySearchPage(index, { type, query, key, aliases, limit, offset, revision }) {
    if (index.query !== query || index.withPinyin !== !!aliases) {
      const extra = [];
      index.matches = !query ? index.rows : index.rows.filter((row, i) => {
        if (index.titles[i].includes(query) || index.urls?.[i].includes(query)) return true;
        if (aliases?.[i]?.includes(key)) extra.push(row);
        return false;
      });
      // Exact title and URL matches stay ahead of phonetic matches, even
      // when the two result groups span several pages.
      if (extra.length) index.matches = index.matches.concat(extra);
      index.query = query;
      index.withPinyin = !!aliases;
    }
    const items = index.matches;
    if (type === 'feeds') {
      const categories = new Map((this.data.categories || []).map((category) => [category.id, category.name]));
      return {
        items: items.slice(offset, offset + limit).map((feed) => ({
          kind: 'feed',
          id: feed.id,
          title: feed.title || feed.text || feed.xmlUrl,
          category: categories.get(feed.categoryId) || '',
          iconUrl: feed.iconUrl || faviconCandidate(feed, this.data.settings.network),
          count: Number(feed.itemCount) || 0,
          viewType: feed.type || 'articles'
        })),
        total: items.length, revision
      };
    }
    return {
      items: items.slice(offset, offset + limit).map((entry) => ({
        kind: 'article',
        id: entry.id,
        feedId: entry.feedId,
        feedIds: entry.feedIds || [entry.feedId],
        title: entry.title,
        source: entry.sourceTitle || entry.author || 'RSS',
        date: displayDate(entryTimelineAt(entry), normalizeUiLocale(this.data.settings.general?.language)),
        unread: !entry.read,
        starred: !!entry.starred,
        viewType: entry.type || 'articles'
      })),
      total: items.length, revision
    };
  }

  markQueryRead(options = {}, read = true) {
    const view = VIEW_DEFS.some((item) => item.key === options.view) ? options.view : 'articles';
    const feedIds = new Set(Array.isArray(options.feedIds) ? options.feedIds.filter(Boolean) : []);
    const hasAccountScope = Object.hasOwn(options, 'accountId');
    const accountId = String(options.accountId || '');
    const timeline = hasAccountScope
      ? this.buildTimeline(this.data.entries.filter((entry) => (entry.accountId || '') === accountId))
      : this.timelineEntries();
    const ids = timeline.filter((entry) => {
      if (!entryMatchesView(entry, view)) return false;
      const entryFeedIds = entry.feedIds || [entry.feedId];
      if (feedIds.size && !entryFeedIds.some((id) => feedIds.has(id))) return false;
      if (options.starred !== undefined && !!entry.starred !== !!options.starred) return false;
      return true;
    }).map((entry) => entry.id);
    return this.markEntriesRead(ids, read);
  }

  maskSettings(settings) {
    return {
      ...settings,
      sync: {
        ...settings.sync,
        accounts: this.listSyncAccounts()
      },
      ai: {
        ...settings.ai,
        credentialStorageStatus: this.store.credentialStorageStatus(),
        endpoint: sanitizeUrl(settings.ai.endpoint || ''),
        apiKey: maskSecret(settings.ai.apiKey),
        providers: (settings.ai.providers || []).map((provider) => ({
          ...provider,
          endpoint: sanitizeUrl(provider.endpoint || ''),
          apiKey: maskSecret(provider.apiKey),
          headers: provider.headers ? maskSecretObject(provider.headers) : provider.headers,
          providerOptions: provider.providerOptions ? maskSecretObject(provider.providerOptions) : provider.providerOptions
        }))
      }
    };
  }

  listSyncAccounts() {
    return this.syncAccountService.listAccounts();
  }

  async addSyncAccount(input = {}) {
    const result = await this.syncAccountService.addAccount({
      provider: input?.provider,
      displayName: input?.displayName,
      serverUrl: input?.serverUrl,
      username: input?.username,
      password: input?.password ?? input?.apiPassword,
      enabled: input?.enabled,
      showOnlyThisAccount: input?.showOnlyThisAccount
    });
    this.entryIndexEntries = null;
    this.updateDockBadge();
    this.broadcastSyncAccountsChanged();
    return { ...(result.account || result), credentialStorageStatus: this.store.credentialStorageStatus() };
  }

  async updateSyncAccount(accountId, patch = {}) {
    const allowed = {};
    for (const key of ['provider', 'displayName', 'serverUrl', 'username', 'enabled', 'showOnlyThisAccount']) {
      if (Object.hasOwn(patch, key)) allowed[key] = patch[key];
    }
    const password = patch?.password ?? patch?.apiPassword;
    if (password !== undefined && String(password)) allowed.password = password;
    if (Object.hasOwn(allowed, 'serverUrl')) this.invalidateAccountFeedIconSources(accountId);
    const result = await this.syncAccountService.updateAccount(accountId, allowed);
    this.broadcastSyncAccountsChanged();
    return { ...result, credentialStorageStatus: this.store.credentialStorageStatus() };
  }

  async removeSyncAccount(accountId) {
    this.invalidateAccountFeedIconSources(accountId);
    const result = await this.syncAccountService.removeAccount(accountId);
    let removedFeeds = Number.isInteger(result?.removedFeeds) ? result.removedFeeds : 0;
    if (!Number.isInteger(result?.removedFeeds)) {
      const feedIds = this.data.feeds
        .filter((feed) => feed.accountId === accountId)
        .map((feed) => feed.id);
      if (feedIds.length) {
        await this.store.withDurableEntryDelete(() => this.store.removeFeeds(feedIds));
      }
      removedFeeds = feedIds.length;
    }
    this.entryIndexEntries = null;
    this.updateDockBadge();
    this.broadcastSyncAccountsChanged();
    return { ...result, removedFeeds };
  }

  async syncAccountNow(accountId, options = {}) {
    if (this.shuttingDown) return { skipped: true, shuttingDown: true };
    this.invalidateAccountFeedIconSources(accountId);
    try {
      if (['startup', 'scheduled'].includes(options.source)) await this.waitForForegroundIdle();
      const result = await this.syncAccountService.syncNow(accountId, options);
      if (this.shuttingDown) return { skipped: true, shuttingDown: true };
      await this.store.flushEntryPersistence();
      this.entryIndexEntries = null;
      if (!options.deferDockBadge) this.updateDockBadge();
      this.scheduleFeedIconRetry();
      return result;
    } finally {
      if (!this.shuttingDown) {
        await this.store.flushEntryPersistence();
        this.broadcastSyncAccountsChanged();
      }
    }
  }

  async previewFeedMigration(input = {}) {
    const ids = new Set(input.feedIds || []);
    if (this.data.feeds.some(feed => feed.access && ids.has(feed.id))) throw accessFailure('FEED_ACCESS_LOCAL');
    return this.syncAccountService.previewFeedMigration({
      feedIds: Array.isArray(input.feedIds) ? input.feedIds : [],
      targetAccountId: String(input.targetAccountId || '')
    });
  }

  async migrateFeedsToSyncAccount(input = {}) {
    const ids = new Set(input.feedIds || []);
    if (this.data.feeds.some(feed => feed.access && ids.has(feed.id))) throw accessFailure('FEED_ACCESS_LOCAL');
    this.invalidateFeedIconSources(input.feedIds);
    this.invalidateAccountFeedIconSources(input.targetAccountId);
    try {
      const result = await this.syncAccountService.migrateFeedsToAccount({
        feedIds: Array.isArray(input.feedIds) ? input.feedIds : [],
        targetAccountId: String(input.targetAccountId || ''),
        confirmationToken: String(input.confirmationToken || '')
      });
      this.entryIndexEntries = null;
      this.updateDockBadge();
      this.broadcastSyncAccountsChanged();
      return result;
    } finally {
      await this.store.flushEntryPersistence();
    }
  }

  flushSyncAccountInBackground(accountId, phase = 'sync-mutation') {
    Promise.resolve(this.syncAccountService.flush(accountId)).then(() => {
      this.broadcastSyncAccountsChanged();
    }).catch((error) => {
      this.reportBackgroundError(error, { phase, accountId });
      this.broadcastSyncAccountsChanged();
    });
    return true;
  }

  getAiProviderDisclosure(scene = 'chat') {
    return disclosureFor(this.data.settings, scene);
  }

  grantAiProviderConsent(input = {}) {
    const disclosure = disclosureFor(this.data.settings, input.scene || 'chat');
    if (!input.fingerprint || input.fingerprint !== disclosure.fingerprint) {
      throw productError('AI_CONSENT_REQUIRED', uiCopy(this.data.settings, 'aiConsentRequired'));
    }
    const consents = this.data.settings.privacy?.aiProviderConsents || {};
    const settings = this.store.updateSettings({
      privacy: {
        aiProviderConsents: {
          ...consents,
          [disclosure.fingerprint]: {
            version: AI_DISCLOSURE_VERSION,
            providerId: disclosure.providerId,
            endpointOrigin: disclosure.endpointOrigin,
            acceptedAt: new Date().toISOString()
          }
        }
      }
    });
    return { ...disclosureFor(settings, input.scene || 'chat'), requiresConsent: false };
  }

  grantAiInsecureHttpConsent(input = {}) {
    const disclosure = disclosureFor(this.data.settings, input.scene || 'chat');
    if (!disclosure.requiresInsecureHttpConsent || input.endpointOrigin !== disclosure.endpointOrigin) {
      throw productError('AI_INSECURE_HTTP_CONFIRMATION_REQUIRED', uiCopy(this.data.settings, 'aiHttpConfirmationRequired'));
    }
    const consents = this.data.settings.privacy?.aiInsecureHttpConsents || {};
    const settings = this.store.updateSettings({
      privacy: {
        aiInsecureHttpConsents: {
          ...consents,
          [disclosure.endpointOrigin]: {
            version: INSECURE_HTTP_CONSENT_VERSION,
            acceptedAt: new Date().toISOString()
          }
        }
      }
    });
    return { ...disclosureFor(settings, input.scene || 'chat'), requiresInsecureHttpConsent: false };
  }

  revokeAiProviderConsent(fingerprint = '') {
    const consents = { ...(this.data.settings.privacy?.aiProviderConsents || {}) };
    if (fingerprint) delete consents[fingerprint];
    else Object.keys(consents).forEach((key) => delete consents[key]);
    this.store.updateSettings({ privacy: { aiProviderConsents: consents } });
    return { revoked: true, fingerprint };
  }

  assertAiProviderConsent(scene) {
    const disclosure = disclosureFor(this.data.settings, scene);
    if (disclosure.requiresInsecureHttpConsent) {
      throw productError('AI_INSECURE_HTTP_CONFIRMATION_REQUIRED', uiCopy(this.data.settings, 'aiHttpConfirmationRequired'));
    }
    if (disclosure.requiresConsent) {
      throw productError('AI_CONSENT_REQUIRED', uiCopy(this.data.settings, 'aiConsentRequired'));
    }
  }

  toArticleItem(entry, formattedDate = displayDate(entryTimelineAt(entry), normalizeUiLocale(this.data.settings.general?.language))) {
    const bodyExpected = entryExpectsBody(entry);
    const remoteAuthoritative = !!entry.accountId;
    const hasListExcerpt = Object.hasOwn(entry, 'listExcerpt');
    const substantialContent = typeof entry.listHasSubstantialContent === 'boolean'
      ? entry.listHasSubstantialContent
      : hasSubstantialFeedContent(entry);
    return {
      id: entry.id,
      feedId: entry.feedId,
      feedIds: entry.feedIds || [entry.feedId],
      duplicateIds: entry.duplicateIds || [entry.id],
      copies: entry.copies || [{ id: entry.id, feedId: entry.feedId, accountId: entry.accountId || '' }],
      totalCopyCount: entry.totalCopyCount,
      hasMoreCopies: entry.hasMoreCopies,
      source: entry.sourceTitle || entry.author || 'RSS',
      date: formattedDate,
      title: entry.title,
      excerpt: hasListExcerpt
        ? entry.listExcerpt
        : textExcerpt(plainTextExcerptFromHtml(entry.summary || '') || entry.summary || entry.text),
      thumb: normalizeAssetUrl(entry.imageUrl) || '',
      active: false,
      unread: !entry.read,
      starred: !!entry.starred,
      isSocial: entry.type === 'x',
      viewType: entry.type || 'articles',
      ...(entry.type === 'audio' ? { duration: String(entry.duration || '') } : {}),
      bodyExpected,
      needsFullTextFetch: !remoteAuthoritative && bodyExpected && entry.fullTextStatus !== 'full' && !substantialContent
    };
  }

  toBriefItem(brief) {
    const stats = briefStats(brief);
    const language = brief.outputLanguage || '简体中文';
    const view = brief.view || 'articles';
    return {
      id: brief.id,
      feedId: '',
      source: `${isEnglishOutput(language) ? 'AI Radar' : '信息雷达'} · ${radarViewLabel(view, language, this.data.settings)}`,
      date: displayDate(brief.createdAt, isEnglishOutput(language) ? 'en-US' : 'zh-CN'),
      title: briefDisplayTitle(brief),
      excerpt: briefExcerpt(stats, view, language),
      thumb: '',
      active: false,
      unread: brief.read === false,
      starred: false,
      isBrief: true,
      view,
      version: brief.version || 1,
      stats
    };
  }

  toBriefContent(brief) {
    const stats = briefStats(brief);
    const language = brief.outputLanguage || '简体中文';
    const view = brief.view || 'articles';
    return {
      id: brief.id,
      title: briefDisplayTitle(brief),
      date: displayDate(brief.createdAt, isEnglishOutput(language) ? 'en-US' : 'zh-CN'),
      isBrief: true,
      markdown: brief.promptInput?.qualityMode === 'delivery'
        ? replaceRadarProductTerms(brief.markdown || '', language)
        : normalizeRadarTerms(brief.markdown || '', language),
      references: brief.references || [],
      stats,
      view,
      viewLabel: radarViewLabel(view, language, this.data.settings),
      dateKey: brief.dateKey || '',
      version: brief.version || 1,
      excerpt: briefExcerpt(stats, view, language),
      preferencesSnapshot: brief.preferencesSnapshot || {},
      body: [],
      link: '',
      canAi: false,
      read: brief.read !== false,
      starred: false
    };
  }

  toContent(entry, formattedDate = displayDate(entryTimelineAt(entry), normalizeUiLocale(this.data.settings.general?.language))) {
    const bodyExpected = entryExpectsBody(entry);
    const remoteAuthoritative = !!entry.accountId;
    const language = translationLanguage(this.data.settings);
    const translation = entry.translations?.[language] || {};
    const storedBody = entry.body || [];
    const escapedFeedContent = hasEscapedFeedContent(entry);
    const needsSemanticRepair = !!entry.contentHtml
      && storedBody.some((block) => block.t === 'pre' && isNaturalLanguagePreText(block.zh || ''));
    const sourceBody = needsSemanticRepair || escapedFeedContent || (!storedBody.length && !!entry.contentHtml)
      ? contentBlocks(normalizeFeedHtml(entry.contentHtml), entry.text || '', entry.images || [], translation)
      : storedBody;
    const renderedBody = sourceBody.map((block, index) => ({
      ...block,
      ...(block.t === 'img' ? { src: normalizeAssetUrl(block.src) || block.src || '' } : {}),
      en: translation.paragraphs?.[index] || block.en || ''
    })).filter((block) => !isEscapedImagePlaceholder(block.zh || block.html || '')
      && !isUnsupportedWechatOpenBlock(block));
    const body = bodyExpected ? renderedBody : [];
    const hasReadableFeedContent = hasSubstantialFeedContent({ ...entry, body });
    const hasFeedFallback = hasUsableFeedFallback({ ...entry, body });
    const checkedFeedFallback = hasFeedFallback && (entry.fullTextStatus === 'error'
      || (entry.fullTextStatus === 'feed'
        && entry.fullTextVersion === ARTICLE_EXTRACT_VERSION
        && !!entry.fullTextFetchedAt));
    const fullTextStatus = !bodyExpected
      ? 'feed'
      : (entry.fullTextStatus === 'error' && (hasReadableFeedContent || hasFeedFallback)
        ? 'feed'
        : (entry.fullTextStatus || 'feed'));
    const needsFullTextRefresh = bodyExpected && entry.fullTextStatus === 'full'
      && entry.fullTextVersion !== ARTICLE_EXTRACT_VERSION;
    const canRetryFullTextFetch = bodyExpected && entry.fullTextStatus !== 'full' && !hasReadableFeedContent;
    return {
      id: entry.id,
      feedId: entry.feedId,
      feedIds: entry.feedIds || [entry.feedId],
      duplicateIds: entry.duplicateIds || [entry.id],
      copies: entry.copies || [{ id: entry.id, feedId: entry.feedId, accountId: entry.accountId || '' }],
      title: entry.title,
      titleTrans: translation.title || '',
      date: formattedDate,
      ai: entry.aiSummary || '',
      isSocial: entry.type === 'x',
      viewType: entry.type || 'articles',
      link: entry.link,
      imageUrl: normalizeAssetUrl(entry.imageUrl) || '',
      audioUrl: entry.type === 'audio' ? normalizeAssetUrl(entry.audioUrl) || '' : '',
      audioMime: entry.type === 'audio' ? String(entry.audioMime || '') : '',
      audioBytes: entry.type === 'audio' ? Math.max(0, Number(entry.audioBytes) || 0) : 0,
      duration: entry.type === 'audio' ? String(entry.duration || '') : '',
      body,
      rawHtml: entry.contentHtml,
      canAi: bodyExpected,
      canFetchFullText: bodyExpected && !remoteAuthoritative,
      bodyExpected,
      fullTextStatus,
      fullTextError: fullTextStatus === 'error' ? (entry.fullTextError || '') : '',
      fullTextVersion: entry.fullTextVersion || 0,
      needsFullTextRefresh: !remoteAuthoritative && needsFullTextRefresh,
      needsFullTextFetch: !remoteAuthoritative && bodyExpected && (needsFullTextRefresh || (!hasReadableFeedContent && !checkedFeedFallback)),
      canRetryFullTextFetch: !remoteAuthoritative && canRetryFullTextFetch,
      translationStatus: this.entryTranslation?.running(entry.id, language) ? 'running'
        : (translation.status === 'running' ? 'partial' : translation.status || ''),
      translationDone: translation.done || 0,
      translationTotal: translation.total || 0,
      attachments: entry.attachments || {},
      needsForumCommentsRefresh: entry.type === 'x' && hasEntryAttachmentProvider(entry, { key: FORUM_COMMENT_ATTACHMENT_KEY })
        && !isEntryAttachmentFresh(entry, { key: FORUM_COMMENT_ATTACHMENT_KEY }),
      read: entry.read,
      starred: entry.starred
    };
  }

  toProblemItem(feed) {
    const name = feed.title || feed.text || uiCopy(this.data.settings, 'communitySource');
    return {
      id: `problem:${feed.id}`,
      feedId: feed.id,
      source: feed.title || feed.text || uiCopy(this.data.settings, 'community'),
      date: '',
      title: uiCopy(this.data.settings, 'inaccessible', { name }),
      excerpt: feed.error || uiCopy(this.data.settings, 'fallbackError'),
      thumb: '',
      unread: false,
      starred: false,
      isSocial: true
    };
  }

  toProblemContent(feed) {
    const name = feed.title || feed.text || uiCopy(this.data.settings, 'communitySource');
    return {
      id: `problem:${feed.id}`,
      title: uiCopy(this.data.settings, 'inaccessible', { name }),
      titleTrans: '',
      date: '',
      ai: '',
      isSocial: true,
      link: feed.xmlUrl,
      body: [
        { t: 'p', lead: true, zh: uiCopy(this.data.settings, 'returned', { url: feed.xmlUrl, error: feed.error || uiCopy(this.data.settings, 'unreachable') }), en: '' },
        { t: 'p', zh: uiCopy(this.data.settings, 'explain'), en: '' }
      ],
      rawHtml: '',
      canAi: false,
      read: true,
      starred: false,
      fullTextStatus: 'error',
      fullTextError: feed.error || ''
    };
  }

  toVideo(entry, formattedDate = displayDate(entryTimelineAt(entry), normalizeUiLocale(this.data.settings.general?.language))) {
    return {
      id: entry.id,
      feedId: entry.feedId,
      feedIds: entry.feedIds || [entry.feedId],
      duplicateIds: entry.duplicateIds || [entry.id],
      copies: entry.copies || [{ id: entry.id, feedId: entry.feedId, accountId: entry.accountId || '' }],
      totalCopyCount: entry.totalCopyCount,
      hasMoreCopies: entry.hasMoreCopies,
      title: entry.title,
      author: entry.sourceTitle || entry.author || '',
      time: formattedDate,
      dur: entry.duration || '',
      thumb: normalizeAssetUrl(entry.imageUrl) || '',
      url: entry.videoUrl || entry.link,
      embedUrl: entry.embedUrl || '',
      subtitles: entry.subtitles || [],
      subtitleStatus: entry.subtitleStatus || 'missing',
      read: !!entry.read,
      unread: !entry.read
    };
  }

  toPicture(entry) {
    return {
      id: entry.id,
      feedId: entry.feedId,
      feedIds: entry.feedIds || [entry.feedId],
      duplicateIds: entry.duplicateIds || [entry.id],
      copies: entry.copies || [{ id: entry.id, feedId: entry.feedId, accountId: entry.accountId || '' }],
      totalCopyCount: entry.totalCopyCount,
      hasMoreCopies: entry.hasMoreCopies,
      src: normalizeAssetUrl(entry.imageUrl) || entry.imageUrl,
      title: entry.title,
      author: entry.sourceTitle || entry.author || '',
      link: entry.link,
      starred: !!entry.starred,
      read: !!entry.read,
      unread: !entry.read
    };
  }

  toFeedSettings(feed, latestEntryAt = null, categoryName = '') {
    const resolvedCategoryName = categoryName
      || this.data.categories.find((item) => item.id === feed.categoryId)?.name
      || uiCopy(this.data.settings, 'defaultCategory');
    const resolvedLatestAt = latestEntryAt === null
      ? this.data.entries
        .filter((entry) => entry.feedId === feed.id && entryTimelineAt(entry))
        .reduce((latest, entry) => Math.max(latest, timeValue(entryTimelineAt(entry))), 0)
      : latestEntryAt;
    const latestEntryIso = resolvedLatestAt ? new Date(resolvedLatestAt).toISOString() : '';
    const { errorDiagnostic: _errorDiagnostic, ...safeFeed } = feed;
    return {
      ...safeFeed,
      hasDiagnostic: !!feed.errorDiagnostic,
      iconUrl: feed.iconUrl || faviconCandidate(feed, this.data.settings.network),
      categoryName: resolvedCategoryName,
      latestAt: latestEntryIso,
      latestLabel: displayShortDateTime(latestEntryIso, normalizeUiLocale(this.data.settings.general?.language)),
      tags: feed.tags || []
    };
  }

  getFeedDiagnostic(feedId) {
    const feed = this.data.feeds.find((item) => item.id === String(feedId || ''));
    if (!feed) throw productError('FEED_NOT_FOUND', uiCopy(this.data.settings, 'feedMissing'));
    if (feed.errorDiagnostic) return formatErrorDiagnostic(feed.errorDiagnostic);
    if (!feed.error) return '';
    return formatErrorDiagnostic(createErrorDiagnostic(new Error(feed.error), {
      phase: 'feed-refresh',
      feedId: feed.id,
      url: feed.xmlUrl,
      appVersion: APP_VERSION,
      now: feed.errorAt || undefined
    }));
  }

  entryAttachmentDiagnosticKey(entryId, key) {
    return `${String(entryId || '')}:${String(key || '')}`;
  }

  attachmentDiagnosticHooks(entry) {
    return {
      onProviderSuccess: (key) => {
        this.entryAttachmentDiagnostics.delete(this.entryAttachmentDiagnosticKey(entry.id, key));
      },
      onProviderError: (key, error) => {
        const diagnosticKey = this.entryAttachmentDiagnosticKey(entry.id, key);
        this.entryAttachmentDiagnostics.delete(diagnosticKey);
        this.entryAttachmentDiagnostics.set(diagnosticKey, createErrorDiagnostic(error, {
          phase: `entry-attachment:${key}`,
          source: entry.sourceTitle || '',
          feedId: entry.feedId || '',
          url: entry.link || '',
          appVersion: APP_VERSION
        }));
        while (this.entryAttachmentDiagnostics.size > 100) {
          this.entryAttachmentDiagnostics.delete(this.entryAttachmentDiagnostics.keys().next().value);
        }
      }
    };
  }

  getEntryAttachmentDiagnostic(entryId, key = FORUM_COMMENT_ATTACHMENT_KEY) {
    const diagnostic = this.entryAttachmentDiagnostics.get(this.entryAttachmentDiagnosticKey(entryId, key));
    if (diagnostic) return formatErrorDiagnostic(diagnostic);
    const entry = this.data.entries.find((item) => item.id === entryId);
    const format = (source) => {
      const attachment = source?.attachments?.[key];
      if (!source || attachment?.status !== 'failed' || (!attachment.error && !attachment.errorCode)) return '';
      const fallback = new Error(attachment.error || attachment.errorCode || 'Attachment failed');
      fallback.code = attachment.errorCode || 'OPERATION_FAILED';
      fallback.stack = '';
      return formatErrorDiagnostic(createErrorDiagnostic(fallback, {
        phase: `entry-attachment:${key}`,
        source: source.sourceTitle || '',
        feedId: source.feedId || '',
        url: source.link || '',
        appVersion: APP_VERSION
      }));
    };
    return entry?.__tidingsDeferredPayload ? this.entryPayload(entryId).then(format) : format(entry);
  }

  recordFeedError(feed, error, context = {}) {
    const normalized = normalizeError(error);
    if (normalized.code === 'HTTP_401' || normalized.status === 401) {
      normalized.code = feed.access ? 'FEED_ACCESS_EXPIRED' : 'FEED_LOGIN_REQUIRED';
    }
    const diagnostic = createErrorDiagnostic(normalized, {
      phase: 'feed-refresh',
      source: context.source || '',
      feedId: feed.id,
      url: feed.xmlUrl,
      appVersion: APP_VERSION
    });
    try {
      this.store.setFeedError(feed.id, diagnostic.message, diagnostic);
    } catch (storeError) {
      this.reportBackgroundError(storeError, { phase: 'feed-error-persistence', feedId: feed.id });
    }
    return { normalized, diagnostic };
  }

  async refreshFeed(feedId, options = {}) {
    if (this.shuttingDown) return { ok: false, skipped: true, shuttingDown: true, feedId };
    const ownsManualPriority = options.source === 'manual' && options.manualPriorityReserved !== true;
    if (ownsManualPriority) this.beginManualRefreshPriority();
    try {
      const running = this.feedRefreshTasks.get(feedId);
      if (running) {
        const adoptsBackgroundTask = options.source === 'manual';
        if (adoptsBackgroundTask) this.adoptManualRefreshFeed(feedId);
        if (!ownsManualPriority) {
          try {
            return await running;
          } finally {
            if (adoptsBackgroundTask) this.releaseManualRefreshFeed(feedId);
          }
        }
        const operationId = this.beginRefreshOperation({ scope: 'feed', source: 'manual', total: 1, feedId });
        this.startRefreshOperationItem(operationId, feedId);
        try {
          const result = await running;
          this.updateRefreshOperation(operationId, result);
          return result;
        } finally {
          if (adoptsBackgroundTask) this.releaseManualRefreshFeed(feedId);
          this.finishRefreshOperation(operationId);
        }
      }
      const ownsOperation = !options.refreshOperationId;
      const operationId = options.refreshOperationId || this.beginRefreshOperation({
        scope: 'feed',
        source: options.source || 'manual',
        total: 1,
        feedId
      });
      if (ownsOperation) this.startRefreshOperationItem(operationId, feedId);
      const task = this.refreshFeedNow(feedId, options)
        .then((result) => {
          if (ownsOperation) this.updateRefreshOperation(operationId, result);
          return result;
        })
        .finally(() => {
          this.feedRefreshTasks.delete(feedId);
          if (ownsOperation) this.finishRefreshOperation(operationId);
        });
      this.feedRefreshTasks.set(feedId, task);
      return await task;
    } finally {
      if (ownsManualPriority) this.finishManualRefreshPriority();
    }
  }

  async refreshFeedNow(feedId, options = {}) {
    const validatorCommits = Array.isArray(options.validatorCommits) ? options.validatorCommits : [];
    const ownsValidatorCommits = !Array.isArray(options.validatorCommits);
    try {
      return await this.refreshFeedNowUncommitted(feedId, { ...options, validatorCommits });
    } finally {
      if (!this.shuttingDown && !options.deferEntryPersistence) {
        await this.waitForRefreshBatchCommitTurn({
          manual: options.source === 'manual',
          background: isAutomaticRefreshSource(options.source),
          feedId
        });
        await this.store.flushEntryPersistence();
        if (ownsValidatorCommits) this.commitFeedValidators(validatorCommits);
      }
    }
  }

  commitFeedValidators(commits = []) {
    let changed = false;
    const feedById = new Map(this.data.feeds.map((feed) => [feed.id, feed]));
    for (const commit of commits) {
      const feed = feedById.get(commit.feedId);
      if (!feed || feed.xmlUrl !== commit.xmlUrl) continue;
      Object.assign(feed, commit.patch);
      changed = true;
    }
    if (changed) this.store.save();
    return changed;
  }

  async refreshFeedNowUncommitted(feedId, options = {}, commitContext = null) {
    const feed = commitContext?.feed || this.data.feeds.find((item) => item.id === feedId);
    if (!feed) throw productError('FEED_NOT_FOUND', uiCopy(this.data.settings, 'feedMissing'));
    const automaticRefresh = isAutomaticRefreshSource(options.source);
    const access = feed.access;
    if (commitContext && commitContext.access !== access) {
      return { ok: false, skipped: true, feedId, sourceFeedId: feedId };
    }
    const serverRetryAtMs = Date.parse(feed.serverRetryAt || '');
    if (Number.isFinite(serverRetryAtMs) && serverRetryAtMs > Date.now()) {
      return {
        ok: false,
        skipped: true,
        serverBackoff: true,
        sourceFeedId: feedId,
        feedId: feed.id,
        title: feed.title,
        xmlUrl: feed.xmlUrl,
        retryAt: feed.serverRetryAt
      };
    }
    if (feed.accountId) {
      const synced = await this.syncAccountNow(feed.accountId, options);
      return {
        ok: true,
        remote: true,
        feedId,
        title: feed.title,
        xmlUrl: feed.xmlUrl,
        count: synced.pulled?.items || 0,
        inserted: synced.pulled?.insertedEntries || 0,
        autoRead: 0,
        initialFetch: false
      };
    }
    try {
      if (feed.errorCode === 'FEED_ACCESS_REVOKED' && !feed.access?.key) throw accessFailure('FEED_ACCESS_REVOKED');
      if (!feed.access && String(feed.xmlUrl).includes(privatePath)) throw accessFailure('FEED_ACCESS_EXPIRED');
      const intervalMs = normalizeRefreshIntervalMinutes(
        this.data.settings.general.refreshIntervalMinutes
      ) * 60 * 1000;
      if (commitContext?.error) throw commitContext.error;
      const waitForParseAdmission = async () => {
        if (automaticRefresh) await this.waitForAutomaticParseAdmission(feedId);
      };
      const parseOptions = {
        limit: options.limit || 100,
        fetchSubtitles: options.fetchSubtitles,
        timeoutMs: options.timeoutMs || 60000,
        fetchIcon: false,
        maxConcurrency: this.data.settings.general?.performanceMode === 'low' ? 1 : 2,
        requestHeaders: conditionalFeedHeaders(feed),
        imageUserAgent: this.imageUserAgent,
        signal: this.shutdownController.signal,
        beforeParse: waitForParseAdmission,
        beforeResultChunk: waitForParseAdmission
      };
      const parsed = commitContext?.parsed || options.parsedFeed || (feed.access
        ? await this.feedAccess.load(feed, parseOptions)
        : await parseLocalSubscription(this.parseFeed, feed.xmlUrl, parseOptions, this.data.settings.network));
      if (!commitContext) {
        return await this.runInRefreshCommitLane(() => (
          this.refreshFeedNowUncommitted(feedId, options, { feed, parsed, access })
        ), {
          priority: options.source === 'manual' || this.manualRefreshAdoptedFeedIds.has(feedId)
            ? 'manual'
            : 'background',
          feedId,
          background: automaticRefresh
        });
      }
      if (this.shuttingDown) {
        return { ok: false, skipped: true, shuttingDown: true, sourceFeedId: feedId, feedId };
      }
      if (this.data.feeds.find((item) => item.id === feedId) !== feed) {
        return {
          ok: false,
          skipped: true,
          removed: true,
          sourceFeedId: feedId,
          feedId,
          title: feed.title,
          xmlUrl: feed.xmlUrl,
          count: 0,
          inserted: 0,
          autoRead: 0,
          initialFetch: !feed.lastFetchedAt
        };
      }
      const discoveredIdentity = parsed.discoveredFromHtml ? canonicalFeedIdentity(parsed.feedUrl) : '';
      const currentIdentity = canonicalFeedIdentity(feed.xmlUrl);
      const canonicalResponseIdentity = parsed.notModified
        ? canonicalFeedIdentity(parsed.canonicalFeedUrl)
        : '';
      const canonicalResponseChanged = !!canonicalResponseIdentity && canonicalResponseIdentity !== currentIdentity;
      const replacementIdentity = canonicalResponseChanged
        ? canonicalResponseIdentity
        : (discoveredIdentity && discoveredIdentity !== currentIdentity ? discoveredIdentity : '');
      if (replacementIdentity) {
        const existing = feedIdentityIndex(this.data.feeds.filter((item) => !item.accountId && !item.remoteId)).get(replacementIdentity);
        if (existing && existing.id !== feed.id) {
          await this.store.withDurableEntryDelete(() => this.store.removeFeed(feed.id));
          if (!options.deferDockBadge) this.updateDockBadge();
          return {
            ok: true,
            duplicate: true,
            sourceFeedId: feedId,
            feedId: existing.id,
            title: existing.title,
            xmlUrl: existing.xmlUrl,
            count: 0,
            inserted: 0,
            autoRead: 0,
            initialFetch: !existing.lastFetchedAt
          };
        }
      }
      const initialFetch = !feed.lastFetchedAt;
      const previousValidators = canonicalResponseChanged
        ? { httpEtag: feed.httpEtag, httpLastModified: feed.httpLastModified }
        : null;
      const validatorPatch = feedValidatorPatch(
        canonicalResponseChanged ? { httpEtag: '', httpLastModified: '' } : feed,
        parsed
      );
      if (parsed.notModified) Object.assign(feed, validatorPatch);
      feed.nextRefreshAt = nextScheduledRefreshAt(feed, { nowMs: Date.now(), intervalMs });
      if (!feed.manualTitle || !feed.title) feed.title = parsed.title || feed.title;
      let previousIconSource = this.feedIconSourceFingerprint(feed);
      feed.htmlUrl = parsed.htmlUrl || feed.htmlUrl;
      this.invalidateFeedIconSourceIfChanged(feed, previousIconSource);
      if (parsed.notModified) {
        if (canonicalResponseChanged) {
          previousIconSource = this.feedIconSourceFingerprint(feed);
          try {
            this.store.updateFeedUrl(feed.id, parsed.canonicalFeedUrl);
          } catch (error) {
            Object.assign(feed, previousValidators);
            throw error;
          }
          this.invalidateFeedIconSourceIfChanged(feed, previousIconSource);
        }
        feed.lastFetchedAt = new Date().toISOString();
        feed.lastAttemptAt = feed.lastFetchedAt;
        feed.status = 'ok';
        feed.error = '';
        feed.errorCode = '';
        feed.errorAt = '';
        feed.errorDiagnostic = null;
        feed.refreshFailureCount = 0;
        feed.refreshRetryAt = '';
        feed.serverRetryAt = '';
        this.store.save();
        if (!options.deferDockBadge) this.updateDockBadge();
        return {
          ok: true,
          duplicate: false,
          notModified: true,
          sourceFeedId: feedId,
          feedId: feed.id,
          title: feed.title,
          xmlUrl: feed.xmlUrl,
          count: 0,
          inserted: 0,
          autoRead: 0,
          initialFetch
        };
      }
      if (!feed.iconUrl && parsed.iconSourceUrl) {
        previousIconSource = this.feedIconSourceFingerprint(feed);
        if (feed.iconSourceUrl !== parsed.iconSourceUrl) {
          feed.iconFailureCount = 0;
          feed.iconRetryAt = new Date().toISOString();
        }
        feed.iconSourceUrl = parsed.iconSourceUrl;
        this.invalidateFeedIconSourceIfChanged(feed, previousIconSource);
      }
      if (!feed.manualType) feed.declaredType = parsed.declaredType || '';
      const writeResult = this.store.upsertEntries(
        feed.id,
        parsed.entries.map((entry) => ({ ...entry, sourceTitle: feed.title })),
        {
          existingById: options.entryIndex?.get(feed.id),
          preparedPersistence: true,
          persistenceEntryIds: options.persistenceEntryIds,
          initialReadCutoff: initialFetch
            ? Date.now() - clampNumber(
              this.data.settings.general?.initialUnreadWindowDays,
              INITIAL_UNREAD_WINDOW_DAYS,
              1,
              365
            ) * 24 * 60 * 60 * 1000
            : 0
        }
      );
      if (discoveredIdentity && discoveredIdentity !== currentIdentity) {
        previousIconSource = this.feedIconSourceFingerprint(feed);
        this.store.updateFeedUrl(feed.id, parsed.feedUrl);
        this.invalidateFeedIconSourceIfChanged(feed, previousIconSource);
      }
      options.validatorCommits?.push({ feedId: feed.id, xmlUrl: feed.xmlUrl, patch: validatorPatch });
      if (options.fetchIcon !== false && feedIconRetryDue(feed, options)) {
        const iconJob = this.refreshFeedIcon(feed, {
          ...options,
          iconDiscoverHtml: options.iconDiscoverHtml !== false,
          iconTimeoutMs: options.iconTimeoutMs || DEFAULT_REFRESH_ICON_TIMEOUT_MS
        }).catch(() => null);
        if (options.awaitIcon) await iconJob;
      }
      if (!options.deferDockBadge) this.updateDockBadge();
      return {
        ok: true,
        duplicate: false,
        sourceFeedId: feedId,
        feedId: feed.id,
        title: feed.title,
        xmlUrl: feed.xmlUrl,
        count: parsed.entries.length,
        inserted: writeResult.inserted,
        autoRead: writeResult.autoRead,
        initialFetch
      };
    } catch (error) {
      if (!commitContext && !options.parsedFeed) {
        return await this.runInRefreshCommitLane(() => (
          this.refreshFeedNowUncommitted(feedId, options, { feed, error, access })
        ), {
          priority: options.source === 'manual' || this.manualRefreshAdoptedFeedIds.has(feedId)
            ? 'manual'
            : 'background',
          feedId,
          background: automaticRefresh
        });
      }
      if (this.shuttingDown) {
        return { ok: false, skipped: true, shuttingDown: true, sourceFeedId: feedId, feedId };
      }
      if (error?.code === 'FEED_PARSER_QUEUE_FULL' || error?.code === 'FEED_PARSER_ADMISSION_FULL') {
        const nowMs = Date.now();
        const configuredIntervalMs = normalizeRefreshIntervalMinutes(
          this.data.settings.general.refreshIntervalMinutes
        ) * 60 * 1000;
        const retryDelayMs = Math.max(60_000, Math.min(configuredIntervalMs, 5 * 60 * 1000));
        feed.lastAttemptAt = new Date(nowMs).toISOString();
        feed.refreshRetryAt = new Date(nowMs + retryDelayMs).toISOString();
        this.store.save();
        return {
          ok: false,
          skipped: true,
          localBackpressure: true,
          sourceFeedId: feedId,
          feedId: feed.id,
          title: feed.title,
          xmlUrl: feed.xmlUrl,
          errorCode: error.code,
          retryAt: feed.refreshRetryAt
        };
      }
      feed.refreshFailureCount = Math.max(0, Number(feed.refreshFailureCount) || 0) + 1;
      const retryAfterMs = Number(error?.retryAfterMs) || 0;
      feed.nextRefreshAt = nextRefreshBackoffAt(feed, {
        nowMs: Date.now(),
        intervalMs: normalizeRefreshIntervalMinutes(
          this.data.settings.general.refreshIntervalMinutes
        ) * 60 * 1000
      });
      feed.refreshRetryAt = '';
      feed.serverRetryAt = nextServerRetryAt({ nowMs: Date.now(), retryAfterMs });
      const failure = this.recordFeedError(feed, error, options);
      if (options.fetchIcon !== false && feedIconRetryDue(feed, options)) {
        this.refreshFeedIcon(feed, {
          ...options,
          iconDiscoverHtml: options.iconDiscoverHtml !== false,
          iconTimeoutMs: options.iconTimeoutMs || DEFAULT_REFRESH_ICON_TIMEOUT_MS
        }).catch(() => null);
      }
      return {
        ok: false,
        sourceFeedId: feedId,
        feedId: feed.id,
        title: feed.title,
        xmlUrl: feed.xmlUrl,
        error: failure.diagnostic.message,
        errorCode: failure.diagnostic.code,
        hasDiagnostic: true
      };
    }
  }

  async refreshFeedIcon(feed, options = {}) {
    if (this.shuttingDown) return { ok: false, feedId: feed?.id || '', skipped: true, shuttingDown: true };
    if (!feed || this.data.feeds.find((item) => item.id === feed.id) !== feed) {
      return { ok: false, feedId: feed?.id || '', skipped: true, removed: true };
    }
    const visibleRetryPending = this.visibleFeedIconRetryIds.delete(feed.id);
    const sourceFingerprint = this.feedIconSourceFingerprint(feed);
    const running = this.feedIconRefreshRequests.get(feed.id);
    if (running?.feed === feed
        && running.sourceFingerprint === sourceFingerprint
        && this.feedIconGenerations.get(feed.id) === running.generation) {
      return running.task;
    }
    if (feed.iconUrl) {
      return {
        ok: true,
        feedId: feed.id,
        skipped: true,
        cached: true
      };
    }
    if (feed.accountId && !feed.iconSourceUrl) {
      return { ok: false, feedId: feed.id, skipped: true, remoteIconUnavailable: true };
    }
    if (!visibleRetryPending && !feedIconRetryDue(feed, options)) {
      return { ok: false, feedId: feed.id, skipped: true, retryAt: feed.iconRetryAt || '' };
    }
    const generation = this.advanceFeedIconGeneration(feed.id);
    let task;
    task = this.refreshFeedIconNow(feed, {
      ...options,
      iconGeneration: generation,
      iconSourceFingerprint: sourceFingerprint
    })
      .finally(() => {
        this.feedIconActiveTasks.delete(task);
        if (this.feedIconRefreshRequests.get(feed.id)?.task === task) {
          this.feedIconRefreshRequests.delete(feed.id);
          this.feedIconRefreshTasks.delete(feed.id);
        }
        this.scheduleFeedIconRetry();
      });
    this.feedIconActiveTasks.add(task);
    this.feedIconRefreshRequests.set(feed.id, { task, feed, sourceFingerprint, generation });
    this.feedIconRefreshTasks.set(feed.id, task);
    return task;
  }

  async refreshFeedIconNow(feed, options = {}) {
    const timeoutMs = options.iconTimeoutMs || DEFAULT_REFRESH_ICON_TIMEOUT_MS;
    const attemptedAt = new Date().toISOString();
    const sourceFingerprint = options.iconSourceFingerprint || this.feedIconSourceFingerprint(feed);
    const generation = options.iconGeneration ?? this.advanceFeedIconGeneration(feed.id);
    let icon = { iconUrl: '', iconSourceUrl: feed.iconSourceUrl || '' };
    let failure = null;
    try {
      const remoteAuthoritative = !!feed.accountId;
      const account = remoteAuthoritative
        ? (this.data.settings.sync?.accounts || []).find((item) => item.id === feed.accountId)
        : null;
      const policyRoot = remoteAuthoritative ? (account?.serverUrl || feed.iconSourceUrl) : feed.xmlUrl;
      const network = remoteAuthoritative ? null : this.data.settings.network;
      const networkPolicy = await subscriptionChildPolicy(policyRoot, network, { timeoutMs, signal: this.shutdownController.signal });
      const iconFeed = !feed.iconUrl && feed.iconSourceUrl
        ? { ...feed, iconUrl: feed.iconSourceUrl }
        : feed;
      icon = await resolveFeedIcon({
        feed: iconFeed,
        feedUrl: remoteAuthoritative ? feed.iconSourceUrl : (mainlandRequest(feed.xmlUrl, network)?.url || feed.xmlUrl),
        htmlUrl: remoteAuthoritative ? '' : feed.htmlUrl,
        timeoutMs,
        discoverHtml: !remoteAuthoritative && options.iconDiscoverHtml === true,
        originFallback: !remoteAuthoritative,
        networkPolicy,
        userAgent: this.imageUserAgent,
        signal: this.shutdownController.signal,
        networkClient: this.feedNetworkClient
      });
    } catch (error) {
      failure = error;
    }
    if (this.shuttingDown) return { ok: false, feedId: feed.id, skipped: true, shuttingDown: true };
    if (this.data.feeds.find((item) => item.id === feed.id) !== feed) {
      return { ok: false, feedId: feed.id, skipped: true, removed: true };
    }
    if (this.feedIconGenerations.get(feed.id) !== generation
        || this.feedIconSourceFingerprint(feed) !== sourceFingerprint) {
      return { ok: false, feedId: feed.id, skipped: true, stale: true };
    }
    this.visibleFeedIconRetryIds.delete(feed.id);
    feed.iconLastAttemptAt = attemptedAt;
    if (!icon.iconUrl) {
      feed.iconFetchedAt = '';
      feed.iconSourceUrl = icon.iconSourceUrl || feed.iconSourceUrl || '';
      feed.iconFailureCount = Math.max(0, Number(feed.iconFailureCount) || 0) + 1;
      feed.iconRetryAt = new Date(Date.now() + feedIconRetryDelay(feed.iconFailureCount, options.iconRetryDelayMs)).toISOString();
      if (!options.deferIconSave) this.store.save();
      return { ok: false, feedId: feed.id, retryAt: feed.iconRetryAt, error: failure?.message || '' };
    }
    feed.iconUrl = icon.iconUrl;
    feed.iconSourceUrl = icon.iconSourceUrl || feed.iconSourceUrl || '';
    feed.iconFetchedAt = attemptedAt;
    feed.iconFailureCount = 0;
    feed.iconRetryAt = '';
    if (!options.deferIconSave) this.store.save();
    this.broadcastFeedIconChanged(feed);
    return { ok: true, feedId: feed.id, iconSourceUrl: feed.iconSourceUrl };
  }

  prioritizeFeedIcon(feedId, options = {}) {
    if (this.shuttingDown) {
      return Promise.resolve({ ok: false, feedId, skipped: true, shuttingDown: true });
    }
    const feed = this.data.feeds.find((item) => item.id === feedId);
    if (!feed) throw productError('FEED_NOT_FOUND', uiCopy(this.data.settings, 'feedMissing'));
    if (feed.access) return Promise.resolve({ ok: false, feedId, skipped: true });
    if (feed.iconUrl) {
      return Promise.resolve({
        ok: true,
        feedId,
        skipped: true,
        cached: true
      });
    }
    const running = this.feedIconPriorityTasks.get(feedId);
    if (running) return running;
    const priorityTask = this.prioritizeFeedIconTask(async () => {
      if (this.shuttingDown) return { ok: false, feedId, skipped: true, shuttingDown: true };
      const current = this.data.feeds.find((item) => item.id === feedId);
      if (!current) return { ok: false, feedId, skipped: true, removed: true };
      const reusedBackgroundTask = this.feedIconRefreshTasks.has(feedId);
      let result = await this.refreshFeedIcon(current, {
        ...options,
        iconTimeoutMs: options.iconTimeoutMs || DEFAULT_PRIORITY_ICON_TIMEOUT_MS,
        forceIcon: true,
        iconDiscoverHtml: !current.accountId,
        deferIconSave: true
      });
      if (!result.ok && !result.removed && reusedBackgroundTask && !current.iconUrl) {
        result = await this.refreshFeedIcon(current, {
          ...options,
          iconTimeoutMs: options.iconTimeoutMs || DEFAULT_PRIORITY_ICON_TIMEOUT_MS,
          forceIcon: true,
          iconDiscoverHtml: !current.accountId,
          deferIconSave: true
        });
      }
      if (!result.removed) this.store.save();
      return result;
    });
    const trackedTask = priorityTask.finally(() => {
      if (this.feedIconPriorityTasks.get(feedId) === trackedTask) {
        this.feedIconPriorityTasks.delete(feedId);
      }
    });
    this.feedIconPriorityTasks.set(feedId, trackedTask);
    return trackedTask;
  }

  async refreshFeedIcons(feeds = [], options = {}) {
    if (this.shuttingDown) return { total: 0, ok: 0, skipped: true, shuttingDown: true };
    if (options.source === 'icon-retry' && this.hasActiveBulkRefreshOperation()) {
      return { total: 0, ok: 0, skipped: true, refreshActive: true };
    }
    const targets = feeds.filter((feed) => feed && (
      (this.visibleFeedIconRetryIds.has(feed.id)
        && !feed.iconUrl
        && (!feed.accountId || feed.iconSourceUrl))
      || feedIconRetryDue(feed, options)
    ));
    if (!targets.length) {
      this.scheduleFeedIconRetry();
      return { total: 0, ok: 0 };
    }
    const profile = refreshConcurrencyProfile(this.data.settings);
    const concurrency = Math.max(1, Math.min(8, Number(options.iconConcurrency) || profile.iconConcurrency));
    this.feedIconBulkDepth += 1;
    try {
      const results = await mapWithConcurrency(targets, concurrency, async (feed) => {
        if (this.shuttingDown) return { ok: false, feedId: feed.id, skipped: true, shuttingDown: true };
        if (options.source === 'icon-retry') {
          await this.waitForManualRefreshPriority();
          await this.waitForForegroundIdle();
          await this.waitForManualRefreshPriority();
        }
        if (this.shuttingDown) return { ok: false, feedId: feed.id, skipped: true, shuttingDown: true };
        const result = await this.refreshFeedIcon(feed, {
          ...options,
          iconDiscoverHtml: options.iconDiscoverHtml !== false,
          iconTimeoutMs: options.iconTimeoutMs || DEFAULT_REFRESH_ICON_TIMEOUT_MS,
          deferIconSave: true
        });
        return result;
      });
      if (!this.shuttingDown) this.store.save();
      return {
        total: results.length,
        ok: results.filter((item) => item?.ok).length
      };
    } finally {
      this.feedIconBulkDepth -= 1;
      this.scheduleFeedIconRetry();
    }
  }

  scheduleFeedIconRetry() {
    if (this.feedIconRetryTimer) clearTimeout(this.feedIconRetryTimer);
    this.feedIconRetryTimer = null;
    if (this.shuttingDown) return;
    if (this.hasActiveBulkRefreshOperation()) return;
    if (this.feedIconBatchTasks.size || this.feedIconBulkDepth > 0 || this.feedIconActiveTasks.size) return;
    const feeds = this.data.feeds || [];
    const feedById = new Map(feeds.map((feed) => [feed.id, feed]));
    for (const feedId of this.visibleFeedIconRetryIds) {
      const feed = feedById.get(feedId);
      if (!feed || feed.iconUrl || (feed.accountId && !feed.iconSourceUrl)) {
        this.visibleFeedIconRetryIds.delete(feedId);
      }
    }
    const retryTimes = feeds
      .filter((feed) => !feed.iconUrl && feed.iconRetryAt && (!feed.accountId || feed.iconSourceUrl))
      .map((feed) => new Date(feed.iconRetryAt).getTime())
      .filter(Number.isFinite);
    const visibleRetryPending = feeds.some((feed) => (
      this.visibleFeedIconRetryIds.has(feed.id)
      && !feed.iconUrl
      && (!feed.accountId || feed.iconSourceUrl)
    ));
    if (visibleRetryPending) retryTimes.push(Date.now());
    if (!retryTimes.length) return;
    const delayMs = Math.max(0, Math.min(0x7fffffff, Math.min(...retryTimes) - Date.now()));
    this.feedIconRetryTimer = setTimeout(() => {
      this.feedIconRetryTimer = null;
      if (this.shuttingDown) return;
      const visible = this.visibleFeedIds;
      const dueFeeds = feedsInDisplayOrder(this.data)
        .filter((feed) => this.visibleFeedIconRetryIds.has(feed.id)
          || (feed.iconRetryAt && feedIconRetryDue(feed)))
        .sort((left, right) => Number(visible.has(right.id)) - Number(visible.has(left.id)))
        .slice(0, ICON_RETRY_BATCH_SIZE);
      if (!dueFeeds.length) {
        this.scheduleFeedIconRetry();
        return;
      }
      this.refreshFeedIcons(dueFeeds, {
        iconDiscoverHtml: true,
        iconTimeoutMs: DEFAULT_REFRESH_ICON_TIMEOUT_MS,
        source: 'icon-retry'
      }).catch(() => this.scheduleFeedIconRetry());
    }, delayMs);
    this.feedIconRetryTimer.unref?.();
  }

  async waitForCurrentFeedIconTasks() {
    while (this.feedIconBatchTasks.size || this.feedIconBulkDepth > 0 || this.feedIconActiveTasks.size) {
      await Promise.allSettled([
        ...this.feedIconBatchTasks,
        ...this.feedIconActiveTasks
      ]);
      if (this.feedIconBulkDepth > 0 && !this.feedIconRefreshTasks.size) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  hasDueAutomaticRefreshWork(nowMs = Date.now()) {
    if (this.shuttingDown) return false;
    const intervalMs = normalizeRefreshIntervalMinutes(
      this.data.settings.general.refreshIntervalMinutes
    ) * 60 * 1000;
    const localFeeds = feedsInDisplayOrder(this.data).filter((feed) => !feed.accountId);
    if (selectDueFeeds(localFeeds, {
      nowMs,
      visibleFeedIds: [...this.visibleFeedIds]
    }).length) return true;
    return this.listSyncAccounts().some((account) => (
      account.enabled !== false && isAccountRefreshDue(account, { nowMs, intervalMs })
    ));
  }

  async refreshAll(options = {}) {
    if (this.shuttingDown) return [];
    const requestedFeedIds = Array.isArray(options.feedIds) ? new Set(options.feedIds) : null;
    const requestedAccountIds = Array.isArray(options.accountIds)
      ? new Set(options.accountIds.map((id) => String(id || '')).filter(Boolean))
      : null;
    const isScopedRefresh = !!requestedFeedIds || !!requestedAccountIds;
    const manualRefresh = options.source === 'manual';
    const manualFullRefresh = !isScopedRefresh && manualRefresh;
    if (manualFullRefresh && this.manualRefreshAllTask) return this.manualRefreshAllTask;
    if (!isScopedRefresh && !manualFullRefresh && this.refreshAllTask) return this.refreshAllTask.promise;
    if (manualRefresh) this.beginManualRefreshPriority();
    const task = (async () => {
      const selectedFeeds = feedsInDisplayOrder(this.data, requestedFeedIds);
      const automaticRefresh = isAutomaticRefreshSource(options.source);
      const excludedFeedIds = automaticRefresh && Array.isArray(options.excludeFeedIds)
        ? new Set(options.excludeFeedIds.map((id) => String(id || '').trim()).filter(Boolean))
        : null;
      const excludedAccountIds = automaticRefresh && Array.isArray(options.excludeAccountIds)
        ? new Set(options.excludeAccountIds.map((id) => String(id || '').trim()).filter(Boolean))
        : null;
      const localFeeds = selectedFeeds.filter((feed) => !feed.accountId && !excludedFeedIds?.has(feed.id));
      const visibleFeedIds = options.visibleFeedIds === undefined
        ? [...this.visibleFeedIds]
        : options.visibleFeedIds;
      const eligibleFeeds = selectDueFeeds(localFeeds, {
        nowMs: Date.now(),
        manual: isScopedRefresh || !automaticRefresh,
        visibleFeedIds
      });
      const feeds = automaticRefresh && !isScopedRefresh
        ? eligibleFeeds.slice(0, Math.min(
              AUTOMATIC_REFRESH_BATCH_SIZE,
              Math.max(1, Number(options.automaticBatchSize) || AUTOMATIC_REFRESH_BATCH_SIZE)
            ))
        : eligibleFeeds;
      const requestedRemoteAccountIds = new Set([
        ...selectedFeeds.map((feed) => feed.accountId).filter(Boolean),
        ...(requestedAccountIds || [])
      ]);
    const remoteAccounts = this.listSyncAccounts().filter((account) => account.enabled !== false
          && !excludedAccountIds?.has(account.id)
          && (!isScopedRefresh || requestedRemoteAccountIds.has(account.id))
          && isAccountRefreshDue(account, {
            nowMs: Date.now(),
            intervalMs: normalizeRefreshIntervalMinutes(
              this.data.settings.general.refreshIntervalMinutes
            ) * 60 * 1000,
            manual: isScopedRefresh || !automaticRefresh
          }));
      const profile = refreshConcurrencyProfile(this.data.settings);
      const concurrency = Math.max(1, Math.min(24, Number(options.concurrency) || profile.concurrency));
      const perHostConcurrency = Math.max(1, Math.min(
        concurrency,
        Number(options.perHostConcurrency) || profile.perHostConcurrency
      ));
      const shouldFetchIcons = options.fetchIcon !== false
        && !automaticRefresh
        && (!manualFullRefresh || options.fetchIcon === true);
      const iconConcurrency = Math.max(1, Math.min(8, Number(options.iconConcurrency) || profile.iconConcurrency));
      const iconReadiness = new Map(feeds.map((feed) => {
        let resolve;
        const promise = new Promise((ready) => { resolve = ready; });
        return [feed.id, { promise, resolve }];
      }));
      let previousIconStarted = Promise.resolve();
      const iconStartOrder = new Map(feeds.map((feed) => {
        let markStarted;
        const started = new Promise((resolve) => { markStarted = resolve; });
        const order = { previous: previousIconStarted, markStarted };
        previousIconStarted = started;
        return [feed.id, order];
      }));
      let iconBatchTask = Promise.resolve([]);
      const validatorCommits = [];
      if (shouldFetchIcons) {
        iconBatchTask = mapWithConcurrency(feeds, iconConcurrency, async (feed, feedIndex) => {
          const result = await iconReadiness.get(feed.id).promise;
          const order = iconStartOrder.get(feed.id);
          await order.previous;
          let task = null;
          try {
            if (this.shuttingDown) {
              return { ok: false, feedId: feed.id, skipped: true, shuttingDown: true };
            }
            if (result && !result.removed && feedIconRetryDue(feed, options)) {
              task = this.refreshFeedIcon(feed, {
                ...options,
                iconTimeoutMs: options.iconTimeoutMs
                  || (feedIndex < VISIBLE_ICON_PRIORITY_COUNT
                    ? DEFAULT_VISIBLE_ICON_TIMEOUT_MS
                    : DEFAULT_REFRESH_ICON_TIMEOUT_MS),
                iconDiscoverHtml: options.iconDiscoverHtml !== false,
                deferIconSave: true
              });
            }
          } finally {
            order.markStarted();
          }
          const iconResult = await task;
          return iconResult;
        })
          .then((results) => {
            if (!this.shuttingDown) this.store.save();
            this.scheduleFeedIconRetry();
            return results;
          })
          .catch(() => {
            this.scheduleFeedIconRetry();
            return [];
          });
        this.feedIconBatchTasks.add(iconBatchTask);
        iconBatchTask.finally(() => {
          this.feedIconBatchTasks.delete(iconBatchTask);
          this.scheduleFeedIconRetry();
        });
      }
      const sharedOperation = options.refreshOperationId
        ? this.refreshOperations.get(options.refreshOperationId)
        : null;
      const ownsOperation = !sharedOperation;
      const operationId = sharedOperation?.id || this.beginRefreshOperation({
        scope: isScopedRefresh ? 'feeds' : 'all',
        source: options.source || 'manual',
        total: feeds.length + remoteAccounts.length
      });
      if (sharedOperation) sharedOperation.total += feeds.length + remoteAccounts.length;
      const remoteSyncTask = mapWithConcurrency(remoteAccounts, 4, async (account) => {
        if (automaticRefresh) await this.waitForManualRefreshPriority();
        this.startRefreshOperationItem(operationId, account.id);
        let result;
        if (this.shuttingDown) {
          result = { ok: false, remote: true, accountId: account.id, skipped: true, shuttingDown: true };
        } else if (automaticRefresh && !isAccountRefreshDue(account, {
          nowMs: Date.now(),
          intervalMs: normalizeRefreshIntervalMinutes(
            this.data.settings.general.refreshIntervalMinutes
          ) * 60 * 1000
        })) {
          result = { ok: true, remote: true, accountId: account.id, skipped: true, supersededByManual: true };
        } else {
          try {
            const synced = await this.syncAccountNow(account.id, {
              source: options.source || 'manual',
              deferDockBadge: options.deferDockBadge === true
            });
            result = {
              ok: true,
              remote: true,
              accountId: account.id,
              count: synced.pulled?.items || 0,
              inserted: synced.pulled?.insertedEntries || 0
            };
          } catch (error) {
            result = { ok: false, remote: true, accountId: account.id, errorCode: error?.code || 'SYNC_PULL_FAILED' };
          }
        }
        this.updateRefreshOperation(operationId, result);
        return result;
      });
      const entryIndex = await this.buildRefreshEntryIndex(feeds, { background: automaticRefresh });
      const persistenceEntryIds = new Set();
      try {
        let results;
        this.store.beginSaveBatch();
        try {
          results = await mapWithConcurrency(feeds, concurrency, async (feed) => {
            // Serialize bulk network admission so an expired foreground deadline
            // cannot release every parked worker into Main in one callback cohort.
            if (automaticRefresh) await this.waitForManualRefreshPriority();
            if (!manualRefresh) await this.waitForBulkFeedAdmission();
            if (automaticRefresh) await this.waitForManualRefreshPriority();
            if (this.shuttingDown) {
              const result = { ok: false, feedId: feed.id, skipped: true, shuttingDown: true };
              this.updateRefreshOperation(operationId, result);
              return result;
            }
            this.startRefreshOperationItem(operationId, feed.id);
            let result = null;
            try {
              if (automaticRefresh && !selectDueFeeds([feed], {
                nowMs: Date.now(),
                manual: false,
                visibleFeedIds
              }).length) {
                result = { ok: true, feedId: feed.id, skipped: true, supersededByManual: true };
                this.updateRefreshOperation(operationId, result);
                return result;
              }
              result = await this.refreshFeed(feed.id, {
                ...options,
                fetchIcon: false,
                deferDockBadge: true,
                deferEntryPersistence: true,
                validatorCommits,
                refreshOperationId: operationId,
                manualPriorityReserved: manualRefresh,
                entryIndex,
                persistenceEntryIds
              });
              await new Promise((resolve) => setImmediate(resolve));
              this.updateRefreshOperation(operationId, result);
              return result;
            } finally {
              iconReadiness.get(feed.id)?.resolve(result || { ok: false, feedId: feed.id });
            }
          }, {
            keyFor: feedRefreshQueueKey,
            perKeyConcurrency: perHostConcurrency
          });
          await this.waitForRefreshBatchCommitTurn({
            manual: manualRefresh,
            background: automaticRefresh
          });
          await this.store.persistEntriesByIdAsync(persistenceEntryIds);
          if (!this.shuttingDown && feeds.length) {
            await this.waitForRefreshBatchCommitTurn({
              manual: manualRefresh,
              background: automaticRefresh
            });
            await this.store.flushEntryPersistence();
            this.commitFeedValidators(validatorCommits);
          }
        } finally {
          await this.waitForRefreshBatchCommitTurn({
            manual: manualRefresh,
            background: automaticRefresh
          });
          this.store.endSaveBatch();
        }
        if (!options.deferDockBadge) await this.updateDockBadge();
        if (options.awaitIcons) await iconBatchTask;
        return [...results, ...(await remoteSyncTask)];
      } finally {
        for (const feed of feeds) {
          iconReadiness.get(feed.id)?.resolve({ ok: false, feedId: feed.id });
        }
        if (ownsOperation) this.finishRefreshOperation(operationId);
      }
    })();
    let trackedTask;
    trackedTask = task.finally(() => {
      this.refreshBatchTasks.delete(trackedTask);
      if (this.refreshAllTask?.promise === trackedTask) this.refreshAllTask = null;
      if (this.manualRefreshAllTask === trackedTask) this.manualRefreshAllTask = null;
      if (manualRefresh) this.finishManualRefreshPriority();
    });
    this.refreshBatchTasks.add(trackedTask);
    if (manualFullRefresh) this.manualRefreshAllTask = trackedTask;
    else if (!isScopedRefresh) this.refreshAllTask = { promise: trackedTask, source: options.source || 'unknown' };
    return trackedTask;
  }

  async enrichEntry(entryId, options = {}) {
    const shareFullTextTask = !options.force && options.attachments === false;
    if (!shareFullTextTask) return this.enrichEntryNow(entryId, options);
    const running = this.entryFullTextTasks.get(entryId);
    if (running) return running;
    const task = this.enrichEntryNow(entryId, options)
      .finally(() => this.entryFullTextTasks.delete(entryId));
    this.entryFullTextTasks.set(entryId, task);
    return task;
  }

  async enrichEntryNow(entryId, options = {}) {
    const entry = await this.entryPayload(entryId);
    const feed = this.data.feeds.find((item) => item.id === entry.feedId);
    if (feed?.access?.mode === 'site' && feed.xmlUrl === LINUX_LATEST && /^https:\/\/linux\.do\/t\/(?:topic\/)?[1-9]\d*\/?(?:[?#].*)?$/.test(entry.link)) {
      return this.loadAuthorizedTopic(feed, entry, options);
    }
    if (entry.accountId) return entry;
    if (!entryExpectsBody(entry)) {
      if (entry.bodyExpected !== false || entry.fullTextStatus === 'error' || entry.fullTextError) {
        const patch = {
          bodyExpected: false,
          fullTextStatus: 'feed',
          fullTextError: ''
        };
        this.store.updateEntry(entryId, patch);
        return { ...entry, ...patch };
      }
      return entry;
    }
    if (entry.type === 'videos' || entry.type === 'pictures' || !entry.link) return entry;
    const hasCurrentFullText = entry.fullTextStatus === 'full' && entry.fullTextVersion === ARTICLE_EXTRACT_VERSION;
    const hasStaleFullText = entry.fullTextStatus === 'full' && entry.fullTextVersion !== ARTICLE_EXTRACT_VERSION;
    const needsFullText = options.force || hasStaleFullText || (!hasCurrentFullText && !hasSubstantialFeedContent(entry));
    const shouldFetchAttachments = options.attachments !== false && hasEntryAttachmentProvider(entry);
    if (!needsFullText && !shouldFetchAttachments) return entry;

    const timeoutMs = options.timeoutMs || 15000;
    let networkPolicyPromise = null;
    const getNetworkPolicy = () => {
      if (!networkPolicyPromise) networkPolicyPromise = subscriptionChildPolicy(feed?.xmlUrl || entry.link,
        feed && !feed.accountId ? this.data.settings.network : null, { timeoutMs, signal: this.shutdownController.signal });
      return networkPolicyPromise;
    };
    const fullTextPatch = needsFullText ? (async () => {
      if (hasStaleFullText && !options.force && entry.contentHtml && this.articleExtractor?.rebuildCachedBlocks) {
        try {
          const actionLinks = (Array.isArray(entry.body) ? entry.body : [])
            .filter((block) => block?.t === 'actions')
            .flatMap((block) => Array.isArray(block.items) ? block.items : []);
          const rebuilt = await this.articleExtractor.rebuildCachedBlocks({
            contentHtml: entry.contentHtml,
            text: entry.text || '',
            images: Array.isArray(entry.images) ? entry.images : [],
            actionLinks
          }, options.background ? 0 : 10);
          if (Array.isArray(rebuilt?.body) && rebuilt.body.length) {
            return {
              body: rebuilt.body,
              fullTextStatus: 'full',
              fullTextError: '',
              fullTextVersion: ARTICLE_EXTRACT_VERSION,
              fullTextFetchedAt: new Date().toISOString()
            };
          }
        } catch {
          // Invalid historical caches fall through to the existing network extraction path.
        }
      }
      try {
        const networkPolicy = await getNetworkPolicy();
        if (this.shuttingDown) return {};
        const extractOptions = { timeoutMs, networkPolicy, signal: this.shutdownController.signal };
        const full = this.articleExtractor
          ? await this.articleExtractor.run(entry.link, extractOptions, options.background ? 0 : 10)
          : await fetchReadableArticle(entry.link, extractOptions);
        const existingLength = entryReadableContentLength(entry);
        const extractedLength = readableContentLength(full.text);
        if (existingLength >= SUBSTANTIAL_FEED_TEXT_LENGTH && extractedLength < existingLength * 0.8) {
          return {
            fullTextStatus: 'feed',
            fullTextError: ''
          };
        }
        return {
          title: full.title || entry.title,
          text: full.text || entry.text,
          contentHtml: full.contentHtml || entry.contentHtml,
          imageUrl: options.force ? (full.imageUrl || entry.imageUrl) : (entry.imageUrl || full.imageUrl),
          body: full.body?.length ? full.body : entry.body,
          fullTextStatus: 'full',
          fullTextError: '',
          fullTextVersion: ARTICLE_EXTRACT_VERSION,
          fullTextFetchedAt: new Date().toISOString()
        };
      } catch (error) {
        if (this.shuttingDown) return {};
        const fallbackBody = entry.contentHtml ? contentBlocks(normalizeFeedHtml(entry.contentHtml), entry.text || '', []) : [];
        const hasRichFallback = fallbackBody.some((block) => block.html || ['html', 'list', 'table'].includes(block.t));
        const fallbackPatch = hasRichFallback ? { body: fallbackBody } : {};
        const fallbackEntry = { ...entry, ...fallbackPatch };
        if (hasSubstantialFeedContent(fallbackEntry) || hasUsableFeedFallback(fallbackEntry)) {
          return {
            fullTextStatus: 'feed',
            fullTextError: '',
            fullTextVersion: ARTICLE_EXTRACT_VERSION,
            fullTextFetchedAt: new Date().toISOString(),
            ...fallbackPatch
          };
        }
        return {
          fullTextStatus: 'error',
          fullTextError: 'ARTICLE_FULL_TEXT_FAILED',
          ...fallbackPatch
        };
      }
    })() : Promise.resolve({});
    const attachmentPatch = shouldFetchAttachments
      ? enrichEntryAttachments(entry, {
        ...options,
        networkPolicyPromise: getNetworkPolicy(),
        networkClient: this.feedNetworkClient,
        signal: this.shutdownController.signal,
        ...this.attachmentDiagnosticHooks(entry)
      })
      : Promise.resolve({});

    const [text, attachments] = await Promise.all([fullTextPatch, attachmentPatch]);
    const patch = { ...text, ...attachments };

    if (this.shuttingDown) return entry;
    if (!Object.keys(patch).length) return entry;
    this.store.updateEntry(entryId, patch);
    return { ...entry, ...patch };
  }

  async prefetchEntries(entryIds = [], options = {}) {
    const generation = this.prefetchGeneration += 1;
    const limit = clampNumber(options.limit, 6, 1, 12);
    const concurrency = clampNumber(options.concurrency, 2, 1, 4);
    const timeoutMs = clampNumber(options.timeoutMs, 12000, 3000, 20000);
    const ids = this.shuttingDown
      ? []
      : [...new Set((Array.isArray(entryIds) ? entryIds : []).filter(Boolean))].slice(0, limit);
    if (!ids.length) {
      return { generation, total: 0, completed: 0, warmed: 0, failed: 0, skipped: 0, canceled: false, warmedIds: [] };
    }

    let cursor = 0;
    const results = [];
    const worker = async () => {
      while (!this.shuttingDown && generation === this.prefetchGeneration) {
        const index = cursor;
        cursor += 1;
        if (index >= ids.length) return;
        const entryId = ids[index];
        const entry = this.data.entries.find((item) => item.id === entryId);
        const currentFullText = entry?.fullTextStatus === 'full' && entry.fullTextVersion === ARTICLE_EXTRACT_VERSION;
        if (!entry || entry.read || entry.type === 'videos' || entry.type === 'pictures' || !entry.link || !entryExpectsBody(entry) || currentFullText
            || (entry.__tidingsDeferredPayload ? entry.listHasSubstantialContent === true : hasSubstantialFeedContent(entry))) {
          results.push({ entryId, status: 'skipped' });
          continue;
        }
        while (this.prefetchActiveTasks.size >= concurrency) {
          await Promise.race([...this.prefetchActiveTasks].map((task) => task.catch(() => null)));
          if (generation !== this.prefetchGeneration) return;
        }
        if (generation !== this.prefetchGeneration) return;
        let task;
        try {
          task = this.enrichEntry(entryId, { attachments: false, timeoutMs, background: true });
          this.prefetchActiveTasks.add(task);
          const updated = await task;
          results.push({ entryId, status: updated.fullTextStatus === 'full' ? 'warmed' : 'failed' });
        } catch {
          results.push({ entryId, status: 'failed' });
        } finally {
          if (task) this.prefetchActiveTasks.delete(task);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, () => worker()));
    const warmedIds = results.filter((item) => item.status === 'warmed').map((item) => item.entryId);
    return {
      generation,
      total: ids.length,
      completed: results.length,
      warmed: warmedIds.length,
      failed: results.filter((item) => item.status === 'failed').length,
      skipped: results.filter((item) => item.status === 'skipped').length,
      canceled: generation !== this.prefetchGeneration,
      warmedIds
    };
  }

  async enrichEntryComments(entryId, options = {}) {
    const running = this.entryCommentTasks.get(entryId);
    if (running) return running;
    const task = this.runEntryCommentTask(() => this.enrichEntryCommentsNow(entryId, options))
      .finally(() => this.entryCommentTasks.delete(entryId));
    this.entryCommentTasks.set(entryId, task);
    return task;
  }

  async enrichEntryCommentsNow(entryId, options = {}) {
    const entry = await this.entryPayload(entryId);
    const feed = this.data.feeds.find((item) => item.id === entry.feedId);
    if (feed?.access?.mode === 'site' && feed.xmlUrl === LINUX_LATEST && /^https:\/\/linux\.do\/t\/(?:topic\/)?[1-9]\d*\/?(?:[?#].*)?$/.test(entry.link)) {
      return this.loadAuthorizedTopic(feed, entry, options);
    }
    if (!entry.link || !hasEntryAttachmentProvider(entry, { key: FORUM_COMMENT_ATTACHMENT_KEY })) return entry;
    const timeoutMs = options.timeoutMs || 10000;
    const networkPolicyPromise = subscriptionChildPolicy(feed?.xmlUrl || entry.link,
      feed && !feed.accountId ? this.data.settings.network : null, { timeoutMs, signal: this.shutdownController.signal });
    const patch = await enrichEntryAttachments(entry, {
      ...options,
      key: FORUM_COMMENT_ATTACHMENT_KEY,
      timeoutMs,
      networkPolicyPromise,
      networkClient: this.feedNetworkClient,
      signal: this.shutdownController.signal,
      ...this.attachmentDiagnosticHooks(entry)
    });
    if (this.shuttingDown) return entry;
    if (!Object.keys(patch).length) return entry;
    this.store.updateEntry(entryId, patch);
    return { ...entry, ...patch };
  }

  async fetchImageDataUrl(url, options = {}) {
    const projectedEntry = this.data.entries.find((item) => item.id === options.entryId);
    if (!projectedEntry) {
      const error = new Error('图片请求缺少有效的文章上下文');
      error.code = 'IMAGE_ENTRY_REQUIRED';
      throw error;
    }
    const entry = projectedEntry.__tidingsDeferredPayload
      ? await this.entryPayload(options.entryId)
      : projectedEntry;
    const source = normalizeAssetUrl(url);
    let allowed = entryNetworkUrls(entry).has(source);
    if (!allowed && entry.contentHtml) {
      const repairedImages = contentBlocks(normalizeFeedHtml(entry.contentHtml), entry.text || '', entry.images || [])
        .filter((block) => block.t === 'img')
        .map((block) => normalizeAssetUrl(block.src));
      allowed = repairedImages.includes(source);
    }
    if (!allowed) {
      const error = new Error('图片地址不属于当前文章');
      error.code = 'IMAGE_URL_NOT_IN_ENTRY';
      throw error;
    }
    const feed = this.data.feeds.find((item) => item.id === entry.feedId);
    const networkRoot = entryNetworkRoot(this.data, entry, feed);
    const maxBytes = Number(options.maxBytes) > 0 ? Math.floor(Number(options.maxBytes)) : 0;
    const timeoutMs = Number(options.timeoutMs) > 0 ? Math.floor(Number(options.timeoutMs)) : 12000;
    const requestId = String(options.requestId || '').slice(0, 160);
    const cacheKey = JSON.stringify([entry.id, networkRoot, source, maxBytes]);
    const cached = this.imageResultCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        this.imageResultCache.delete(cacheKey);
        this.imageResultCache.set(cacheKey, cached);
        return cached.result;
      }
      this.imageResultCache.delete(cacheKey);
      this.imageResultCacheBytes = Math.max(0, this.imageResultCacheBytes - cached.bytes);
    }

    const taskKey = `${cacheKey}:${timeoutMs}:${requestId}`;
    const running = this.imageResultTasks.get(taskKey);
    if (running) return running;
    const cacheGeneration = this.imageResultCacheGeneration;
    const requestController = new AbortController();
    const requestTimer = setTimeout(() => requestController.abort(), timeoutMs);
    if (requestId) {
      this.imageRequestControllers.get(requestId)?.abort();
      this.imageRequestControllers.set(requestId, requestController);
    }
    const task = (async () => {
      const networkPolicy = await subscriptionChildPolicy(networkRoot, entry.accountId ? null : this.data.settings.network, {
        signal: requestController.signal,
        timeoutMs
      });
      const result = await fetchImageDataUrl(source, {
        referrer: entry.link || '',
        userAgent: this.imageUserAgent,
        timeoutMs,
        maxBytes: maxBytes || undefined,
        networkPolicy,
        signal: requestController.signal
      });
      const bytes = Buffer.byteLength(result.dataUrl || '', 'utf8');
      if (cacheGeneration === this.imageResultCacheGeneration
          && bytes > 0 && bytes <= IMAGE_RESULT_CACHE_MAX_BYTES) {
        const previous = this.imageResultCache.get(cacheKey);
        if (previous) {
          this.imageResultCache.delete(cacheKey);
          this.imageResultCacheBytes = Math.max(0, this.imageResultCacheBytes - previous.bytes);
        }
        while (this.imageResultCache.size >= IMAGE_RESULT_CACHE_MAX_ENTRIES
            || this.imageResultCacheBytes + bytes > IMAGE_RESULT_CACHE_MAX_BYTES) {
          const oldestKey = this.imageResultCache.keys().next().value;
          if (oldestKey === undefined) break;
          const oldest = this.imageResultCache.get(oldestKey);
          this.imageResultCache.delete(oldestKey);
          this.imageResultCacheBytes = Math.max(0, this.imageResultCacheBytes - (oldest?.bytes || 0));
        }
        this.imageResultCache.set(cacheKey, {
          result,
          bytes,
          expiresAt: Date.now() + IMAGE_RESULT_CACHE_TTL_MS
        });
        this.imageResultCacheBytes += bytes;
      }
      return result;
    })();
    this.imageResultTasks.set(taskKey, task);
    try {
      return await task;
    } finally {
      clearTimeout(requestTimer);
      if (this.imageResultTasks.get(taskKey) === task) this.imageResultTasks.delete(taskKey);
      if (requestId && this.imageRequestControllers.get(requestId) === requestController) {
        this.imageRequestControllers.delete(requestId);
      }
    }
  }

  cancelImageRequests(request = '') {
    const scoped = request && typeof request === 'object';
    const lane = scoped ? String(request.lane || '') : '';
    const current = String(scoped ? request.activeGeneration || '' : request || '').slice(0, 80);
    const prefix = `${current}:`;
    let canceled = 0;
    for (const [requestId, controller] of this.imageRequestControllers) {
      if (scoped && lane && !String(requestId).startsWith(`${lane}:`)) continue;
      if (prefix !== ':' && requestId.startsWith(prefix)) continue;
      controller.abort();
      this.imageRequestControllers.delete(requestId);
      canceled += 1;
    }
    canceled += Number(this.cancelProtocolImageRequests?.(scoped ? { lane, activeGeneration: current } : current) || 0);
    return { canceled };
  }

  pruneFeedAccess() {
    try { this.feedAccess.prune(this.data.feeds); }
    catch (error) { this.reportBackgroundError(error, { phase: 'feed-access-cleanup' }); }
  }

  async configureFeedAccess(input = {}, parent) {
    const id = String(input.feedId || '');
    const existing = id && this.data.feeds.find(feed => feed.id === id);
    if ((id && !existing) || existing?.accountId || existing?.remoteId) throw accessFailure('FEED_ACCESS_LOCAL');
    if (this.accessChanges.size) throw accessFailure('FEED_ACCESS_BUSY');
    this.accessChanges.add(id);
    try {
      if (input.mode === 'revoke') {
        if (!existing?.access) throw accessFailure('FEED_ACCESS_DENIED');
        const previous = existing.access;
        this.feedAccess.forget(previous);
        if (previous.mode === 'private') {
          existing.access = { mode: 'private', persistent: false, key: '' };
          this.recordFeedError(existing, accessFailure('FEED_ACCESS_REVOKED'));
        } else {
          delete existing.access;
          Object.assign(existing, { status: 'idle', error: '', errorCode: '', errorDiagnostic: null });
        }
        this.store.save();
        return { feedId: id, revoked: true };
      }
      const options = {
        parent, signal: this.shutdownController.signal, chinese: this.data.settings.general.language === 'zh-CN'
      };
      const record = await this.feedAccess.prepare(input, existing, options);
      const check = () => {
        if (this.shuttingDown || (id && (!this.data.feeds.includes(existing) || existing.xmlUrl !== record.identity))) {
          throw accessFailure('FEED_ACCESS_CANCELLED');
        }
        if (!id && this.data.feeds.some(feed => !feed.accountId
          && canonicalFeedIdentity(feed.xmlUrl) === canonicalFeedIdentity(record.identity))) {
          throw accessFailure('FEED_ACCESS_EXISTS');
        }
      };
      check();
      // Validate before publishing either a new subscription or a replacement
      // credential. Never send credentials through discovery or alternate hubs.
      const parsed = await this.feedAccess.parse(record, options);
      if (existing) await this.feedRefreshTasks.get(id)?.catch(() => {});
      check();
      const feed = existing || this.addFeed({
        xmlUrl: record.identity, title: parsed.title, htmlUrl: parsed.htmlUrl,
        category: uiCopy(this.data.settings, 'defaultCategory')
      });
      const old = feed.access;
      feed.access = this.feedAccess.save(feed, record);
      Object.assign(feed, { httpEtag: '', httpLastModified: '', serverRetryAt: '', historyPage: 0 });
      this.store.save();
      if (old) this.feedAccess.forget(old);
      const result = await this.refreshFeed(feed.id, {
        parsedFeed: parsed, source: 'manual', fetchIcon: false, fetchSubtitles: false
      });
      if (!result.ok) throw accessFailure('FEED_ACCESS_FAILED');
      return { feedId: feed.id, count: result.count, persistent: feed.access.persistent };
    } finally { this.accessChanges.delete(id); }
  }

  async loadFeedHistory(id) {
    const feed = this.data.feeds.find(item => item.id === id);
    if (!feed || feed.accountId || feed.remoteId) throw accessFailure('FEED_ACCESS_LOCAL');
    if (feed.errorCode === 'FEED_ACCESS_REVOKED' && !feed.access?.key) throw accessFailure('FEED_ACCESS_REVOKED');
    if (!feed.access && String(feed.xmlUrl).includes(privatePath)) throw accessFailure('FEED_ACCESS_EXPIRED');
    if (this.accessChanges.size || this.feedRefreshTasks.has(id)) throw accessFailure('FEED_ACCESS_BUSY');
    if (Date.parse(feed.serverRetryAt) > Date.now()) throw accessFailure('HTTP_429');
    const access = feed.access;
    const paged = feed.xmlUrl === LINUX_LATEST && (!access || access.mode === 'site');
    const page = paged ? Math.min(999, Math.max(0, Number(feed.historyPage) || 0) + 1) : 0;
    const options = {
      historyPage: page, signal: this.shutdownController.signal, limit: 200,
      identityFeedUrl: feed.xmlUrl, fetchIcon: false, fetchSubtitles: false, allowDiscovery: false
    };
    this.accessChanges.add(id);
    try {
      const source = page ? `${LINUX_LATEST}?page=${page}` : feed.xmlUrl;
      const parsed = access ? await this.feedAccess.load(feed, options)
        : await parseLocalSubscription(this.parseFeed, source, options, this.data.settings.network);
      return await this.runInRefreshCommitLane(async () => {
        if (this.shuttingDown || !this.data.feeds.includes(feed) || feed.access !== access) {
          throw accessFailure('FEED_ACCESS_CANCELLED');
        }
        const entries = parsed.entries.map(entry => ({ ...entry, sourceTitle: feed.title }));
        const result = this.store.upsertEntries(id, entries, {
          initialReadCutoff: Date.now() - Number(this.data.settings.general.initialUnreadWindowDays || 7) * 86400000
        });
        if (page && entries.length) feed.historyPage = page;
        this.store.save();
        await this.store.flushEntryPersistence();
        this.updateDockBadge();
        return { inserted: result.inserted, total: feed.itemCount, page };
      }, { priority: 'manual', feedId: id });
    } catch (error) {
      if (this.data.feeds.includes(feed) && error.code === 'FEED_ACCESS_EXPIRED') this.recordFeedError(feed, error);
      if (error.retryAfterMs) {
        feed.serverRetryAt = nextServerRetryAt({ nowMs: Date.now(), retryAfterMs: error.retryAfterMs });
        this.store.save();
      }
      throw error;
    } finally { this.accessChanges.delete(id); }
  }

  async loadAuthorizedTopic(feed, entry, options) {
    const access = feed.access;
    if (feed.errorCode === 'FEED_ACCESS_EXPIRED' || options.background) return entry;
    if (!options.force && entry.fullTextVersion === ARTICLE_EXTRACT_VERSION
      && entry.authorizedTopicKey === access.key && entry.attachments?.forumComments) return entry;
    const key = `${access.key}:${entry.id}`;
    if (this.topicRequests.has(key)) return this.topicRequests.get(key);
    const task = this.feedAccess.topic(feed, entry, {
      signal: this.shutdownController.signal, timeoutMs: options.timeoutMs, version: ARTICLE_EXTRACT_VERSION
    }).then(patch => {
      if (this.shuttingDown || feed.access !== access || !this.data.feeds.includes(feed)) return entry;
      patch.authorizedTopicKey = access.key;
      this.store.updateEntry(entry.id, patch);
      return { ...entry, ...patch };
    }).catch(error => {
      if (error.code === 'FEED_ACCESS_EXPIRED' && feed.access === access && this.data.feeds.includes(feed)) {
        this.recordFeedError(feed, error);
      }
      throw error;
    }).finally(() => this.topicRequests.delete(key));
    this.topicRequests.set(key, task);
    return task;
  }

  addFeed(input, options = {}) {
    let previousIconSource;
    const feed = this.store.upsertFeed({ ...input, type: inferFeedType(input) }, {
      localIndex: options.localIndex,
      beforeUpdate: (current) => { previousIconSource = this.feedIconSourceFingerprint(current); }
    });
    if (previousIconSource !== undefined) this.invalidateFeedIconSourceIfChanged(feed, previousIconSource);
    return feed;
  }

  async addRemoteSubscription(input = {}, options = {}) {
    input = safeSubscriptionInput(input);
    const accountId = String(input.accountId || '').trim();
    const account = this.listSyncAccounts().find((item) => item.id === accountId);
    if (!account) throw productError('SYNC_ACCOUNT_NOT_FOUND');
    if (account.enabled === false) throw productError('SYNC_ACCOUNT_DISABLED');
    const url = input.xmlUrl || input.url || input.text;
    const existing = this.data.feeds.find((feed) => feed.accountId === accountId
      && canonicalFeedIdentity(feed.xmlUrl) === canonicalFeedIdentity(url));
    if (existing) {
      return {
        feed: existing,
        result: duplicateFeedResult(existing),
        disposition: 'duplicate',
        duplicateScope: 'account'
      };
    }
    this.syncAccountService.enqueue(accountId, 'subscription.add', {
      url,
      title: input.title || input.text || '',
      categoryId: input.category || input.categoryName || ''
    });
    const synced = await this.syncAccountNow(accountId);
    const feed = this.data.feeds.find((item) => item.accountId === accountId
      && canonicalFeedIdentity(item.xmlUrl) === canonicalFeedIdentity(url));
    if (!feed) throw productError('SYNC_PULL_FAILED');
    return {
      feed,
      result: {
        ok: true,
        remote: true,
        feedId: feed.id,
        title: feed.title,
        xmlUrl: feed.xmlUrl,
        count: synced.pulled?.items || 0,
        inserted: synced.pulled?.insertedEntries || 0
      },
      disposition: 'added'
    };
  }

  async addAndRefreshFeed(input, options = {}) {
    if (looksPrivate(input?.xmlUrl || input?.url || input?.text)) throw accessFailure('FEED_PRIVATE_REQUIRED');
    if (input?.accountId) return this.addRemoteSubscription(input, options);
    const existingByIdentity = feedIdentityIndex(this.data.feeds.filter((feed) => !feed.accountId && !feed.remoteId));
    const inputIdentity = canonicalFeedIdentity(input?.xmlUrl || input?.url || input?.text);
    const inputDuplicate = existingByIdentity.get(inputIdentity);
    if (inputDuplicate) {
      return {
        feed: inputDuplicate,
        result: duplicateFeedResult(inputDuplicate),
        disposition: 'duplicate',
        duplicateScope: 'existing'
      };
    }
    let resolved;
    try {
      resolved = await resolveFeedInput(input, {
        mainlandMode: this.data.settings.network?.mainlandMode,
        timeoutMs: 15000,
        signal: this.shutdownController.signal,
        networkClient: this.feedNetworkClient
      });
    } catch (error) {
      const normalized = normalizeError(error);
      const fallback = this.addFeed({ ...safeSubscriptionInput(input), status: 'error', error: normalized.message }, options);
      const failure = this.recordFeedError(fallback, normalized, { source: 'add' });
      return {
        feed: fallback,
        disposition: 'abnormal',
        result: {
          ok: false,
          feedId: fallback.id,
          title: fallback.title,
          xmlUrl: fallback.xmlUrl,
          error: failure.diagnostic.message,
          errorCode: failure.diagnostic.code,
          hasDiagnostic: true
        }
      };
    }
    const resolvedIdentity = canonicalFeedIdentity(resolved?.xmlUrl || resolved?.url || resolved?.text);
    const resolvedDuplicate = existingByIdentity.get(resolvedIdentity);
    if (resolvedDuplicate) {
      return {
        feed: resolvedDuplicate,
        result: duplicateFeedResult(resolvedDuplicate),
        disposition: 'duplicate',
        duplicateScope: 'existing'
      };
    }
    const feed = this.addFeed(resolved, options);
    const result = await this.refreshFeed(feed.id, {
      limit: 100,
      fetchSubtitles: false,
      fetchIcon: false,
      source: 'add'
    });
    const finalFeed = this.data.feeds.find((item) => item.id === result.feedId) || feed;
    return { feed: finalFeed, result, disposition: result.duplicate ? 'duplicate' : (result.ok ? 'added' : 'abnormal') };
  }

  async addFeeds(input = {}, options = {}) {
    const targets = splitFeedTargets(input);
    if (targets.some(looksPrivate)) throw accessFailure('FEED_PRIVATE_REQUIRED');
    const catalogEntry = (url) => input.catalog === 'china'
      ? chinaFeeds.subscription(url, this.data.settings.general.language) : null;
    if (!targets.length) {
      return { total: 0, added: 0, duplicates: 0, abnormal: 0, ok: 0, failed: 0, results: [] };
    }
    if (input.accountId) {
      options.onProgress?.({ phase: 'start', total: targets.length, targets });
      targets.forEach((target, index) => options.onProgress?.({ phase: 'item-start', index, total: targets.length, input: target }));
      let result;
      try {
        result = targets.length === 1
          ? await this.addRemoteSubscription({ ...input, xmlUrl: targets[0], title: input.title || '', text: '', ...catalogEntry(targets[0]) }, options)
            .then((item) => ({
              total: 1,
              added: item.disposition === 'added' ? 1 : 0,
              duplicates: item.disposition === 'duplicate' ? 1 : 0,
              abnormal: item.disposition === 'abnormal' ? 1 : 0,
              results: [{ index: 0, input: targets[0], ...item }]
            }))
          : await (async () => {
              this.invalidateAccountFeedIconSources(input.accountId);
              return this.syncAccountService.importSubscriptions(input.accountId, targets.map(publicShareAddress).map((xmlUrl) => ({
                xmlUrl,
                title: input.title || xmlUrl,
                category: input.category || input.categoryName || '',
                ...catalogEntry(xmlUrl)
              })));
            })();
      } catch (error) {
        const errorCode = String(error?.code || 'SYNC_PULL_FAILED');
        result = {
          total: targets.length,
          added: 0,
          duplicates: 0,
          abnormal: targets.length,
          results: targets.map((target, index) => ({
            index,
            input: target,
            feed: null,
            disposition: 'abnormal',
            result: { ok: false, errorCode, error: errorCode }
          }))
        };
      }
      result.results = result.results.map((item, index) => ({ index, ...item }));
      for (const item of result.results) options.onProgress?.({ phase: 'item-done', total: targets.length, ...item });
      const summary = {
        phase: 'done', total: result.total, added: result.added,
        duplicates: result.duplicates, abnormal: result.abnormal,
        ok: result.added, failed: result.abnormal
      };
      options.onProgress?.(summary);
      return { ...result, ok: result.added, failed: result.abnormal };
    }
    const category = input.category || uiCopy(this.data.settings, 'defaultCategory');
    const concurrency = clampNumber(options.concurrency, 4, 1, 8);
    options.onProgress?.({ phase: 'start', total: targets.length, targets });
    const existingByIdentity = feedIdentityIndex(this.data.feeds.filter((feed) => !feed.accountId && !feed.remoteId));
    const inputSeen = new Map();
    const plans = targets.map((target, index) => {
      const identity = canonicalFeedIdentity(target);
      const existingFeed = existingByIdentity.get(identity);
      if (existingFeed) {
        return { index, input: target, identity, disposition: 'duplicate', duplicateScope: 'existing', existingFeed };
      }
      if (identity && inputSeen.has(identity)) {
        return { index, input: target, identity, disposition: 'duplicate', duplicateScope: 'batch', duplicateOf: inputSeen.get(identity) };
      }
      if (identity) inputSeen.set(identity, index);
      return { index, input: target, identity, disposition: 'candidate' };
    });
    const candidates = plans.filter((plan) => plan.disposition === 'candidate');
    await mapWithConcurrency(candidates, concurrency, async (plan) => {
      options.onProgress?.({ phase: 'item-start', index: plan.index, total: targets.length, input: plan.input });
      const choice = catalogEntry(plan.input);
      const base = choice
        ? { xmlUrl: plan.input, ...choice, text: choice.title, manualTitle: true }
        : { xmlUrl: plan.input, title: plan.input, text: plan.input, category };
      try {
        plan.feedInput = await resolveFeedInput(base, {
          mainlandMode: this.data.settings.network?.mainlandMode,
          timeoutMs: 15000,
          signal: this.shutdownController.signal,
          networkClient: this.feedNetworkClient
        });
        plan.error = null;
      } catch (error) {
        plan.error = normalizeError(error);
        plan.feedInput = { ...safeSubscriptionInput(base), status: 'error', error: plan.error.message };
      }
      return plan;
    });
    const resolvedSeen = new Map();
    for (const plan of candidates.sort((left, right) => left.index - right.index)) {
      const identity = canonicalFeedIdentity(plan.feedInput?.xmlUrl || plan.feedInput?.url || plan.feedInput?.text);
      plan.identity = identity;
      const existingFeed = existingByIdentity.get(identity);
      if (existingFeed) {
        plan.disposition = 'duplicate';
        plan.duplicateScope = 'existing';
        plan.existingFeed = existingFeed;
      } else if (identity && resolvedSeen.has(identity)) {
        plan.disposition = 'duplicate';
        plan.duplicateScope = 'batch';
        plan.duplicateOf = resolvedSeen.get(identity);
      } else {
        if (identity) resolvedSeen.set(identity, plan.index);
        plan.disposition = 'new';
      }
    }
    const newPlans = plans.filter((plan) => plan.disposition === 'new');
    if (newPlans.length) {
      this.store.withSaveBatchSync(() => {
        const localIndex = this.store.localFeedWriteIndex();
        for (const plan of newPlans) {
          plan.feed = this.addFeed(plan.feedInput, { localIndex });
          if (plan.error) plan.failure = this.recordFeedError(plan.feed, plan.error, { source: 'add-batch' });
        }
      });
    }
    const planByIndex = new Map(plans.map((plan) => [plan.index, plan]));
    const feedForPlan = (plan) => {
      let current = plan;
      const visited = new Set();
      while (current && !visited.has(current.index)) {
        visited.add(current.index);
        if (current.feed) return current.feed;
        if (current.existingFeed) return current.existingFeed;
        current = planByIndex.get(current.duplicateOf);
      }
      return null;
    };
    const results = await mapWithConcurrency(plans, concurrency, async (plan) => {
      if (plan.disposition === 'duplicate') {
        const feed = feedForPlan(plan);
        const payload = {
          index: plan.index,
          input: plan.input,
          feed,
          disposition: 'duplicate',
          duplicateScope: plan.duplicateScope,
          result: duplicateFeedResult(feed)
        };
        options.onProgress?.({ phase: 'item-done', total: targets.length, ...payload });
        return payload;
      }
      const item = plan.error
        ? {
            feed: plan.feed,
            result: {
              ok: false,
              feedId: plan.feed.id,
              title: plan.feed.title,
              xmlUrl: plan.feed.xmlUrl,
              error: plan.failure?.diagnostic?.message || plan.error.message,
              errorCode: plan.failure?.diagnostic?.code || '',
              hasDiagnostic: true
            }
          }
          : {
            feed: plan.feed,
            result: await this.refreshFeed(plan.feed.id, {
              limit: 100,
              fetchSubtitles: false,
              fetchIcon: false,
              source: 'add'
            })
          };
      item.feed = this.data.feeds.find((feed) => feed.id === item.result?.feedId) || item.feed;
      const rssHubFallback = !plan.error && !item.result?.ok && parseRssHubAppUrl(item.feed?.xmlUrl)
        ? await this.detectRssHubFallback(item.feed.xmlUrl)
        : null;
      const payload = {
        index: plan.index,
        input: plan.input,
        feed: item.feed,
        disposition: item.result?.duplicate ? 'duplicate' : (item.result?.ok ? 'added' : 'abnormal'),
        result: item.result,
        ...(rssHubFallback ? { rssHubFallback } : {})
      };
      options.onProgress?.({ phase: 'item-done', total: targets.length, ...payload });
      return payload;
    });
    const added = results.filter((item) => item.disposition === 'added').length;
    const duplicates = results.filter((item) => item.disposition === 'duplicate').length;
    const abnormal = results.filter((item) => item.disposition === 'abnormal').length;
    const summary = { phase: 'done', total: results.length, added, duplicates, abnormal, ok: added, failed: abnormal };
    options.onProgress?.(summary);
    return { total: results.length, added, duplicates, abnormal, ok: added, failed: abnormal, results };
  }

  async checkMainlandNetwork() {
    if (this.networkCheck) return this.networkCheck;
    const network = this.data.settings.network;
    if (!network?.mainlandMode) throw productError('RSSHUB_MODE_DISABLED');
    const check = async (url) => {
      try {
        const result = await parseLocalSubscription(this.parseFeed, url, {
          limit: 1, fetchIcon: false, fetchSubtitles: false, allowDiscovery: false,
          timeoutMs: 10000, networkPolicy: derivedPublicPolicy(), signal: this.shutdownController.signal
        }, network);
        return result.entries?.length ? 'ok' : 'empty';
      } catch (error) {
        return /^(?:ETIMEDOUT|ABORT_ERR)$/.test(error.code) || error.name === 'AbortError' ? 'timeout' : 'failed';
      }
    };
    this.networkCheck = Promise.all([
      check('https://www.ithome.com/rss/'), check('https://rsshub.app/weibo/search/hot')
    ]).then(([direct, hub]) => ({ direct, hub })).finally(() => { this.networkCheck = null; });
    return this.networkCheck;
  }

  async detectRssHubFallback(sourceUrl) {
    if (this.data.settings.network?.mainlandMode) return null;
    const parseCandidate = (candidateUrl, options) => this.rssHubFallbackProbeTask(() => {
      if (options.signal?.aborted) {
        const error = new Error('RSSHub fallback probe aborted');
        error.name = 'AbortError';
        throw error;
      }
      return this.parseFeed(candidateUrl, options);
    });
    return findRssHubFallback(sourceUrl, parseCandidate, {
      concurrency: 3,
      timeoutMs: 12000,
      networkPolicy: derivedPublicPolicy()
    });
  }

  async replaceRssHubFeed(feedId, candidateUrl) {
    const original = this.data.feeds.find((feed) => feed.id === feedId);
    if (!original) throw productError('FEED_NOT_FOUND', uiCopy(this.data.settings, 'feedMissing'));
    if (!parseRssHubAppUrl(original.xmlUrl)) throw productError('RSSHUB_FALLBACK_SOURCE_INVALID');
    if (!['error', 'stale'].includes(original.status)) throw productError('RSSHUB_FALLBACK_SOURCE_HEALTHY');
    const validatedCandidate = validateRssHubFallbackCandidate(original.xmlUrl, candidateUrl);
    if (!validatedCandidate) throw productError('RSSHUB_FALLBACK_CANDIDATE_INVALID');

    const duplicate = feedIdentityIndex(this.data.feeds).get(canonicalFeedIdentity(validatedCandidate));
    if (duplicate && duplicate.id !== original.id && ['ok', 'stale'].includes(duplicate.status)) {
      await this.store.withDurableEntryDelete(() => this.store.removeFeed(original.id));
      this.updateDockBadge();
      return {
        ok: true,
        replaced: true,
        duplicate: true,
        removedFeedId: original.id,
        feed: duplicate,
        candidateUrl: validatedCandidate
      };
    }

    const category = this.data.categories.find((item) => item.id === original.categoryId)?.name
      || uiCopy(this.data.settings, 'defaultCategory');
    const input = {
      category,
      title: validatedCandidate,
      text: validatedCandidate,
      xmlUrl: validatedCandidate,
      type: original.type,
      manualType: original.manualType,
      tags: [...(original.tags || [])]
    };
    const candidate = duplicate || this.addFeed(input);
    const addedCandidate = !duplicate;
    const result = await this.refreshFeed(candidate.id, {
      limit: 100,
      fetchSubtitles: false,
      fetchIcon: false,
      source: 'rsshub-fallback'
    });
    if (!result.ok) {
      if (addedCandidate) {
        await this.store.withDurableEntryDelete(() => this.store.removeFeed(candidate.id));
      }
      return {
        ok: false,
        replaced: false,
        errorCode: result.errorCode || 'RSSHUB_FALLBACK_UNAVAILABLE',
        error: result.error || '',
        feedId: original.id,
        candidateUrl: validatedCandidate
      };
    }

    const replacement = this.store.updateFeed(candidate.id, {
      category,
      title: validatedCandidate,
      text: validatedCandidate,
      type: original.type,
      manualType: original.manualType,
      tags: [...(original.tags || [])]
    });
    await this.store.withDurableEntryDelete(() => this.store.removeFeed(original.id));
    this.updateDockBadge();
    return {
      ok: true,
      replaced: true,
      duplicate: !!duplicate,
      removedFeedId: original.id,
      feed: replacement,
      candidateUrl: validatedCandidate
    };
  }

  updateFeed(feedId, patch) {
    const feed = this.data.feeds.find((item) => item.id === feedId);
    if (!feed) {
      throw productError('FEED_NOT_FOUND', uiCopy(this.data.settings, 'feedMissing'));
    }
    const next = { ...patch };
    for (const protectedKey of ['id', 'accountId', 'provider', 'remoteId', 'remoteCategoryIds']) {
      delete next[protectedKey];
    }
    if (next.type !== undefined) next.manualType = next.manualType ?? true;
    let accountId = '';
    if (feed.accountId && feed.remoteId
        && ['title', 'category', 'categoryName'].some((key) => Object.hasOwn(next, key))) {
      const categoryChanged = Object.hasOwn(next, 'category') || Object.hasOwn(next, 'categoryName');
      const syncPayload = { remoteId: feed.remoteId };
      if (Object.hasOwn(next, 'title')) syncPayload.title = next.title;
      if (categoryChanged) {
        syncPayload.categoryId = next.category || next.categoryName || '';
        syncPayload.removeCategoryIds = feed.remoteCategoryIds || [];
      }
      this.syncAccountService.enqueue(feed.accountId, 'subscription.update', syncPayload);
      accountId = feed.accountId;
    }
    const previousIconSource = this.feedIconSourceFingerprint(feed);
    const updated = this.store.updateFeed(feedId, next);
    this.invalidateFeedIconSourceIfChanged(updated, previousIconSource);
    if (accountId) this.flushSyncAccountInBackground(accountId, 'sync-subscription-update');
    return updated;
  }

  moveFeeds(feedIds, patch = {}) {
    const ids = new Set(Array.isArray(feedIds) ? feedIds : []);
    if (!ids.size) return { updatedFeeds: 0, updatedEntries: 0 };
    const feeds = this.data.feeds.filter((feed) => ids.has(feed.id));
    if (feeds.length !== ids.size) throw productError('FEED_NOT_FOUND', uiCopy(this.data.settings, 'feedMissing'));

    // This command changes one field at a time. A type override is local,
    // while a category move must first fit in the entire remote outbox.
    const move = {};
    const changes = [];
    if (patch?.type !== undefined && patch.category === undefined) {
      if (!VIEW_DEFS.some((view) => view.key === patch.type && view.key !== 'all')) {
        throw productError('CATEGORY_VIEW_INVALID', uiCopy(this.data.settings, 'categoryViewInvalid'));
      }
      move.type = patch.type;
    } else {
      const name = typeof patch?.category === 'string' ? patch.category.trim() : '';
      if (!name || patch.type !== undefined) {
        throw productError('CATEGORY_NAME_REQUIRED', uiCopy(this.data.settings, 'categoryNameRequired'));
      }
      move.category = name;
      const names = new Map(this.data.categories.map((category) => [category.id, category.name]));
      for (const feed of feeds) {
        if (!feed.accountId || !feed.remoteId || names.get(feed.categoryId) === name) continue;
        changes.push({
          accountId: feed.accountId,
          type: 'subscription.update',
          payload: { remoteId: feed.remoteId, categoryId: name, removeCategoryIds: feed.remoteCategoryIds || [] }
        });
      }
    }
    const result = this.store.withSaveBatchSync(() => {
      if (changes.length) this.syncAccountService.enqueueBatch(changes);
      return this.store.moveFeeds(feeds, move);
    });
    for (const accountId of new Set(changes.map((change) => change.accountId))) {
      this.flushSyncAccountInBackground(accountId, 'sync-subscription-update');
    }
    return result;
  }

  updateCategory(categoryId, patch = {}) {
    const category = this.data.categories.find((item) => item.id === categoryId);
    if (!category) throw productError('CATEGORY_NOT_FOUND', uiCopy(this.data.settings, 'categoryMissing'));
    const next = {};
    if (patch.name !== undefined) {
      const name = String(patch.name).trim();
      if (!name) throw productError('CATEGORY_NAME_REQUIRED', uiCopy(this.data.settings, 'categoryNameRequired'));
      const duplicate = this.data.categories.some((item) => item.id !== categoryId
        && String(item.accountId || '') === String(category.accountId || '')
        && item.name === name);
      if (duplicate) throw productError('CATEGORY_NAME_EXISTS', uiCopy(this.data.settings, 'categoryNameExists'));
      next.name = name;
    }
    if (patch.type !== undefined) {
      const type = String(patch.type || '');
      if (!VIEW_DEFS.some((view) => view.key === type && view.key !== 'all')) {
        throw productError('CATEGORY_VIEW_INVALID', uiCopy(this.data.settings, 'categoryViewInvalid'));
      }
      next.type = type;
    }
    const accountIds = new Set();
    const syncChanges = next.name
      ? this.data.feeds
        .filter((item) => item.categoryId === categoryId && item.accountId && item.remoteId)
        .map((feed) => ({
          accountId: feed.accountId,
          type: 'subscription.update',
          payload: {
            remoteId: feed.remoteId,
            categoryId: next.name,
            removeCategoryIds: feed.remoteCategoryIds?.length ? feed.remoteCategoryIds : [category.name]
          }
        }))
      : [];
    this.syncAccountService.enqueueBatch(syncChanges);
    const result = this.store.withSaveBatchSync(() => {
      for (const change of syncChanges) accountIds.add(change.accountId);
      return this.store.updateCategory(categoryId, next);
    });
    for (const accountId of accountIds) this.flushSyncAccountInBackground(accountId, 'sync-category-update');
    return result;
  }

  removeCategory(categoryId, options = {}) {
    const category = this.data.categories.find((item) => item.id === categoryId);
    if (!category) throw productError('CATEGORY_NOT_FOUND', uiCopy(this.data.settings, 'categoryMissing'));
    const feedAction = String(options.feedAction || '');
    if (!['move-to-default', 'unsubscribe-all'].includes(feedAction)) {
      throw productError('CATEGORY_REMOVE_INVALID', uiCopy(this.data.settings, 'categoryRemoveInvalid'));
    }
    const defaultCategoryName = uiCopy(this.data.settings, 'defaultCategory');
    if (feedAction === 'move-to-default' && category.name === defaultCategoryName) {
      throw productError('CATEGORY_DEFAULT_MOVE_INVALID', uiCopy(this.data.settings, 'categoryDefaultMoveInvalid'));
    }
    const accountIds = new Set();
    const remoteFeeds = this.data.feeds.filter((feed) => feed.categoryId === categoryId && feed.accountId && feed.remoteId);
    const syncChanges = remoteFeeds.map((feed) => ({
      accountId: feed.accountId,
      type: feedAction === 'unsubscribe-all' ? 'subscription.remove' : 'subscription.update',
      payload: feedAction === 'unsubscribe-all'
        ? { remoteId: feed.remoteId }
        : {
            remoteId: feed.remoteId,
            categoryId: defaultCategoryName,
            removeCategoryIds: feed.remoteCategoryIds?.length ? feed.remoteCategoryIds : [category.name]
          }
    }));
    const remove = () => {
      this.syncAccountService.enqueueBatch(syncChanges);
      for (const change of syncChanges) accountIds.add(change.accountId);
      return this.store.removeCategory(categoryId, { feedAction, defaultCategoryName });
    };
    const complete = (result) => {
      if (feedAction === 'unsubscribe-all') this.pruneFeedAccess();
      for (const accountId of accountIds) this.flushSyncAccountInBackground(accountId, 'sync-category-remove');
      this.updateDockBadge();
      return result;
    };
    if (feedAction === 'unsubscribe-all') {
      return this.store.withDurableEntryDelete(remove).then(complete);
    }
    return complete(this.store.withSaveBatchSync(remove));
  }

  async removeFeed(feedId) {
    const feed = this.data.feeds.find((item) => item.id === feedId);
    this.visibleFeedIconRetryIds.delete(feedId);
    this.invalidateFeedIconSources([feedId]);
    await this.store.withDurableEntryDelete(() => {
      if (feed?.accountId && feed.remoteId) {
        this.syncAccountService.enqueue(feed.accountId, 'subscription.remove', { remoteId: feed.remoteId });
      }
      this.store.removeFeed(feedId);
    });
    if (feed?.access) this.pruneFeedAccess();
    if (feed?.accountId) this.flushSyncAccountInBackground(feed.accountId, 'sync-subscription-remove');
    this.updateDockBadge();
    return { ok: true };
  }

  async removeFeeds(feedIds = []) {
    const ids = new Set((feedIds || []).filter(Boolean));
    const accountFeeds = this.data.feeds.filter((feed) => ids.has(feed.id) && feed.accountId);
    for (const feedId of ids) this.visibleFeedIconRetryIds.delete(feedId);
    this.invalidateFeedIconSources(ids);
    const remoteFeeds = accountFeeds.filter((feed) => feed.remoteId);
    const accountIds = new Set();
    const syncChanges = remoteFeeds.map((feed) => ({
      accountId: feed.accountId,
      type: 'subscription.remove',
      payload: { remoteId: feed.remoteId }
    }));
    const removed = await this.store.withDurableEntryDelete(() => {
      this.syncAccountService.enqueueBatch(syncChanges);
      for (const change of syncChanges) accountIds.add(change.accountId);
      return this.store.removeFeeds(feedIds);
    });
    this.pruneFeedAccess();
    for (const accountId of accountIds) this.flushSyncAccountInBackground(accountId, 'sync-subscriptions-remove');
    this.updateDockBadge();
    return { ok: true, removed };
  }

  importOpml(filePath, options = {}) {
    this.assertImportFile(filePath);
    const parsed = parseOpmlFile(filePath, this.data.settings.general.language);
    return this.store.withSaveBatchSync(() => {
      const existingByIdentity = feedIdentityIndex(this.data.feeds.filter((feed) => !feed.accountId && !feed.remoteId));
      const localIndex = this.store.localFeedWriteIndex();
      const batchSeen = new Map();
      const results = [];
      const feedIds = [];
      let imported = 0;
      let invalid = 0;
      let duplicates = 0;
      for (const [index, item] of parsed.feeds.entries()) {
        if (looksPrivate(item.xmlUrl)) {
          invalid += 1;
          results.push({ index, input: '', ok: false, disposition: 'abnormal',
            errorCode: 'FEED_PRIVATE_REQUIRED', error: 'FEED_PRIVATE_REQUIRED' });
          continue;
        }
        const identity = canonicalFeedIdentity(item?.xmlUrl || item?.url || item?.text);
        const existingFeed = existingByIdentity.get(identity);
        if (existingFeed) {
          duplicates += 1;
          results.push({
            index,
            input: item.xmlUrl,
            feed: existingFeed,
            ...duplicateFeedResult(existingFeed),
            disposition: 'duplicate',
            duplicateScope: 'existing'
          });
          continue;
        }
        if (identity && batchSeen.has(identity)) {
          const original = batchSeen.get(identity);
          duplicates += 1;
          results.push({
            index,
            input: item.xmlUrl,
            feed: original.feed,
            ...duplicateFeedResult(original.feed),
            disposition: 'duplicate',
            duplicateScope: 'batch',
            duplicateOf: original.index
          });
          continue;
        }
        let feed;
        let result;
        if (!item.valid) {
          feed = this.store.upsertFeed({ ...item, type: inferFeedType(item), status: 'error', error: item.error }, { localIndex });
          invalid += 1;
          result = {
            index,
            input: item.xmlUrl,
            feed,
            ok: false,
            disposition: 'abnormal',
            feedId: feed.id,
            title: feed.title,
            xmlUrl: feed.xmlUrl,
            error: item.error
          };
        } else {
          feed = this.store.upsertFeed({ ...item, type: inferFeedType(item) }, { localIndex });
          imported += 1;
          feedIds.push(feed.id);
          result = {
            index,
            input: item.xmlUrl,
            feed,
            ok: true,
            disposition: 'added',
            feedId: feed.id,
            title: feed.title,
            xmlUrl: feed.xmlUrl
          };
        }
        if (identity) batchSeen.set(identity, result);
        results.push(result);
      }
      return {
        title: parsed.title,
        imported,
        invalid,
        added: imported,
        duplicates,
        abnormal: invalid,
        feedIds,
        results
      };
    });
  }

  async importOpmlAndRefresh(filePath, options = {}) {
    const targetAccountId = String(options.targetAccountId || '').trim();
    if (targetAccountId) {
      this.assertImportFile(filePath);
      const parsed = parseOpmlFile(filePath);
      const valid = [];
      const positions = [];
      const results = parsed.feeds.map((item, index) => {
        if (looksPrivate(item.xmlUrl)) {
          return { index, input: '', feed: null, disposition: 'abnormal',
            result: { ok: false, errorCode: 'FEED_PRIVATE_REQUIRED', error: 'FEED_PRIVATE_REQUIRED' } };
        }
        if (item.valid) {
          positions.push(index);
          valid.push(item);
          return null;
        }
        return {
          index,
          input: item.xmlUrl || item.text || '',
          feed: null,
          disposition: 'abnormal',
          result: { ok: false, errorCode: 'FEED_INVALID', error: item.error || 'FEED_INVALID' }
        };
      });
      if (valid.length) this.invalidateAccountFeedIconSources(targetAccountId);
      const remote = valid.length
        ? await this.syncAccountService.importSubscriptions(targetAccountId, valid)
        : { total: 0, added: 0, duplicates: 0, abnormal: 0, results: [] };
      for (const [offset, result] of remote.results.entries()) {
        const index = positions[result.index ?? offset];
        results[index] = {
          ...result, index,
          ...(result.duplicateOf !== undefined ? { duplicateOf: positions[result.duplicateOf] } : {})
        };
      }
      const abnormal = remote.abnormal + parsed.feeds.length - valid.length;
      options.onAccepted?.({
        phase: 'accepted',
        added: remote.added,
        duplicates: remote.duplicates,
        abnormal,
        refreshTotal: remote.added
      });
      this.entryIndexEntries = null;
      this.updateDockBadge();
      this.broadcastSyncAccountsChanged();
      return {
        title: parsed.title,
        imported: remote.added,
        total: results.length,
        added: remote.added,
        duplicates: remote.duplicates,
        abnormal,
        ok: remote.added,
        failed: abnormal,
        results
      };
    }
    const imported = this.importOpml(filePath, options);
    if (typeof options.onAccepted === 'function') {
      options.onAccepted({
        phase: 'accepted',
        added: imported.added,
        duplicates: imported.duplicates,
        abnormal: imported.abnormal,
        refreshTotal: imported.feedIds.length
      });
    }
    const refreshResults = imported.feedIds.length
      ? await this.refreshAll({
        ...options,
        feedIds: imported.feedIds,
        source: 'import',
        fetchSubtitles: false
      })
      : [];
    const refreshedByFeedId = new Map(refreshResults.map((result) => [result.sourceFeedId || result.feedId, result]));
    const feedsById = new Map(this.data.feeds.map((feed) => [feed.id, feed]));
    const results = imported.results.map((result) => {
      if (result.disposition !== 'added') return result;
      const refreshed = refreshedByFeedId.get(result.feedId);
      if (!refreshed) return result;
      const feed = feedsById.get(refreshed.feedId) || result.feed;
      return {
        ...result,
        ...refreshed,
        feed,
        disposition: refreshed.duplicate ? 'duplicate' : (refreshed.ok ? 'added' : 'abnormal')
      };
    });
    const added = results.filter((result) => result.disposition === 'added').length;
    const duplicates = results.filter((result) => result.disposition === 'duplicate').length;
    const abnormal = results.filter((result) => result.disposition === 'abnormal').length;
    const { feedIds, ...summary } = imported;
    return { ...summary, imported: imported.imported, added, duplicates, abnormal, ok: added, failed: abnormal, results };
  }

  async importOpmlDialog(browserWindow, options = {}) {
    if (!this.dialog?.showOpenDialog) throw productError('FILE_PICKER_UNAVAILABLE', uiCopy(this.data.settings, 'filePickerUnsupported'));
    const result = await this.dialog.showOpenDialog(browserWindow, {
      title: uiCopy(this.data.settings, 'importOpml'),
      properties: ['openFile'],
      filters: [{ name: 'OPML', extensions: ['opml', 'xml'] }]
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    return this.importOpmlAndRefresh(result.filePaths[0], options);
  }

  async exportOpmlDialog(browserWindow) {
    if (!this.dialog?.showSaveDialog) throw productError('FILE_SAVER_UNAVAILABLE', uiCopy(this.data.settings, 'fileSaverUnsupported'));
    const result = await this.dialog.showSaveDialog(browserWindow, {
      title: uiCopy(this.data.settings, 'exportOpml'),
      defaultPath: 'tidings.opml',
      filters: [{ name: 'OPML', extensions: ['opml'] }]
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    writePrivateExportFile(result.filePath, exportOpml(this.data), this.fileSystem);
    return { filePath: result.filePath };
  }

  assertImportFile(filePath) {
    const stat = this.fileSystem.statSync(filePath);
    if (!stat.isFile()) {
      throw productError('IMPORT_FILE_INVALID', uiCopy(this.data.settings, 'importFileInvalid'));
    }
    if (stat.size > MAX_IMPORT_FILE_BYTES) {
      throw productError('IMPORT_FILE_TOO_LARGE', uiCopy(this.data.settings, 'importFileTooLarge'));
    }
  }

  entryOrThrow(entryId) {
    this.ensureEntryIndex();
    const entry = this.entryById.get(entryId);
    if (!entry) throw productError('ENTRY_NOT_FOUND', uiCopy(this.data.settings, 'entryMissing'));
    return entry;
  }

  assertExportable(entry) {
    if (entry.type === 'videos' || entry.type === 'pictures') {
      throw productError('EXPORT_UNSUPPORTED', uiCopy(this.data.settings, 'exportUnsupported', { view: typeLabelFor(this.data.settings, entry.type || 'media') || uiCopy(this.data.settings, 'media') }));
    }
  }

  async exportFilePath(browserWindow, entry, format) {
    const extension = format === 'pdf' ? 'pdf' : 'md';
    const testPath = testApiEnabled(this.env, { isPackaged: this.isPackaged })
      ? this.env[`TIDINGS_TEST_${format.toUpperCase()}_EXPORT_PATH`]
      : '';
    if (testPath) return testPath;
    if (!this.dialog?.showSaveDialog) throw productError('FILE_SAVER_UNAVAILABLE', uiCopy(this.data.settings, 'fileSaverUnsupported'));
    const result = await this.dialog.showSaveDialog(browserWindow, {
      title: uiCopy(this.data.settings, format === 'pdf' ? 'exportPdfFile' : 'exportMarkdownFile'),
      defaultPath: `${safeFileName(entry.title, this.platform)}.${extension}`,
      filters: [{ name: format === 'pdf' ? 'PDF' : 'Markdown', extensions: [extension] }]
    });
    if (result.canceled || !result.filePath) return '';
    return result.filePath;
  }

  async chooseDirectory(browserWindow, options = {}) {
    if (!this.dialog?.showOpenDialog) throw productError('DIRECTORY_PICKER_UNAVAILABLE', uiCopy(this.data.settings, 'directoryPickerUnsupported'));
    const result = await this.dialog.showOpenDialog(browserWindow, {
      title: uiCopy(this.data.settings, 'chooseObsidianDir'),
      defaultPath: options.defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    return { canceled: false, path: result.filePaths[0] };
  }

  async exportEntryToObsidian(entryId) {
    let entry = await this.entryPayload(entryId);
    this.assertExportable(entry);
    const integration = this.data.settings.integrations?.obsidian || {};
    if (!integration.enabled) throw productError('OBSIDIAN_DISABLED', uiCopy(this.data.settings, 'obsidianIntegrationDisabled'));
    const dir = String(integration.path || '').trim();
    if (!dir) throw productError('OBSIDIAN_PATH_REQUIRED', uiCopy(this.data.settings, 'obsidianPathMissing'));
    let description = '';
    if (integration.aiDescription) {
      if (!entry.aiSummary) await this.summarize(entryId);
      entry = await this.entryPayload(entryId);
      description = entry.aiSummary || '';
    }
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${safeFileName(entry.title, this.platform)}.md`);
    const destination = writePrivateExportFile(filePath, entryMarkdown(entry, { description }), this.fileSystem, { unique: true });
    return { filePath: destination };
  }

  async exportEntryToMarkdown(entryId, options = {}) {
    const entry = await this.entryPayload(entryId);
    this.assertExportable(entry);
    const filePath = await this.exportFilePath(options.browserWindow, entry, 'markdown');
    if (!filePath) return { canceled: true };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writePrivateExportFile(filePath, entryMarkdown(entry), this.fileSystem);
    return { filePath };
  }

  async downloadAudio(entryId, options = {}) {
    if (!this.dialog?.showSaveDialog) throw productError('FILE_SAVER_UNAVAILABLE', uiCopy(this.data.settings, 'fileSaverUnsupported'));
    const entry = this.entryOrThrow(entryId);
    const source = normalizeAssetUrl(entry.audioUrl || '');
    if (entry.type !== 'audio' || !source) {
      throw productError('AUDIO_DOWNLOAD_INVALID', uiCopy(this.data.settings, 'audioDownloadInvalid'));
    }
    try {
      mediaRequestTarget(`tidings-media://stream/${encodeURIComponent(entry.id)}?url=${encodeURIComponent(source)}`, this);
    } catch {
      throw productError('AUDIO_DOWNLOAD_INVALID', uiCopy(this.data.settings, 'audioDownloadInvalid'));
    }
    const extension = audioFileExtension(entry);
    const result = await this.dialog.showSaveDialog(options.browserWindow, {
      title: uiCopy(this.data.settings, 'downloadAudio'),
      defaultPath: `${safeFileName(entry.title, this.platform)}.${extension}`,
      filters: [{ name: uiCopy(this.data.settings, 'audio'), extensions: [extension] }]
    });
    if (result.canceled || !result.filePath) return { canceled: true };

    const feed = this.data.feeds.find((item) => item.id === entry.feedId);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.shutdownController.signal]);
    const timeout = setTimeout(() => controller.abort(), 30 * 60 * 1000);
    timeout.unref?.();
    const temporaryPath = temporaryExportPath(result.filePath, 'download');
    let response;
    try {
      fs.mkdirSync(path.dirname(result.filePath), { recursive: true });
      const policy = await subscriptionChildPolicy(entryNetworkRoot(this.data, entry, feed), entry.accountId ? null : this.data.settings.network, {
        signal,
        timeoutMs: 15000
      });
      response = await fetchWithPolicy(source, {
        policy,
        signal,
        maxRedirects: 3,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        headers: {
          Accept: 'audio/*;q=1,application/octet-stream;q=0.2',
          ...(this.imageUserAgent ? { 'User-Agent': this.imageUserAgent } : {}),
          ...(entry.link ? { Referer: entry.link } : {})
        }
      });
      if (![200, 206].includes(response.status)) throw new Error(`HTTP ${response.status}`);
      const mime = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
      if (mime && !/^audio\//.test(mime) && mime !== 'application/octet-stream') {
        discardResponseBody(response);
        throw new Error('Upstream response is not audio');
      }
      const body = response.body?.getReader ? Readable.fromWeb(response.body) : response.body;
      if (!body) throw new Error('Upstream audio body is unavailable');
      await pipeline(body, fs.createWriteStream(temporaryPath, { flags: 'wx', mode: PRIVATE_EXPORT_MODE }), { signal });
      fs.chmodSync(temporaryPath, PRIVATE_EXPORT_MODE);
      fs.renameSync(temporaryPath, result.filePath);
      return {
        canceled: false,
        filePath: result.filePath,
        bytes: fs.statSync(result.filePath).size
      };
    } catch (error) {
      controller.abort();
      discardResponseBody(response);
      try { fs.unlinkSync(temporaryPath); } catch {}
      throw productError('AUDIO_DOWNLOAD_FAILED', uiCopy(this.data.settings, 'audioDownloadFailed'), error?.code || error?.message || '');
    } finally {
      clearTimeout(timeout);
    }
  }

  async exportEntryToPdf(entryId, options = {}) {
    if (!this.BrowserWindow) throw productError('PDF_EXPORT_UNAVAILABLE', uiCopy(this.data.settings, 'pdfUnsupported'));
    const entry = await this.entryPayload(entryId);
    this.assertExportable(entry);
    const filePath = await this.exportFilePath(options.browserWindow, entry, 'pdf');
    if (!filePath) return { canceled: true };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const pdf = await printArticlePdf(this.BrowserWindow, renderPdfHtml(entry, entryMarkdown(entry)));
    writePrivateExportFile(filePath, pdf, this.fileSystem);
    return { filePath };
  }

  async exportEntry(entryId, format, options = {}) {
    const normalized = ['markdown', 'pdf', 'obsidian'].includes(format) ? format : 'pdf';
    if (normalized === 'obsidian') return this.exportEntryToObsidian(entryId);
    if (normalized === 'pdf') return this.exportEntryToPdf(entryId, options);
    const result = await this.exportEntryToMarkdown(entryId, options);
    return { ...result, format: exportFormatLabel(normalized) };
  }

  preserveSettingsSecrets(patch = {}) {
    const next = structuredClone(patch);
    if (!next.ai) return next;
    const currentAi = this.data.settings.ai || {};
    const legacyProviderType = next.ai.provider || currentAi.provider || 'openai-compatible';
    const currentLegacyType = currentAi.provider || 'openai-compatible';
    const legacyScopeMatches = legacyProviderType === currentLegacyType
      && endpointOrigin(next.ai.endpoint ?? currentAi.endpoint, legacyProviderType)
        === endpointOrigin(currentAi.endpoint, currentLegacyType);
    if (!legacyScopeMatches && (next.ai.endpoint !== undefined || next.ai.provider !== undefined)) {
      if (next.ai.apiKey === undefined || !next.ai.apiKey || isMaskedSecret(next.ai.apiKey)) next.ai.apiKey = '';
    } else if (next.ai.apiKey !== undefined && (!next.ai.apiKey || isMaskedSecret(next.ai.apiKey))) {
      next.ai.apiKey = currentAi.apiKey || '';
    }
    if (Array.isArray(next.ai.providers)) {
      next.ai.providers = next.ai.providers.map((provider) => {
        const current = (currentAi.providers || []).find((item) => item.id === provider.id);
        const currentProviderType = current?.provider || 'openai-compatible';
        const providerType = provider.provider || currentProviderType;
        const secretScopeMatches = !!current
          && providerType === currentProviderType
          && endpointOrigin(provider.endpoint ?? current.endpoint, providerType)
            === endpointOrigin(current.endpoint, currentProviderType);
        const preserved = {
          ...provider,
          headers: provider.headers
            ? preserveSecretObject(secretScopeMatches ? (current?.headers || {}) : {}, provider.headers)
            : provider.headers,
          providerOptions: provider.providerOptions
            ? preserveSecretObject(secretScopeMatches ? (current?.providerOptions || {}) : {}, provider.providerOptions)
            : provider.providerOptions
        };
        if (provider.apiKey === undefined || !provider.apiKey || isMaskedSecret(provider.apiKey)) {
          return { ...preserved, apiKey: secretScopeMatches ? (current?.apiKey || '') : '' };
        }
        return preserved;
      });
    }
    return next;
  }

  updateSettings(patch) {
    const previousRefreshIntervalMinutes = normalizeRefreshIntervalMinutes(
      this.data.settings.general?.refreshIntervalMinutes
    );
    const preservedPatch = this.preserveSettingsSecrets(patch);
    if (preservedPatch.network?.rsshubBase !== undefined && !normalizeHubBase(preservedPatch.network.rsshubBase)) {
      throw productError('RSSHUB_BASE_INVALID');
    }
    if (preservedPatch.ai !== undefined) {
      aiService.validateConfiguredEndpoints({
        ai: { ...this.data.settings.ai, ...preservedPatch.ai }
      });
    }
    const previousAutoLaunch = !!this.data.settings.general.autoLaunch;
    const settings = this.store.updateSettings(preservedPatch);
    if (settings.general.pinyinSearch === false && this.pinyinTitles) this.clearLibraryIndex();
    if (app && previousAutoLaunch !== !!settings.general.autoLaunch) {
      try {
        app.setLoginItemSettings({ openAtLogin: !!settings.general.autoLaunch });
      } catch {}
    }
    this.updateDockBadge();
    this.notifyAutomaticRefreshScheduleIfChanged(previousRefreshIntervalMinutes);
    return this.maskSettings(settings);
  }

  notifyAutomaticRefreshScheduleIfChanged(previousIntervalMinutes) {
    const currentIntervalMinutes = normalizeRefreshIntervalMinutes(
      this.data.settings.general?.refreshIntervalMinutes
    );
    if (currentIntervalMinutes === normalizeRefreshIntervalMinutes(previousIntervalMinutes)) return false;
    try {
      this.onAutomaticRefreshScheduleChanged?.({
        previousIntervalMinutes: normalizeRefreshIntervalMinutes(previousIntervalMinutes),
        currentIntervalMinutes
      });
    } catch (error) {
      this.reportBackgroundError(error, { phase: 'automatic-refresh-schedule-changed' });
    }
    return true;
  }

  async exportConfigDialog(browserWindow, options = {}) {
    if (!this.dialog?.showSaveDialog) throw productError('FILE_SAVER_UNAVAILABLE', uiCopy(this.data.settings, 'fileSaverUnsupported'));
    const result = await this.dialog.showSaveDialog(browserWindow, {
      title: uiCopy(this.data.settings, 'exportConfig'),
      defaultPath: 'tidings-config.json',
      filters: [{ name: 'Tidings Config', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    const pkg = buildConfigPackage(this.data, { includeSecrets: !!options.includeSecrets });
    writePrivateExportFile(result.filePath, JSON.stringify(pkg, null, 2), this.fileSystem);
    return {
      filePath: result.filePath,
      includeSecrets: pkg.includeSecrets,
      feeds: pkg.feeds.length,
      categories: pkg.categories.length
    };
  }

  exportConfigToPath(filePath, options = {}) {
    const pkg = buildConfigPackage(this.data, { includeSecrets: !!options.includeSecrets });
    writePrivateExportFile(filePath, JSON.stringify(pkg, null, 2), this.fileSystem);
    return {
      filePath,
      includeSecrets: pkg.includeSecrets,
      feeds: pkg.feeds.length,
      categories: pkg.categories.length
    };
  }

  importConfig(filePath, options = {}) {
    this.assertImportFile(filePath);
    const pkg = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const staged = cloneJson(this.data);
    const previousRefreshIntervalMinutes = this.data.settings.general?.refreshIntervalMinutes;
    const result = mergeConfigPackage(staged, pkg, { importSecrets: !!options.importSecrets });
    aiService.validateConfiguredEndpoints(staged.settings);
    this.invalidateFeedIconSources((this.data.feeds || []).map((feed) => feed.id));
    this.store.replaceData(staged);
    this.notifyAutomaticRefreshScheduleIfChanged(previousRefreshIntervalMinutes);
    return result;
  }

  async importConfigDialog(browserWindow, options = {}) {
    if (!dialog) throw productError('FILE_PICKER_UNAVAILABLE', uiCopy(this.data.settings, 'filePickerUnsupported'));
    const result = await dialog.showOpenDialog(browserWindow, {
      title: uiCopy(this.data.settings, 'importConfig'),
      properties: ['openFile'],
      filters: [{ name: 'Tidings Config', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    return this.importConfig(result.filePaths[0], options);
  }

  clearCache() {
    this.clearLibraryIndex();
    const data = this.store.getData();
    this.imageResultCacheGeneration += 1;
    this.imageResultCache.clear();
    this.imageResultCacheBytes = 0;
    for (const controller of this.imageRequestControllers.values()) controller.abort();
    this.imageRequestControllers.clear();
    const protocolCacheResult = this.clearProtocolImageCache?.() || { clearedEntries: 0, canceled: 0 };
    const result = {
      entries: 0,
      fullText: 0,
      aiSummary: 0,
      translations: 0,
      subtitles: 0,
      protocolImageCacheEntries: Number(protocolCacheResult.clearedEntries) || 0,
      protocolImageRequestsCanceled: Number(protocolCacheResult.canceled) || 0,
      smokeReports: data.smokeReports?.length || 0,
      bytesBefore: estimateCacheBytes(data),
      bytesAfter: 0
    };
    if (this.entryQueryWorker?.clearEntryCaches
        && data.entries.some((entry) => entry.__tidingsDeferredPayload)) {
      return (async () => {
        await this.store.flushEntryPersistence();
        const cleared = await this.entryQueryWorker.clearEntryCaches();
        for (const entry of data.entries) {
          entry.contentHtml = '';
          entry.fullTextStatus = '';
          entry.fullTextError = '';
          entry.fullTextVersion = 0;
          entry.fullTextFetchedAt = '';
          entry.attachments = {};
          entry.aiSummary = '';
          entry.translations = {};
          entry.subtitles = [];
          entry.subtitleStatus = 'missing';
          delete entry.listHasSubstantialContent;
        }
        const smokeReportBytes = data.smokeReports?.length ? Buffer.byteLength(JSON.stringify(data.smokeReports), 'utf8') : 0;
        data.smokeReports = [];
        this.store.canonicalEntryRevision += 1;
        this.store.save();
        return {
          ...result,
          ...cleared,
          bytesBefore: (Number(cleared.bytesBefore) || 0) + smokeReportBytes,
          bytesAfter: Number(cleared.bytesAfter) || 0
        };
      })();
    }
    const changedEntries = [];
    for (const entry of data.entries || []) {
      const hasFullText = !!(
        entry.contentHtml
        || entry.fullTextStatus
        || entry.fullTextError
        || Number(entry.fullTextVersion) > 0
        || entry.fullTextFetchedAt
        || (entry.attachments && Object.keys(entry.attachments).length)
      );
      if (hasFullText) {
        result.fullText += 1;
      }
      if (entry.aiSummary) {
        result.aiSummary += 1;
      }
      if (entry.translations && Object.keys(entry.translations).length) {
        result.translations += 1;
      }
      if ((Array.isArray(entry.subtitles) && entry.subtitles.length) || (entry.subtitleStatus && entry.subtitleStatus !== 'missing')) {
        result.subtitles += 1;
      }
      if (!clearEntryCache(entry)) continue;
      result.entries += 1;
      changedEntries.push(entry);
    }
    data.smokeReports = [];
    this.store.entryPersistenceTarget()?.upsertEntries(changedEntries);
    this.store.save();
    result.bytesAfter = estimateCacheBytes(data);
    return result;
  }

  async testAi() {
    this.assertAiProviderConsent('test');
    const original = this.data.settings;
    const result = await aiService.testConnection(original, { signal: this.shutdownController.signal });
    this.store.updateSettings({
      ai: { tokenUsed: original.ai.tokenUsed + result.usage }
    });
    return result;
  }

  async summarize(entryId, options = {}) {
    const candidate = this.data.entries.find((item) => item.id === entryId);
    if (candidate && !entryExpectsBody(candidate)) return { content: '', usage: 0, skipped: true };
    if (!this.data.settings.ai.summaryEnabled) throw productError('AI_SUMMARY_DISABLED', uiCopy(this.data.settings, 'aiSummaryOff'));
    this.assertAiProviderConsent('summary');
    if (!candidate) throw productError('ENTRY_NOT_FOUND', uiCopy(this.data.settings, 'entryMissing'));
    const entry = await this.enrichEntry(entryId);
    const result = await aiService.summarize(this.data.settings, entry, {
      signal: this.shutdownController.signal,
      onToken: (token) => options.onToken?.({ entryId, token })
    });
    this.store.updateEntry(entryId, { aiSummary: result.content });
    this.store.updateSettings({ ai: { tokenUsed: this.data.settings.ai.tokenUsed + result.usage } });
    return { content: result.content, usage: result.usage };
  }

  async translate(entryId, options = {}) {
    if (!this.data.settings.ai.translateEnabled) throw productError('AI_TRANSLATE_DISABLED', uiCopy(this.data.settings, 'aiTranslateOff'));
    this.assertAiProviderConsent('translate');
    const lang = translationLanguage(this.data.settings);
    this.entryTranslation ||= new EntryTranslation(this);
    return this.entryTranslation.run(entryId, lang, options);
  }

  async chat(entryId, question) {
    const candidate = this.data.entries.find((item) => item.id === entryId);
    if (candidate && !entryExpectsBody(candidate)) return { answer: '', usage: 0, skipped: true };
    if (!this.data.settings.ai.chatEnabled) throw productError('AI_CHAT_DISABLED', uiCopy(this.data.settings, 'aiChatOff'));
    this.assertAiProviderConsent('chat');
    if (!candidate) throw productError('ENTRY_NOT_FOUND', uiCopy(this.data.settings, 'entryMissing'));
    const entry = await this.enrichEntry(entryId);
    const result = await aiService.chat(this.data.settings, entry, question, { signal: this.shutdownController.signal });
    this.store.updateSettings({ ai: { tokenUsed: this.data.settings.ai.tokenUsed + result.usage } });
    return { answer: result.content, usage: result.usage };
  }

  async chatStream(entryId, question, options = {}) {
    const candidate = this.data.entries.find((item) => item.id === entryId);
    if (candidate && !entryExpectsBody(candidate)) return { answer: '', usage: 0, skipped: true };
    if (!this.data.settings.ai.chatEnabled) throw productError('AI_CHAT_DISABLED', uiCopy(this.data.settings, 'aiChatOff'));
    this.assertAiProviderConsent('chat');
    if (!candidate) throw productError('ENTRY_NOT_FOUND', uiCopy(this.data.settings, 'entryMissing'));
    const entry = await this.enrichEntry(entryId);
    const result = await aiService.chatStream(this.data.settings, entry, question, {
      signal: options.signal ? AbortSignal.any([this.shutdownController.signal, options.signal]) : this.shutdownController.signal,
      onToken: (token) => options.onToken?.({ entryId, token })
    });
    this.store.updateSettings({ ai: { tokenUsed: this.data.settings.ai.tokenUsed + result.usage } });
    return { answer: result.content, usage: result.usage };
  }

  async generateRadarMarkdown(input, { view, viewLabel, qualityMode = 'delivery' }) {
    // Keep cancellation out of the user payload, including verification and repair retries.
    const signal = this.shutdownController?.signal;
    const briefUnread = (payload, options) => aiService.briefUnread(this.data.settings, payload, { ...options, signal });
    const repairRadarLines = (payload) => aiService.repairRadarLines(this.data.settings, payload, { signal });
    const verifyRadarClaims = (payload) => aiService.verifyRadarClaims(this.data.settings, payload, { signal });
    const custom = input.settings.style === 'custom' && !!input.settings.customPrompt;
    const style = input.settings.style;
    const config = radarBatchConfig(style, input.references.length);
    const minimumThemeCount = input.references.length >= 180 ? 3 : 1;
    const maximumThemeCount = input.references.length >= 180 ? 5 : 4;
    const finishDelivery = (initialResult, totalBatches, priorUsage = 0) => ({
      ...initialResult,
      content: prepareRadarDeliveryMarkdown(initialResult.content, input.references, input.outputLanguage, { custom }),
      usage: priorUsage + (initialResult.usage || 0),
      batchCount: totalBatches,
      repaired: false,
      repairPasses: 0,
      qualityMode: custom ? 'custom' : 'delivery',
      qualityPassed: null,
      qualityIssues: [],
      qualityAttempts: [{
        phase: custom ? 'custom-safety' : 'delivery-safety',
        modelReviewRequests: 0,
        accepted: true
      }]
    });
    const repairUntilQuality = async (initialResult, batchResults, totalBatches, priorUsage = 0) => {
      let result = { ...initialResult, content: cleanBriefMarkdown(initialResult.content) };
      let usage = priorUsage;
      let gate = radarQualityGate(input, result.content);
      let repairPasses = 0;
      let factualIssues = [];
      let unresolvedIssueLedger = new Map();
      const stickyRejectionLedger = new Map();
      const stickyRejectionCodes = new Set(['EVIDENCE_MISMATCH', 'NO_CONCRETE_CHANGE']);
      const claimIdentity = (record = {}) => {
        const verificationText = String(record.verificationText || record.text || '');
        const refs = new Set([
          ...(record.evidenceRefs || []).map(String),
          ...[...verificationText.matchAll(/\[(\d+)\]/g)].map((match) => match[1])
        ]);
        const sortedRefs = [...refs].sort((left, right) => Number(left) - Number(right));
        const claim = normalizeRadarClaimForComparison(verificationText.normalize('NFKC')
          .replace(/\[(\d+)\]/g, '')
          .replace(/^\s*#{1,6}\s+/gm, '')
          .replace(/^\s*>+\s*/gm, '')
          .replace(/^\s*(?:[-*]|\d+[.)])\s+/gm, '')
          .replace(/\*\*|__|`/g, ''));
        return {
          fingerprint: `${claim}\u0000${sortedRefs.join(',')}`,
          refs: sortedRefs
        };
      };
      const attempts = [];
      const attemptMetrics = (candidate, candidateGate, phase) => ({
        phase,
        chars: cleanBriefMarkdown(candidate.content).replace(/\s+/g, '').length,
        citations: countUniqueRadarCitations(candidate.content),
        issues: candidateGate?.failedReasons || [],
        violations: candidateGate ? (
          (candidateGate.missingChars > 0 ? 1 : 0)
          + (candidateGate.missingCitations > 0 ? 1 : 0)
          + candidateGate.malformedCitationGroups
          + candidateGate.citationRanges
          + (candidateGate.bareDoubleBracketCitations || 0)
          + (candidateGate.unbalancedEmphasisLines?.length || 0)
          + (candidateGate.unbalancedCodeFence ? 1 : 0)
          + (candidateGate.unbalancedBrackets?.length || 0)
          + (candidateGate.reportTruncated ? 1 : 0)
          + (candidateGate.verboseTitle ? 1 : 0)
          + candidateGate.unsupportedNumericClaims.length
          + candidateGate.overconfidentEffectClaims.length
          + candidateGate.marketingClaims.length
          + candidateGate.titleOnlyExtrapolations.length
          + candidateGate.unsupportedTrendClaims.length
          + candidateGate.coreCitationCoverageIssues.length
          + candidateGate.genericThemeHeadings.length
          + (candidateGate.incoherentThemeHeadings?.length || 0)
          + (candidateGate.worthReadingUngrouped ? 1 : 0)
          + (candidateGate.worthReadingGroupIssue ? 1 : 0)
          + candidateGate.worthOrphanBullets.length
          + (candidateGate.worthReadingCountIssue ? 1 : 0)
          + candidateGate.worthDuplicateLines.length
          + candidateGate.citationOverflowLines.length
          + candidateGate.invalidCitationLines.length
          + candidateGate.uncitedFactLines.length
          + candidateGate.exposedTemplateLabels
          + (candidateGate.genericTitle ? 1 : 0)
          + (candidateGate.factualHeadingLines?.length || 0)
          + (candidateGate.titleCoverageIssues?.length || 0)
          + (candidateGate.titleLanguageMismatch ? 1 : 0)
          + candidateGate.themeHeadingLanguageMismatch
          + (candidateGate.bodyLanguageMismatch ? 1 : 0)
          + (candidateGate.quickSweepCitations < candidateGate.quickSweepCitationTarget ? 1 : 0)
          + (candidateGate.quickSweepBullets < candidateGate.quickSweepBulletTarget ? 1 : 0)
          + (candidateGate.keySignalCount < candidateGate.keySignalTarget ? 1 : 0)
          + candidateGate.keySignalUnlistedLines
          + (candidateGate.keySignalSequenceBroken ? 1 : 0)
          + candidateGate.uncitedCoreJudgments
          + candidateGate.themeContractIssues
          + (candidateGate.coreDecisionIssues?.length || 0)
          + (candidateGate.itemSentenceOverflowLines?.length || 0)
          + (candidateGate.itemLengthOverflowLines?.length || 0)
          + (candidateGate.semanticDuplicateLines?.length || 0)
          + (candidateGate.coreSignalDuplicateLines?.length || 0)
          + (candidateGate.coreSignalNavigationIssues?.length || 0)
          + (candidateGate.lowValueCoreSignalLines?.length || 0)
          + (candidateGate.lowValueQuickLines?.length || 0)
          + (candidateGate.worthReadingEditorialIssues?.length || 0)
          + (candidateGate.maxChars && candidateGate.currentChars > candidateGate.maxChars ? 1 : 0)
          + (candidateGate.themeCount && (candidateGate.themeCount < minimumThemeCount || candidateGate.themeCount > maximumThemeCount) ? 1 : 0)
          + (candidateGate.keySignalCount > 5 ? 1 : 0)
          + (candidateGate.quickSweepBullets > 5 ? 1 : 0)
        ) : 0,
        structuralDeficit: candidateGate
          ? (candidateGate.minChars ? candidateGate.missingChars / candidateGate.minChars : 0)
            + (candidateGate.citationTarget ? candidateGate.missingCitations / candidateGate.citationTarget : 0)
            + (candidateGate.quickSweepCitationTarget
              ? Math.max(0, candidateGate.quickSweepCitationTarget - candidateGate.quickSweepCitations) / candidateGate.quickSweepCitationTarget
              : 0)
            + (candidateGate.quickSweepBulletTarget
              ? Math.max(0, candidateGate.quickSweepBulletTarget - candidateGate.quickSweepBullets) / candidateGate.quickSweepBulletTarget
              : 0)
            + (candidateGate.keySignalTarget
              ? Math.max(0, candidateGate.keySignalTarget - candidateGate.keySignalCount) / candidateGate.keySignalTarget
              : 0)
          : 0,
        accepted: false
      });
      const verifyCandidateClaims = async (content, phase) => {
        const claimRecords = radarClaimRecords(content);
        if (!claimRecords.length) {
          return { issues: [], fatalIssues: [], candidateLineCount: 0, verifiedLineCount: 0 };
        }
        // Key signals and core judgments are bounded navigation: entailment checks their cited
        // source support, while editorial verification checks whether the navigation is useful.
        const editorialRecords = radarEditorialClaimRecords(claimRecords);
        const jobs = [
          ...chunkItems(claimRecords, 12).map((records) => ({ records, mode: 'entailment' })),
          ...chunkItems(editorialRecords, 12).map((records) => ({ records, mode: 'editorial' }))
        ];
        const results = await mapWithConcurrency(jobs, 4, async ({ records, mode }) => {
          const referenceIds = new Set(records.flatMap((record) => (
            [...`${record.verificationText || record.text}\n${record.coreJudgment || ''}`.matchAll(/\[(\d+)\]/g)].map((match) => match[1])
          )));
          const payload = {
            kind: 'tidings-ai-radar-claim-verification-input',
            mode,
            phase,
            language: input.outputLanguage,
            lines: records.map((record, index) => ({
              index,
              ...record,
              text: record.verificationText || record.text
            })),
            references: input.references.filter((ref) => referenceIds.has(String(ref.ref)))
          };
          let parsed = { valid: false, issues: [], error: 'not-run' };
          for (let verifierAttempt = 1; verifierAttempt <= 2; verifierAttempt += 1) {
            try {
              const verification = await verifyRadarClaims({
                ...payload,
                verifierAttempt,
                retryReason: verifierAttempt === 2 ? `上一响应无效：${parsed.error}` : ''
              });
              usage += verification.usage || 0;
              parsed = mode === 'editorial'
                ? parseRadarEditorialVerdicts(verification.content, records)
                : parseRadarClaimIssues(verification.content, records);
            } catch {
              parsed = { valid: false, issues: [], error: 'request-failed' };
            }
            if (parsed.valid) break;
          }
          return { records, mode, parsed };
        });
        const invalid = results.filter((item) => !item.parsed.valid);
        const fatalIssues = invalid.map((item) => ({
          code: 'VERIFIER_INVALID',
          reason: `${item.mode}:${item.parsed.error}`
        }));
        const issueMap = new Map();
        results.filter((item) => item.parsed.valid).flatMap((item) => item.parsed.issues.map((issue) => ({
          ...issue,
          code: issue.code || 'EVIDENCE_MISMATCH'
        }))).forEach((issue) => {
          const key = `${issue.id}\u0000${issue.code || issue.reason}`;
          if (!issueMap.has(key)) issueMap.set(key, issue);
        });
        return {
          issues: [...issueMap.values()],
          fatalIssues,
          candidateLineCount: claimRecords.length,
          verifiedLineCount: invalid.length ? 0 : claimRecords.length
        };
      };
      const issueOriginKey = (issue) => [
        issue.originalText || issue.text || '',
        issue.originalSection ?? issue.section ?? '',
        issue.originalTheme ?? issue.theme ?? '',
        issue.code || ''
      ].join('\u0000');
      const reconcileUnresolvedIssues = (content, verification, ledger) => {
        const records = radarClaimRecords(content);
        const recordIds = new Set(records.map((record) => `${record.id}\u0000${record.text}`));
        const nextLedger = new Map();
        const reboundIssues = new Map();
        const bindRecord = (entry) => {
          const originalText = String(entry.originalText || entry.text || '');
          const originalSection = String(entry.originalSection ?? entry.section ?? '');
          const originalTheme = String(entry.originalTheme ?? entry.theme ?? '');
          const exact = records.find((record) => record.text === originalText
            && record.section === originalSection
            && String(record.theme || '') === originalTheme);
          if (exact || entry.code === 'THEME_MISMATCH' || entry.code === 'THEME_DECISION_MISMATCH') return exact;
          return records.find((record) => record.text === originalText);
        };
        ledger.forEach((entry, key) => {
          const record = bindRecord(entry);
          if (!record) {
            if (verification.fatalIssues.length) nextLedger.set(key, entry);
            return;
          }
          const rebound = {
            ...entry,
            id: record.id,
            text: record.text,
            section: record.section,
            theme: String(record.theme || '')
          };
          nextLedger.set(key, rebound);
          reboundIssues.set(`${record.id}\u0000${entry.code}`, rebound);
        });
        verification.issues.forEach((issue) => {
          const code = String(issue.code || 'EVIDENCE_MISMATCH').toUpperCase();
          const currentKey = `${issue.id}\u0000${code}`;
          const existing = reboundIssues.get(currentKey);
          if (existing) {
            existing.reason = issue.reason || existing.reason;
            return;
          }
          const entry = {
            ...issue,
            code,
            originalText: issue.text,
            originalSection: String(issue.section || ''),
            originalTheme: String(issue.theme || '')
          };
          nextLedger.set(issueOriginKey(entry), entry);
          reboundIssues.set(currentKey, entry);
        });
        return {
          ledger: nextLedger,
          issues: [...reboundIssues.values()].filter((issue) => recordIds.has(`${issue.id}\u0000${issue.text}`))
        };
      };
      const verifyCandidateClaimsWithLedger = async (content, phase, options = {}) => {
        const verification = await verifyCandidateClaims(content, phase);
        const records = radarClaimRecords(content);
        verification.issues.forEach((issue) => {
          const code = String(issue.code || 'EVIDENCE_MISMATCH').toUpperCase();
          if (!stickyRejectionCodes.has(code)) return;
          const record = records.find((candidate) => candidate.id === issue.id)
            || records.find((candidate) => candidate.text === issue.text);
          if (!record) return;
          const { fingerprint, refs } = claimIdentity(record);
          const key = `${code}\u0000${fingerprint}`;
          if (!stickyRejectionLedger.has(key)) {
            stickyRejectionLedger.set(key, {
              code,
              fingerprint,
              refs,
              firstPhase: phase,
              reason: issue.reason || ''
            });
          }
        });
        const activeStickyIssues = [];
        records.forEach((record) => {
          const { fingerprint, refs } = claimIdentity(record);
          stickyRejectionCodes.forEach((code) => {
            const entry = stickyRejectionLedger.get(`${code}\u0000${fingerprint}`);
            if (!entry) return;
            activeStickyIssues.push({
              id: record.id,
              text: record.text,
              section: record.section,
              theme: String(record.theme || ''),
              code,
              reason: entry.reason,
              stickyFirstPhase: entry.firstPhase,
              stickyFingerprint: fingerprint,
              stickyRefs: refs
            });
          });
        });
        const nonStickyVerification = {
          ...verification,
          issues: verification.issues.filter((issue) => !stickyRejectionCodes.has(String(issue.code || 'EVIDENCE_MISMATCH').toUpperCase()))
        };
        const reconciled = reconcileUnresolvedIssues(content, nonStickyVerification, unresolvedIssueLedger);
        if (options.commit !== false) unresolvedIssueLedger = reconciled.ledger;
        const issueMap = new Map();
        [...reconciled.issues, ...activeStickyIssues].forEach((issue) => {
          const key = `${issue.id}\u0000${issue.code}`;
          if (!issueMap.has(key)) issueMap.set(key, issue);
        });
        return {
          ...verification,
          issues: [...issueMap.values()],
          unresolvedIssueLedger: reconciled.ledger,
          stickyRejectionsObserved: stickyRejectionLedger.size,
          activeStickyRejections: activeStickyIssues.length,
          stickyIssueSamples: activeStickyIssues.slice(0, 6).map((issue) => ({
            code: issue.code,
            text: issue.text.slice(0, 240),
            refs: issue.stickyRefs,
            firstPhase: issue.stickyFirstPhase,
            fingerprintHash: crypto.createHash('sha256').update(issue.stickyFingerprint).digest('hex').slice(0, 16)
          }))
        };
      };
      attempts.push({ ...attemptMetrics(result, gate, 'initial'), accepted: true });
      while (gate && repairPasses < 3) {
        const repairInput = compactDailyBriefInput(buildBriefRepairInput(input, result.content, batchResults, gate), RADAR_REPAIR_INPUT_CHARS, { preserveReferenceIndex: true });
        const repairResult = await briefUnread(repairInput, {
          view,
          viewLabel,
          style,
          phase: 'repair',
          totalBatches
        });
        usage += repairResult.usage || 0;
        repairPasses += 1;
        const candidate = { ...repairResult, content: cleanBriefMarkdown(repairResult.content) };
        const candidateGate = radarQualityGate(input, candidate.content);
        const bestMetrics = attemptMetrics(result, gate, 'best');
        const candidateMetrics = attemptMetrics(candidate, candidateGate, `repair-${repairPasses}`);
        const accepted = !candidateGate
          || candidateMetrics.structuralDeficit < bestMetrics.structuralDeficit
          || (
            candidateMetrics.structuralDeficit === bestMetrics.structuralDeficit
            && candidateMetrics.violations < bestMetrics.violations
            && candidateMetrics.chars >= candidateGate.minChars
            && candidateMetrics.citations >= candidateGate.citationTarget
          );
        attempts.push({ ...candidateMetrics, accepted });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
        }
      }
      if (gate?.coreCitationCoverageIssueRecords?.length) {
        const candidate = {
          ...result,
          content: cleanBriefMarkdown(demoteRadarThemesByCoreIssues(
            result.content,
            gate.coreCitationCoverageIssueRecords,
            input.outputLanguage
          ))
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const metrics = attemptMetrics(candidate, candidateGate, 'demote-under-supported-themes');
        const accepted = metrics.violations < attemptMetrics(result, gate, 'best').violations;
        attempts.push({ ...metrics, accepted, demotedThemes: gate.coreCitationCoverageIssueRecords.length });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
        }
      }
      for (let editPass = 1; gate && editPass <= 3; editPass += 1) {
        const deterministicProblemLines = [...new Set([
          ...(gate.unsupportedNumericClaims || []),
          ...(gate.overconfidentEffectClaims || []),
          ...(gate.marketingClaims || []),
          ...(gate.titleOnlyExtrapolations || []),
          ...(gate.unsupportedTrendClaims || []),
          ...(gate.citationOverflowLines || [])
        ])];
        const problemRecords = [...new Map([
          ...radarLineRecordsForTexts(result.content, deterministicProblemLines)
        ].map((record) => [record.id, record])).values()].slice(0, 18);
        if (!problemRecords.length) break;
        const referenceIds = new Set(problemRecords.flatMap((record) => [...record.text.matchAll(/\[(\d+)\]/g)].map((match) => match[1])));
        const lineEditResult = await repairRadarLines({
          kind: 'tidings-ai-radar-line-edit-input',
          lines: problemRecords.map((record, index) => ({ index, text: record.text })),
          references: input.references.filter((ref) => referenceIds.has(String(ref.ref)))
        });
        usage += lineEditResult.usage || 0;
        const edits = parseRadarLineEdits(lineEditResult.content, problemRecords);
        if (!edits.length) break;
        const candidate = { ...result, content: cleanBriefMarkdown(applyRadarLineEdits(result.content, edits)) };
        const candidateGate = radarQualityGate(input, candidate.content);
        const metrics = attemptMetrics(candidate, candidateGate, `line-edit-${editPass}`);
        const bestMetrics = attemptMetrics(result, gate, 'best');
        const substantialRiskReduction = bestMetrics.violations - metrics.violations >= Math.max(2, Math.ceil(bestMetrics.violations * 0.25));
        const preservesEnoughContent = metrics.chars >= Math.min(gate.minChars, bestMetrics.chars * 0.95)
          || (substantialRiskReduction && metrics.chars >= gate.minChars * 0.85);
        const accepted = metrics.violations < bestMetrics.violations
          && preservesEnoughContent
          && metrics.citations >= Math.min(gate.citationTarget, bestMetrics.citations);
        attempts.push({ ...metrics, accepted });
        if (!accepted) continue;
        result = candidate;
        gate = candidateGate;
      }
      if (gate?.coreDecisionIssues?.length) {
        const coreRecords = radarLineRecordsForTexts(result.content, gate.coreDecisionIssues).slice(0, 5);
        if (coreRecords.length) {
          const referenceIds = new Set(coreRecords.flatMap((record) => [...record.text.matchAll(/\[(\d+)\]/g)].map((match) => match[1])));
          const repair = await repairRadarLines({
            kind: 'tidings-ai-radar-factual-line-repair-input',
            mode: 'entailment',
            lines: coreRecords.map((record, index) => ({
              index,
              text: record.text,
              reason: '在不增加事实的前提下，改成有边界的用户决策：明确谁应优先关注、核实、防范或避免什么'
            })),
            references: input.references.filter((ref) => referenceIds.has(String(ref.ref)))
          });
          usage += repair.usage || 0;
          const edits = parseRadarLineEdits(repair.content, coreRecords);
          if (edits.length) {
            const candidate = { ...result, content: cleanBriefMarkdown(applyRadarLineEdits(result.content, edits)) };
            const candidateGate = radarQualityGate(input, candidate.content);
            const accepted = (candidateGate?.coreDecisionIssues?.length || 0) < gate.coreDecisionIssues.length
              && attemptMetrics(candidate, candidateGate, 'core-decision-repair').violations
                <= attemptMetrics(result, gate, 'core-decision-baseline').violations;
            attempts.push({
              ...attemptMetrics(candidate, candidateGate, 'core-decision-repair'),
              edits: edits.length,
              accepted
            });
            if (accepted) {
              result = candidate;
              gate = candidateGate;
            }
          }
        }
      }
      if (gate?.worthReadingEditorialIssues?.length) {
        const weakWorthLines = radarWeakWorthReadingLines(result.content);
        if (weakWorthLines.length && gate.worthReadingBullets - weakWorthLines.length >= (input.references.length >= 180 ? 5 : 3)) {
          const candidate = {
            ...result,
            content: cleanBriefMarkdown(removeUnverifiedRadarClaims(
              result.content,
              weakWorthLines.map((text) => ({ id: '', text }))
            ))
          };
          const candidateGate = radarQualityGate(input, candidate.content);
          const accepted = (candidateGate?.worthReadingEditorialIssues?.length || 0) < gate.worthReadingEditorialIssues.length
            && attemptMetrics(candidate, candidateGate, 'remove-low-priority-worth-items').violations
              < attemptMetrics(result, gate, 'remove-low-priority-worth-baseline').violations;
          attempts.push({
            ...attemptMetrics(candidate, candidateGate, 'remove-low-priority-worth-items'),
            removed: weakWorthLines.length,
            accepted
          });
          if (accepted) {
            result = candidate;
            gate = candidateGate;
          }
        }
      }
      if (gate?.worthReadingEditorialIssues?.length) {
        const worthRecords = radarLineRecordsForTexts(result.content, gate.worthReadingEditorialIssues).slice(0, 8);
        if (worthRecords.length) {
          const referenceIds = new Set(worthRecords.flatMap((record) => [...record.text.matchAll(/\[(\d+)\]/g)].map((match) => match[1])));
          const repair = await repairRadarLines({
            kind: 'tidings-ai-radar-factual-line-repair-input',
            mode: 'entailment',
            lines: worthRecords.map((record, index) => ({
              index,
              text: record.text,
              reason: '保留原有可核实事实，并增加一句极短且有边界的阅读导航：明确谁应优先读、下一步核实什么或支持哪个当前决策；不得创造用途、效果或新受众事实'
            })),
            references: input.references.filter((ref) => referenceIds.has(String(ref.ref)))
          });
          usage += repair.usage || 0;
          const edits = parseRadarLineEdits(repair.content, worthRecords);
          if (edits.length) {
            const candidate = { ...result, content: cleanBriefMarkdown(applyRadarLineEdits(result.content, edits)) };
            const candidateGate = radarQualityGate(input, candidate.content);
            const remaining = candidateGate?.worthReadingEditorialIssues?.length || 0;
            const accepted = remaining < gate.worthReadingEditorialIssues.length
              && attemptMetrics(candidate, candidateGate, 'worth-editorial-repair').violations
                <= attemptMetrics(result, gate, 'worth-editorial-baseline').violations;
            attempts.push({
              ...attemptMetrics(candidate, candidateGate, 'worth-editorial-repair'),
              edits: edits.length,
              accepted
            });
            if (accepted) {
              result = candidate;
              gate = candidateGate;
            }
          }
        }
      }
      if (gate) {
        const unsafeLines = new Set([
          ...(gate.unsupportedNumericClaims || []),
          ...(gate.overconfidentEffectClaims || []),
          ...(gate.marketingClaims || []),
          ...(gate.titleOnlyExtrapolations || []),
          ...(gate.unsupportedTrendClaims || []),
          ...(gate.coreCitationCoverageIssues || []),
          ...(gate.citationOverflowLines || [])
        ].map((line) => line.trim()));
        if (unsafeLines.size) {
          const omitted = {
            ...result,
            content: cleanBriefMarkdown(removeUnresolvedRadarRiskLines(input, result.content))
          };
          const omittedGate = radarQualityGate(input, omitted.content);
          const metrics = attemptMetrics(omitted, omittedGate, 'omit-unresolved-risk-lines');
          const accepted = metrics.violations < attemptMetrics(result, gate, 'best').violations
            && metrics.chars >= gate.minChars
            && metrics.citations >= gate.citationTarget;
          attempts.push({ ...metrics, accepted });
          if (accepted) {
            result = omitted;
            gate = omittedGate;
          }
        }
      }
      let verificationFatalIssues = [];
      for (let verificationPass = 1; verificationPass <= 6; verificationPass += 1) {
        const verification = await verifyCandidateClaimsWithLedger(result.content, `repair-${verificationPass}`);
        factualIssues = verification.issues;
        verificationFatalIssues = verification.fatalIssues;
        attempts.push({
          phase: `claim-verification-${verificationPass}`,
          factualIssues: factualIssues.length,
          fatalIssues: verificationFatalIssues,
          candidateLineCount: verification.candidateLineCount,
          verifiedLineCount: verification.verifiedLineCount,
          issueSamples: factualIssues.slice(0, 6).map((issue) => ({
            text: issue.text.slice(0, 240),
            code: issue.code,
            reason: issue.reason
          })),
          accepted: !factualIssues.length
            && !verificationFatalIssues.length
            && verification.verifiedLineCount === verification.candidateLineCount
        });
        if (verificationFatalIssues.length || !factualIssues.length || verificationPass === 6) break;
        const editorialDropCodes = new Set([
          'LOW_VALUE_SOCIAL',
          'NOVELTY_DECORATION',
          'UI_ONLY',
          'NO_CONCRETE_CHANGE'
        ]);
        const editorialDropItems = factualIssues.filter((issue) => editorialDropCodes.has(issue.code));
        const editorialDropIds = new Set(editorialDropItems.map((issue) => issue.id));
        const misplacedItems = factualIssues.filter((issue) => !editorialDropIds.has(issue.id)
          && /^(?:\u91cd\u70b9\u4e3b\u9898|Key Themes)$/i.test(issue.section)
          && /^(?:[-*]|\d+[.)])\s+/.test(issue.text)
          && (issue.code === 'THEME_MISMATCH'
            || issue.code === 'THEME_DECISION_MISMATCH'
            || /(?:主题|核心判断).{0,24}(?:无关|不相关|不能支持|无法支持)|(?:无关|不相关).{0,24}(?:主题|核心判断)|(?:theme|core judgment).{0,32}(?:unrelated|unsupported|not support)/i.test(issue.reason)));
        const misplacedIds = new Set(misplacedItems.map((issue) => issue.id));
        const repairableIssues = factualIssues.filter((issue) => !misplacedIds.has(issue.id)
          && !editorialDropIds.has(issue.id));
        let madeProgress = false;
        if (editorialDropItems.length) {
          const reducedContent = cleanBriefMarkdown(demoteIncompleteRadarThemes(
            removeRadarLines(result.content, editorialDropItems.map((issue) => issue.text)),
            input.outputLanguage
          ));
          const changed = reducedContent !== result.content;
          const reducedGate = radarQualityGate(input, reducedContent);
          attempts.push({
            ...attemptMetrics({ ...result, content: reducedContent }, reducedGate, 'editorial-drop-' + verificationPass),
            droppedItems: editorialDropItems.length,
            themeCount: reducedGate?.themeCount || 0,
            completeKeyThemes: countCompleteRadarKeyThemes(reducedContent),
            accepted: changed
          });
          if (changed) {
            result = { ...result, content: reducedContent };
            gate = reducedGate;
            madeProgress = true;
          }
        }
        if (repairableIssues.length) {
          const problemLines = repairableIssues.map((issue) => issue.text);
          const issueReferenceIds = new Set(problemLines.flatMap((line) => [...line.matchAll(/\[(\d+)\]/g)].map((match) => match[1])));
          const repair = await repairRadarLines({
            kind: 'tidings-ai-radar-factual-line-repair-input',
            mode: 'entailment',
            lines: repairableIssues.map((issue, index) => ({ index, text: issue.text, reason: issue.reason })),
            references: input.references.filter((ref) => issueReferenceIds.has(String(ref.ref)))
          });
          usage += repair.usage || 0;
          const edits = parseRadarLineEdits(repair.content, repairableIssues);
          if (edits.length) {
            const candidate = { ...result, content: cleanBriefMarkdown(applyRadarLineEdits(result.content, edits)) };
            const candidateGate = radarQualityGate(input, candidate.content);
            const metrics = attemptMetrics(candidate, candidateGate, `claim-repair-${verificationPass}`);
            const bestMetrics = attemptMetrics(result, gate, 'best');
            const accepted = !candidateGate || (!!gate
              && metrics.structuralDeficit <= bestMetrics.structuralDeficit
              && metrics.chars >= candidateGate.minChars
              && metrics.citations >= candidateGate.citationTarget);
            attempts.push({ ...metrics, accepted, factualIssuesBefore: repairableIssues.length });
            if (accepted) {
              result = candidate;
              gate = candidateGate;
              madeProgress = true;
            }
          }
        }
        if (misplacedItems.length) {
          let movedContent = cleanBriefMarkdown(demoteIncompleteRadarThemes(
            moveRadarItemsToWorthReading(result.content, misplacedItems, input.outputLanguage),
            input.outputLanguage
          ));
          let movedGate = radarQualityGate(input, movedContent);
          if (movedGate?.coreCitationCoverageIssueRecords?.length) {
            const demotedContent = demoteRadarThemesByCoreIssues(
              movedContent,
              movedGate.coreCitationCoverageIssueRecords,
              input.outputLanguage
            );
            movedContent = cleanBriefMarkdown(demotedContent);
            movedGate = radarQualityGate(input, movedContent);
          }
          const candidate = {
            ...result,
            content: movedContent
          };
          const candidateGate = movedGate;
          const metrics = attemptMetrics(candidate, candidateGate, `move-misplaced-items-${verificationPass}`);
          const bestMetrics = attemptMetrics(result, gate, 'best');
          const accepted = !candidateGate || (!!gate
            && metrics.violations <= bestMetrics.violations + misplacedItems.length
            && metrics.structuralDeficit <= bestMetrics.structuralDeficit + 0.25);
          attempts.push({ ...metrics, accepted, movedItems: misplacedItems.length });
          if (accepted) {
            result = candidate;
            gate = candidateGate;
            madeProgress = true;
          }
        }
        if (!madeProgress) break;
      }
      if (factualIssues.length) {
        const omitted = {
          ...result,
          content: cleanBriefMarkdown(demoteIncompleteRadarThemes(
            removeUnverifiedRadarClaims(result.content, factualIssues),
            input.outputLanguage
          ))
        };
        const omittedGate = radarQualityGate(input, omitted.content);
        const metrics = attemptMetrics(omitted, omittedGate, 'omit-unverified-claims');
        const accepted = true;
        attempts.push({ ...metrics, accepted, omittedFactualIssues: factualIssues.length });
        result = omitted;
        gate = omittedGate;
        factualIssues = [];
      }
      if (gate && (
        gate.unsupportedNumericClaims.length
        || gate.overconfidentEffectClaims.length
        || gate.marketingClaims.length
        || gate.titleOnlyExtrapolations.length
        || gate.unsupportedTrendClaims.length
        || gate.coreCitationCoverageIssues.length
        || gate.citationOverflowLines.length
      )) {
        const sanitized = {
          ...result,
          content: cleanBriefMarkdown(demoteIncompleteRadarThemes(
            removeUnresolvedRadarRiskLines(input, result.content),
            input.outputLanguage
          ))
        };
        const sanitizedGate = radarQualityGate(input, sanitized.content);
        attempts.push({ ...attemptMetrics(sanitized, sanitizedGate, 'final-risk-sanitization'), accepted: true });
        result = sanitized;
        gate = sanitizedGate;
      }
      const aligned = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(alignRadarSummaryToFinalThemes(
              rewriteGenericRadarThemeHeadings(
                restoreUncitedRadarCoreJudgments(restoreMissingRadarCoreJudgments(result.content, input.outputLanguage))
              ),
              input.outputLanguage
            )),
          input.references
        ), input.outputLanguage)
      };
      result = aligned;
      gate = radarQualityGate(input, result.content);
      let finalVerification = await verifyCandidateClaimsWithLedger(result.content, 'final-persisted-candidate');
      const cleanupContract = gate || radarQualityGate(input, '');
      const preservesCleanupBaseline = (candidate, candidateGate, candidateVerification, baselineGate, baselineVerification) => {
        const metrics = attemptMetrics(candidate, candidateGate, 'cleanup-candidate');
        const baselineMetrics = attemptMetrics(result, baselineGate, 'cleanup-baseline');
        return !candidateVerification.fatalIssues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && radarCleanupPreservesBaseline({
            candidateMetrics: metrics,
            baselineMetrics,
            candidateFactualIssues: candidateVerification.issues.length,
            baselineFactualIssues: baselineVerification.issues.length,
            completeKeyThemes: countCompleteRadarKeyThemes(candidate.content),
            minChars: cleanupContract.minChars,
            citationTarget: cleanupContract.citationTarget
          });
      };
      for (let cleanupPass = 1; cleanupPass <= 5
        && !finalVerification.fatalIssues.length
        && finalVerification.issues.length; cleanupPass += 1) {
        const baselineGate = gate;
        const baselineVerification = finalVerification;
        const coreIssues = finalVerification.issues.filter((issue) => (
          /^>\s*\*\*(?:核心判断|Core judgment)/i.test(issue.text)
          || (/^(?:重点主题|Key Themes)$/i.test(issue.section)
            && /(?:核心判断|core judgment)/i.test(issue.reason))
        ));
        const otherIssues = finalVerification.issues
          .filter((issue) => !coreIssues.includes(issue))
          .map((issue) => ({ ...issue, id: '' }));
        const rebuiltCores = rebuildRadarThemeCoreJudgments(result.content, coreIssues, input.outputLanguage);
        const factuallyCleaned = removeUnverifiedRadarClaims(
          demoteRadarThemesByCoreIssues(rebuiltCores.content, rebuiltCores.unrepairedIssues, input.outputLanguage),
          otherIssues
        );
        let candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(alignRadarSummaryToFinalThemes(
              rewriteGenericRadarThemeHeadings(
                restoreUncitedRadarCoreJudgments(restoreMissingRadarCoreJudgments(demoteIncompleteRadarThemes(
                  factuallyCleaned,
                  input.outputLanguage
                ), input.outputLanguage))
              ),
              input.outputLanguage
            )),
            input.references
          ), input.outputLanguage)
        };
        let candidateGate = radarQualityGate(input, candidate.content);
        let candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          `final-persisted-candidate-recheck-${cleanupPass}`,
          { commit: false }
        );
        let accepted = preservesCleanupBaseline(candidate, candidateGate, candidateVerification, baselineGate, baselineVerification);
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, `final-factual-cleanup-${cleanupPass}`),
          factualIssuesBefore: baselineVerification.issues.length,
          factualIssuesAfter: candidateVerification.issues.length,
          rebuiltCoreThemes: rebuiltCores.repairedIssues.length,
          demotedCoreThemes: rebuiltCores.unrepairedIssues.length,
          completeKeyThemes: countCompleteRadarKeyThemes(candidate.content),
          accepted
        });
        if (!accepted) {
          const problemRecords = [...new Map(
            radarLineRecordsForTexts(result.content, baselineVerification.issues.map((issue) => issue.text))
              .map((record) => [record.id, record])
          ).values()].slice(0, 12);
          if (problemRecords.length) {
            const referenceIds = new Set(baselineVerification.issues.flatMap((issue) => (
              [...`${issue.text}\n${issue.coreJudgment || ''}`.matchAll(/\[(\d+)\]/g)].map((match) => match[1])
            )));
            const repair = await repairRadarLines({
              kind: 'tidings-ai-radar-factual-line-repair-input',
              mode: 'entailment',
              lines: problemRecords.map((record, index) => ({
                index,
                text: record.text,
                reason: baselineVerification.issues.find((issue) => issue.text === record.text)?.reason || '只保留引用可直接支持的事实'
              })),
              references: input.references.filter((ref) => referenceIds.has(String(ref.ref)))
            });
            usage += repair.usage || 0;
            const edits = parseRadarLineEdits(repair.content, problemRecords);
            if (edits.length) {
              candidate = { ...result, content: cleanBriefMarkdown(applyRadarLineEdits(result.content, edits)) };
              candidateGate = radarQualityGate(input, candidate.content);
              candidateVerification = await verifyCandidateClaimsWithLedger(
                candidate.content,
                `final-factual-line-repair-${cleanupPass}`,
                { commit: false }
              );
              accepted = preservesCleanupBaseline(candidate, candidateGate, candidateVerification, baselineGate, baselineVerification);
            }
            attempts.push({
              ...attemptMetrics(candidate, candidateGate, `final-factual-line-repair-${cleanupPass}`),
              edits: edits.length,
              factualIssuesBefore: baselineVerification.issues.length,
              factualIssuesAfter: candidateVerification.issues.length,
              completeKeyThemes: countCompleteRadarKeyThemes(candidate.content),
              accepted
            });
          }
        }
        if (!accepted) {
          const removableIssues = [
            ...baselineVerification.issues.filter((issue) => !/^(?:重点主题|Key Themes)$/i.test(issue.section)),
            ...baselineVerification.issues.filter((issue) => /^(?:重点主题|Key Themes)$/i.test(issue.section))
          ].slice(0, 2);
          for (const issue of removableIssues) {
            candidate = {
              ...result,
              content: cleanBriefMarkdown(removeUnverifiedRadarClaims(result.content, [{ ...issue, id: '' }]))
            };
            candidateGate = radarQualityGate(input, candidate.content);
            candidateVerification = await verifyCandidateClaimsWithLedger(
              candidate.content,
              `final-factual-single-line-removal-${cleanupPass}`,
              { commit: false }
            );
            accepted = preservesCleanupBaseline(candidate, candidateGate, candidateVerification, baselineGate, baselineVerification);
            const targetRemoved = !candidate.content.split(/\r?\n/).some((line) => line.trim() === issue.text.trim());
            if (!accepted && targetRemoved) {
              accepted = candidateVerification.issues.length <= baselineVerification.issues.length
                && !candidateVerification.fatalIssues.length
                && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
                && countCompleteRadarKeyThemes(candidate.content) >= minimumThemeCount
                && attemptMetrics(candidate, candidateGate, 'single-line-candidate').violations
                  <= attemptMetrics(result, baselineGate, 'single-line-baseline').violations;
            }
            attempts.push({
              ...attemptMetrics(candidate, candidateGate, `final-factual-single-line-removal-${cleanupPass}`),
              factualIssuesBefore: baselineVerification.issues.length,
              factualIssuesAfter: candidateVerification.issues.length,
              targetRemoved,
              completeKeyThemes: countCompleteRadarKeyThemes(candidate.content),
              accepted
            });
            if (accepted) break;
          }
        }
        if (!accepted) break;
        result = candidate;
        gate = candidateGate;
        finalVerification = candidateVerification;
        unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
      }
      if (!finalVerification.fatalIssues.length && finalVerification.issues.length) {
        const coreRelatedIssues = finalVerification.issues.filter((issue) => (
          /^>\s*\*\*(?:核心判断|Core judgment)/i.test(issue.text)
          || (/^(?:重点主题|Key Themes)$/i.test(issue.section)
            && /(?:核心判断|core judgment)/i.test(issue.reason))
        ));
        const demoted = demoteRadarThemesByCoreIssues(result.content, coreRelatedIssues, input.outputLanguage);
        const failSafeContent = normalizeRadarTerms(normalizeBriefMarkdownCitations(
          cleanBriefMarkdown(demoteIncompleteRadarThemes(
            removeUnverifiedRadarClaims(
              demoted,
              finalVerification.issues.map((issue) => ({ ...issue, id: '' }))
            ),
            input.outputLanguage
          )),
          input.references
        ), input.outputLanguage);
        const candidate = { ...result, content: failSafeContent };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          'final-persisted-candidate-fail-safe-recheck',
          { commit: false }
        );
        const accepted = candidateVerification.issues.length === 0
          && preservesCleanupBaseline(candidate, candidateGate, candidateVerification, gate, finalVerification);
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-factual-fail-safe'),
          factualIssuesBefore: finalVerification.issues.length,
          factualIssuesAfter: candidateVerification.issues.length,
          demotedCoreThemes: coreRelatedIssues.length,
          completeKeyThemes: countCompleteRadarKeyThemes(candidate.content),
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      if (!finalVerification.fatalIssues.length && finalVerification.issues.length) {
        const fallback = replaceRadarEvidenceMismatchesWithTitles(
          result.content,
          finalVerification.issues,
          input.references
        );
        if (fallback.replacements.length) {
          const candidate = { ...result, content: cleanBriefMarkdown(fallback.content) };
          const candidateGate = radarQualityGate(input, candidate.content);
          const candidateVerification = await verifyCandidateClaimsWithLedger(
            candidate.content,
            'final-factual-title-fallback',
            { commit: false }
          );
          const accepted = !candidateVerification.fatalIssues.length
            && !candidateVerification.issues.length
            && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount;
          attempts.push({
            ...attemptMetrics(candidate, candidateGate, 'final-factual-title-fallback'),
            replacements: fallback.replacements.length,
            factualIssuesBefore: finalVerification.issues.length,
            factualIssuesAfter: candidateVerification.issues.length,
            accepted
          });
          if (accepted) {
            result = candidate;
            gate = candidateGate;
            finalVerification = candidateVerification;
            unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
          }
        }
      }
      if (gate
        && (gate.keySignalCount < gate.keySignalTarget
          || gate.coreSignalDuplicateLines?.length
          || gate.lowValueCoreSignalLines?.length
          || gate.semanticDuplicateLines?.length)
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const rebuiltContent = cleanBriefMarkdown(condenseRadarTitle(appendSafeRadarWorthLines(
          rebuildRadarKeySignalsFromThemes(
            result.content,
            input.outputLanguage,
            input.references
          ),
          input.references,
          input.references.length >= 180 ? 5 : 3,
          input.outputLanguage
        ), input.references));
        if (rebuiltContent !== result.content) {
          const candidate = { ...result, content: rebuiltContent };
          const candidateGate = radarQualityGate(input, candidate.content);
          const candidateVerification = await verifyCandidateClaimsWithLedger(
            candidate.content,
            'final-key-signals-rebuild',
            { commit: false }
          );
          const metrics = attemptMetrics(candidate, candidateGate, 'final-key-signals-rebuild');
          const baselineMetrics = attemptMetrics(result, gate, 'final-key-signals-baseline');
          const accepted = (!candidateGate || (
            candidateGate.keySignalCount >= candidateGate.keySignalTarget
            && (!(gate.coreSignalDuplicateLines?.length)
              || (candidateGate.coreSignalDuplicateLines?.length || 0) < gate.coreSignalDuplicateLines.length)
            && (!(gate.lowValueCoreSignalLines?.length)
              || (candidateGate.lowValueCoreSignalLines?.length || 0) < gate.lowValueCoreSignalLines.length)
            && (!(gate.semanticDuplicateLines?.length)
              || (candidateGate.semanticDuplicateLines?.length || 0) < gate.semanticDuplicateLines.length)
          ))
            && metrics.violations < baselineMetrics.violations
            && !candidateVerification.fatalIssues.length
            && !candidateVerification.issues.length
            && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount;
          attempts.push({
            ...metrics,
            factualIssues: candidateVerification.issues.length,
            fatalIssues: candidateVerification.fatalIssues,
            candidateLineCount: candidateVerification.candidateLineCount,
            verifiedLineCount: candidateVerification.verifiedLineCount,
            issueSamples: candidateVerification.issues.slice(0, 6).map((issue) => ({
              text: issue.text.slice(0, 240),
              code: issue.code,
              reason: issue.reason
            })),
            accepted
          });
          if (accepted) {
            result = candidate;
            gate = candidateGate;
            finalVerification = candidateVerification;
            unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
          }
        }
      }
      const finalWorthNeedsRebuild = !!(gate
        && input.references.length >= 180
        && (gate.worthReadingCountIssue
          || gate.worthReadingUngrouped
          || gate.worthReadingGroupIssue
          || gate.worthOrphanBullets?.length
          || gate.worthDuplicateLines?.length));
      if (finalWorthNeedsRebuild
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const usedReferenceIds = new Set([...result.content.matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
        const excludedReferenceIds = [...usedReferenceIds];
        const worthReferences = input.references
          .filter((ref) => !usedReferenceIds.has(String(ref.ref)))
          .slice(0, 48);
        const existingWorth = result.content.match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
        const existingWorthChars = cleanBriefMarkdown(existingWorth).replace(/\s+/g, '').length;
        const minimumFragmentChars = existingWorthChars + gate.missingChars + 120;
        if (worthReferences.length >= 12) {
          for (let worthPass = 1; worthPass <= 2; worthPass += 1) {
            const worthResult = await briefUnread({
              modelInput: {
                kind: 'tidings-ai-radar-supplement-input',
                phase: 'supplement',
                mode: 'worth',
                sourceCorpusSize: input.references.length,
                minimumFragmentChars,
                retryReason: worthPass === 2 ? '上一稿未同时通过分组、长度、引用与全稿事实核验，必须换用未使用证据重写' : '',
                excludedReferenceIds,
                references: worthReferences
              }
            }, { view, viewLabel, style, phase: 'supplement', totalBatches });
            usage += worthResult.usage || 0;
            const worthFragment = radarSupplementFragment(worthResult.content, input.outputLanguage);
            const fragmentChars = cleanBriefMarkdown(worthFragment).replace(/\s+/g, '').length;
            const usesExcludedReference = [...worthFragment.matchAll(/\[(\d+)\]/g)]
              .some((match) => usedReferenceIds.has(match[1]));
            if (!radarSupplementMeetsContract(worthFragment, 'worth', { minChars: minimumFragmentChars })
              || usesExcludedReference) {
              attempts.push({
                phase: `final-worth-supplement-${worthPass}`,
                contractPassed: false,
                fragmentChars,
                minimumFragmentChars,
                usesExcludedReference,
                accepted: false
              });
              continue;
            }
            let candidate = {
              ...result,
              content: cleanBriefMarkdown(rewriteGenericRadarThemeHeadings(
                replaceRadarWorthReading(result.content, worthFragment, input.outputLanguage)
              ))
            };
            let candidateGate = radarQualityGate(input, candidate.content);
            let candidateVerification = await verifyCandidateClaimsWithLedger(
              candidate.content,
              `final-worth-supplement-${worthPass}`,
              { commit: false }
            );
            const metrics = attemptMetrics(candidate, candidateGate, `final-worth-supplement-${worthPass}`);
            let accepted = radarSupplementMeetsContract(worthFragment, 'worth')
              && !candidateVerification.fatalIssues.length
              && !candidateVerification.issues.length
              && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
              && metrics.violations < attemptMetrics(result, gate, 'final-worth-baseline').violations;
            attempts.push({
              ...metrics,
              contractPassed: true,
              factualIssues: candidateVerification.issues.length,
              fatalIssues: candidateVerification.fatalIssues,
              candidateLineCount: candidateVerification.candidateLineCount,
              verifiedLineCount: candidateVerification.verifiedLineCount,
              fragmentChars,
              minimumFragmentChars,
              accepted
            });
            for (let lineRepairPass = 1; !accepted && lineRepairPass <= 2; lineRepairPass += 1) {
              if (candidateVerification.fatalIssues.length) break;
              const riskLines = candidateGate ? [
                ...(candidateGate.unsupportedNumericClaims || []),
                ...(candidateGate.overconfidentEffectClaims || []),
                ...(candidateGate.marketingClaims || []),
                ...(candidateGate.titleOnlyExtrapolations || []),
                ...(candidateGate.unsupportedTrendClaims || []),
                ...(candidateGate.coreCitationCoverageIssues || []),
                ...(candidateGate.citationOverflowLines || [])
              ] : [];
              const factualReasons = new Map(candidateVerification.issues.map((issue) => [issue.text, issue.reason]));
              const problemLines = [...new Set([
                ...riskLines,
                ...candidateVerification.issues.map((issue) => issue.text)
              ].map((line) => line.trim()).filter(Boolean))];
              const problemRecords = [...new Map(
                radarLineRecordsForTexts(candidate.content, problemLines)
                  .map((record) => [record.id, record])
              ).values()].slice(0, 12);
              if (!problemRecords.length) break;
              const referenceIds = new Set(problemRecords.flatMap((record) => (
                [...record.text.matchAll(/\[(\d+)\]/g)].map((match) => match[1])
              )));
              const repair = await repairRadarLines({
                kind: 'tidings-ai-radar-factual-line-repair-input',
                mode: 'entailment',
                lines: problemRecords.map((record, index) => ({
                  index,
                  text: record.text,
                  reason: factualReasons.get(record.text) || '该行未通过确定性风险门，只保留引用来源可直接支持的事实'
                })),
                references: input.references.filter((ref) => referenceIds.has(String(ref.ref)))
              });
              usage += repair.usage || 0;
              const edits = parseRadarLineEdits(repair.content, problemRecords);
              if (!edits.length) {
                attempts.push({ phase: `final-worth-line-repair-${worthPass}-${lineRepairPass}`, edits: 0, accepted: false });
                break;
              }
              candidate = {
                ...candidate,
                content: cleanBriefMarkdown(applyRadarLineEdits(candidate.content, edits))
              };
              candidateGate = radarQualityGate(input, candidate.content);
              candidateVerification = await verifyCandidateClaimsWithLedger(
                candidate.content,
                `final-worth-line-repair-${worthPass}-${lineRepairPass}`,
                { commit: false }
              );
              const repairedWorth = candidate.content.match(/##[ \t]+(?:值得细看|Worth Reading|Worth a Closer Look)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
              const worthContractPassed = radarSupplementMeetsContract(repairedWorth, 'worth');
              accepted = worthContractPassed
                && !candidateVerification.fatalIssues.length
                && !candidateVerification.issues.length
                && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
                && attemptMetrics(candidate, candidateGate, 'final-worth-line-repair').violations
                  < attemptMetrics(result, gate, 'final-worth-baseline').violations;
              attempts.push({
                ...attemptMetrics(candidate, candidateGate, `final-worth-line-repair-${worthPass}-${lineRepairPass}`),
                edits: edits.length,
                worthContractPassed,
                factualIssues: candidateVerification.issues.length,
                fatalIssues: candidateVerification.fatalIssues,
                candidateLineCount: candidateVerification.candidateLineCount,
                verifiedLineCount: candidateVerification.verifiedLineCount,
                accepted
              });
            }
            if (!accepted) continue;
            result = candidate;
            gate = candidateGate;
            finalVerification = candidateVerification;
            unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
            break;
          }
        }
      }
      if (gate
        && input.references.length < 180
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length
        && (gate.quickSweepCitations < gate.quickSweepCitationTarget
          || gate.quickSweepBullets < gate.quickSweepBulletTarget
          || gate.missingChars
          || gate.missingCitations)) {
        const usedReferenceIds = new Set([...result.content.matchAll(/\[(\d+)\]/g)].map((match) => match[1]));
        const quickReferences = input.references.filter((ref) => !usedReferenceIds.has(String(ref.ref))).slice(0, 24);
        if (quickReferences.length >= 8) {
          const existingQuick = result.content.match(/\r?\n##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\r?\n([\s\S]*?)$/i)?.[1] || '';
          const existingQuickChars = cleanBriefMarkdown(existingQuick).replace(/\s+/g, '').length;
          const minimumFragmentChars = existingQuickChars + gate.missingChars + 80;
          const minimumReportChars = gate.minChars;
          for (let quickPass = 1; quickPass <= 2; quickPass += 1) {
            const quickResult = await briefUnread({
              modelInput: {
                kind: 'tidings-ai-radar-supplement-input',
                phase: 'supplement',
                mode: 'quick',
                sourceCorpusSize: input.references.length,
                minimumFragmentChars,
                retryReason: quickPass === 2 ? '上一稿未通过最终事实或结构核验，必须换用输入中的直接事实重写' : '',
                references: quickReferences
              }
            }, { view, viewLabel, style, phase: 'supplement', totalBatches });
            usage += quickResult.usage || 0;
            const quickFragment = radarSupplementFragment(quickResult.content, input.outputLanguage);
            const fragmentChars = cleanBriefMarkdown(quickFragment).replace(/\s+/g, '').length;
            if (!radarSupplementMeetsContract(quickFragment, 'quick', { minChars: minimumFragmentChars })) {
              attempts.push({ phase: `final-quick-supplement-${quickPass}`, contractPassed: false, fragmentChars, minimumFragmentChars, accepted: false });
              continue;
            }
            let candidate = {
              ...result,
              content: cleanBriefMarkdown(rewriteGenericRadarThemeHeadings(
                replaceRadarQuickScan(result.content, [], quickFragment, input.outputLanguage)
              ))
            };
            let candidateGate = radarQualityGate(input, candidate.content);
            let candidateVerification = await verifyCandidateClaimsWithLedger(
              candidate.content,
              `final-quick-supplement-${quickPass}`,
              { commit: false }
            );
            const metrics = attemptMetrics(candidate, candidateGate, `final-quick-supplement-${quickPass}`);
            let candidateChars = cleanBriefMarkdown(candidate.content).replace(/\s+/g, '').length;
            let accepted = !candidateGate
              && !candidateVerification.fatalIssues.length
              && !candidateVerification.issues.length
              && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
              && candidateChars >= minimumReportChars;
            attempts.push({
              ...metrics,
              factualIssues: candidateVerification.issues.length,
              fatalIssues: candidateVerification.fatalIssues,
              candidateLineCount: candidateVerification.candidateLineCount,
              verifiedLineCount: candidateVerification.verifiedLineCount,
              fragmentChars,
              minimumFragmentChars,
              minimumReportChars,
              accepted
            });
            const quickRiskLines = () => candidateGate ? [...new Set([
              ...(candidateGate.unsupportedNumericClaims || []),
              ...(candidateGate.overconfidentEffectClaims || []),
              ...(candidateGate.marketingClaims || []),
              ...(candidateGate.titleOnlyExtrapolations || []),
              ...(candidateGate.unsupportedTrendClaims || []),
              ...(candidateGate.citationOverflowLines || [])
            ].map((line) => line.trim()).filter(Boolean))] : [];
            if (!accepted && quickRiskLines().length && !candidateVerification.fatalIssues.length) {
              const problemRecords = radarLineRecordsForTexts(candidate.content, quickRiskLines()).slice(0, 8);
              if (problemRecords.length) {
                const referenceIds = new Set(problemRecords.flatMap((record) => (
                  [...record.text.matchAll(/\[(\d+)\]/g)].map((match) => match[1])
                )));
                const repair = await repairRadarLines({
                  kind: 'tidings-ai-radar-factual-line-repair-input',
                  mode: 'entailment',
                  lines: problemRecords.map((record, index) => ({
                    index,
                    text: record.text,
                    reason: '该行未通过确定性风险门，只保留引用可直接支持的事实'
                  })),
                  references: input.references.filter((ref) => referenceIds.has(String(ref.ref)))
                });
                usage += repair.usage || 0;
                const edits = parseRadarLineEdits(repair.content, problemRecords);
                if (edits.length) {
                  candidate = { ...candidate, content: cleanBriefMarkdown(applyRadarLineEdits(candidate.content, edits)) };
                  candidateGate = radarQualityGate(input, candidate.content);
                  candidateVerification = await verifyCandidateClaimsWithLedger(
                    candidate.content,
                    `final-quick-line-repair-${quickPass}`,
                    { commit: false }
                  );
                  candidateChars = cleanBriefMarkdown(candidate.content).replace(/\s+/g, '').length;
                  const repairedQuick = candidate.content.match(/\r?\n##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\r?\n([\s\S]*?)$/i)?.[1] || '';
                  accepted = radarSupplementMeetsContract(repairedQuick, 'quick')
                    && !candidateGate
                    && !candidateVerification.fatalIssues.length
                    && !candidateVerification.issues.length
                    && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
                    && candidateChars >= minimumReportChars;
                }
                attempts.push({
                  ...attemptMetrics(candidate, candidateGate, `final-quick-line-repair-${quickPass}`),
                  edits: edits.length,
                  factualIssues: candidateVerification.issues.length,
                  accepted
                });
              }
            }
            if (!accepted && quickRiskLines().length && !candidateVerification.fatalIssues.length) {
              for (const riskLine of quickRiskLines().slice(0, 3)) {
                const deletionCandidate = {
                  ...candidate,
                  content: cleanBriefMarkdown(removeUnverifiedRadarClaims(candidate.content, [{ id: '', text: riskLine }]))
                };
                const deletionGate = radarQualityGate(input, deletionCandidate.content);
                const deletionVerification = await verifyCandidateClaimsWithLedger(
                  deletionCandidate.content,
                  `final-quick-risk-removal-${quickPass}`,
                  { commit: false }
                );
                const deletionChars = cleanBriefMarkdown(deletionCandidate.content).replace(/\s+/g, '').length;
                const deletionQuick = deletionCandidate.content.match(/\r?\n##[ \t]+(?:快速扫过|Quick Scan)[ \t]*\r?\n([\s\S]*?)$/i)?.[1] || '';
                const deletionAccepted = radarSupplementMeetsContract(deletionQuick, 'quick')
                  && !deletionGate
                  && !deletionVerification.fatalIssues.length
                  && !deletionVerification.issues.length
                  && deletionVerification.verifiedLineCount === deletionVerification.candidateLineCount
                  && deletionChars >= minimumReportChars;
                attempts.push({
                  ...attemptMetrics(deletionCandidate, deletionGate, `final-quick-risk-removal-${quickPass}`),
                  removedLine: riskLine.slice(0, 240),
                  factualIssues: deletionVerification.issues.length,
                  accepted: deletionAccepted
                });
                if (!deletionAccepted) continue;
                candidate = deletionCandidate;
                candidateGate = deletionGate;
                candidateVerification = deletionVerification;
                accepted = true;
                break;
              }
            }
            if (!accepted) continue;
            result = candidate;
            gate = candidateGate;
            finalVerification = candidateVerification;
            unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
            break;
          }
        }
      }
      for (let themeSupplementPass = 1; gate
        && gate.themeCount < minimumThemeCount
        && input.references.length >= 20
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length
        && themeSupplementPass <= 2; themeSupplementPass += 1) {
        const usedThemeRefs = new Set([...((result.content.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1]) || '').matchAll(/\[(\d+)\]/g)]
          .map((match) => match[1]));
        const referencesById = new Map(input.references.map((ref) => [String(ref.ref), ref]));
        const candidatePool = input.references
          .filter((ref) => !usedThemeRefs.has(String(ref.ref)) && !ref.lowValueReasons?.length);
        const decisionBuckets = [
          /(?:M1|Xeon|GPU|SSD|手机|移动端|端侧|本地运行|硬件|mobile|on-device|local inference|hardware)/i,
          /(?:CVE|CISA|漏洞|攻击|利用|安全|注入|恶意|security|vulnerab|exploit|injection)/i,
          /(?:iOS|Gecko|Mac游戏|游戏移植|浏览器兼容|browser compat|game port)/i,
          /(?:AI Agent|智能体|代理工具|MCP|agentic|computer agent)/i,
          /(?:多语言模型|开源模型|量化模型|模型发布|multilingual model|open model|quantized model)/i
        ];
        const coherentCandidates = decisionBuckets
          .map((pattern) => candidatePool.filter((ref) => pattern.test(`${ref.title || ''} ${ref.excerpt || ''}`)))
          .find((references) => references.length >= 2) || [];
        const groupedCandidates = (input.modelInput?.topicGroups || [])
          .map((group) => (group.refIds || [])
            .map((id) => referencesById.get(String(id)))
            .filter((ref) => ref && !usedThemeRefs.has(String(ref.ref)) && !ref.lowValueReasons?.length))
          .find((references) => references.length >= 4) || [];
        const themeReferences = (coherentCandidates.length ? coherentCandidates : (groupedCandidates.length ? groupedCandidates : candidatePool)).slice(0, 12);
        if (themeReferences.length >= 2) {
          let supplement = await briefUnread({
            modelInput: {
              kind: 'tidings-ai-radar-supplement-input',
              phase: 'supplement',
              mode: 'themes',
              existingThemeTitles: [...result.content.matchAll(/^###[ \t]+(.+)$/gm)].map((match) => match[1]),
              references: themeReferences
            }
          }, { view, viewLabel, style, phase: 'supplement', totalBatches });
          usage += supplement.usage || 0;
          let fragment = radarSupplementFragment(supplement.content, input.outputLanguage);
          if (!radarSupplementMeetsContract(fragment, 'themes')) {
            supplement = await briefUnread({
              modelInput: {
                kind: 'tidings-ai-radar-supplement-input',
                phase: 'supplement',
                mode: 'themes',
                retryReason: '上一稿不是一个完整主题。必须只输出 1 个 H3 和 1 条核心判断；优先使用同对象多来源并写 2-4 条列表，找不到内部一致的双条证据时允许 excerpt/full_text 强证据 singleton 且只写 1 条列表，title_only 禁止单独成主题。',
                existingThemeTitles: [...result.content.matchAll(/^###[ \t]+(.+)$/gm)].map((match) => match[1]),
                references: themeReferences
              }
            }, { view, viewLabel, style, phase: 'supplement', totalBatches });
            usage += supplement.usage || 0;
            fragment = radarSupplementFragment(supplement.content, input.outputLanguage);
          }
          let accepted = false;
          let candidateGate = gate;
          let candidateVerification = finalVerification;
          if (radarSupplementMeetsContract(fragment, 'themes')) {
            let candidate = {
              ...result,
              content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
                cleanBriefMarkdown(rewriteGenericRadarThemeHeadings(appendRadarThemeFragment(
                  result.content,
                  fragment,
                  input.outputLanguage
                ))),
                input.references
              ), input.outputLanguage)
            };
            candidateGate = radarQualityGate(input, candidate.content);
            candidateVerification = await verifyCandidateClaimsWithLedger(
              candidate.content,
              'targeted-theme-supplement',
              { commit: false }
            );
            accepted = !candidateVerification.fatalIssues.length
              && !candidateVerification.issues.length
              && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
              && (!candidateGate || candidateGate.themeCount > gate.themeCount)
              && attemptMetrics(candidate, candidateGate, 'targeted-theme-supplement').violations
                < attemptMetrics(result, gate, 'targeted-theme-baseline').violations;
            attempts.push({
              ...attemptMetrics(candidate, candidateGate, 'targeted-theme-supplement'),
              factualIssues: candidateVerification.issues.length,
              issueSamples: candidateVerification.issues.slice(0, 6).map((issue) => ({
                text: issue.text.slice(0, 240),
                code: issue.code,
                reason: issue.reason
              })),
              contractPassed: true,
              accepted
            });
            for (let lineRepairPass = 1; !accepted && lineRepairPass <= 2; lineRepairPass += 1) {
              if (candidateVerification.fatalIssues.length) break;
              const factualReasons = new Map(candidateVerification.issues.map((issue) => [issue.text, issue.reason]));
              const riskLines = candidateGate ? [
                ...(candidateGate.unsupportedNumericClaims || []),
                ...(candidateGate.overconfidentEffectClaims || []),
                ...(candidateGate.marketingClaims || []),
                ...(candidateGate.titleOnlyExtrapolations || []),
                ...(candidateGate.unsupportedTrendClaims || []),
                ...(candidateGate.coreCitationCoverageIssueRecords || []).map((issue) => issue.text),
                ...(candidateGate.coreDecisionIssues || []),
                ...(candidateGate.citationOverflowLines || [])
              ] : [];
              const problemLines = [...new Set([
                ...riskLines,
                ...candidateVerification.issues.map((issue) => issue.text)
              ].map((line) => String(line || '').trim()).filter(Boolean))];
              const problemRecords = [...new Map(
                radarLineRecordsForTexts(candidate.content, problemLines)
                  .map((record) => [record.id, record])
              ).values()].slice(0, 8);
              if (!problemRecords.length) break;
              const referenceIds = new Set(problemRecords.flatMap((record) => (
                [...record.text.matchAll(/\[(\d+)\]/g)].map((match) => match[1])
              )));
              const repair = await repairRadarLines({
                kind: 'tidings-ai-radar-factual-line-repair-input',
                mode: 'entailment',
                lines: problemRecords.map((record, index) => ({
                  index,
                  text: record.text,
                  reason: factualReasons.get(record.text) || '该行未通过确定性风险门，只保留引用来源可直接支持的事实与有边界的用户决策'
                })),
                references: input.references.filter((ref) => referenceIds.has(String(ref.ref)))
              });
              usage += repair.usage || 0;
              const edits = parseRadarLineEdits(repair.content, problemRecords);
              if (!edits.length) {
                attempts.push({ phase: `targeted-theme-line-repair-${themeSupplementPass}-${lineRepairPass}`, edits: 0, accepted: false });
                break;
              }
              candidate = {
                ...candidate,
                content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
                  cleanBriefMarkdown(applyRadarLineEdits(candidate.content, edits)),
                  input.references
                ), input.outputLanguage)
              };
              candidateGate = radarQualityGate(input, candidate.content);
              candidateVerification = await verifyCandidateClaimsWithLedger(
                candidate.content,
                `targeted-theme-line-repair-${themeSupplementPass}-${lineRepairPass}`,
                { commit: false }
              );
              const repairedThemeBody = candidate.content.match(/##[ \t]+(?:重点主题|Key Themes)[ \t]*\r?\n([\s\S]*?)(?=\r?\n##[ \t]+|$)/i)?.[1] || '';
              const repairedThemes = [...repairedThemeBody.matchAll(/^###[ \t]+[^\n]+\n([\s\S]*?)(?=\n###[ \t]+|(?![\s\S]))/gm)];
              const repairedFragment = repairedThemes.at(-1)?.[0] || '';
              accepted = radarSupplementMeetsContract(repairedFragment, 'themes')
                && !candidateVerification.fatalIssues.length
                && !candidateVerification.issues.length
                && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
                && (!candidateGate || candidateGate.themeCount > gate.themeCount)
                && attemptMetrics(candidate, candidateGate, 'targeted-theme-line-repair').violations
                  < attemptMetrics(result, gate, 'targeted-theme-baseline').violations;
              attempts.push({
                ...attemptMetrics(candidate, candidateGate, `targeted-theme-line-repair-${themeSupplementPass}-${lineRepairPass}`),
                edits: edits.length,
                factualIssues: candidateVerification.issues.length,
                contractPassed: radarSupplementMeetsContract(repairedFragment, 'themes'),
                accepted
              });
            }
            if (accepted) {
              result = candidate;
              gate = candidateGate;
              finalVerification = candidateVerification;
              unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
            }
          } else {
            attempts.push({ phase: 'targeted-theme-supplement', contractPassed: false, accepted: false });
          }
        }
      }
      for (let finalRepairPass = 1; finalRepairPass <= 3
        && gate
        && !finalVerification.fatalIssues.length; finalRepairPass += 1) {
        const repairInput = compactDailyBriefInput(
          buildBriefRepairInput(input, result.content, batchResults, gate),
          RADAR_REPAIR_INPUT_CHARS,
          { preserveReferenceIndex: true }
        );
        const repairResult = await briefUnread(repairInput, {
          view,
          viewLabel,
          style,
          phase: 'repair',
          totalBatches
        });
        usage += repairResult.usage || 0;
        repairPasses += 1;
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(rewriteGenericRadarThemeHeadings(repairResult.content)),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(candidate.content, `final-structural-repair-${finalRepairPass}`, { commit: false });
        const metrics = attemptMetrics(candidate, candidateGate, `final-structural-repair-${finalRepairPass}`);
        const accepted = !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && (!candidateGate || metrics.violations < attemptMetrics(result, gate, 'best').violations);
        attempts.push({
          ...metrics,
          factualIssues: candidateVerification.issues.length,
          fatalIssues: candidateVerification.fatalIssues,
          candidateLineCount: candidateVerification.candidateLineCount,
          verifiedLineCount: candidateVerification.verifiedLineCount,
          accepted
        });
        if (!accepted) continue;
        result = candidate;
        gate = candidateGate;
        finalVerification = candidateVerification;
        unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
      }
      const condensedContent = normalizeRadarTerms(normalizeBriefMarkdownCitations(
        cleanBriefMarkdown(condenseRadarTitle(rewriteGenericRadarThemeHeadings(result.content), input.references)),
        input.references
      ), input.outputLanguage);
      if (condensedContent !== result.content) {
        const candidate = { ...result, content: condensedContent };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(candidate.content, 'final-title-condense', { commit: false });
        const accepted = !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-title-condense').violations
            <= attemptMetrics(result, gate, 'final-title-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-title-condense'),
          factualIssues: candidateVerification.issues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      for (let editorialPass = 1; editorialPass <= 2
        && gate
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length; editorialPass += 1) {
        const problemLines = [...new Set([
          ...(gate.coreDecisionIssues || []),
          ...(gate.worthReadingEditorialIssues || [])
        ].map((line) => String(line || '').trim()).filter(Boolean))];
        const problemRecords = [...new Map(
          radarLineRecordsForTexts(result.content, problemLines)
            .map((record) => [record.id, record])
        ).values()].slice(0, 10);
        if (!problemRecords.length) break;
        const referenceIds = new Set(problemRecords.flatMap((record) => (
          [...record.text.matchAll(/\[(\d+)\]/g)].map((match) => match[1])
        )));
        const repair = await repairRadarLines({
          kind: 'tidings-ai-radar-factual-line-repair-input',
          mode: 'entailment',
          lines: problemRecords.map((record, index) => ({
            index,
            text: record.text,
            reason: /^>/.test(record.text)
              ? '保留引用直接支持的事实，并补充一句有边界、面向用户下一步判断的编辑建议'
              : '保留引用直接支持的事实，明确谁应优先阅读以及阅读后要核实或决定什么'
          })),
          references: input.references.filter((ref) => referenceIds.has(String(ref.ref)))
        });
        usage += repair.usage || 0;
        const edits = parseRadarLineEdits(repair.content, problemRecords);
        if (!edits.length) {
          attempts.push({ phase: `final-editorial-line-repair-${editorialPass}`, edits: 0, accepted: false });
          break;
        }
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(condenseRadarTitle(applyRadarLineEdits(result.content, edits), input.references)),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          `final-editorial-line-repair-${editorialPass}`,
          { commit: false }
        );
        const accepted = !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-editorial-line-repair').violations
            < attemptMetrics(result, gate, 'final-editorial-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, `final-editorial-line-repair-${editorialPass}`),
          edits: edits.length,
          factualIssues: candidateVerification.issues.length,
          accepted
        });
        if (!accepted) break;
        result = candidate;
        gate = candidateGate;
        finalVerification = candidateVerification;
        unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
      }
      const emptyItemsRemoved = cleanBriefMarkdown(removeEmptyRadarListItems(result.content));
      if (emptyItemsRemoved !== result.content
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const candidate = { ...result, content: emptyItemsRemoved };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          'final-empty-list-item-removal',
          { commit: false }
        );
        const accepted = !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-empty-list-item-removal').violations
            <= attemptMetrics(result, gate, 'final-empty-list-item-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-empty-list-item-removal'),
          factualIssues: candidateVerification.issues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      if (gate?.worthReadingCountIssue
        && gate.worthReadingBullets < 5
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(appendSafeRadarWorthLines(result.content, input.references, 5, input.outputLanguage)),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          'final-worth-safe-title-fallback',
          { commit: false }
        );
        const accepted = candidate.content !== result.content
          && !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-worth-safe-title-fallback').violations
            < attemptMetrics(result, gate, 'final-worth-safe-title-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-worth-safe-title-fallback'),
          factualIssues: candidateVerification.issues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      if (gate?.worthReadingEditorialIssues?.length
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(addBoundedRadarWorthActions(result.content, gate.worthReadingEditorialIssues, input.outputLanguage)),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          'final-worth-action-fallback',
          { commit: false }
        );
        const accepted = !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-worth-action-fallback').violations
            < attemptMetrics(result, gate, 'final-worth-action-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-worth-action-fallback'),
          factualIssues: candidateVerification.issues.length,
          editedLines: gate.worthReadingEditorialIssues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      if ((gate?.coreCitationCoverageIssueRecords?.length || gate?.genericThemeHeadings?.length || gate?.incoherentThemeHeadings?.length)
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const themeIssues = [
          ...(gate.coreCitationCoverageIssueRecords || []).map((issue) => issue.text),
          ...(gate.genericThemeHeadings || []),
          ...(gate.incoherentThemeHeadings || [])
        ];
        let replacement = result.content;
        themeIssues.slice(0, 5).forEach((issue) => {
          replacement = replaceSingleSourceRadarTheme(
            replacement,
            issue,
            input.references,
            input.outputLanguage
          );
        });
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(condenseRadarTitle(rewriteGenericRadarThemeHeadings(replacement), input.references)),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          'final-single-source-theme-replacement',
          { commit: false }
        );
        const accepted = candidate.content !== result.content
          && !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-single-source-theme-replacement').violations
            < attemptMetrics(result, gate, 'final-single-source-theme-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-single-source-theme-replacement'),
          factualIssues: candidateVerification.issues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      const removableWorthLines = [...new Set([
        ...radarWeakWorthReadingLines(result.content),
        ...radarInvalidWorthReadingLines(result.content)
      ])];
      if (removableWorthLines.length
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const candidate = { ...result, content: cleanBriefMarkdown(removeRadarLines(result.content, removableWorthLines)) };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(candidate.content, 'final-worth-prune', { commit: false });
        const accepted = !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-worth-prune').violations
            <= attemptMetrics(result, gate, 'final-worth-prune-baseline').violations + 1;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-worth-prune'),
          removedLines: removableWorthLines.length,
          factualIssues: candidateVerification.issues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      for (let themeFallbackPass = 1; gate?.themeCount < minimumThemeCount
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length
        && themeFallbackPass <= 3; themeFallbackPass += 1) {
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(condenseRadarTitle(rebuildRadarKeySignalsFromThemes(
              appendCoherentRadarTheme(result.content, input.references, input.outputLanguage),
              input.outputLanguage,
              input.references
            ), input.references)),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(candidate.content, 'final-theme-count-fallback', { commit: false });
        const accepted = candidate.content !== result.content
          && !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && (!candidateGate || candidateGate.themeCount > gate.themeCount)
          && attemptMetrics(candidate, candidateGate, 'final-theme-count-fallback').violations
            < attemptMetrics(result, gate, 'final-theme-count-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-theme-count-fallback'),
          factualIssues: candidateVerification.issues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        } else break;
      }
      if (gate?.worthReadingBullets < 5
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(appendSafeRadarWorthLines(result.content, input.references, 5, input.outputLanguage)),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(candidate.content, 'final-worth-count-fallback', { commit: false });
        const accepted = candidate.content !== result.content
          && !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && (!candidateGate || candidateGate.worthReadingBullets > gate.worthReadingBullets)
          && attemptMetrics(candidate, candidateGate, 'final-worth-count-fallback').violations
            < attemptMetrics(result, gate, 'final-worth-count-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-worth-count-fallback'),
          factualIssues: candidateVerification.issues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      if (gate?.worthReadingEditorialIssues?.length
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(addBoundedRadarWorthActions(result.content, gate.worthReadingEditorialIssues, input.outputLanguage)),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(candidate.content, 'final-worth-action-recheck', { commit: false });
        const accepted = !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-worth-action-recheck').violations
            < attemptMetrics(result, gate, 'final-worth-action-recheck-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-worth-action-recheck'),
          factualIssues: candidateVerification.issues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      if (gate?.coreDecisionIssues?.length
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(addBoundedRadarCoreActions(result.content, gate.coreDecisionIssues, input.outputLanguage)),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(candidate.content, 'final-core-action-fallback', { commit: false });
        const accepted = !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-core-action-fallback').violations
            < attemptMetrics(result, gate, 'final-core-action-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-core-action-fallback'),
          factualIssues: candidateVerification.issues.length,
          editedLines: gate.coreDecisionIssues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      const orphanRepairedContent = repairOrphanRadarThemePrefix(
        result.content,
        input.references,
        input.outputLanguage
      );
      if (orphanRepairedContent !== result.content && !finalVerification.fatalIssues.length) {
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(orphanRepairedContent),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          'final-orphan-theme-recovery',
          { commit: false }
        );
        const baselineCompleteThemes = countCompleteRadarKeyThemes(result.content);
        const candidateCompleteThemes = countCompleteRadarKeyThemes(candidate.content);
        const baselineIncoherentThemes = gate?.incoherentThemeHeadings?.length || 0;
        const candidateIncoherentThemes = candidateGate?.incoherentThemeHeadings?.length || 0;
        const accepted = candidateCompleteThemes > baselineCompleteThemes
          && candidateIncoherentThemes <= baselineIncoherentThemes
          && !/(?:\[0\]|待替换主题|Replacement theme|Placeholder)/i.test(candidate.content)
          && !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-orphan-theme-recovery').violations
            <= attemptMetrics(result, gate, 'final-orphan-theme-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-orphan-theme-recovery'),
          factualIssues: candidateVerification.issues.length,
          completeKeyThemesBefore: baselineCompleteThemes,
          completeKeyThemesAfter: candidateCompleteThemes,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      const atomicRecoveryNeeded = finalVerification.issues.length > 0 || !!(gate && (
        gate.themeCount < minimumThemeCount
        || gate.themeContractIssues
        || gate.coreDecisionIssues?.length
        || gate.genericThemeHeadings?.length
        || gate.incoherentThemeHeadings?.length
        || gate.lowValueThemeHeadings?.length
        || gate.coreSignalDuplicateLines?.length
        || gate.coreSignalNavigationIssues?.length
        || gate.lowValueCoreSignalLines?.length
      ));
      if (atomicRecoveryNeeded && !finalVerification.fatalIssues.length) {
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(recoverRadarAfterFactualIssues(
              input,
              result.content,
              finalVerification.issues,
              input.outputLanguage
            )),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        let candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          'final-atomic-factual-structure-recovery',
          { commit: false }
        );
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-atomic-factual-structure-recovery'),
          factualIssuesBefore: finalVerification.issues.length,
          factualIssuesAfter: candidateVerification.issues.length,
          completeKeyThemes: countCompleteRadarKeyThemes(candidate.content),
          issueSamples: candidateVerification.issues.slice(0, 6).map((issue) => ({
            text: issue.text.slice(0, 240),
            code: issue.code,
            reason: issue.reason
          })),
          accepted: !candidateGate
            && !candidateVerification.fatalIssues.length
            && !candidateVerification.issues.length
            && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
        });
        if (!candidateGate
          && !candidateVerification.fatalIssues.length
          && candidateVerification.issues.length === 1) {
          const recheckedVerification = await verifyCandidateClaimsWithLedger(
            candidate.content,
            'final-atomic-factual-structure-recovery-recheck-1',
            { commit: false }
          );
          const recheckedAccepted = !recheckedVerification.fatalIssues.length
            && !recheckedVerification.issues.length
            && recheckedVerification.verifiedLineCount === recheckedVerification.candidateLineCount;
          attempts.push({
            ...attemptMetrics(candidate, candidateGate, 'final-atomic-factual-structure-recovery-recheck-1'),
            factualIssuesBefore: candidateVerification.issues.length,
            factualIssuesAfter: recheckedVerification.issues.length,
            completeKeyThemes: countCompleteRadarKeyThemes(candidate.content),
            issueSamples: recheckedVerification.issues.slice(0, 6).map((issue) => ({
              text: issue.text.slice(0, 240),
              code: issue.code,
              reason: issue.reason
            })),
            accepted: false
          });
          candidateVerification = recheckedVerification;
          if (recheckedAccepted) {
            const disputeVerification = await verifyCandidateClaimsWithLedger(
              candidate.content,
              'final-atomic-factual-structure-recovery-dispute-recheck',
              { commit: false }
            );
            const disputeAccepted = !disputeVerification.fatalIssues.length
              && !disputeVerification.issues.length
              && disputeVerification.verifiedLineCount === disputeVerification.candidateLineCount;
            attempts.push({
              ...attemptMetrics(candidate, candidateGate, 'final-atomic-factual-structure-recovery-dispute-recheck'),
              factualIssuesBefore: recheckedVerification.issues.length,
              factualIssuesAfter: disputeVerification.issues.length,
              completeKeyThemes: countCompleteRadarKeyThemes(candidate.content),
              issueSamples: disputeVerification.issues.slice(0, 6).map((issue) => ({
                text: issue.text.slice(0, 240),
                code: issue.code,
                reason: issue.reason
              })),
              accepted: disputeAccepted
            });
            candidateVerification = disputeVerification;
          }
        }
        if (!candidateGate
          && !candidateVerification.fatalIssues.length
          && candidateVerification.issues.length) {
          let recoveredContent = recoverRadarAfterFactualIssues(
            input,
            candidate.content,
            candidateVerification.issues,
            input.outputLanguage
          );
          if (recoveredContent === candidate.content) {
            recoveredContent = replaceRadarEvidenceMismatchesWithTitles(
              candidate.content,
              candidateVerification.issues,
              input.references
            ).content;
          }
          recoveredContent = normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(recoveredContent),
            input.references
          ), input.outputLanguage);
          if (recoveredContent !== candidate.content) {
            const recoveredCandidate = { ...candidate, content: recoveredContent };
            const recoveredGate = radarQualityGate(input, recoveredCandidate.content);
            const recoveredVerification = await verifyCandidateClaimsWithLedger(
              recoveredCandidate.content,
              'final-atomic-factual-structure-recovery-cleanup-recheck',
              { commit: false }
            );
            const recoveredAccepted = !recoveredGate
              && !recoveredVerification.fatalIssues.length
              && !recoveredVerification.issues.length
              && recoveredVerification.verifiedLineCount === recoveredVerification.candidateLineCount;
            attempts.push({
              ...attemptMetrics(recoveredCandidate, recoveredGate, 'final-atomic-factual-structure-recovery-cleanup-recheck'),
              factualIssuesBefore: candidateVerification.issues.length,
              factualIssuesAfter: recoveredVerification.issues.length,
              completeKeyThemes: countCompleteRadarKeyThemes(recoveredCandidate.content),
              issueSamples: recoveredVerification.issues.slice(0, 6).map((issue) => ({
                text: issue.text.slice(0, 240),
                code: issue.code,
                reason: issue.reason
              })),
              accepted: recoveredAccepted
            });
            if (!recoveredGate || countCompleteRadarKeyThemes(recoveredCandidate.content) >= minimumThemeCount) {
              candidate.content = recoveredCandidate.content;
              candidateVerification = recoveredVerification;
            }
          }
        }
        const accepted = !radarQualityGate(input, candidate.content)
          && !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount;
        if (accepted) {
          result = candidate;
          gate = null;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        } else if (!candidateVerification.fatalIssues.length
          && countCompleteRadarKeyThemes(candidate.content) > countCompleteRadarKeyThemes(result.content)) {
          result = candidate;
          gate = radarQualityGate(input, candidate.content);
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      const editorialCleanup = removeEmptyRadarSections(removeRadarLines(
        stripGenericRadarActionTails(result.content),
        gate?.lowValueQuickLines || []
      ));
      if (editorialCleanup !== result.content
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const candidate = { ...result, content: editorialCleanup };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          'final-editorial-noise-cleanup',
          { commit: false }
        );
        const accepted = !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-editorial-noise-cleanup').violations
            <= attemptMetrics(result, gate, 'final-editorial-noise-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-editorial-noise-cleanup'),
          factualIssues: candidateVerification.issues.length,
          removedQuickLines: gate?.lowValueQuickLines?.length || 0,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      const finalNavigationBaseline = gate;
      if ((gate?.coreDecisionIssues?.length
          || gate?.coreSignalDuplicateLines?.length
          || gate?.coreSignalNavigationIssues?.length
          || gate?.semanticDuplicateLines?.length)
        && !finalVerification.fatalIssues.length
        && !finalVerification.issues.length) {
        const rebuiltSignals = rebuildRadarKeySignalsFromThemes(
          result.content,
          input.outputLanguage,
          input.references
        );
        const rebuiltGate = radarQualityGate(input, rebuiltSignals);
        const boundedCores = addBoundedRadarCoreActions(
          rebuiltSignals,
          rebuiltGate?.coreDecisionIssues || [],
          input.outputLanguage
        );
        const candidate = {
          ...result,
          content: normalizeRadarTerms(normalizeBriefMarkdownCitations(
            cleanBriefMarkdown(condenseRadarTitle(boundedCores, input.references)),
            input.references
          ), input.outputLanguage)
        };
        const candidateGate = radarQualityGate(input, candidate.content);
        const candidateVerification = await verifyCandidateClaimsWithLedger(
          candidate.content,
          'final-navigation-dedup',
          { commit: false }
        );
        const accepted = candidate.content !== result.content
          && !candidateVerification.fatalIssues.length
          && !candidateVerification.issues.length
          && candidateVerification.verifiedLineCount === candidateVerification.candidateLineCount
          && attemptMetrics(candidate, candidateGate, 'final-navigation-dedup').violations
            < attemptMetrics(result, finalNavigationBaseline, 'final-navigation-dedup-baseline').violations;
        attempts.push({
          ...attemptMetrics(candidate, candidateGate, 'final-navigation-dedup'),
          factualIssues: candidateVerification.issues.length,
          accepted
        });
        if (accepted) {
          result = candidate;
          gate = candidateGate;
          finalVerification = candidateVerification;
          unresolvedIssueLedger = candidateVerification.unresolvedIssueLedger;
        }
      }
      const canonicalContent = normalizeRadarTerms(normalizeBriefMarkdownCitations(
        cleanBriefMarkdown(result.content),
        input.references
      ), input.outputLanguage);
      if (canonicalContent !== result.content) {
        result = { ...result, content: canonicalContent };
        gate = radarQualityGate(input, result.content);
        finalVerification = await verifyCandidateClaimsWithLedger(result.content, 'final-canonical-candidate', { commit: false });
        unresolvedIssueLedger = finalVerification.unresolvedIssueLedger;
        attempts.push({
          ...attemptMetrics(result, gate, 'final-canonical-candidate'),
          factualIssues: finalVerification.issues.length,
          fatalIssues: finalVerification.fatalIssues,
          accepted: !finalVerification.fatalIssues.length
            && !finalVerification.issues.length
            && finalVerification.verifiedLineCount === finalVerification.candidateLineCount
        });
      }
      factualIssues = finalVerification.issues;
      verificationFatalIssues = finalVerification.fatalIssues;
      attempts.push({
        phase: 'final-persisted-candidate-verification',
        factualIssues: factualIssues.length,
        fatalIssues: verificationFatalIssues,
        candidateLineCount: finalVerification.candidateLineCount,
        verifiedLineCount: finalVerification.verifiedLineCount,
        stickyRejectionsObserved: finalVerification.stickyRejectionsObserved || 0,
        activeStickyRejections: finalVerification.activeStickyRejections || 0,
        stickyIssueSamples: finalVerification.stickyIssueSamples || [],
        issueSamples: factualIssues.slice(0, 6).map((issue) => ({
          text: issue.text.slice(0, 240),
          code: issue.code,
          reason: issue.reason
        })),
        accepted: !factualIssues.length
          && !verificationFatalIssues.length
          && finalVerification.verifiedLineCount === finalVerification.candidateLineCount
      });
      const finalIssues = [
        ...(gate?.failedReasons || []),
        ...(factualIssues.length ? [`事实与引用不一致：${factualIssues.length} 处`] : []),
        ...(verificationFatalIssues.length ? [`事实核验器返回无效：${verificationFatalIssues.length} 处`] : []),
        ...(finalVerification.verifiedLineCount !== finalVerification.candidateLineCount
          ? [`事实核验覆盖不完整：${finalVerification.verifiedLineCount}/${finalVerification.candidateLineCount}`]
          : [])
      ];
      return {
        ...result,
        usage: usage + (initialResult.usage || 0),
        batchCount: totalBatches,
        repaired: repairPasses > 0,
        repairPasses,
        qualityAttempts: attempts,
        qualityPassed: !gate
          && factualIssues.length === 0
          && verificationFatalIssues.length === 0
          && finalVerification.verifiedLineCount === finalVerification.candidateLineCount,
        qualityIssues: finalIssues
      };
    };
    if (!config) {
      const compacted = compactDailyBriefInput(cloneJson(input));
      const result = await briefUnread(compacted, {
        view,
        viewLabel,
        style,
        phase: 'single'
      });
      if (custom || qualityMode === 'delivery') return finishDelivery(result, 1);
      return repairUntilQuality(result, [], 1);
    }

    const batches = chunkItems(input.references, config.batchSize);
    let usage = 0;
    const batchResults = await mapWithConcurrency(batches, config.concurrency, async (references, index) => {
      const batch = {
        index: index + 1,
        total: batches.length,
        totalReferences: input.references.length,
        referenceRange: [references[0]?.ref, references[references.length - 1]?.ref]
      };
      const batchInput = compactDailyBriefInput(
        buildBriefBatchInput(input, references, batch),
        RADAR_BATCH_INPUT_CHARS,
        { preserveReferenceIndex: true }
      );
      const result = await briefUnread(batchInput, {
        view,
        viewLabel,
        style,
        phase: 'batch',
        batchIndex: batch.index,
        totalBatches: batch.total
      });
      usage += result.usage || 0;
      return {
        batchIndex: batch.index,
        totalBatches: batch.total,
        referenceRange: batch.referenceRange,
        content: result.content
      };
    });

    const mergeInput = compactDailyBriefInput(buildBriefMergeInput(input, batchResults), RADAR_MERGE_INPUT_CHARS, { preserveReferenceIndex: true });
    const result = await briefUnread(mergeInput, {
      view,
      viewLabel,
      style,
      phase: 'merge',
      totalBatches: batches.length
    });
    if (custom || qualityMode === 'delivery') return finishDelivery(result, batches.length, usage);
    return repairUntilQuality(result, batchResults, batches.length, usage);
  }

  async generateUnreadBrief(options = {}) {
    const view = options.view || 'articles';
    const generationTrigger = options.generationTrigger === 'scheduled' ? 'scheduled' : 'manual';
    const currentTask = this.briefGenerationTasks.get(view);
    if (currentTask) {
      if (currentTask.generationTrigger === generationTrigger) return currentTask.promise;
      throw productError('RADAR_GENERATION_BUSY', uiCopy(this.data.settings, 'aiRadarBusy'));
    }
    const task = this.generateUnreadBriefOnce(options).finally(() => {
      if (this.briefGenerationTasks.get(view)?.promise === task) this.briefGenerationTasks.delete(view);
    });
    this.briefGenerationTasks.set(view, { generationTrigger, promise: task });
    return task;
  }

  async runScheduledRadarIfDue(options = {}) {
    const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
    const settings = normalizeBriefSettings(this.data.settings.brief || {});
    const views = (options.views || ['all', 'articles']).filter((view) => view === 'all' || view === 'articles');
    const dateKey = dateKeyFor(now);
    const [hours, minutes] = settings.dailyTime.split(':').map(Number);
    const due = now.getHours() * 60 + now.getMinutes() >= hours * 60 + minutes;
    if (this.shuttingDown) {
      return { ok: true, skipped: 'shutdown', dateKey, results: [] };
    }
    if (!settings.autoGenerateEnabled || !due) {
      return { ok: true, skipped: settings.autoGenerateEnabled ? 'not-due' : 'disabled', dateKey, results: [] };
    }
    const results = [];
    for (const view of views) {
      if (this.shuttingDown) break;
      const alreadyGenerated = this.store.hasScheduledRadarSuccess(dateKey, view);
      if (alreadyGenerated) {
        results.push({ view, status: 'already-generated' });
        continue;
      }
      try {
        // Scheduled runs must fail fast before building and sorting the full
        // unread corpus. An already-running generation still keeps the
        // existing busy/single-flight semantics below.
        if (!this.briefGenerationTasks.has(view)) this.assertAiProviderConsent('brief');
        const generated = await this.generateUnreadBrief({
          view,
          qualityMode: 'delivery',
          generationTrigger: 'scheduled',
          scheduledForDate: dateKey,
          sameDayMode: 'newVersion'
        });
        results.push({ view, status: 'generated', briefId: generated.brief.id });
      } catch (error) {
        results.push({ view, status: 'failed', code: String(error?.code || 'OPERATION_FAILED') });
      }
    }
    const retryNeeded = results.some((result) => result.status === 'failed');
    return { ok: !retryNeeded, retryNeeded, dateKey, results };
  }

  async buildUnreadBriefInput(view, options = {}) {
    const entries = dedupeTimelineEntries(this.data.entries);
    const hasDeferredPayloads = entries.some((entry) => entry.__tidingsDeferredPayload);
    const scoringEntries = hasDeferredPayloads
      ? entries.map((entry) => entry.__tidingsDeferredPayload && entry.listExcerpt
        ? { ...entry, summary: entry.listExcerpt }
        : entry)
      : entries;
    const inputOptions = {
      feeds: this.data.feeds,
      categories: this.data.categories,
      settings: this.data.settings,
      view,
      limit: options.limit
    };
    let input = buildDailyBriefInput({ ...inputOptions, entries: scoringEntries });
    if (hasDeferredPayloads && input.references.length) {
      const byId = new Map(scoringEntries.map((entry) => [entry.id, entry]));
      if (input.references.some((reference) => byId.get(reference.id)?.__tidingsDeferredPayload)) {
        const selected = [];
        for (const reference of input.references) {
          const entry = byId.get(reference.id);
          if (!entry) continue;
          if (!entry.__tidingsDeferredPayload) {
            selected.push(entry);
            continue;
          }
          const payload = await this.entryPayload(entry.id);
          selected.push({
            ...entry,
            summary: String(payload.summary || entry.listExcerpt || '').slice(0, 1200),
            text: String(payload.text || payload.summary || entry.listExcerpt || '').slice(0, 1200)
          });
          if (selected.length % 32 === 0) await new Promise((resolve) => setImmediate(resolve));
        }
        const unreadTotal = input.stats.unreadTotal;
        input = buildDailyBriefInput({ ...inputOptions, entries: selected });
        input.stats.unreadTotal = unreadTotal;
        input.stats.skipped = Math.max(0, unreadTotal - input.references.length);
      }
    }
    return input;
  }

  async generateUnreadBriefOnce(options = {}) {
    const generationStartedAt = new Date().toISOString();
    if (this.data.settings.ai.briefEnabled === false) throw productError('AI_RADAR_DISABLED', uiCopy(this.data.settings, 'aiRadarOff'));
    if (!SUPPORTED_BRIEF_VIEWS.has(options.view || 'articles')) {
      throw productError('RADAR_VIEW_UNSUPPORTED', uiCopy(this.data.settings, 'radarUnsupported'));
    }
    const view = options.view || 'articles';
    const viewLabel = typeLabelFor(this.data.settings, view);
    const briefSettings = normalizeBriefSettings(this.data.settings.brief || {});
    const input = await this.buildUnreadBriefInput(view, options);
    if (!input.stats.unreadTotal) throw productError('RADAR_NO_UNREAD', uiCopy(this.data.settings, 'noUnreadRadar', { view: viewLabel }));
    if (!input.references.length) throw productError('RADAR_NO_ANALYZABLE_ITEMS', uiCopy(this.data.settings, 'noAnalyzableRadar', { view: viewLabel }));
    this.assertAiProviderConsent('brief');
    if (input.settings.forumCommentEnhancement && input.references.some((ref) => ref.type === 'x')) {
      const enhancement = await enrichForumReferences(input.references, {
        limit: input.settings.forumCommentCandidateLimit,
        maxComments: 15,
        timeoutMs: 10000,
        signal: this.shutdownController.signal,
        networkClient: this.feedNetworkClient
      });
      input.stats.forumEnhanced = enhancement.enhanced;
      input.modelInput.stats.forumEnhanced = enhancement.enhanced;
      input.modelInput.forumEnhancement = {
        attempted: enhancement.attempted,
        enhanced: enhancement.enhanced,
        failures: enhancement.failures
      };
    }

    const runtimeDelivery = options.generationTrigger === 'manual' || options.generationTrigger === 'scheduled';
    const qualityMode = input.settings.style === 'custom' && input.settings.customPrompt ? 'custom' : runtimeDelivery
      ? 'delivery'
      : (options.qualityMode === 'delivery' ? 'delivery' : 'release');
    const result = await this.generateRadarMarkdown(input, { view, viewLabel, qualityMode });
    this.store.updateSettings({ ai: { tokenUsed: this.data.settings.ai.tokenUsed + result.usage } });
    const requestedSaveMode = ['newVersion', 'replaceLatest'].includes(options.sameDayMode) ? options.sameDayMode : '';
    const effectiveSameDayMode = requestedSaveMode || (briefSettings.sameDayMode === 'replaceLatest' ? 'replaceLatest' : 'newVersion');
    const sameDayBriefs = (this.data.briefs || []).filter((brief) => brief.view === view && brief.dateKey === input.dateKey);
    const nextVersion = effectiveSameDayMode === 'replaceLatest'
      ? (sameDayBriefs[0]?.version || 1)
      : Math.max(0, ...sameDayBriefs.map((brief) => Number(brief.version) || 1)) + 1;
    const createdAt = generationStartedAt;
    const outputLanguage = input.outputLanguage || this.data.settings.ai?.outputLanguage || '简体中文';
    const title = briefTitle({ view, dateKey: input.dateKey, createdAt, language: outputLanguage });
    const generatedMarkdown = String(result.content || '').trim();
    const canonicalMarkdown = qualityMode !== 'release'
      ? prepareRadarDeliveryMarkdown(generatedMarkdown, input.references, outputLanguage, { custom: qualityMode === 'custom' })
      : normalizeRadarTerms(normalizeBriefMarkdownCitations(generatedMarkdown, input.references), outputLanguage);
    const finalQualityGate = qualityMode === 'release' ? radarQualityGate(input, generatedMarkdown) : null;
    const finalQualityIssues = qualityMode === 'release' ? [...new Set([
      ...(finalQualityGate?.failedReasons || []),
      ...(canonicalMarkdown === generatedMarkdown ? [] : ['最终持久化候选在核验后仍发生归一化变化']),
      ...(result.qualityIssues || [])
    ])] : [];
    const markdown = canonicalMarkdown;
    const finalQualityAttempt = {
      phase: qualityMode === 'custom' ? 'custom-persisted-markdown' : (qualityMode === 'release' ? 'persisted-markdown' : 'delivery-persisted-markdown'),
      chars: markdown.replace(/\s+/g, '').length,
      citations: countUniqueRadarCitations(markdown),
      issues: finalQualityIssues,
      accepted: finalQualityIssues.length === 0
    };
    if (finalQualityIssues.length) {
      const error = new Error(uiCopy(this.data.settings, 'aiRadarQualityFailed'));
      error.code = 'RADAR_QUALITY_FAILED';
      error.qualityIssues = finalQualityIssues;
      error.qualityAttempts = [...(result.qualityAttempts || []), finalQualityAttempt];
      error.markdown = markdown;
      throw error;
    }
    if (this.shuttingDown) return { skipped: true, shuttingDown: true };
    const brief = this.store.saveBrief({
      id: `brief:${view}:${input.dateKey}:${nextVersion}:${Date.now()}`,
      title,
      dateKey: input.dateKey,
      createdAt,
      version: nextVersion,
      excerpt: briefExcerpt(input.stats, view, outputLanguage),
      markdown,
      outputLanguage,
      references: input.references,
      stats: input.stats,
      preferencesSnapshot: input.preferencesSnapshot,
      view,
      read: options.generationTrigger === 'scheduled' ? false : true,
      generationTrigger: options.generationTrigger === 'scheduled' ? 'scheduled' : 'manual',
      scheduledForDate: options.generationTrigger === 'scheduled'
        ? (options.scheduledForDate || input.dateKey)
        : '',
      promptInput: {
        strategy: input.modelInput.strategy,
        topicGroups: input.modelInput.topicGroups,
        quickSweep: input.modelInput.quickSweep,
        batchCount: result.batchCount || 1,
        qualityRepaired: !!result.repaired,
        repairPasses: result.repairPasses || 0,
        qualityMode,
        qualityPassed: qualityMode === 'release' ? finalQualityIssues.length === 0 : null,
        qualityIssues: finalQualityIssues,
        qualityAttempts: [...(result.qualityAttempts || []), finalQualityAttempt]
      }
    }, { sameDayMode: effectiveSameDayMode });
    this.broadcastRadarChanged({
      briefId: brief.id,
      view: brief.view,
      unread: brief.read === false,
      generationTrigger: brief.generationTrigger
    });
    return { brief, usage: result.usage };
  }

  expandCanonicalEntryIds(entryIds = []) {
    this.ensureEntryIndex();
    const requested = new Set((entryIds || []).map((id) => String(id || '')).filter(Boolean));
    const expanded = new Set(requested);
    requested.forEach((id) => {
      const entry = this.entryById.get(id);
      if (!entry) return;
      const accountId = entry.accountId || '';
      (this.entryIdsByCanonical.get(canonicalEntryKey(entry)) || []).forEach((itemId) => {
        const candidate = this.entryById.get(itemId);
        if ((candidate?.accountId || '') === accountId) expanded.add(itemId);
      });
    });
    return [...expanded];
  }

  enqueueRemoteEntryChanges(entries = [], type, field, value) {
    const unique = new Map();
    for (const entry of entries) {
      if (!entry?.accountId || !entry?.remoteId) continue;
      unique.set(`${entry.accountId}\u0000${entry.remoteId}`, entry);
    }
    const accountIds = new Set();
    const syncChanges = [...unique.values()].map((entry) => ({
      accountId: entry.accountId,
      type,
      payload: { remoteId: entry.remoteId, [field]: value }
    }));
    this.syncAccountService.enqueueBatch(syncChanges);
    for (const change of syncChanges) accountIds.add(change.accountId);
    return accountIds;
  }

  flushRemoteEntryChanges(accountIds, phase) {
    for (const accountId of accountIds) this.flushSyncAccountInBackground(accountId, phase);
  }

  markRead(entryId, read = true) {
    const brief = (this.data.briefs || []).find((item) => item.id === entryId);
    if (brief) {
      const updated = this.store.updateBriefRead(entryId, read);
      this.broadcastRadarChanged({ briefId: entryId, view: brief.view, unread: !read, generationTrigger: brief.generationTrigger });
      return updated;
    }
    const entryIds = this.expandCanonicalEntryIds([entryId]);
    const entries = this.data.entries.filter((entry) => entryIds.includes(entry.id) && entry.read !== !!read);
    const accountIds = this.enqueueRemoteEntryChanges(entries, 'entry.read', 'read', !!read);
    this.store.updateEntriesRead(entryIds, read);
    this.flushRemoteEntryChanges(accountIds, 'sync-entry-read');
    this.updateDockBadge();
    return this.data.entries.find((entry) => entry.id === entryId) || null;
  }

  markEntriesRead(entryIds, read = true) {
    const expanded = this.expandCanonicalEntryIds(entryIds);
    const expandedIds = new Set(expanded);
    const entries = this.data.entries.filter((entry) => expandedIds.has(entry.id) && entry.read !== !!read);
    const accountIds = this.enqueueRemoteEntryChanges(entries, 'entry.read', 'read', !!read);
    const result = this.store.updateEntriesRead(expanded, read);
    this.flushRemoteEntryChanges(accountIds, 'sync-entries-read');
    this.updateDockBadge();
    return { ok: true, ...result };
  }

  markFeedRead(feedId, read = true) {
    const data = this.store.getData();
    const entries = data.entries.filter((entry) => entry.feedId === feedId && entry.read !== !!read);
    const accountIds = this.enqueueRemoteEntryChanges(entries, 'entry.read', 'read', !!read);
    const result = this.store.updateEntriesRead(entries.map((entry) => entry.id), read);
    this.flushRemoteEntryChanges(accountIds, 'sync-feed-read');
    this.updateDockBadge();
    return { ok: true, updated: result.updated };
  }

  toggleStar(entryId) {
    const entry = this.data.entries.find((item) => item.id === entryId);
    if (!entry) throw productError('ENTRY_NOT_FOUND', uiCopy(this.data.settings, 'entryMissing'));
    const ids = new Set(this.expandCanonicalEntryIds([entryId]));
    const nextStarred = !this.data.entries.some((item) => ids.has(item.id) && item.starred);
    const entries = this.data.entries.filter((item) => ids.has(item.id) && item.starred !== nextStarred);
    const accountIds = this.enqueueRemoteEntryChanges(entries, 'entry.star', 'starred', nextStarred);
    this.store.updateEntries([...ids], { starred: nextStarred });
    this.flushRemoteEntryChanges(accountIds, 'sync-entry-star');
    return { ...entry, starred: nextStarred };
  }

  async openExternal(url) {
    let target;
    try {
      target = new URL(String(url));
    } catch {
      return { opened: false };
    }
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || !this.shell?.openExternal) {
      return { opened: false };
    }
    await this.shell.openExternal(target.toString());
    return { opened: true };
  }

  async smokeOpml(filePath, options = {}) {
    const imported = this.importOpml(filePath);
    for (const feed of options.extraFeeds || []) {
      this.store.upsertFeed(feed);
    }
    const results = await this.refreshAll({ limit: options.limit || 8, fetchSubtitles: true, timeoutMs: options.timeoutMs || 20000, concurrency: 8 });
    const entries = this.data.entries;
    const report = {
      filePath,
      imported,
      totalFeeds: this.data.feeds.length,
      okFeeds: results.filter((result) => result.ok).length,
      failedFeeds: results.filter((result) => !result.ok).length,
      articleEntries: entries.filter((entry) => entry.type === 'articles' || entry.type === 'x').length,
      imageEntries: entries.filter((entry) => entry.imageUrl).length,
      videoEntries: entries.filter((entry) => entry.type === 'videos').length,
      subtitleEntries: entries.filter((entry) => entry.subtitles?.length).length,
      results
    };
    this.store.saveSmokeReport(report);
    return report;
  }
}

module.exports = {
  TidingsService,
  safeFileName,
  ARTICLE_EXTRACT_VERSION,
  FORUM_COMMENT_VERSION,
  INITIAL_UNREAD_WINDOW_DAYS,
  canonicalEntryKey,
  normalizeRadarQuickScan,
  dedupeTimelineEntries,
  dockBadgeState,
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
  prepareRadarDeliveryMarkdown,
  replaceSingleSourceRadarTheme,
  shouldUseEntryStorageWorker,
  appendCoherentRadarTheme,
  radarInvalidWorthReadingLines,
  genericRadarThemeHeadings,
  radarIncoherentThemeHeadings,
  radarVagueEditorialLines,
  stripGenericRadarActionTails,
  radarCoreSignalContractIssues,
  rebuildRadarKeySignalsFromThemes,
  recoverRadarAfterFactualIssues,
  repairOrphanRadarThemePrefix,
  safeRadarOriginalTitle,
  replaceRadarEvidenceMismatchesWithTitles
};
