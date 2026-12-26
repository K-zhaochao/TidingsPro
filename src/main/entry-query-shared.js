const { decodeHTMLStrict } = require('entities');

const SUBSTANTIAL_FEED_TEXT_LENGTH = 500;
const ESCAPED_BLOCK_TAG_RE = /&lt;\/?(?:p|div|section|article|blockquote|h[1-6]|ul|ol|li|table|thead|tbody|tfoot|tr|td|th|pre|figure|figcaption)\b[^&]*?&gt;|&lt;(?:br|hr|img)\b[^&]*?\/?&gt;/gi;
const REAL_BLOCK_TAG_RE = /<\/?(?:p|div|section|article|blockquote|h[1-6]|ul|ol|li|table|thead|tbody|tfoot|tr|td|th|pre|figure|figcaption|br|hr|img)\b/i;

function timeValue(value) {
  if (!value) return 0;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

function normalizeReadableText(value = '') {
  return String(value || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeInlineHtmlText(value = '') {
  return String(value || '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function hasEscapedFeedHtmlStructure(value = '') {
  const source = String(value || '');
  if (!source || REAL_BLOCK_TAG_RE.test(source)) return false;
  const markers = source.match(ESCAPED_BLOCK_TAG_RE) || [];
  if (markers.length < 2) return false;
  const decodedMarkers = markers.map((marker) => decodeInlineHtmlText(marker));
  const pairedTag = decodedMarkers.find((marker) => {
    const match = marker.match(/^<([a-z][a-z0-9]*)\b/i);
    return match && decodedMarkers.some((candidate) => new RegExp(`^<\\/${match[1]}\\s*>$`, 'i').test(candidate));
  });
  return !!pairedTag || decodedMarkers.filter((marker) => /^<(?:br|hr|img)\b/i.test(marker)).length >= 2;
}

function plainTextExcerptFromHtml(html = '') {
  if (!html) return '';
  const withoutTags = String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<!--[\s\S]*$/g, ' ')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:p|div|section|article|blockquote|li|ul|ol|pre|h[1-6]|br|hr|tr|table)\b[^>]*>/gi, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/<\/?[a-zA-Z][^<>]*$/g, '');
  return normalizeReadableText(decodeHTMLStrict(withoutTags)).replace(/\s+/g, ' ').trim();
}

function textExcerpt(text, len = 140) {
  const source = String(text || '');
  if (!Number.isSafeInteger(len)) len = 140;
  if (!source || len <= 0) return '';
  // Normalize only the prefix needed by the list. Expand it if leading
  // whitespace or a long run of spaces would otherwise hide the next word.
  let end = Math.min(source.length, len + 32);
  let clean;
  for (;;) {
    const part = source.slice(0, end);
    clean = (/[^\S ]|  /.test(part) ? part.replace(/\s+/g, ' ') : part).trim();
    if (clean.length > len || end === source.length) break;
    end = Math.min(source.length, end * 2);
  }
  if (clean.length > len) {
    let cut = len - 1;
    if (cut && clean.codePointAt(cut - 1) > 0xffff) cut--;
    clean = clean.slice(0, cut) + '…';
  }
  // V8 can retain an entire article behind a small sliced string. Detach
  // long inputs before saving the preview in the long-lived reading list.
  return source.length > 1024 && source.length > clean.length * 2
    ? Buffer.from(clean, 'utf16le').toString('utf16le') : clean;
}

function comparableEntryText(value = '') {
  const source = String(value || '');
  const text = /[<&]/.test(source)
    ? decodeInlineHtmlText(source
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim())
      .replace(/&nbsp;/gi, ' ')
      .replace(/&#(x?[\da-f]+);/gi, (_match, code) => {
        const value = Number.parseInt(code.replace(/^x/i, ''), /^x/i.test(code) ? 16 : 10);
        return Number.isFinite(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '';
      })
    : source;
  return text.normalize('NFKC').replace(/\s+/g, '').trim();
}

function isSearchLandingUrl(value = '') {
  let target;
  try {
    target = new URL(String(value || ''));
  } catch {
    return false;
  }
  const hostname = target.hostname.toLowerCase();
  let pathname = target.pathname.toLowerCase();
  try { pathname = decodeURIComponent(pathname); } catch {}
  if (/(^|\/)(?:search|searches|hotsearch|hot-search|trending-search)(?:\/|$)/.test(pathname)) return true;
  if (hostname === 's.weibo.com' && /^\/weibo(?:\/|$)/.test(pathname) && target.searchParams.has('q')) return true;
  return /(^|\.)baidu\.com$/.test(hostname) && pathname === '/s' && target.searchParams.has('wd');
}

function isIntentionallyBodylessEntry(entry = {}) {
  if (entry.bodyExpected === false) return true;
  if (entry.bodyExpected === true || ['pictures', 'videos'].includes(entry.type)) return false;
  const sourceTitle = String(entry.sourceTitle || '').normalize('NFKC');
  const discoverySource = /(?:热搜(?:榜)?|实时热搜|热门搜索|搜索趋势|hot\s+search(?:es)?|trending\s+search(?:es)?)/i.test(sourceTitle);
  const searchLanding = /(?:search|weibo|baidu)/i.test(String(entry.link || '')) && isSearchLandingUrl(entry.link);
  if (!discoverySource && !searchLanding) return false;
  const title = comparableEntryText(entry.title);
  if (!title) return false;
  const body = Array.isArray(entry.body) ? entry.body : [];
  if (entry.imageUrl || (Array.isArray(entry.media) && entry.media.length)
    || body.some((block) => block?.t === 'img' || block?.t === 'actions' || block?.src)) return false;
  const content = [entry.text, entry.summary, entry.contentHtml]
    .concat(body.map((block) => block?.zh || block?.html || ''))
    .map(comparableEntryText)
    .filter(Boolean);
  if (content.some((value) => value !== title)) return false;
  return true;
}

function readableContentLength(value = '') {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/\s+/g, '')
    .length;
}

function hasSubstantialFeedContent(entry = {}) {
  if (entry.fullTextStatus === 'full') return false;
  const body = Array.isArray(entry.body) ? entry.body : [];
  // Removing markup, entities and whitespace cannot increase readable length.
  // Most feed items are short, so avoid repeated HTML cleanup during refresh.
  if (String(entry.text || '').length < SUBSTANTIAL_FEED_TEXT_LENGTH
      && body.reduce((length, block) => length + String(block?.zh || block?.html || '').length, 0)
        < SUBSTANTIAL_FEED_TEXT_LENGTH) return false;
  const bodyText = body.map((block) => block?.zh || block?.html || '').join(' ');
  const bodyTextBlocks = body
    .filter((block) => block && block.t !== 'img' && block.t !== 'actions')
    .map((block) => block.zh || plainTextExcerptFromHtml(block.html || ''))
    .filter(Boolean);
  const value = String(entry.text || bodyTextBlocks.join('\n') || '').trim();
  const length = readableContentLength(value);
  const truncated = bodyTextBlocks.length <= 3
    && length >= 160
    && length <= 4000
    && /(?:…|\.{3})\s*$/.test(value);
  return Math.max(readableContentLength(entry.text), readableContentLength(bodyText)) >= SUBSTANTIAL_FEED_TEXT_LENGTH
    && !truncated
    && entry.feedContentWasEscaped !== true
    && !hasEscapedFeedHtmlStructure(entry.contentHtml || '');
}

function entryListProjectionHints(entry = {}) {
  const summary = String(entry.summary || '');
  const summaryText = /[<&]/.test(summary) ? plainTextExcerptFromHtml(summary) : summary;
  return {
    bodyExpected: !isIntentionallyBodylessEntry(entry),
    listExcerpt: textExcerpt(summaryText || entry.summary || entry.text),
    listHasSubstantialContent: hasSubstantialFeedContent(entry)
  };
}

function entryTimelineAt(entry = {}) {
  return entry.updatedAt || entry.publishedAt || '';
}

function entryTimelineMs(entry = {}) {
  return timeValue(entryTimelineAt(entry));
}

function compareEntriesByTimeline(left, right) {
  const delta = timeValue(entryTimelineAt(right)) - timeValue(entryTimelineAt(left));
  if (delta) return delta;
  const leftKey = canonicalEntryKey(left) || `id:${left.id || ''}`;
  const rightKey = canonicalEntryKey(right) || `id:${right.id || ''}`;
  return Buffer.compare(Buffer.from(rightKey), Buffer.from(leftKey));
}

function canonicalEntryUrl(value = '') {
  if (!value) return '';
  try {
    const url = new URL(value);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const base = `${url.hostname.toLowerCase()}${url.port ? `:${url.port}` : ''}${pathname}`;
    if (!url.search) return base;
    for (const key of [...url.searchParams.keys()]) {
      const normalizedKey = key.toLowerCase();
      const normalizedValue = String(url.searchParams.get(key) || '').toLowerCase();
      if (
        normalizedKey.startsWith('utm_')
        || ['spm', 'from', 'source', 'ref'].includes(normalizedKey)
        || (normalizedKey === 'f' && normalizedValue === 'rss')
      ) {
        url.searchParams.delete(key);
      }
    }
    const query = url.searchParams.toString();
    return query ? `${base}?${query}` : base;
  } catch {
    return '';
  }
}

function canonicalEntryTitle(entry = {}) {
  let title = String(entry.title || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const source = String(entry.sourceTitle || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  // Most Chinese titles do not end with a publisher credit. Check the
  // required separator before escaping and compiling a source-specific regex.
  const separator = title.length - source.length - 1;
  if (source && separator >= 0 && /[\s\-—–_|·]/.test(title[separator])) {
    const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    title = title.replace(new RegExp(`[\\s\\-—–_|·]+${escaped}$`, 'i'), '').trim();
  }
  return title.toLocaleLowerCase();
}

function canonicalEntryKey(entry = {}) {
  const url = canonicalEntryUrl(entry.link || '');
  if (!url) return '';
  return `${url}\u0000${canonicalEntryTitle(entry)}`;
}

function entryRichnessScore(entry = {}) {
  return (entry.fullTextStatus === 'full' ? 100000 : 0)
    + String(entry.text || '').length
    + String(entry.contentHtml || '').length
    + (entry.imageUrl ? 500 : 0);
}

function serializedByteSize(value) {
  if (value === undefined || value === null || value === '') return 0;
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function entryCacheBytes(entry = {}, lastContent = null) {
  // Feeds can repeat the same article or fallback HTML across many items.
  // Keep at most one immutable string per scan, never cache mutable fields.
  const html = entry.contentHtml || '';
  let total;
  if (lastContent && typeof html === 'string') {
    if (html !== lastContent.text) {
      lastContent.text = html;
      lastContent.bytes = serializedByteSize(html);
    } else if (lastContent.share && html.length >= 1024
        && Object.getOwnPropertyDescriptor(entry, 'contentHtml')?.writable) {
      // A byte scan can flatten many megabytes of duplicate strings. Share
      // the equal value on plain data properties only. Never call a setter.
      entry.contentHtml = lastContent.text;
    }
    total = lastContent.bytes;
  } else {
    total = serializedByteSize(html);
  }
  total += serializedByteSize(entry.fullTextStatus || '');
  total += serializedByteSize(entry.fullTextError || '');
  total += serializedByteSize(Number(entry.fullTextVersion) > 0 ? entry.fullTextVersion : '');
  total += serializedByteSize(entry.fullTextFetchedAt || '');
  total += serializedByteSize(entry.attachments && Object.keys(entry.attachments).length ? entry.attachments : '');
  total += serializedByteSize(entry.aiSummary || '');
  total += serializedByteSize(entry.translations && Object.keys(entry.translations).length ? entry.translations : '');
  total += serializedByteSize(Array.isArray(entry.subtitles) && entry.subtitles.length ? entry.subtitles : '');
  total += serializedByteSize(entry.subtitleStatus && entry.subtitleStatus !== 'missing' ? entry.subtitleStatus : '');
  return total;
}

function entryQueryMetadata(entry = {}) {
  const id = String(entry.id || '');
  return {
    accountId: String(entry.accountId || ''),
    timelineAt: entryTimelineAt(entry),
    timelineMs: entryTimelineMs(entry),
    canonicalKey: canonicalEntryKey(entry) || `id:${id}`,
    richness: entryRichnessScore(entry),
    isStarred: entry.starred ? 1 : 0,
    cacheBytes: entryCacheBytes(entry)
  };
}

function dedupeTimelineEntries(entries = [], score = entryRichnessScore) {
  const groups = new Map();
  for (const entry of entries) {
    const key = canonicalEntryKey(entry) || `id:${entry.id}`;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { key, best: entry, copies: null });
      continue;
    }
    group.copies ??= [group.best];
    group.copies.push(entry);
    if (score(entry) > score(group.best)) group.best = entry;
  }
  // Cache sort keys once per representative. Many feeds publish an entire
  // batch at the same time, so tie comparisons must not parse URLs again.
  const ordered = [...groups.values()];
  for (const group of ordered) group.ms = entryTimelineMs(group.best);
  ordered.sort((a, b) => b.ms - a.ms || Buffer.compare(
    b.bytes ??= Buffer.from(b.key), a.bytes ??= Buffer.from(a.key)
  ));
  return ordered.map(({ best, copies }) => {
    if (!copies) {
      return {
        ...best, read: !!best.read, starred: !!best.starred, duplicateIds: [best.id],
        feedIds: best.feedId ? [best.feedId] : [],
        copies: [{ id: best.id, feedId: best.feedId, accountId: best.accountId || '' }]
      };
    }
    copies.sort((a, b) => Number(!!a.accountId) - Number(!!b.accountId));
    return {
      ...best,
      read: copies.every((entry) => !!entry.read),
      starred: copies.some((entry) => !!entry.starred),
      duplicateIds: [...new Set(copies.map((entry) => entry.id))],
      feedIds: [...new Set(copies.map((entry) => entry.feedId).filter(Boolean))],
      copies: copies.map((entry) => ({
        id: entry.id, feedId: entry.feedId, accountId: entry.accountId || ''
      }))
    };
  });
}

function entryMatchesView(entry = {}, view = 'articles') {
  if (view === 'all') return true;
  if (view === 'articles') return !entry.type || entry.type === 'articles';
  return entry.type === view;
}

function entryQueryFingerprint(options = {}) {
  const feedIds = Array.isArray(options.feedIds)
    ? [...new Set(options.feedIds.filter(Boolean).map(String))].sort()
    : [];
  return JSON.stringify({
    view: options.view || 'articles',
    feedIds,
    accountId: Object.hasOwn(options, 'accountId')
      ? { present: true, value: String(options.accountId || '') }
      : { present: false },
    read: options.read === undefined ? null : !!options.read,
    starred: options.starred === undefined ? null : !!options.starred
  });
}

function decodeCursor(value) {
  if (!value) return null;
  try {
    const decoded = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    const hasEpoch = Object.hasOwn(decoded || {}, 'epoch');
    if (
      !decoded
      || typeof decoded !== 'object'
      || (hasEpoch && (!Number.isInteger(decoded.epoch) || decoded.epoch <= 0))
      || !Number.isInteger(decoded.revision)
      || decoded.revision < 0
      || !Number.isInteger(decoded.total)
      || decoded.total < 0
      || typeof decoded.queryFingerprint !== 'string'
      || typeof decoded.lastTimelineAt !== 'string'
      || typeof decoded.lastCanonicalKey !== 'string'
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

module.exports = {
  canonicalEntryKey,
  compareEntriesByTimeline,
  dedupeTimelineEntries,
  decodeCursor,
  encodeCursor,
  entryMatchesView,
  entryListProjectionHints,
  entryCacheBytes,
  entryQueryFingerprint,
  entryQueryMetadata,
  entryRichnessScore,
  entryTimelineAt,
  entryTimelineMs,
  textExcerpt,
  timeValue
};
