const Parser = require('rss-parser');
const { decodeHTMLStrict } = require('entities');
const { decodeTextBuffer } = require('./text-encoding');
const { textExcerpt } = require('./entry-query-shared');
const parseSrcset = require('parse-srcset');
const sanitizeHtml = require('sanitize-html');
const { articleRoot, parseFragment } = require('./html-fragment');
const { stableId } = require('./store');
const { splitTargets, platformUrl, isFeedPath, safeSubscriptionInput } = require('../shared/feed-input');
const { nativePublisherFeed } = require('./mainland-network');
const { parseFeedInWorker, acquireFeedParserAdmission } = require('./feed-parser-pool');
const { parseRetryAfterMs, sanitizeHeaderValue } = require('./feed-refresh-scheduler');
const {
  explicitFeedRootPolicy,
  derivedPublicPolicy,
  fetchWithPolicy,
  readBufferBounded,
  childPolicyFromFetch,
  discardResponseBody
} = require('./network-policy');

const parser = new Parser({
  timeout: 15000,
  customFields: {
    feed: [
      ['itunes:image', 'itunesImage'],
      ['podcast:medium', 'podcastMedium'],
      ['image', 'image'],
      ['icon', 'icon'],
      ['logo', 'logo']
    ],
    item: [
      ['content:encoded', 'contentEncoded'],
      ['itunes:duration', 'itunesDuration'],
      ['enclosure', 'enclosures', { keepArray: true }],
      ['link', 'atomLinks', { keepArray: true }],
      ['media:content', 'mediaContent', { keepArray: true }],
      ['media:thumbnail', 'mediaThumbnail', { keepArray: true }],
      ['media:group', 'mediaGroup'],
      ['yt:videoId', 'ytVideoId'],
      ['yt:channelId', 'ytChannelId']
    ]
  }
});

const FETCH_HEADERS = {
  'accept-encoding': 'gzip, deflate, br',
  'user-agent': 'Tidings/1.1',
  accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/json, text/xml, application/xml, text/html;q=0.4, */*;q=0.1'
};
const RSSHUB_BASE_URL = (process.env.TIDINGS_RSSHUB_BASE_URL || 'https://rsshub.rssforever.com').replace(/\/+$/, '');
const ICON_MAX_BYTES = 256 * 1024;
const ICON_HEADERS = {
  'user-agent': FETCH_HEADERS['user-agent'],
  accept: 'image/avif,image/webp,image/png,image/jpeg,image/svg+xml,image/x-icon,image/*;q=0.8,*/*;q=0.1'
};
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const FEED_MAX_BYTES = 32 * 1024 * 1024;
const FEED_ENTRY_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const FEED_TOTAL_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const FEED_DISCOVERY_MAX_CANDIDATES = 3;
const FEED_PARSER_ADMISSION_RETRY_MS = 10;
const HTML_MAX_BYTES = 12 * 1024 * 1024;
const FEED_DISCOVERY_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/feed+json',
  'application/json'
]);
const IMAGE_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Tidings/1.0',
  accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8,*/*;q=0.1'
};

function feedAbortError() {
  const error = new Error('Feed request aborted');
  error.name = 'AbortError';
  return error;
}

const SAFE_CSS_VALUE_RE = /^(?!.*(?:url|expression|javascript|@import|behavior|var\s*\())[-#(),.%\w\s]+$/i;
const SAFE_CSS_LENGTH_RE = /^(?:0|-?\d{1,3}(?:\.\d{1,2})?(?:px|em|rem|%))$/i;
const SAFE_CSS_BOX_RE = /^(?:0|-?\d{1,3}(?:\.\d{1,2})?(?:px|em|rem|%)?)(?:\s+(?:0|-?\d{1,3}(?:\.\d{1,2})?(?:px|em|rem|%)?)){0,3}$/i;
const SAFE_CSS_BORDER_RE = /^\d{1,2}(?:\.\d{1,2})?px\s+(?:solid|dashed|dotted)\s+(?:#[0-9a-f]{3,8}|rgba?\([^)]+\)|[a-z]+)$/i;

const SANITIZE_OPTIONS = {
  allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img', 'figure', 'figcaption', 'video', 'source', 'iframe', 'h1', 'h2', 'h3', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th']),
  allowedAttributes: {
    ...sanitizeHtml.defaults.allowedAttributes,
    '*': ['style'],
    a: ['href', 'name', 'target', 'rel'],
    img: ['src', 'alt', 'title', 'width', 'height', 'w', 'h', 'class'],
    video: ['src', 'controls', 'poster'],
    source: ['src', 'type'],
    iframe: ['src', 'allow', 'allowfullscreen', 'title']
  },
  allowedSchemes: ['http', 'https', 'mailto', 'data'],
  transformTags: {
    a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noreferrer noopener' })
  },
  allowedStyles: {
    '*': {
      color: [SAFE_CSS_VALUE_RE],
      'background-color': [SAFE_CSS_VALUE_RE],
      'font-weight': [/^(?:normal|bold|bolder|lighter|[1-9]00)$/i],
      'font-style': [/^(?:normal|italic|oblique)$/i],
      'font-size': [SAFE_CSS_LENGTH_RE, /^(?:small|medium|large|larger|smaller)$/i],
      'line-height': [SAFE_CSS_LENGTH_RE, /^\d(?:\.\d{1,2})?$/],
      'letter-spacing': [SAFE_CSS_LENGTH_RE],
      'text-align': [/^(?:left|right|center|justify)$/i],
      'text-decoration': [/^(?:none|underline|line-through)$/i],
      padding: [SAFE_CSS_BOX_RE],
      'padding-left': [SAFE_CSS_LENGTH_RE],
      'padding-right': [SAFE_CSS_LENGTH_RE],
      'padding-top': [SAFE_CSS_LENGTH_RE],
      'padding-bottom': [SAFE_CSS_LENGTH_RE],
      margin: [SAFE_CSS_BOX_RE],
      'margin-left': [SAFE_CSS_LENGTH_RE],
      'margin-right': [SAFE_CSS_LENGTH_RE],
      'margin-top': [SAFE_CSS_LENGTH_RE],
      'margin-bottom': [SAFE_CSS_LENGTH_RE],
      'border-left': [SAFE_CSS_BORDER_RE],
      'border-radius': [SAFE_CSS_BOX_RE]
    }
  }
};

function feedScalar(value) {
  const candidate = value && typeof value === 'object' ? value._ : value;
  if (typeof candidate === 'string') return candidate;
  return typeof candidate === 'number' || typeof candidate === 'bigint' ? String(candidate) : '';
}

function stripHtml(html = '') {
  return html.replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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

const ESCAPED_BLOCK_TAG_RE = /&lt;\/?(?:p|div|section|article|blockquote|h[1-6]|ul|ol|li|table|thead|tbody|tfoot|tr|td|th|pre|figure|figcaption)\b[^&]*?&gt;|&lt;(?:br|hr|img)\b[^&]*?\/?&gt;/gi;
const REAL_BLOCK_TAG_RE = /<\/?(?:p|div|section|article|blockquote|h[1-6]|ul|ol|li|table|thead|tbody|tfoot|tr|td|th|pre|figure|figcaption|br|hr|img)\b/i;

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

function normalizeFeedHtml(value = '') {
  const source = String(value || '');
  return hasEscapedFeedHtmlStructure(source) ? decodeInlineHtmlText(source) : source;
}

function isEscapedImagePlaceholder(value = '') {
  const decoded = normalizeReadableText(decodeInlineHtmlText(value)).replace(/\s+/g, ' ');
  return /^<\s*img\b[^>]*\bsrc=(?:"[^"]+"|'[^']+')[^>]*>$/i.test(decoded);
}

const TEXT_EXCLUDED = new Set(['script', 'style', 'img', 'iframe', 'video', 'source']);
const TEXT_BLOCKS = new Set(['p', 'div', 'section', 'article', 'blockquote', 'li', 'pre', 'h1', 'h2', 'h3']);

function readableTextFromNode(node) {
  if (!node) return '';
  if (!node.firstElementChild) return normalizeReadableText(node.textContent);
  // Read the original subtree once. Keep the markup intact for rich output,
  // and avoid a recursive walk for deeply nested feed content.
  const parts = [];
  let child = node.firstChild;
  while (child && child !== node) {
    const tag = child.localName;
    if (child.nodeType === 3) parts.push(child.data);
    else if (tag === 'br') parts.push('\n');
    else if (child.nodeType === 1 && !TEXT_EXCLUDED.has(tag)) {
      if (TEXT_BLOCKS.has(tag)) parts.push('\n');
      if (child.firstChild) {
        child = child.firstChild;
        continue;
      }
    }
    while (child !== node) {
      if (TEXT_BLOCKS.has(child.localName)) parts.push('\n');
      if (child.nextSibling) {
        child = child.nextSibling;
        break;
      }
      child = child.parentNode;
    }
  }
  return normalizeReadableText(parts.join(''));
}

function readableCodeFromNode(node) {
  if (!node) return '';
  const clone = node.cloneNode(true);
  clone.querySelectorAll?.('script, style, img, iframe, video, source').forEach((item) => item.remove());
  clone.querySelectorAll?.('br').forEach((br) => br.replaceWith(clone.ownerDocument.createTextNode('\n')));
  return String(clone.textContent || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/^\n+|\n+$/g, '')
    .replace(/[ \t]+$/gm, '');
}

function isNaturalLanguagePreText(value = '') {
  const text = normalizeReadableText(value);
  if (text.length < 80) return false;
  const lines = text.split('\n').filter((line) => line.trim());
  if (lines.length > 3) return false;
  const cjkCount = (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) || []).length;
  const sentenceMarks = (text.match(/[。！？.!?]/g) || []).length;
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  return cjkCount >= 20 || (sentenceMarks >= 2 && wordCount >= 18);
}

function isNaturalLanguagePreNode(node) {
  if (node?.tagName?.toLowerCase() !== 'pre') return false;
  if (node.querySelector?.('code')) return false;
  const semanticHint = `${node.getAttribute?.('class') || ''} ${node.getAttribute?.('id') || ''}`;
  if (/\b(?:code|highlight|syntax|language-|prettyprint|source)\b/i.test(semanticHint)) return false;
  const text = readableCodeFromNode(node);
  return (!!node.querySelector?.('a') && text.length >= 40) || isNaturalLanguagePreText(text);
}

function codeBlockTextFromNode(node) {
  if (!node?.tagName) return '';
  const tag = node.tagName.toLowerCase();
  if (tag === 'pre') return isNaturalLanguagePreNode(node) ? '' : readableCodeFromNode(node);
  if (tag === 'code') return readableCodeFromNode(node);
  if (!['p', 'div', 'section', 'li'].includes(tag)) return '';
  const children = Array.from(node.children || []).filter((child) => child.tagName.toLowerCase() !== 'br');
  if (children.length !== 1 || children[0].tagName.toLowerCase() !== 'code') return '';
  const code = readableCodeFromNode(children[0]);
  if (!code) return '';
  if (code.includes('\n') || code.length > 80) return code;
  return '';
}

function readableTextFromHtml(html = '') {
  if (!html) return '';
  if (typeof html === 'string' && !/[<&\0]/.test(html)) return normalizeReadableText(html);
  const clean = sanitizeContent(html);
  return /[<\0]/.test(clean)
    ? readableTextFromNode(articleRoot(clean))
    : normalizeReadableText(decodeHTMLStrict(clean));
}

function sanitizeContent(html = '') {
  return sanitizeHtml(html || '', SANITIZE_OPTIONS);
}

// List snippets only need a short, escaped text projection. Avoid building
// a DOM for each row while searching or scrolling through large pages.
function plainTextExcerptFromHtml(html = '') {
  if (!html) return '';
  const withoutTags = String(html)
    // Drop comments/CDATA/declarations first so their contents can't leak.
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    // Block-level boundaries become whitespace so words don't run together...
    .replace(/<\/?(?:p|div|section|article|blockquote|li|ul|ol|pre|h[1-6]|br|hr|tr|table)\b[^>]*>/gi, ' ')
    // ...and remaining real tags (an element name or closing slash right after
    // "<") are removed with no added space, matching JSDOM textContent. A bare
    // "<" used as a comparison operator ("a < b", "margin < 10%") is NOT a tag
    // and is preserved, so plain-text summaries keep their content.
    .replace(/<\/?[a-zA-Z][^>]*>/g, '');
  return normalizeReadableText(decodeHTMLStrict(withoutTags)).replace(/\s+/g, ' ').trim();
}

function asArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length || 1) }, () => worker()));
  return results;
}

function attrValue(node, key) {
  if (!node) return '';
  if (typeof node === 'string') return '';
  return node[key] || node[`$`]?.[key] || node[`@_${key}`] || '';
}

function normalizedMediaCandidate(node = {}, source = 'enclosure', baseUrl = '') {
  const rawUrl = attrValue(node, 'url') || attrValue(node, 'href');
  const url = safeAbsoluteUrl(rawUrl, baseUrl);
  if (!url) return null;
  return {
    url,
    type: String(attrValue(node, 'type') || ''),
    medium: String(attrValue(node, 'medium') || '').toLowerCase(),
    length: Math.max(0, Number(attrValue(node, 'fileSize') || attrValue(node, 'length') || attrValue(node, 'size')) || 0),
    duration: attrValue(node, 'duration') || '',
    source
  };
}

function itemEnclosureCandidates(item = {}, baseUrl = '') {
  const candidates = [
    ...asArray(item.enclosures),
    ...asArray(item.atomLinks).filter((link) => String(attrValue(link, 'rel') || '').toLowerCase() === 'enclosure'),
    item.enclosure
  ];
  const seen = new Set();
  return candidates.map((candidate) => normalizedMediaCandidate(candidate, 'enclosure', baseUrl)).filter((candidate) => {
    if (!candidate || seen.has(candidate.url)) return false;
    seen.add(candidate.url);
    return true;
  });
}

function itemMediaContentCandidates(item = {}, baseUrl = '') {
  const grouped = asArray(item.mediaGroup).flatMap((group) => (
    asArray(group?.['media:content'] || group?.mediaContent || group?.content)
  ));
  return [...asArray(item.mediaContent), ...grouped]
    .map((candidate) => normalizedMediaCandidate(candidate, 'media', baseUrl))
    .filter(Boolean);
}

function safeAbsoluteUrl(value = '', baseUrl = '') {
  const clean = decodeEmbeddedUrlText(value).trim();
  const base = decodeEmbeddedUrlText(baseUrl).trim();
  if (!clean || /^data:/i.test(clean)) return clean || '';
  try {
    const url = new URL(clean, base || undefined);
    if (!/^https?:$/i.test(url.protocol)) return '';
    const marker = '/fl_progressive:steep/';
    const markerIndex = url.pathname.toLowerCase().lastIndexOf(marker);
    if (markerIndex >= 0) {
      const encodedSource = url.pathname.slice(markerIndex + marker.length);
      if (/^https?%3a%2f%2f/i.test(encodedSource)) {
        try {
          const repaired = new URL(decodeURIComponent(encodedSource));
          if (/^https?:$/i.test(repaired.protocol)) return repaired.toString();
        } catch {
          // Keep the original URL when the legacy payload is malformed.
        }
      }
    }
    return url.toString();
  } catch {
    return '';
  }
}

function normalizeAssetUrl(value = '', baseUrl = '') {
  return safeAbsoluteUrl(value, baseUrl);
}

function pushUniqueUrl(out, value, baseUrl = '') {
  const url = safeAbsoluteUrl(value, baseUrl);
  if (url && !out.includes(url)) out.push(url);
}

function valueUrl(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return value.url || value.href || attrValue(value, 'url') || attrValue(value, 'href') || '';
}

function feedIconCandidates(feed = {}, baseUrl = '') {
  const out = [];
  for (const value of [
    feed.icon,
    feed.logo,
    feed.image?.url,
    feed.image,
    feed.itunesImage,
    feed.itunes?.image,
    feed.favicon,
    feed.iconUrl
  ]) {
    pushUniqueUrl(out, valueUrl(value), baseUrl);
  }
  return out;
}

function originFaviconCandidate(url = '') {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}/favicon.ico`;
  } catch {
    return '';
  }
}

function iconMimeFromBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return '';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 6 && /^(?:GIF87a|GIF89a)$/.test(buffer.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer.length >= 4 && buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1 && buffer[3] === 0) return 'image/x-icon';
  if (buffer.length >= 2 && buffer.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp';
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp' && /(?:avif|avis)/.test(buffer.subarray(8, 32).toString('ascii'))) return 'image/avif';
  const text = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (!/<(?:html|body|script)\b/i.test(text) && /^(?:<\?xml[^>]*>\s*)?<svg\b/i.test(text)) return 'image/svg+xml';
  return '';
}

function imageMimeHint(url = '', contentType = '') {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (/^image\//.test(type)) return type;
  if (/\.svg(?:\?|#|$)/i.test(url)) return 'image/svg+xml';
  if (/\.ico(?:\?|#|$)/i.test(url)) return 'image/x-icon';
  if (/\.webp(?:\?|#|$)/i.test(url)) return 'image/webp';
  if (/\.jpe?g(?:\?|#|$)/i.test(url)) return 'image/jpeg';
  if (/\.png(?:\?|#|$)/i.test(url)) return 'image/png';
  if (/\.gif(?:\?|#|$)/i.test(url)) return 'image/gif';
  if (/\.avif(?:\?|#|$)/i.test(url)) return 'image/avif';
  return '';
}

function isValidIconDataUrl(value = '') {
  const match = String(value || '').match(/^data:image\/[^;,]+;base64,([a-z0-9+/=]+)$/i);
  if (!match) return false;
  try {
    return !!iconMimeFromBuffer(Buffer.from(match[1], 'base64'));
  } catch {
    return false;
  }
}

function responseHeader(headers, name) {
  if (typeof headers?.get === 'function') return headers.get(name) || '';
  const normalizedName = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (String(key).toLowerCase() === normalizedName) return String(value ?? '');
  }
  return '';
}

async function fetchIconDataUrl(url, timeoutMs = 5000, networkPolicy = derivedPublicPolicy(), cancelSignal = null, userAgent = '', networkClient = null, fetchImpl = null) {
  if (!/^https?:\/\//i.test(url)) return '';
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (cancelSignal?.aborted) controller.abort();
  else cancelSignal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      ...ICON_HEADERS,
      ...(userAgent ? { 'user-agent': String(userAgent).replace(/[\r\n]+/g, ' ').trim().slice(0, 512) } : {})
    };
    const useNetworkClient = !fetchImpl && typeof networkClient?.fetchBounded === 'function';
    const response = useNetworkClient
      ? await networkClient.fetchBounded({
        url,
        method: 'GET',
        headers,
        signal: controller.signal,
        policy: networkPolicy,
        timeoutMs,
        maxDecodedBytes: ICON_MAX_BYTES,
        maxEncodedBytes: ICON_MAX_BYTES
      })
      : await fetchWithPolicy(url, {
        headers,
        signal: controller.signal,
        policy: networkPolicy,
        fetchImpl
      });
    if (!response.ok) {
      discardResponseBody(response);
      return '';
    }
    const buffer = useNetworkClient
      ? Buffer.from(response.body || new ArrayBuffer(0))
      : await readBufferBounded(response, ICON_MAX_BYTES);
    const mime = iconMimeFromBuffer(buffer);
    if (!mime) return '';
    return `data:${mime};base64,${buffer.toString('base64')}`;
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
    cancelSignal?.removeEventListener('abort', cancel);
  }
}

async function fetchFirstIcon(candidates = [], timeoutMs = 5000, concurrency = 3, networkPolicy = derivedPublicPolicy(), userAgent = '', signal = null, networkClient = null, fetchImpl = null) {
  const uniqueCandidates = candidates.filter((url, index, list) => url && list.indexOf(url) === index);
  const batchSize = Math.max(1, Math.min(4, Number(concurrency) || 3));
  for (let index = 0; index < uniqueCandidates.length; index += batchSize) {
    const batch = uniqueCandidates.slice(index, index + batchSize);
    const controller = new AbortController();
    const abortFromParent = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener?.('abort', abortFromParent, { once: true });
    const results = new Array(batch.length);
    const found = await new Promise((resolve) => {
      let settled = false;
      const finishIfReady = () => {
        if (settled) return;
        for (const result of results) {
          if (result === undefined) return;
          if (result?.iconUrl) {
            settled = true;
            controller.abort();
            resolve(result);
            return;
          }
        }
        settled = true;
        resolve(null);
      };
      batch.forEach((candidate, candidateIndex) => {
        fetchIconDataUrl(candidate, timeoutMs, networkPolicy, controller.signal, userAgent, networkClient, fetchImpl)
          .then((iconUrl) => {
            results[candidateIndex] = iconUrl ? { candidate, iconUrl } : null;
            finishIfReady();
          });
      });
    }).finally(() => {
      signal?.removeEventListener?.('abort', abortFromParent);
    });
    if (signal?.aborted) throw feedAbortError();
    if (found) return { iconUrl: found.iconUrl, iconSourceUrl: found.candidate };
  }
  return { iconUrl: '', iconSourceUrl: uniqueCandidates[0] || '' };
}

function iconRelScore(rel = '') {
  const value = rel.toLowerCase();
  if (value.includes('apple-touch-icon')) return 90;
  if (value.includes('icon')) return 100;
  if (value.includes('mask-icon')) return 60;
  return 0;
}

async function discoverHtmlIconCandidates(siteUrl = '', timeoutMs = 5000, networkPolicy = derivedPublicPolicy(), signal = null, networkClient = null, fetchImpl = null) {
  if (!/^https?:\/\//i.test(siteUrl)) return [];
  try {
    const fetched = await fetchText(siteUrl, { timeoutMs, signal, networkPolicy, maxBytes: HTML_MAX_BYTES, networkClient, fetchImpl });
    if (!/html/i.test(fetched.contentType) && !/<html|<head|<link/i.test(fetched.text)) return [];
    const links = parseFragment(fetched.text).querySelectorAll('link[rel][href]');
    const candidates = [...links]
      .map((node) => ({
        url: safeAbsoluteUrl(node.getAttribute('href') || '', fetched.url),
        score: iconRelScore(node.getAttribute('rel') || '')
      }))
      .filter((item) => item.url && item.score)
      .sort((a, b) => b.score - a.score)
      .map((item) => item.url);
    return [...new Set(candidates)];
  } catch {
    return [];
  }
}

async function resolveFeedIcon({ feed = {}, feedUrl = '', htmlUrl = '', fetchedUrl = '', timeoutMs = 5000, discoverHtml = true, originFallback = true, networkPolicy = derivedPublicPolicy(), userAgent = '', signal = null, deadline = Infinity, networkClient = null, fetchImpl = null } = {}) {
  const remainingTimeout = () => {
    if (signal?.aborted || Date.now() >= deadline) throw feedAbortError();
    return Math.max(1, Math.min(timeoutMs, deadline - Date.now()));
  };
  const baseUrl = htmlUrl || fetchedUrl || feedUrl;
  const initialCandidates = feedIconCandidates(feed, baseUrl);
  if (originFallback) {
    pushUniqueUrl(initialCandidates, originFaviconCandidate(htmlUrl || fetchedUrl || feedUrl));
    pushUniqueUrl(initialCandidates, originFaviconCandidate(feedUrl));
  }
  const first = await fetchFirstIcon(initialCandidates, remainingTimeout(), 3, networkPolicy, userAgent, signal, networkClient, fetchImpl);
  if (first.iconUrl || !discoverHtml) return first;
  const discoveryUrl = htmlUrl || '';
  const sameResource = (left, right) => {
    if (!left || !right) return false;
    try {
      const leftUrl = new URL(left);
      const rightUrl = new URL(right);
      leftUrl.hash = '';
      rightUrl.hash = '';
      return leftUrl.href === rightUrl.href;
    } catch {
      return left === right;
    }
  };
  if (!discoveryUrl || sameResource(discoveryUrl, feedUrl) || sameResource(discoveryUrl, fetchedUrl)) return first;

  const htmlCandidates = await discoverHtmlIconCandidates(
    discoveryUrl,
    remainingTimeout(),
    networkPolicy,
    signal,
    networkClient,
    fetchImpl
  );
  const second = await fetchFirstIcon(htmlCandidates, remainingTimeout(), 3, networkPolicy, userAgent, signal, networkClient, fetchImpl);
  return second.iconUrl ? second : first;
}

function responsiveImageCandidates(value = '', baseUrl = '') {
  let parsed;
  try {
    parsed = parseSrcset(String(value || ''));
  } catch {
    parsed = [];
  }
  const widthMode = parsed.some((candidate) => Number.isFinite(candidate.w));
  const densityMode = !widthMode && parsed.some((candidate) => Number.isFinite(candidate.d));
  return parsed
    .map((candidate, index) => ({
      url: normalizeAssetUrl(candidate.url, baseUrl),
      score: widthMode ? (candidate.w || 0) : (densityMode ? (candidate.d || 0) : index)
    }))
    .filter((candidate) => /^https?:\/\//i.test(candidate.url))
    .sort((a, b) => a.score - b.score)
    .map((candidate) => candidate.url);
}

function bestResponsiveImage(value = '', baseUrl = '') {
  let parsed;
  try { parsed = parseSrcset(String(value || '')); } catch { parsed = []; }
  const widthCandidates = parsed
    .filter((candidate) => Number.isFinite(candidate.w))
    .sort((a, b) => a.w - b.w);
  const densityCandidates = parsed
    .filter((candidate) => Number.isFinite(candidate.d))
    .sort((a, b) => a.d - b.d);
  const chosen = widthCandidates.find((candidate) => candidate.w >= 1600)
    || widthCandidates.at(-1)
    || densityCandidates.find((candidate) => candidate.d >= 2)
    || densityCandidates.at(-1);
  const normalized = normalizeAssetUrl(chosen?.url || '', baseUrl);
  return /^https?:\/\//i.test(normalized) ? normalized : (responsiveImageCandidates(value, baseUrl).at(-1) || '');
}

function articleImageSource(image, baseUrl = '') {
  const lazy = ['data-src', 'data-lazy-src', 'data-original']
    .map((name) => normalizeAssetUrl(image.getAttribute(name) || '', baseUrl))
    .find((candidate) => /^https?:\/\//i.test(candidate));
  const responsive = bestResponsiveImage(image.getAttribute('data-srcset') || image.getAttribute('srcset') || '', baseUrl);
  const picture = image.closest('picture');
  const pictureResponsive = [...(picture?.querySelectorAll('source') || [])]
    .map((source) => bestResponsiveImage(source.getAttribute('srcset') || source.getAttribute('data-srcset') || '', baseUrl))
    .find(Boolean);
  const fallback = normalizeAssetUrl(image.getAttribute('src') || '', baseUrl);
  return lazy || responsive || pictureResponsive || (/^https?:\/\//i.test(fallback) ? fallback : '');
}

function extractImages(html = '', item = {}, baseUrl = '', parsedRoot = null) {
  const out = [];
  const seen = new Set();
  const push = (url) => {
    const normalized = normalizeAssetUrl(url, baseUrl);
    if (normalized && /^https?:\/\//i.test(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  };
  for (const media of asArray(item.mediaThumbnail)) push(attrValue(media, 'url'));
  for (const media of itemMediaContentCandidates(item, baseUrl)) {
    if (mediaCandidateKind(media) === 'pictures' || (!media.medium && !media.type)) push(media.url);
  }
  for (const enclosure of itemEnclosureCandidates(item, baseUrl)) {
    if (/^image\//i.test(enclosure.type || '')) push(enclosure.url);
  }
  if (!/<(?:img|source)\b/i.test(html)) return out;
  try {
    const root = parsedRoot || articleRoot(html);
    root.querySelectorAll('img').forEach((image) => {
      if (isInlineEmojiImage(image)) return;
      push(articleImageSource(image, baseUrl));
    });
    root.querySelectorAll('picture source, source[type^="image/"]').forEach((source) => {
      if (source.closest('picture')?.querySelector('img')) return;
      push(bestResponsiveImage(source.getAttribute('srcset') || source.getAttribute('data-srcset') || '', baseUrl));
      push(source.getAttribute('src') || '');
    });
  } catch {
    const imgRe = /<img[^>]+src=["']([^"']+)["']/gi;
    let match;
    while ((match = imgRe.exec(html))) push(match[1]);
  }
  return out;
}

function normalizeArticleImages(html = '', baseUrl = '') {
  if (!html || !/<img\b/i.test(html)) return { html: html || '', root: null };
  try {
    const root = articleRoot(html);
    root.querySelectorAll('img').forEach((image) => {
      const source = articleImageSource(image, baseUrl);
      if (source) image.setAttribute('src', source);
    });
    return { html: root.innerHTML, root };
  } catch {
    return { html: absolutizeHtml(html, baseUrl), root: null };
  }
}

function absolutizeHtml(html = '', baseUrl = '') {
  if (!baseUrl) return html;
  return html.replace(/\s(src|href)=["']([^"']+)["']/gi, (full, attr, value) => {
    if (/^(https?:|data:|mailto:)/i.test(value)) return full;
    try {
      return ` ${attr}="${new URL(value, baseUrl).toString()}"`;
    } catch {
      return full;
    }
  });
}

function escapeHtml(text = '') {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function imageUrlsFromValue(value) {
  return asArray(value).map((item) => {
    if (typeof item === 'string') return item;
    return item?.url || item?.contentUrl || item?.thumbnailUrl || '';
  }).filter(Boolean);
}

function jsonLdObjects(document) {
  const out = [];
  const visit = (value) => {
    if (!value) return;
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value !== 'object') return;
    out.push(value);
    if (value['@graph']) visit(value['@graph']);
  };
  document.querySelectorAll('script[type="application/ld+json"]').forEach((node) => {
    try {
      visit(JSON.parse(node.textContent || 'null'));
    } catch {
      // Ignore malformed publisher metadata and keep the generic extractor path.
    }
  });
  return out;
}

function isV2exTopicDocument(document, pageUrl = '') {
  try {
    const parsed = new URL(pageUrl);
    if (/(^|\.)v2ex\.com$/i.test(parsed.hostname) && /^\/t\/\d+/.test(parsed.pathname)) return true;
  } catch {
    // Fall through to document markers for local fixtures and redirected pages.
  }
  const siteName = document.querySelector('meta[property="og:site_name"]')?.getAttribute('content') || '';
  return /^V2EX$/i.test(siteName.trim()) && !!document.querySelector('.topic_content');
}

function extractV2exTopicArticle(document, pageUrl = '') {
  if (!isV2exTopicDocument(document, pageUrl)) return null;
  const topic = jsonLdObjects(document).find((item) => {
    const type = asArray(item['@type']).join(' ');
    return /\bDiscussionForumPosting\b/.test(type);
  }) || {};
  const topicContent = document.querySelector('#Main .topic_content') || document.querySelector('.topic_content');
  const domText = readableTextFromNode(topicContent);
  const text = domText || normalizeReadableText(topic.text || stripHtml(topicContent?.innerHTML || ''));
  if (!text) return null;

  const domHtml = topicContent?.innerHTML || `<p>${escapeHtml(text)}</p>`;
  const jsonLdImages = imageUrlsFromValue(topic.image);
  const domImages = extractImages(domHtml, {});
  const images = [...domImages];
  for (const image of jsonLdImages) {
    if (/^https?:\/\//i.test(image) && !images.includes(image)) images.push(image);
  }
  const missingImages = images.filter((image) => !domImages.includes(image))
    .map((image) => `<figure><img src="${escapeHtml(image)}"></figure>`)
    .join('');
  const contentHtml = absolutizeHtml(`${domHtml}${missingImages}`, pageUrl);
  const absoluteImages = extractImages(contentHtml, {});
  const title = String(topic.headline || document.querySelector('meta[property="og:title"]')?.getAttribute('content') || document.title || '')
    .replace(/\s+-\s+V2EX$/i, '')
    .trim();

  return {
    title,
    byline: topic.author?.name || '',
    siteName: 'V2EX',
    text,
    contentHtml: sanitizeContent(contentHtml),
    imageUrl: absoluteImages[0] || '',
    images: absoluteImages,
    body: contentBlocks(contentHtml, text, absoluteImages),
    fetchedUrl: pageUrl
  };
}

function isLinuxDoTopicDocument(document, pageUrl = '') {
  try {
    const parsed = new URL(pageUrl);
    if (/(^|\.)linux\.do$/i.test(parsed.hostname) && /^\/t\/[^/]+\/\d+/.test(parsed.pathname)) return true;
  } catch {
    // Fall through to crawler markup detection for local fixtures.
  }
  return !!document.querySelector('.topic-body.crawler-post[id^="post_"] .post[itemprop="text"]');
}

function linuxDoTargetPostNumber(pageUrl = '') {
  try {
    const parsed = new URL(pageUrl);
    const fromHash = parsed.hash.match(/^#post_(\d+)$/i)?.[1];
    if (fromHash) return Number(fromHash);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const topicIndex = segments.indexOf('topic');
    const candidate = topicIndex >= 0 ? Number(segments[topicIndex + 2]) : 0;
    return Number.isSafeInteger(candidate) && candidate > 0 ? candidate : 1;
  } catch {
    return 1;
  }
}

function extractLinuxDoTopicArticle(document, pageUrl = '') {
  if (!isLinuxDoTopicDocument(document, pageUrl)) return null;
  const postNumber = linuxDoTargetPostNumber(pageUrl);
  const post = document.querySelector(`#post_${postNumber}.crawler-post`)
    || (postNumber === 1 ? document.querySelector('#post_1.crawler-post') : null);
  const postContent = post?.querySelector('.post[itemprop="text"], .post');
  if (!postContent) return null;
  const text = readableTextFromNode(postContent);
  const contentHtml = sanitizeContent(absolutizeHtml(postContent.innerHTML || '', pageUrl));
  if (!text && !postContent.querySelector('img')) return null;
  const images = extractImages(contentHtml, {}, pageUrl);
  const title = String(document.title || '')
    .replace(/\s+-\s+(?:第\s*\d+\s*页\s+-\s+)?[^-]+\s+-\s+LINUX\s+DO\s*$/i, '')
    .replace(/\s+-\s+LINUX\s+DO\s*$/i, '')
    .trim();
  const byline = String(post.querySelector('.creator [itemprop="name"], .creator a')?.textContent || '').trim();
  return {
    title,
    byline,
    siteName: 'LINUX DO',
    text,
    contentHtml,
    imageUrl: images[0] || '',
    images,
    body: contentBlocks(contentHtml, text, images),
    fetchedUrl: pageUrl
  };
}

function getYoutubeVideoId(item = {}) {
  if (item.ytVideoId) return item.ytVideoId;
  const link = item.link || item.guid || '';
  const match = link.match(/[?&]v=([^&]+)/) || link.match(/youtu\.be\/([^?&]+)/);
  return match ? match[1] : '';
}

function getYoutubeChannelIdFromUrl(url = '') {
  const match = String(url).match(/youtube\.com\/channel\/(UC[\w-]+)/i);
  return match ? match[1] : '';
}

function decodeEmbeddedUrlText(value = '') {
  let decoded = String(value || '')
    .replace(/\\(?:u003d|x3d)/gi, '=')
    .replace(/\\(?:u002f|x2f)/gi, '/')
    .replace(/\\x26/gi, '&')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&#x3D;/gi, '=')
    .replace(/&#61;/g, '=')
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/g, "'");
  for (let index = 0; index < 3; index += 1) {
    const next = decoded.replace(/&amp;/gi, '&');
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function rssHubUrl(route) {
  return `${RSSHUB_BASE_URL}${route.startsWith('/') ? route : `/${route}`}`;
}

function routeSegment(value = '') {
  return encodeURIComponent(String(value)).replace(/%3D/gi, '=');
}

function withResolvedFeed(input, { xmlUrl, htmlUrl, type, title }) {
  return {
    ...input,
    xmlUrl,
    htmlUrl: htmlUrl || input.htmlUrl || input.xmlUrl || input.url || '',
    title: input.title || title || input.text || xmlUrl,
    text: input.text || input.title || title || xmlUrl,
    type: input.type || type
  };
}

function isDomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function youtubeChannelFeed(channelId) {
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
}

function getYoutubeVideoIdFromUrl(parsed) {
  if (parsed.hostname.toLowerCase() === 'youtu.be') return parsed.pathname.split('/').filter(Boolean)[0] || '';
  const byQuery = parsed.searchParams.get('v');
  if (byQuery) return byQuery;
  const shorts = parsed.pathname.match(/^\/shorts\/([^/?#]+)/);
  if (shorts) return shorts[1];
  const live = parsed.pathname.match(/^\/live\/([^/?#]+)/);
  if (live) return live[1];
  const embed = parsed.pathname.match(/^\/embed\/([^/?#]+)/);
  return embed ? embed[1] : '';
}

function youtubeAuthorFromHtml(html = '') {
  const text = decodeEmbeddedUrlText(html);
  const channelId = text.match(/youtube\.com\/feeds\/videos\.xml\?channel_id=(UC[\w-]+)/i)?.[1]
    || text.match(/"channelId"\s*:\s*"(UC[\w-]+)"/)?.[1]
    || text.match(/"browseId"\s*:\s*"(UC[\w-]+)"/)?.[1]
    || text.match(/\/channel\/(UC[\w-]+)/)?.[1];
  const authorPath = text.match(/"ownerProfileUrl"\s*:\s*"([^"]+)"/)?.[1]
    || text.match(/"url"\s*:\s*"(\/@[^"]+)"/)?.[1]
    || text.match(/"url"\s*:\s*"(\/channel\/UC[\w-]+)"/)?.[1];
  const authorUrl = authorPath
    ? new URL(authorPath, 'https://www.youtube.com').toString()
    : (channelId ? `https://www.youtube.com/channel/${channelId}` : '');
  return { channelId, authorUrl };
}

function feedInputFetchOptions(options = {}) {
  return {
    timeoutMs: options.timeoutMs || 15000,
    signal: options.signal,
    networkClient: options.networkClient,
    fetchImpl: options.fetchImpl
  };
}

async function youtubeOembedAuthor(url, options = {}) {
  try {
    const endpoint = new URL('https://www.youtube.com/oembed');
    endpoint.searchParams.set('url', url);
    endpoint.searchParams.set('format', 'json');
    const fetched = await fetchText(endpoint.toString(), feedInputFetchOptions(options));
    const payload = JSON.parse(fetched.text);
    return payload.author_url || '';
  } catch {
    return '';
  }
}

async function youtubeChannelIdFromAuthorUrl(authorUrl, options = {}) {
  const direct = getYoutubeChannelIdFromUrl(authorUrl);
  if (direct) return direct;
  const fetched = await fetchText(authorUrl, feedInputFetchOptions(options));
  const author = youtubeAuthorFromHtml(fetched.text);
  if (!author.channelId) throw new Error('无法从 YouTube 作者主页识别 channel_id');
  return author.channelId;
}

async function resolveYoutubeFeedInput(input, parsed, rawUrl, options = {}) {
  const timeoutMs = options.timeoutMs || 15000;
  const directChannelId = getYoutubeChannelIdFromUrl(rawUrl) || parsed.searchParams.get('channel_id');
  if (directChannelId) {
    return withResolvedFeed(input, {
      xmlUrl: youtubeChannelFeed(directChannelId),
      htmlUrl: rawUrl,
      type: 'videos'
    });
  }

  const videoId = getYoutubeVideoIdFromUrl(parsed);
  const shouldFetchPage = videoId || /^\/@[^/]+/.test(parsed.pathname) || /^\/(c|user)\//.test(parsed.pathname);
  if (!shouldFetchPage) return input;

  const fetched = await fetchText(rawUrl, feedInputFetchOptions(options));
  let author = youtubeAuthorFromHtml(fetched.text);
  if (!author.authorUrl && videoId) {
    author.authorUrl = await youtubeOembedAuthor(rawUrl, options);
  }
  if (!author.channelId && author.authorUrl) {
    author.channelId = await youtubeChannelIdFromAuthorUrl(author.authorUrl, options);
  }
  if (!author.channelId) throw new Error('无法从 YouTube 页面识别作者频道');
  return withResolvedFeed(input, {
    xmlUrl: youtubeChannelFeed(author.channelId),
    htmlUrl: author.authorUrl || `https://www.youtube.com/channel/${author.channelId}`,
    type: 'videos'
  });
}

function bilibiliVideoIdFromUrl(parsed) {
  const match = parsed.pathname.match(/\/video\/((?:BV[\w-]+)|(?:av\d+))/i);
  return match ? match[1] : '';
}

async function bilibiliOwnerUidFromVideo(videoId, options = {}) {
  const api = new URL('https://api.bilibili.com/x/web-interface/view');
  if (/^BV/i.test(videoId)) api.searchParams.set('bvid', videoId);
  else api.searchParams.set('aid', videoId.replace(/^av/i, ''));
  const fetched = await fetchText(api.toString(), feedInputFetchOptions(options));
  const payload = JSON.parse(fetched.text);
  const uid = payload?.data?.owner?.mid;
  if (!/^\d{1,20}$/.test(String(uid || ''))) throw new Error('无法识别 B 站视频作者，请粘贴 UP 主空间链接');
  return String(uid);
}

function bilibiliFeedUrl(uid, kind = 'video') {
  return rssHubUrl(`/bilibili/user/${kind}/${routeSegment(uid)}`);
}

async function resolveBilibiliFeedInput(input, parsed, rawUrl, options = {}) {
  if (isDomain(parsed.hostname, 'b23.tv')) {
    const fetched = await fetchText(rawUrl, feedInputFetchOptions(options));
    const target = platformUrl(fetched.url);
    if (!target || !isDomain(target.hostname, 'bilibili.com')) throw new Error('B 站短链未指向公开页面，请使用 UP 主空间链接');
    return resolveBilibiliFeedInput(input, target, target.href, options);
  }
  if (/^\/v\/popular(?:\/all)?\/?$/.test(parsed.pathname)) {
    return withResolvedFeed(input, {
      xmlUrl: rssHubUrl('/bilibili/popular/all'), htmlUrl: 'https://www.bilibili.com/v/popular/all', type: 'videos'
    });
  }
  const pathUid = parsed.hostname === 'space.bilibili.com'
    ? parsed.pathname.match(/^\/(\d{1,20})(?:\/|$)/)?.[1]
    : parsed.pathname.match(/^\/space\/(\d{1,20})(?:\/|$)/)?.[1];
  const videoId = bilibiliVideoIdFromUrl(parsed);
  const uid = pathUid || (!videoId && parsed.searchParams.get('mid'));
  if (uid && /^\d{1,20}$/.test(uid)) {
    const kind = parsed.pathname.match(/\/(?:upload\/)?(dynamic|article|opus)(?:\/|$)/)?.[1] || 'video';
    const route = kind === 'opus' ? 'article' : kind;
    return withResolvedFeed(input, {
      xmlUrl: bilibiliFeedUrl(uid, route),
      htmlUrl: `https://space.bilibili.com/${uid}${route === 'video' ? '' : '/' + kind}`,
      type: route === 'video' ? 'videos' : 'articles'
    });
  }
  if (!videoId) return input;
  const ownerUid = await bilibiliOwnerUidFromVideo(videoId, options);
  return withResolvedFeed(input, {
    xmlUrl: bilibiliFeedUrl(ownerUid),
    htmlUrl: `https://space.bilibili.com/${ownerUid}`,
    type: 'videos'
  });
}

function wechatRouteFromUrl(value) {
  let parsed;
  try {
    parsed = new URL(decodeEmbeddedUrlText(value), 'https://mp.weixin.qq.com');
  } catch {
    return null;
  }
  if (parsed.hostname !== 'mp.weixin.qq.com') return null;
  const biz = parsed.searchParams.get('__biz')?.replace(/ /g, '+');
  if (!biz || !/^[a-z0-9_+-]{3,80}={0,2}$/i.test(biz)) return null;
  const page = new URL(parsed.pathname, 'https://mp.weixin.qq.com');
  page.searchParams.set('__biz', biz);
  if (parsed.pathname === '/mp/homepage') {
    const hid = parsed.searchParams.get('hid');
    if (!/^\d{1,24}$/.test(hid)) return null;
    const cid = parsed.searchParams.get('cid');
    if (cid && !/^\d{1,24}$/.test(cid)) return null;
    page.searchParams.set('hid', hid);
    if (cid) page.searchParams.set('cid', cid);
    return {
      xmlUrl: rssHubUrl(`/wechat/mp/homepage/${routeSegment(biz)}/${routeSegment(hid)}${cid ? `/${routeSegment(cid)}` : ''}`),
      htmlUrl: page.href,
      type: 'articles'
    };
  }
  if (['/mp/appmsgalbum', '/mp/msgalbum'].includes(parsed.pathname)) {
    const albumId = parsed.searchParams.get('album_id') || parsed.searchParams.get('aid') || parsed.searchParams.get('albumid');
    if (!/^\d{1,24}$/.test(albumId)) return null;
    page.pathname = '/mp/appmsgalbum';
    page.searchParams.set('album_id', albumId);
    return {
      xmlUrl: rssHubUrl(`/wechat/mp/msgalbum/${routeSegment(biz)}/${routeSegment(albumId)}`),
      htmlUrl: page.href,
      type: 'articles'
    };
  }
  return null;
}

function wechatRouteFromHtml(html = '') {
  const text = decodeEmbeddedUrlText(html);
  const candidates = [
    ...text.matchAll(/\/mp\/(?:homepage|appmsgalbum|msgalbum)\?[^"'<>\s\\]+/g)
  ].map((match) => match[0]);
  for (const candidate of candidates) {
    const route = wechatRouteFromUrl(candidate);
    if (route) return route;
  }
  const biz = text.match(/(?:var\s+biz|["']__biz["'])\s*[:=]\s*["']([a-z0-9_+-]+={0,2})["']/i)?.[1];
  const album = text.match(/["']album_id["']\s*:\s*["'](\d{1,24})["']/)?.[1];
  if (biz && album) return wechatRouteFromUrl(`/mp/appmsgalbum?__biz=${encodeURIComponent(biz)}&album_id=${album}`);
  return null;
}

async function resolveWechatFeedInput(input, rawUrl, options = {}) {
  const direct = wechatRouteFromUrl(rawUrl);
  if (direct) return withResolvedFeed(input, direct);
  const fetched = await fetchText(rawUrl, feedInputFetchOptions(options));
  const fromHtml = (fetched.url && wechatRouteFromUrl(fetched.url)) || wechatRouteFromHtml(fetched.text);
  if (fromHtml) return withResolvedFeed(input, fromHtml);
  throw new Error('微信公众号文章未包含可订阅的公开栏目或专辑，请在公众号内打开栏目或专辑并复制链接');
}

function xiaohongshuUserIdFromText(text = '') {
  const decoded = decodeEmbeddedUrlText(text);
  return decoded.match(/xiaohongshu\.com\/user\/profile\/([0-9a-f]{24})/i)?.[1]
    || decoded.match(/\/user\/profile\/([0-9a-f]{24})/i)?.[1]
    || decoded.match(/"userId"\s*:\s*"([0-9a-f]{24})"/i)?.[1]
    || decoded.match(/"user_id"\s*:\s*"([0-9a-f]{24})"/i)?.[1];
}

function xiaohongshuFeedUrl(userId) {
  return rssHubUrl(`/xiaohongshu/user/${routeSegment(userId)}/notes`);
}

async function resolveXiaohongshuFeedInput(input, parsed, rawUrl, options = {}) {
  let fetched;
  if (isDomain(parsed.hostname.toLowerCase(), 'xhslink.com')) {
    fetched = await fetchText(rawUrl, feedInputFetchOptions(options));
    parsed = platformUrl(fetched.url);
    if (!parsed || !isDomain(parsed.hostname, 'xiaohongshu.com')) throw new Error('小红书短链未指向公开页面，请复制作者主页链接');
  }
  const userId = parsed.pathname.match(/^\/user\/profile\/([0-9a-f]{24})(?:\/|$)/i)?.[1];
  if (userId) {
    return withResolvedFeed(input, {
      xmlUrl: xiaohongshuFeedUrl(userId),
      htmlUrl: `https://www.xiaohongshu.com/user/profile/${userId}`,
      type: 'pictures'
    });
  }
  if (/^\/(?:explore|discovery\/item|item)\/[^/]+/.test(parsed.pathname)) {
    fetched ||= await fetchText(rawUrl, feedInputFetchOptions(options));
    const authorId = xiaohongshuUserIdFromText(fetched.text);
    if (!authorId) throw new Error('无法从小红书内容页识别作者主页，请直接复制公开的作者主页链接');
    return withResolvedFeed(input, {
      xmlUrl: xiaohongshuFeedUrl(authorId),
      htmlUrl: `https://www.xiaohongshu.com/user/profile/${authorId}`,
      type: 'pictures'
    });
  }
  if (fetched) throw new Error('小红书分享页未公开作者信息，请复制作者主页链接');
  return input;
}

function twitterUsernameFromUrl(parsed) {
  const first = parsed.pathname.split('/').filter(Boolean)[0] || '';
  if (!first || /^(@|i$|home$|explore$|search$|notifications$|messages$|settings$|login$|intent$|share$|compose$)/i.test(first)) return '';
  return first.replace(/^@/, '');
}

function resolveTwitterFeedInput(input, parsed, rawUrl) {
  const username = twitterUsernameFromUrl(parsed);
  if (!username) return input;
  return withResolvedFeed(input, {
    xmlUrl: rssHubUrl(`/twitter/user/${routeSegment(username)}/forceWebApi=1`),
    htmlUrl: rawUrl,
    type: 'x'
  });
}

function cleanZhihuId(value = '') {
  try {
    const id = decodeURIComponent(String(value || '')).replace(/^@/, '').trim();
    return /^[\p{Letter}\p{Number}_-]{1,120}$/u.test(id) ? id : '';
  } catch {
    return '';
  }
}

function zhihuFeed(path) {
  return rssHubUrl(`/zhihu${path}`);
}

function zhihuAuthorFromText(text = '') {
  const decoded = decodeEmbeddedUrlText(text);
  const people = decoded.match(/zhihu\.com\/people\/([A-Za-z0-9_-]+)/i)?.[1]
    || decoded.match(/"urlToken"\s*:\s*"([^"]+)"/i)?.[1]
    || decoded.match(/"url_token"\s*:\s*"([^"]+)"/i)?.[1];
  if (people) return { usertype: 'people', id: cleanZhihuId(people) };
  const org = decoded.match(/zhihu\.com\/org\/([A-Za-z0-9_-]+)/i)?.[1]
    || decoded.match(/"orgUrlToken"\s*:\s*"([^"]+)"/i)?.[1];
  if (org) return { usertype: 'org', id: cleanZhihuId(org) };
  return null;
}

function resolveZhihuAuthorFeed(input, parsed, rawUrl) {
  const segments = parsed.pathname.split('/').filter(Boolean).map(cleanZhihuId);
  const usertype = segments[0];
  const id = segments[1];
  if (!id || !['people', 'org'].includes(usertype)) return null;
  let routePath;
  if (usertype === 'org') {
    routePath = `/posts/org/${routeSegment(id)}`;
  } else if (segments[2] === 'answers') {
    routePath = `/people/answers/${routeSegment(id)}`;
  } else if (segments[2] === 'posts' || segments[2] === 'columns') {
    routePath = `/posts/people/${routeSegment(id)}`;
  } else if (segments[2] === 'pins') {
    routePath = `/people/pins/${routeSegment(id)}`;
  } else {
    routePath = `/people/activities/${routeSegment(id)}`;
  }
  return withResolvedFeed(input, {
    xmlUrl: zhihuFeed(routePath),
    htmlUrl: rawUrl,
    type: 'articles'
  });
}

async function resolveZhihuDetailAuthor(input, rawUrl, options = {}) {
  const fetched = await fetchText(rawUrl, feedInputFetchOptions(options));
  const author = zhihuAuthorFromText(fetched.text);
  if (!author?.id) return null;
  const path = author.usertype === 'org'
    ? `/posts/org/${routeSegment(author.id)}`
    : `/people/activities/${routeSegment(author.id)}`;
  return withResolvedFeed(input, {
    xmlUrl: zhihuFeed(path),
    htmlUrl: `https://www.zhihu.com/${author.usertype}/${author.id}`,
    type: 'articles'
  });
}

async function resolveZhihuFeedInput(input, parsed, rawUrl, options = {}) {
  const host = parsed.hostname.toLowerCase();
  if (host === 'link.zhihu.com') {
    const target = platformUrl(parsed.searchParams.get('target'));
    if (!target || !isDomain(target.hostname, 'zhihu.com') || target.hostname === host) {
      throw new Error('请使用知乎站内的主页、问题、话题或专栏链接');
    }
    return resolveZhihuFeedInput(input, target, target.href, options);
  }
  if (host === 'daily.zhihu.com') {
    return withResolvedFeed(input, { xmlUrl: zhihuFeed('/daily'), htmlUrl: 'https://daily.zhihu.com/', type: 'articles' });
  }
  rawUrl = `https://${host}${parsed.pathname}`;
  const segments = parsed.pathname.split('/').filter(Boolean).map(cleanZhihuId);
  if (host === 'zhuanlan.zhihu.com') {
    if (segments[0] && segments[0] !== 'p') {
      return withResolvedFeed(input, {
        xmlUrl: zhihuFeed(`/zhuanlan/${routeSegment(segments[0])}`),
        htmlUrl: rawUrl,
        type: 'articles'
      });
    }
    if (segments[0] === 'p' && segments[1]) {
      const author = await resolveZhihuDetailAuthor(input, rawUrl, options);
      if (author) return author;
      throw new Error('无法从知乎内容页识别作者主页');
    }
    return input;
  }

  if (segments[0] === 'people' || segments[0] === 'org') {
    return resolveZhihuAuthorFeed(input, parsed, rawUrl) || input;
  }
  if (segments[0] === 'question' && segments[1]) {
    return withResolvedFeed(input, {
      xmlUrl: zhihuFeed(`/question/${routeSegment(segments[1])}`),
      htmlUrl: rawUrl,
      type: 'articles'
    });
  }
  if (segments[0] === 'answer' && segments[1]) {
    const author = await resolveZhihuDetailAuthor(input, rawUrl, options);
    if (author) return author;
    throw new Error('无法从知乎回答页识别作者主页');
  }
  if (segments[0] === 'collection' && segments[1]) {
    return withResolvedFeed(input, {
      xmlUrl: zhihuFeed(`/collection/${routeSegment(segments[1])}`),
      htmlUrl: rawUrl,
      type: 'articles'
    });
  }
  if (segments[0] === 'topic' && segments[1]) {
    return withResolvedFeed(input, {
      xmlUrl: zhihuFeed(`/topic/${routeSegment(segments[1])}`),
      htmlUrl: rawUrl,
      type: 'articles'
    });
  }
  if (segments[0] === 'column' && segments[1]) {
    return withResolvedFeed(input, {
      xmlUrl: zhihuFeed(`/zhuanlan/${routeSegment(segments[1])}`),
      htmlUrl: rawUrl,
      type: 'articles'
    });
  }
  if (['hot', 'hotlist', 'hot-lists'].includes(segments[0])) {
    return withResolvedFeed(input, {
      xmlUrl: zhihuFeed('/hot'),
      htmlUrl: rawUrl,
      type: 'articles'
    });
  }
  if (segments[0] === 'daily') {
    return withResolvedFeed(input, {
      xmlUrl: zhihuFeed('/daily'),
      htmlUrl: rawUrl,
      type: 'articles'
    });
  }
  return input;
}

function getBilibiliVideoId(item = {}) {
  const link = item.link || item.guid || '';
  const match = link.match(/\/video\/((?:BV[\w-]+)|(?:av\d+))/i);
  return match ? match[1] : '';
}

function isPlayableVideoMime(type = '') {
  return /^(video\/(mp4|webm|ogg|x-m4v)|application\/ogg)$/i.test(String(type || ''));
}

function isPlayableDirectVideoUrl(url = '') {
  return /\.(mp4|webm|ogg|ogv|m4v)(\?|#|$)/i.test(String(url || ''));
}

function isPlayableAudioMime(type = '') {
  return /^audio\//i.test(String(type || ''));
}

function isPlayableDirectAudioUrl(url = '') {
  return /\.(mp3|m4a|m4b|aac|wav|flac|oga|opus)(\?|#|$)/i.test(String(url || ''));
}

function mediaCandidateKind(candidate = {}) {
  if (candidate.medium === 'audio') return 'audio';
  if (candidate.medium === 'video') return 'videos';
  if (candidate.medium === 'image') return 'pictures';
  if (isPlayableDirectAudioUrl(candidate.url)) return 'audio';
  if (isPlayableDirectVideoUrl(candidate.url)) return 'videos';
  if (isPlayableAudioMime(candidate.type)) return 'audio';
  if (isPlayableVideoMime(candidate.type)) return 'videos';
  if (/^image\//i.test(candidate.type || '')) return 'pictures';
  return '';
}

function declaredFeedView(feed = {}, source = '') {
  let medium = feedScalar(feed.podcastMedium).trim().toLowerCase();
  if (!medium && /podcastindex\.org\/namespace\/1\.0/i.test(source)) {
    const namespace = source.match(/xmlns:([\w.-]+)=["']https:\/\/podcastindex\.org\/namespace\/1\.0["']/i)?.[1];
    if (namespace) {
      const escaped = namespace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      medium = source.match(new RegExp(`<${escaped}:medium(?:\\s[^>]*)?>([^<]+)<\\/${escaped}:medium\\s*>`, 'i'))?.[1]?.trim().toLowerCase() || '';
    }
  }
  if (['podcast', 'music', 'audiobook'].includes(medium)) return 'audio';
  if (['video', 'film'].includes(medium)) return 'videos';
  if (['newsletter', 'blog', 'publisher', 'mixed'].includes(medium)) return 'articles';
  return '';
}

function makeEmbedUrl(videoUrl = '') {
  const id = getYoutubeVideoId({ link: videoUrl });
  if (id) return `https://www.youtube-nocookie.com/embed/${id}?rel=0&modestbranding=1&playsinline=1`;
  const biliId = getBilibiliVideoId({ link: videoUrl });
  if (biliId) {
    const key = /^av/i.test(biliId) ? 'aid' : 'bvid';
    const value = /^av/i.test(biliId) ? biliId.replace(/^av/i, '') : biliId;
    return `https://player.bilibili.com/player.html?${key}=${encodeURIComponent(value)}&autoplay=0&high_quality=1&danmaku=0`;
  }
  return '';
}

function parseFoloShareUrl(url = '') {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)folo\.is$/i.test(parsed.hostname) && !/(^|\.)follow\.is$/i.test(parsed.hostname)) return null;
    const match = parsed.pathname.match(/^\/share\/feeds\/([^/]+)$/);
    if (!match) return null;
    return {
      id: match[1],
      view: parsed.searchParams.get('view') || ''
    };
  } catch {
    return null;
  }
}

function detectFoloType(feed = {}, view = '') {
  const haystack = `${feed.url || ''} ${feed.siteUrl || ''} ${feed.title || ''}`.toLowerCase();
  if (view === '1' || haystack.includes('twitter') || haystack.includes('x.com') || haystack.includes('rsshub://twitter')) return 'x';
  if (view === '2' || haystack.includes('image') || haystack.includes('photo') || haystack.includes('picture') || haystack.includes('instagram')) return 'pictures';
  if (haystack.includes('youtube') || haystack.includes('bilibili') || haystack.includes('video')) return 'videos';
  return 'articles';
}

function parseFoloFetchedFeedContent(fetched, options = {}) {
  const contentType = String(fetched.contentType || '');
  const text = typeof fetched.text === 'string'
    ? fetched.text
    : decodeTextBuffer(fetched.body, contentType).text;
  const payload = JSON.parse(text);
  if (payload.code !== 0 || !payload.data?.feed) {
    throw new Error(payload.message || 'Folo 分享源解析失败');
  }
  const feed = payload.data.feed;
  const feedError = feed.errorMessage || feed.error_message || '';
  if (feedError) throw new Error(`Folo 分享源当前异常: ${feedError}`);
  const share = options.share || {};
  const type = detectFoloType(feed, share.view);
  const entries = (payload.data.entries || []).slice(0, options.limit || 30).map((entry) => {
    const media = (entry.media || []).map((item) => ({
      url: item.url,
      type: item.type || '',
      role: item.type || 'media',
      width: item.width,
      height: item.height,
      previewImageUrl: item.preview_image_url || item.previewImageUrl || ''
    })).filter((item) => item.url);
    const image = media.find((item) => item.type === 'photo' || /^image\//i.test(item.type))
      || media.find((item) => item.previewImageUrl);
    const video = media.find((item) => item.type === 'video' || /^video\//i.test(item.type));
    const audio = media.find((item) => item.type === 'audio' || /^audio\//i.test(item.type));
    const rawHtml = entry.content || entry.description || '';
    const publishedAtSource = entry.publishedAt || '';
    const updatedAtSource = entry.updatedAt || entry.updated_at || publishedAtSource;
    const publishedAt = publishedAtSource || new Date().toISOString();
    const images = [
      ...(image?.url ? [image.url] : []),
      ...media.filter((item) => item.previewImageUrl).map((item) => item.previewImageUrl),
      ...extractImages(rawHtml, {})
    ];
    return {
      id: stableId(`folo:${share.id}:${entry.id || entry.guid || entry.url || entry.title}`),
      title: entry.title || textExcerpt(entry.description || stripHtml(rawHtml), 80) || '(无标题)',
      link: entry.url || entry.guid || feed.siteUrl || '',
      author: entry.author || feed.title || '',
      publishedAt,
      publishedAtInferred: !publishedAtSource,
      updatedAt: updatedAtSource || publishedAt,
      updatedAtInferred: !updatedAtSource,
      summary: entry.description || textExcerpt(stripHtml(rawHtml)),
      contentHtml: sanitizeContent(rawHtml),
      text: stripHtml(rawHtml || entry.description || entry.title || ''),
      imageUrl: image?.url || image?.previewImageUrl || images[0] || feed.image || '',
      media,
      type: audio ? 'audio' : type,
      sourceTitle: feed.title || '',
      videoUrl: video?.url || (type === 'videos' ? entry.url || '' : ''),
      audioUrl: audio?.url || '',
      audioMime: audio?.type || '',
      audioBytes: Math.max(0, Number(audio?.size || audio?.length) || 0),
      embedUrl: type === 'videos' ? makeEmbedUrl(entry.url || video?.url || '') : '',
      duration: String(entry.duration || audio?.duration || ''),
      subtitles: [],
      subtitleStatus: type === 'videos' ? 'missing' : '',
      fullTextStatus: 'feed',
      body: contentBlocks(rawHtml, entry.description || '', images)
    };
  });
  return {
    title: feed.title || options.shareUrl || fetched.url,
    htmlUrl: feed.siteUrl || options.shareUrl || fetched.url,
    fallbackIconUrl: feed.image || '',
    entries
  };
}

function detectType(feedUrl, item, html, images) {
  const url = `${feedUrl} ${item.link || ''}`.toLowerCase();
  const mediaBaseUrl = item.link || feedUrl;
  const mediaKinds = [...itemEnclosureCandidates(item, mediaBaseUrl), ...itemMediaContentCandidates(item, mediaBaseUrl)].map(mediaCandidateKind);
  const biliVideo = url.includes('/bilibili/') && !/\/bilibili\/user\/(?:article|dynamic)\//.test(url);
  if (url.includes('youtube.com/feeds/videos') || getYoutubeVideoId(item) || getBilibiliVideoId(item) || biliVideo || mediaKinds.includes('videos') || isPlayableDirectVideoUrl(item.link)) return 'videos';
  if (mediaKinds.includes('audio') || isPlayableDirectAudioUrl(item.link)) return 'audio';
  if (url.includes('twitter/user') || url.includes('/x.com/') || url.includes('rsshub.app/twitter')) return 'x';
  if (images.length && stripHtml(html).length < 220) return 'pictures';
  return 'articles';
}

function richHtmlFromNode(node, mode = 'inner') {
  if (!node?.cloneNode) return '';
  if (!node.firstElementChild) return sanitizeContent(mode === 'outer' ? node.outerHTML : node.innerHTML).trim();
  const clone = node.cloneNode(true);
  clone.querySelectorAll?.('script, style, iframe, video, source').forEach((item) => item.remove());
  clone.querySelectorAll?.('img').forEach((item) => {
    if (!isInlineEmojiImage(item)) item.remove();
  });
  clone.querySelectorAll?.('figure').forEach((figure) => {
    if (!readableTextFromNode(figure)) figure.remove();
  });
  const html = mode === 'outer' ? clone.outerHTML : clone.innerHTML;
  return sanitizeContent(html).trim();
}

function isInlineEmojiImage(node) {
  if (!node?.getAttribute) return false;
  const className = String(node.getAttribute('class') || '').toLowerCase();
  const width = Number.parseInt(node.getAttribute('width') || '', 10);
  const height = Number.parseInt(node.getAttribute('height') || '', 10);
  const alt = String(node.getAttribute('alt') || node.getAttribute('title') || '');
  return /(?:^|\s)emoji(?:\s|$)/.test(className)
    || (/^:[a-z0-9_+\-]+:$/i.test(alt) && width > 0 && width <= 64 && height > 0 && height <= 64);
}

function safeArticleActionUrl(value = '', baseUrl = '') {
  try {
    const raw = String(value || '').trim();
    if (!raw || /\{\{|\}\}|%7b%7b|%7d%7d/i.test(raw)) return '';
    const url = new URL(raw, baseUrl || undefined);
    if (/\{\{|\}\}|%7b%7b|%7d%7d/i.test(url.href)) return '';
    return /^https?:$/.test(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

function isUnsupportedWechatOpenUrl(value = '') {
  try {
    const url = new URL(decodeEmbeddedUrlText(value).trim());
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
    if (url.pathname.replace(/\/+$/, '') !== '/link-proxy') return false;
    const target = new URL(url.searchParams.get('u') || '');
    return /^https?:$/.test(target.protocol)
      && target.hostname.toLowerCase() === 'mp.weixin.qq.com'
      && (target.pathname === '/s' || target.pathname.startsWith('/s/'));
  } catch {
    return false;
  }
}

function isUnsupportedWechatOpenElement(root) {
  if (!root || normalizeReadableText(root.textContent) !== '跳转微信打开') return false;
  const anchors = Array.from(root.querySelectorAll?.('a[href]') || []);
  return anchors.length === 1
    && normalizeReadableText(anchors[0].textContent) === '跳转微信打开'
    && isUnsupportedWechatOpenUrl(anchors[0].getAttribute('href') || '');
}

function isUnsupportedWechatOpenBlock(block = {}) {
  if (normalizeReadableText(block.zh) !== '跳转微信打开' || !block.html) return false;
  return isUnsupportedWechatOpenElement(articleRoot(sanitizeContent(block.html)));
}

function articleActionRole(label = '', href = '') {
  const text = normalizeReadableText(label).toLowerCase();
  if (/\.pdf(?:[?#]|$)/i.test(href) || /(?:\bpdf\b.{0,12}\b(?:view|download|read)\b|\b(?:view|download|read)\b.{0,12}\bpdf\b|pdf\s*下载|下载\s*pdf|查看\s*pdf)/i.test(text)) {
    return 'pdf';
  }
  if (/(?:view\s+(?:the\s+)?publication|view\s+(?:the\s+)?paper|read\s+(?:the\s+)?(?:full\s+)?paper|publication\s+details?|full\s+text|查看(?:论文|出版物|全文)|论文(?:详情|原文))/i.test(text)
    || /(?:^|\.)arxiv\.org$|(?:^|\.)doi\.org$/i.test(safeHostname(href))) {
    return 'publication';
  }
  if (/(?:original\s+(?:article|source|webpage)|source\s+link|view\s+original|原文(?:链接|地址|网页)?|查看原文|阅读全文|网页原文)/i.test(text)) {
    return 'source';
  }
  return '';
}

function safeHostname(value = '') {
  try {
    return new URL(value).hostname;
  } catch {
    return '';
  }
}

function extractArticleActionLinks(document, baseUrl = '') {
  const links = [];
  const seen = new Set();
  const add = (href, role = '', label = '') => {
    const url = safeArticleActionUrl(href, baseUrl);
    const resolvedRole = role || articleActionRole(label, url);
    if (!url || !resolvedRole || seen.has(url)) return;
    seen.add(url);
    links.push({ role: resolvedRole, url });
  };

  document.querySelectorAll('meta[name], meta[property]').forEach((meta) => {
    const name = String(meta.getAttribute('name') || meta.getAttribute('property') || '').toLowerCase();
    if (name === 'citation_pdf_url') add(meta.getAttribute('content'), 'pdf');
    if (name === 'citation_fulltext_html_url') add(meta.getAttribute('content'), 'publication');
    if (name === 'citation_public_url') add(meta.getAttribute('content'), 'source');
  });
  document.querySelectorAll('link[href]').forEach((link) => {
    if (/application\/pdf/i.test(link.getAttribute('type') || '')) add(link.getAttribute('href'), 'pdf');
  });

  const collectAnchors = (root) => {
    root.querySelectorAll?.('a[href]').forEach((anchor) => {
      add(anchor.getAttribute('href'), '', anchor.textContent || anchor.getAttribute('title') || '');
    });
  };
  collectAnchors(document);
  document.querySelectorAll('script[type="text/html"], template').forEach((template) => {
    const source = template.tagName?.toLowerCase() === 'template'
      ? template.innerHTML
      : template.textContent;
    if (!source || !/<a\b/i.test(source)) return;
    collectAnchors(parseFragment(source));
  });

  if (links.length && !links.some((link) => link.role === 'source')) add(baseUrl, 'source');
  return links
    .sort((left, right) => ['pdf', 'publication', 'source'].indexOf(left.role) - ['pdf', 'publication', 'source'].indexOf(right.role))
    .slice(0, 6);
}

function contentBlocks(html, text, images, translation, actionLinks = []) {
  return sanitizedContentBlocks(sanitizeContent(html), text, images, translation, actionLinks);
}

// Private to this file. Only accept output from sanitizeContent().
function sanitizedContentBlocks(cleanHtml, text, images, translation, actionLinks = []) {
  const blocks = [];
  const seenImages = new Set();

  const pushText = (type, value) => {
    if (typeof value !== 'string' && isUnsupportedWechatOpenElement(value)) return;
    if (typeof value !== 'string') {
      const codeText = codeBlockTextFromNode(value);
      if (codeText) {
        blocks.push({
          t: 'pre',
          zh: codeText,
          en: translation?.paragraphs?.[blocks.length] || ''
        });
        return;
      }
    }
    const zh = typeof value === 'string' ? readableTextFromHtml(value) : readableTextFromNode(value);
    const richHtml = typeof value === 'string' ? '' : richHtmlFromNode(value);
    if (!zh && !richHtml) return;
    if (isEscapedImagePlaceholder(zh)) return;
    const block = {
      t: type,
      lead: blocks.length === 0 && type === 'p',
      zh,
      en: translation?.paragraphs?.[blocks.length] || ''
    };
    if (typeof value !== 'string') {
      if (richHtml) block.html = richHtml;
    }
    blocks.push(block);
  };

  const pushList = (node) => {
    const zh = readableTextFromNode(node);
    if (!zh) return;
    const html = richHtmlFromNode(node, 'outer');
    blocks.push({
      t: 'list',
      ordered: node.tagName?.toLowerCase() === 'ol',
      zh,
      html,
      en: translation?.paragraphs?.[blocks.length] || ''
    });
  };

  const pushRichBlock = (type, node) => {
    const zh = readableTextFromNode(node);
    const blockHtml = richHtmlFromNode(node, 'outer');
    if (!zh && !blockHtml) return;
    blocks.push({
      t: type,
      lead: blocks.length === 0 && type === 'html',
      zh,
      html: blockHtml,
      en: translation?.paragraphs?.[blocks.length] || ''
    });
  };

  const imageDimension = (node, primary, fallback) => {
    const raw = node?.getAttribute?.(primary) || node?.getAttribute?.(fallback) || '';
    const value = Number.parseInt(String(raw), 10);
    return Number.isSafeInteger(value) && value > 0 && value <= 100000 ? value : 0;
  };

  const pushImage = (src, node = null) => {
    if (isInlineEmojiImage(node)) return;
    if (!src || !/^https?:\/\//i.test(src) || seenImages.has(src)) return;
    seenImages.add(src);
    const width = imageDimension(node, 'width', 'w');
    const height = imageDimension(node, 'height', 'h');
    const className = String(node?.getAttribute?.('class') || '').toLowerCase();
    const theme = /(?:^|[-_\s])dark(?:$|[-_\s])/.test(className)
      ? 'dark'
      : (/(?:^|[-_\s])light(?:$|[-_\s])/.test(className) ? 'light' : '');
    blocks.push({
      t: 'img',
      src,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(theme ? { theme } : {})
    });
  };

  const hasPresentationStyle = (node) => {
    const style = node.getAttribute?.('style') || '';
    return /\b(?:color|background-color|text-align|font-weight|font-style|font-size|line-height|letter-spacing|padding|margin|border-left|border-radius)\s*:/i.test(style);
  };

  if (cleanHtml && !/[<\0]/.test(cleanHtml)) {
    pushBufferedFallback(decodeHTMLStrict(cleanHtml));
  } else if (cleanHtml) {
    const root = articleRoot(cleanHtml);
    const blockSelector = 'p, blockquote, h1, h2, h3, h4, h5, h6, pre, li, ul, ol, table, section, div';
    const blockTags = new Set(['p', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'li']);

    const walkChildren = (parent) => {
      let buffer = '';
      const flush = () => {
        pushBufferedFallback(buffer);
        buffer = '';
      };
      Array.from(parent.childNodes || []).forEach((node) => {
        if (node.nodeType === 3) {
          let value = node.textContent || '';
          if (value.trim()) {
            if (/\n$/.test(buffer)) value = value.replace(/^\s+/, '');
            buffer += value;
          }
          return;
        }
        if (node.nodeType !== 1) return;
        const tag = node.tagName.toLowerCase();
        if (tag === 'br') {
          buffer += '\n';
          return;
        }
        if (tag === 'img') {
          flush();
          pushImage(node.getAttribute('src') || '', node);
          return;
        }
        if (tag === 'figure') {
          flush();
          walkChildren(node);
          return;
        }
        if (tag === 'table') {
          flush();
          pushRichBlock('table', node);
          node.querySelectorAll('img').forEach((img) => pushImage(img.getAttribute('src') || '', img));
          return;
        }
        if (tag === 'ul' || tag === 'ol') {
          flush();
          pushList(node);
          node.querySelectorAll('img').forEach((img) => pushImage(img.getAttribute('src') || '', img));
          return;
        }
        if (tag === 'section' || tag === 'div') {
          const richText = readableTextFromNode(node);
          if (hasPresentationStyle(node) && richText.length <= 1600) {
            flush();
            pushRichBlock('html', node);
            node.querySelectorAll('img').forEach((img) => pushImage(img.getAttribute('src') || '', img));
            return;
          }
        }
        if (blockTags.has(tag)) {
          flush();
          const type = tag === 'blockquote'
            ? 'quote'
            : (tag.startsWith('h') ? tag : (tag === 'pre' && !isNaturalLanguagePreNode(node) ? 'pre' : 'p'));
          pushText(type, node);
          node.querySelectorAll('img').forEach((img) => pushImage(img.getAttribute('src') || '', img));
          return;
        }
        if (node.querySelector(blockSelector)) {
          flush();
          walkChildren(node);
          return;
        }
        const inlineText = readableTextFromNode(node);
        if (inlineText) buffer += `${buffer && !/\s$/.test(buffer) ? ' ' : ''}${inlineText}`;
        node.querySelectorAll('img').forEach((img) => {
          flush();
          pushImage(img.getAttribute('src') || '', img);
        });
      });
      flush();
    };
    walkChildren(root);
  }

  if (!blocks.some((block) => block.t !== 'img') && text) pushBufferedFallback(text);
  for (const src of images) pushImage(src);
  const actions = (Array.isArray(actionLinks) ? actionLinks : [])
    .map((link) => ({ role: String(link?.role || ''), url: safeArticleActionUrl(link?.url) }))
    .filter((link) => ['pdf', 'publication', 'source'].includes(link.role) && link.url);
  if (actions.length) blocks.push({ t: 'actions', items: actions });
  return blocks;

  function pushBufferedFallback(value) {
    const zh = normalizeReadableText(value);
    if (!zh) return;
    if (isEscapedImagePlaceholder(zh)) return;
    blocks.push({
      t: 'p',
      lead: blocks.length === 0,
      zh,
      en: translation?.paragraphs?.[blocks.length] || ''
    });
  }
}

async function fetchReadableArticleSource(url, options = {}) {
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error('文章链接不可用，无法抓取全文');
  }
  const fetched = await fetchText(url, {
    timeoutMs: options.timeoutMs || 15000,
    maxBytes: options.maxBytes || HTML_MAX_BYTES,
    signal: options.signal,
    networkPolicy: options.networkPolicy || derivedPublicPolicy()
  });
  if (!/html/i.test(fetched.contentType) && !/<html|<article|<main|<p[\s>]/i.test(fetched.text)) {
    throw new Error(`文章链接不是 HTML 页面: ${fetched.contentType || 'unknown content-type'}`);
  }
  return {
    url: fetched.url,
    requestedUrl: url,
    contentType: fetched.contentType,
    text: fetched.text
  };
}

function parseReadableArticleSource(source = {}) {
  const fetchedUrl = String(source.url || '');
  const requestedUrl = String(source.requestedUrl || fetchedUrl);
  const html = String(source.text || '');
  const { JSDOM } = require('jsdom');
  const { Readability } = require('@mozilla/readability');
  const dom = new JSDOM(html, { url: fetchedUrl });
  try {
    const linuxDoArticle = extractLinuxDoTopicArticle(dom.window.document, requestedUrl);
    if (linuxDoArticle) return { ...linuxDoArticle, fetchedUrl };
    const v2exArticle = extractV2exTopicArticle(dom.window.document, fetchedUrl);
    if (v2exArticle) return v2exArticle;

    const actionLinks = extractArticleActionLinks(dom.window.document, fetchedUrl);
    const article = new Readability(dom.window.document).parse();
    if (!article?.textContent || article.textContent.trim().length < 80) {
      throw new Error('全文提取结果过短');
    }
    const { html: contentHtml, root } = normalizeArticleImages(article.content || '', fetchedUrl);
    const images = extractImages(contentHtml, {}, fetchedUrl, root);
    return {
      title: article.title || '',
      byline: article.byline || '',
      siteName: article.siteName || '',
      text: article.textContent.replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
      contentHtml: sanitizeContent(contentHtml),
      imageUrl: images[0] || '',
      images,
      body: contentBlocks(contentHtml, article.textContent, images, null, actionLinks),
      actionLinks,
      fetchedUrl
    };
  } finally {
    dom.window.close();
  }
}

async function fetchReadableArticle(url, options = {}) {
  return parseReadableArticleSource(await fetchReadableArticleSource(url, options));
}

async function fetchText(url, timeoutOrOptions = 15000) {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('URL 缺少 http(s)://');
  }
  const options = typeof timeoutOrOptions === 'object' && timeoutOrOptions !== null
    ? timeoutOrOptions
    : { timeoutMs: timeoutOrOptions };
  const timeoutMs = options.timeoutMs || 15000;
  const controller = new AbortController();
  const externalSignal = options.signal;
  let bodyAdmission = null;
  const abortFromExternal = () => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener?.('abort', abortFromExternal, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { ...FETCH_HEADERS, ...(options.headers || {}) };
    const networkPolicy = options.networkPolicy || derivedPublicPolicy();
    const useNetworkClient = !options.fetchImpl && typeof options.networkClient?.fetchBounded === 'function';
    const response = useNetworkClient
      ? await options.networkClient.fetchBounded({
        url,
        method: 'GET',
        maxRedirects: options.maxRedirects,
        headers,
        signal: controller.signal,
        policy: networkPolicy,
        timeoutMs,
        maxDecodedBytes: options.maxBytes || HTML_MAX_BYTES,
        maxEncodedBytes: options.maxBytes || HTML_MAX_BYTES,
        acquireBodyAdmission: options.acquireBodyAdmission
      })
      : await fetchWithPolicy(url, {
        maxRedirects: options.maxRedirects,
        headers,
        signal: controller.signal,
        policy: networkPolicy,
        lookup: options.lookup,
        fetchImpl: options.fetchImpl,
        systemProxyTransport: options.systemProxyTransport
      });
    if (useNetworkClient) bodyAdmission = response.parserAdmission || null;
    const etag = sanitizeHeaderValue(responseHeader(response.headers, 'etag'));
    const lastModified = sanitizeHeaderValue(responseHeader(response.headers, 'last-modified'));
    if (Number(response.status) === 304) {
      if (!useNetworkClient) discardResponseBody(response);
      bodyAdmission?.release?.();
      bodyAdmission = null;
      return {
        url: response.url,
        status: 304,
        notModified: true,
        contentType: '',
        charset: '',
        text: '',
        etag,
        lastModified,
        network: response.network
      };
    }
    if (!response.ok) {
      const status = Number(response.status) || 0;
      const retryAfter = responseHeader(response.headers, 'retry-after');
      if (!useNetworkClient) discardResponseBody(response);
      bodyAdmission?.release?.();
      bodyAdmission = null;
      const error = new Error(`HTTP ${status || response.status}`);
      error.code = status ? `HTTP_${status}` : 'HTTP_ERROR';
      error.status = status;
      error.retryAfterMs = parseRetryAfterMs(retryAfter, Date.now());
      throw error;
    }
    if (!useNetworkClient && typeof options.acquireBodyAdmission === 'function') {
      try {
        bodyAdmission = await options.acquireBodyAdmission();
      } catch (error) {
        discardResponseBody(response);
        throw error;
      }
    }
    let buffer;
    if (useNetworkClient) {
      buffer = Buffer.from(response.body || new ArrayBuffer(0));
    } else {
      try {
        buffer = await readBufferBounded(response, options.maxBytes || HTML_MAX_BYTES);
      } catch (error) {
        bodyAdmission?.release?.();
        bodyAdmission = null;
        throw error;
      }
    }
    const contentType = responseHeader(response.headers, 'content-type');
    const result = {
      url: response.url,
      status: response.status,
      contentType,
      ...(options.checkForumSession ? { loggedIn: responseHeader(response.headers, 'discourse-logged-in') } : {}),
      etag,
      lastModified,
      network: response.network
    };
    if (options.transferBody) {
      return { ...result, body: transferableBody(buffer), parserAdmission: bodyAdmission };
    }
    bodyAdmission?.release?.();
    bodyAdmission = null;
    const decoded = decodeTextBuffer(buffer, contentType);
    return { ...result, charset: decoded.charset, text: decoded.text };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener?.('abort', abortFromExternal);
  }
}

function transferableBody(buffer) {
  if (buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength) return buffer.buffer;
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function imageReferrer(referrer, target) {
  let source;
  let destination;
  try {
    source = new URL(String(referrer || ''));
    destination = new URL(String(target || ''));
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(source.protocol) || !['http:', 'https:'].includes(destination.protocol)) return '';
  if (source.protocol === 'https:' && destination.protocol === 'http:') return '';
  if (source.origin !== destination.origin) return `${source.origin}/`;
  source.username = '';
  source.password = '';
  source.hash = '';
  return source.toString();
}

async function fetchImageDataUrl(url, options = {}) {
  const source = normalizeAssetUrl(url);
  if (!/^https?:\/\//i.test(source)) {
    const error = new Error('图片 URL 缺少 http(s)://');
    error.code = 'IMAGE_URL_INVALID';
    throw error;
  }
  const controller = new AbortController();
  const externalSignal = options.signal;
  const abortFromExternal = () => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener?.('abort', abortFromExternal, { once: true });
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 12000);
  const userAgent = String(options.userAgent || IMAGE_HEADERS['user-agent'])
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 512);
  const headers = { ...IMAGE_HEADERS, 'user-agent': userAgent || IMAGE_HEADERS['user-agent'] };
  const referrer = imageReferrer(options.referrer, source);
  if (referrer) headers.referer = referrer;
  try {
    const response = await fetchWithPolicy(source, {
      headers,
      signal: controller.signal,
      policy: options.networkPolicy || derivedPublicPolicy(),
      lookup: options.lookup,
      fetchImpl: options.fetchImpl,
      systemProxyTransport: options.systemProxyTransport
    });
    if (!response.ok) {
      discardResponseBody(response);
      const error = new Error(`HTTP ${response.status}`);
      error.code = `IMAGE_HTTP_${response.status}`;
      throw error;
    }
    const responseUrl = response.url || source;
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (/^(?:text\/html|application\/(?:xhtml\+xml|xml)|text\/xml)(?:\s*;|$)/.test(contentType)) {
      discardResponseBody(response);
      const error = new Error('响应不是图片');
      error.code = 'IMAGE_MIME_INVALID';
      throw error;
    }
    const maxBytes = Math.max(256 * 1024, Math.min(Number(options.maxBytes) || IMAGE_MAX_BYTES, IMAGE_MAX_BYTES));
    const buffer = await readBufferBounded(response, maxBytes);
    if (!buffer.length) {
      const error = new Error('图片为空');
      error.code = 'IMAGE_EMPTY';
      throw error;
    }
    const mime = iconMimeFromBuffer(buffer);
    if (!mime) {
      const error = new Error('响应不是图片');
      error.code = 'IMAGE_MIME_INVALID';
      throw error;
    }
    return {
      url: responseUrl,
      mime,
      size: buffer.length,
      dataUrl: `data:${mime};base64,${buffer.toString('base64')}`
    };
  } catch (error) {
    if (error?.name === 'AbortError' || controller.signal.aborted) {
      const wrapped = new Error('图片网络请求超时');
      wrapped.code = 'IMAGE_TIMEOUT';
      throw wrapped;
    }
    if (error?.code) throw error;
    const wrapped = new Error(error?.message || '图片网络请求失败');
    wrapped.code = 'IMAGE_NETWORK_FAILED';
    throw wrapped;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener?.('abort', abortFromExternal);
  }
}

function resolveWeiboFeedInput(input, parsed) {
  const path = parsed.pathname;
  if ((parsed.hostname === 's.weibo.com' && /^\/top\/summary\/?$/.test(path))
      || /^\/(?:hot\/search|hotsearch)\/?$/.test(path)
      || (parsed.hostname === 'm.weibo.cn' && path === '/p/index' && parsed.searchParams.get('containerid') === '106003type=25&t=3&disable_hot=1&filter_type=realtimehot')) {
    return withResolvedFeed(input, {
      xmlUrl: rssHubUrl('/weibo/search/hot'), htmlUrl: 'https://s.weibo.com/top/summary', type: 'articles'
    });
  }
  const uid = path.match(/^\/(?:u\/|profile\/)?(\d{1,20})(?:\/|$)/)?.[1]
    || path.match(/^\/p\/100505(\d{1,20})(?:\/|$)/)?.[1]
    || (parsed.searchParams.get('type') === 'uid' && parsed.searchParams.get('value'))
    || parsed.searchParams.get('uid');
  if (!uid || !/^\d{1,20}$/.test(uid)) throw new Error('无法识别微博 UID，请粘贴数字主页地址，例如 https://weibo.com/u/1234567890');
  return withResolvedFeed(input, {
    xmlUrl: rssHubUrl(`/weibo/user/${uid}`), htmlUrl: `https://weibo.com/u/${uid}`, type: 'articles'
  });
}

async function resolveFeedInput(input = {}, options = {}) {
  const initialUrl = input.xmlUrl || input.url || '';
  const [first] = splitTargets(initialUrl);
  const rawUrl = platformUrl(first) ? first : initialUrl;
  if (!rawUrl) return input;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return input;
  }
  const host = parsed.hostname.toLowerCase();
  const direct = options.mainlandMode && nativePublisherFeed(parsed);
  if (direct) return withResolvedFeed(input, { xmlUrl: direct.url, htmlUrl: parsed.href, title: direct.title });
  if (platformUrl(rawUrl) && !isFeedPath(parsed.pathname)) {
    // Never turn share parameters, titles or temporary access tokens into
    // subscription names. Preserve an explicit user-provided title.
    const clean = safeSubscriptionInput(input, rawUrl);
    if (isDomain(host, 'bilibili.com') || isDomain(host, 'b23.tv')) return resolveBilibiliFeedInput(clean, parsed, rawUrl, options);
    if (host === 'mp.weixin.qq.com') return resolveWechatFeedInput(clean, rawUrl, options);
    if (isDomain(host, 'xiaohongshu.com') || isDomain(host, 'xhslink.com')) return resolveXiaohongshuFeedInput(clean, parsed, rawUrl, options);
    if (isDomain(host, 'zhihu.com')) return resolveZhihuFeedInput(clean, parsed, rawUrl, options);
    if (isDomain(host, 'weibo.com') || isDomain(host, 'weibo.cn')) return resolveWeiboFeedInput(clean, parsed);
  }
  if (isDomain(host, 'youtube.com') || host === 'youtu.be') return resolveYoutubeFeedInput(input, parsed, rawUrl, options);
  if (isDomain(host, 'twitter.com') || isDomain(host, 'x.com')) return resolveTwitterFeedInput(input, parsed, rawUrl);
  return input;
}

async function parseFoloFeedUrl(url, options = {}) {
  const share = parseFoloShareUrl(url);
  if (!share) return null;
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 15000);
  const deadline = Number.isFinite(options.deadline) ? options.deadline : Date.now() + timeoutMs;
  const remainingTimeout = () => {
    if (options.signal?.aborted || Date.now() >= deadline) throw feedAbortError();
    return Math.max(1, deadline - Date.now());
  };
  const apiUrl = new URL('https://api.folo.is/feeds');
  apiUrl.searchParams.set('id', share.id);
  apiUrl.searchParams.set('entriesLimit', String(options.limit || 30));
  const fallbackApiUrl = new URL('https://api.folo.is/feeds');
  fallbackApiUrl.searchParams.set('id', share.id);
  let fetched;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const targetUrl = attempt === 1 && /HTTP 422/.test(lastError?.message || '') ? fallbackApiUrl : apiUrl;
      fetched = await fetchText(targetUrl.toString(), {
        timeoutMs: remainingTimeout(),
        maxBytes: FEED_MAX_BYTES,
        transferBody: true,
        signal: options.signal,
        networkClient: options.networkClient,
        fetchImpl: options.fetchImpl,
        acquireBodyAdmission: () => acquireFeedParserAdmission({
          byteSize: FEED_MAX_BYTES,
          maxConcurrency: options.maxConcurrency,
          signal: options.signal,
          timeoutMs: remainingTimeout()
        })
      });
      break;
    } catch (error) {
      if (options.signal?.aborted || Date.now() >= deadline) throw feedAbortError();
      lastError = error;
    }
  }
  if (!fetched) throw lastError;
  remainingTimeout();
  if (typeof options.beforeParse === 'function') await options.beforeParse();
  remainingTimeout();
  const workerFetched = { url: fetched.url, contentType: fetched.contentType };
  const transferList = [];
  if (fetched.body instanceof ArrayBuffer) {
    workerFetched.body = fetched.body;
    transferList.push(fetched.body);
  } else {
    workerFetched.text = fetched.text;
  }
  let parsed;
  try {
    for (;;) {
      try {
        parsed = await parseFeedInWorker({
          fetched: workerFetched,
          options: { kind: 'folo', share, shareUrl: url, limit: options.limit }
        }, {
          signal: options.signal,
          timeoutMs: remainingTimeout(),
          transferList,
          maxConcurrency: options.maxConcurrency,
          waitForCapacity: true,
          admission: fetched.parserAdmission,
          beforeResultChunk: options.beforeResultChunk,
          onResultRecordDecoded: options.onResultRecordDecoded
        });
        break;
      } catch (error) {
        if (error?.code !== 'FEED_PARSER_ADMISSION_FULL' || fetched.parserAdmission) throw error;
        await waitForParserAdmissionRetry(options.signal);
        remainingTimeout();
      }
    }
  } finally {
    fetched.parserAdmission?.release?.();
  }
  remainingTimeout();
  const icon = options.fetchIcon
    ? await resolveFeedIcon({
      feed: { image: parsed.fallbackIconUrl, iconUrl: parsed.fallbackIconUrl },
      feedUrl: url,
      htmlUrl: parsed.htmlUrl || url,
      timeoutMs: Math.min(options.iconTimeoutMs || timeoutMs, 5000),
      userAgent: options.imageUserAgent || '',
      signal: options.signal,
      deadline,
      networkClient: options.networkClient,
      fetchImpl: options.fetchImpl
    })
    : { iconUrl: parsed.fallbackIconUrl || '', iconSourceUrl: parsed.fallbackIconUrl || '' };
  return {
    title: parsed.title || url,
    htmlUrl: parsed.htmlUrl || url,
    iconUrl: icon.iconUrl || parsed.fallbackIconUrl || '',
    iconSourceUrl: icon.iconSourceUrl || parsed.fallbackIconUrl || '',
    entries: parsed.entries
  };
}

function parseJsonFeed(feedUrl, text) {
  const parsed = JSON.parse(text);
  return {
    title: parsed.title || feedUrl,
    link: parsed.home_page_url || parsed.feed_url || feedUrl,
    iconUrl: parsed.icon || parsed.favicon || '',
    items: (parsed.items || []).map((item) => ({
      title: item.title || item.summary || item.url,
      link: item.url || item.external_url || '',
      guid: item.id,
      pubDate: item.date_published || item.date_modified,
      isoDate: item.date_published || item.date_modified,
      updatedAt: item.date_modified || item.date_published || '',
      author: item.author?.name || '',
      content: item.content_html || item.content_text || '',
      contentSnippet: item.summary || item.content_text || '',
      enclosures: (item.attachments || []).map((attachment) => ({
        url: attachment.url,
        type: attachment.mime_type,
        length: attachment.size_in_bytes,
        duration: attachment.duration_in_seconds
      })),
      enclosure: item.attachments?.[0] ? {
        url: item.attachments[0].url,
        type: item.attachments[0].mime_type,
        length: item.attachments[0].size_in_bytes,
        duration: item.attachments[0].duration_in_seconds
      } : undefined
    }))
  };
}

async function fetchCaptions(videoId, options = {}) {
  if (!videoId) return [];
  const timeoutMs = Math.max(1, Math.min(Number(options.timeoutMs) || 8000, 8000));
  const deadline = Number.isFinite(options.deadline) ? options.deadline : Date.now() + timeoutMs;
  const requestOptions = () => {
    if (options.signal?.aborted || Date.now() >= deadline) throw feedAbortError();
    return {
      timeoutMs: Math.max(1, Math.min(timeoutMs, deadline - Date.now())),
      signal: options.signal,
      networkClient: options.networkClient,
      fetchImpl: options.fetchImpl
    };
  };
  try {
    const list = await fetchText(`https://video.google.com/timedtext?type=list&v=${encodeURIComponent(videoId)}`, requestOptions());
    const tracks = [...list.text.matchAll(/<track[^>]+>/g)].map((match) => match[0]);
    const first = tracks[0];
    if (!first) return [];
    const lang = first.match(/lang_code="([^"]+)"/)?.[1] || 'en';
    const name = first.match(/name="([^"]*)"/)?.[1] || '';
    const caption = await fetchText(`https://video.google.com/timedtext?v=${encodeURIComponent(videoId)}&lang=${encodeURIComponent(lang)}&name=${encodeURIComponent(name)}&fmt=vtt`, requestOptions());
    return [{
      language: lang,
      label: name || lang,
      text: caption.text.replace(/<[^>]+>/g, '').trim().slice(0, 4000)
    }];
  } catch {
    if (options.signal?.aborted || Date.now() >= deadline) throw feedAbortError();
    return [];
  }
}

function discoverFeedCandidates(html, pageUrl, limit = FEED_DISCOVERY_MAX_CANDIDATES) {
  const candidates = [];
  const seen = new Set();
  let document;
  try {
    document = parseFragment(String(html || ''));
  } catch {
    return candidates;
  }
  const maxCandidates = Math.max(0, Math.min(FEED_DISCOVERY_MAX_CANDIDATES, Number(limit) || 0));
  if (!maxCandidates) return candidates;
  for (const link of document.querySelectorAll('link[href]')) {
    const rel = String(link.getAttribute('rel') || '').toLowerCase().split(/\s+/).filter(Boolean);
    const type = String(link.getAttribute('type') || '').toLowerCase().split(';', 1)[0].trim();
    if (!rel.includes('alternate') || !FEED_DISCOVERY_TYPES.has(type)) continue;
    let candidate;
    try {
      candidate = new URL(link.getAttribute('href'), pageUrl);
    } catch {
      continue;
    }
    if (!['http:', 'https:'].includes(candidate.protocol) || candidate.username || candidate.password) continue;
    candidate.hash = '';
    const normalized = candidate.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    candidates.push(normalized);
    if (candidates.length >= maxCandidates) break;
  }
  return candidates;
}

function isHtmlFeedDiscoveryDocument(fetched) {
  const contentType = String(fetched?.contentType || '').toLowerCase();
  if (/^(?:text\/html|application\/xhtml\+xml)\b/.test(contentType)) return true;
  return /^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(String(fetched?.text || ''));
}

async function parseFetchedFeedContent(fetched, options = {}) {
  if (options.kind === 'folo') return parseFoloFetchedFeedContent(fetched, options);
  const contentType = String(fetched.contentType || '');
  const text = typeof fetched.text === 'string'
    ? fetched.text
    : decodeTextBuffer(fetched.body, contentType).text;
  const trimmed = text.trim();
  const looksJson = contentType.includes('json') || trimmed.startsWith('{');
  const looksFeed = looksJson || /<(rss|feed|rdf:RDF|opml)\b/i.test(trimmed);
  if (!looksFeed) {
    if (isLoginPage(trimmed, fetched.url)) {
      throw Object.assign(new Error('FEED_LOGIN_REQUIRED'), { code: 'FEED_LOGIN_REQUIRED' });
    }
    const error = new Error(`响应不是可解析的 RSS/Atom/JSON Feed: ${contentType || 'unknown content-type'}`);
    if (isHtmlFeedDiscoveryDocument({ contentType, text })) error.feedCandidates = discoverFeedCandidates(text, fetched.url);
    throw error;
  }
  let feed;
  try {
    feed = looksJson ? parseJsonFeed(fetched.url, text) : await parser.parseString(text);
  } catch (error) {
    if (isHtmlFeedDiscoveryDocument({ contentType, text })) error.feedCandidates = discoverFeedCandidates(text, fetched.url);
    throw error;
  }
  const htmlUrl = feed.link || fetched.url;
  const feedUrl = fetched.url;
  const identityFeedUrl = options.identityFeedUrl || feedUrl;
  const declaredIconUrl = feedIconCandidates(feed, htmlUrl)[0] || '';
  const entries = [];
  let outputBytes = 0;
  const captionTargets = [];
  for (const rawItem of (feed.items || []).slice(0, options.limit || 30)) {
    const item = {
      ...rawItem,
      guid: feedScalar(rawItem.guid),
      id: feedScalar(rawItem.id),
      link: feedScalar(rawItem.link),
      title: feedScalar(rawItem.title)
    };
    const sourceHtml = item.contentEncoded || item['content:encoded'] || item.content || item.summary || item.contentSnippet || '';
    if (Buffer.byteLength(String(sourceHtml)) > FEED_ENTRY_MAX_OUTPUT_BYTES) {
      const error = new Error('Feed entry exceeds parser output limit');
      error.code = 'FEED_PARSER_ENTRY_TOO_LARGE';
      throw error;
    }
    const feedContentWasEscaped = hasEscapedFeedHtmlStructure(sourceHtml);
    const { html: rawHtml, root } = normalizeArticleImages(normalizeFeedHtml(sourceHtml), item.link || htmlUrl || fetched.url);
    const html = sanitizeContent(rawHtml);
    const text = stripHtml(rawHtml || item.contentSnippet || item.title || '');
    const images = extractImages(rawHtml, item, item.link || htmlUrl || fetched.url, root);
    const videoId = getYoutubeVideoId(item);
    const type = detectType(identityFeedUrl, item, rawHtml, images);
    const media = [];
    const mediaBaseUrl = item.link || htmlUrl || fetched.url;
    const enclosures = itemEnclosureCandidates(item, mediaBaseUrl);
    const mediaContent = itemMediaContentCandidates(item, mediaBaseUrl);
    const candidates = [...enclosures, ...mediaContent];
    const videoMedia = candidates.find((candidate) => mediaCandidateKind(candidate) === 'videos');
    const audioMedia = candidates.find((candidate) => mediaCandidateKind(candidate) === 'audio');
    for (const candidate of candidates) {
      if (media.some((existing) => existing.url === candidate.url)) continue;
      const kind = mediaCandidateKind(candidate);
      media.push({
        url: candidate.url,
        type: candidate.type || candidate.medium || '',
        role: kind === 'videos' ? 'video' : (kind === 'audio' ? 'audio' : (kind === 'pictures' ? 'image' : candidate.source)),
        length: candidate.length,
        duration: candidate.duration || (kind === 'audio' ? item.itunesDuration || '' : '')
      });
    }
    for (const image of images) {
      if (!media.some((candidate) => candidate.url === image)) media.push({ url: image, type: 'image', role: 'image' });
    }
    const videoUrl = videoMedia?.url
      || (getYoutubeVideoId(item) || getBilibiliVideoId(item) || isPlayableDirectVideoUrl(item.link) ? item.link : '');
    const audio = audioMedia;
    const publishedAtSource = item.isoDate || item.pubDate || '';
    const updatedAtSource = item.updatedAt || item.updated || item.updatedDate || item.date_modified || publishedAtSource;
    const publishedAt = publishedAtSource || new Date().toISOString();
    const entry = {
      id: stableId(`${identityFeedUrl}:${item.guid || item.id || ''}:${item.link || ''}:${item.title || ''}`),
      title: item.title || '(无标题)',
      link: item.link || '',
      author: item.creator || item.author || feed.title || '',
      publishedAt,
      publishedAtInferred: !publishedAtSource,
      updatedAt: updatedAtSource || publishedAt,
      updatedAtInferred: !updatedAtSource,
      summary: textExcerpt(readableTextFromHtml(item.contentSnippet || '') || text),
      contentHtml: html,
      text,
      imageUrl: images[0] || (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : ''),
      media,
      type,
      sourceTitle: feed.title || '',
      videoUrl: type === 'videos' ? videoUrl : '',
      audioUrl: type === 'audio' ? audio?.url || '' : '',
      audioMime: type === 'audio' ? audio?.type || audio?.medium || '' : '',
      audioBytes: type === 'audio' ? Math.max(0, Number(audio?.length) || 0) : 0,
      embedUrl: type === 'videos' ? makeEmbedUrl(videoUrl) : '',
      duration: type === 'audio' ? String(item.itunesDuration ?? audio?.duration ?? '') : '',
      subtitles: [],
      subtitleStatus: type === 'videos' ? 'missing' : '',
      feedContentWasEscaped,
      fullTextStatus: 'feed',
      body: sanitizedContentBlocks(html, text, images)
    };
    if (isIntentionallyBodylessEntry(entry)) entry.bodyExpected = false;
    const entryBytes = Buffer.byteLength(JSON.stringify(entry));
    if (entryBytes > FEED_ENTRY_MAX_OUTPUT_BYTES) {
      const error = new Error('Feed entry exceeds parser output limit');
      error.code = 'FEED_PARSER_ENTRY_TOO_LARGE';
      throw error;
    }
    outputBytes += entryBytes;
    if (outputBytes > FEED_TOTAL_MAX_OUTPUT_BYTES) {
      const error = new Error('Feed exceeds parser output limit');
      error.code = 'FEED_PARSER_OUTPUT_TOO_LARGE';
      throw error;
    }
    entries.push(entry);
    // Let closed DOM windows release queued jobs before constructing the next article.
    await new Promise((resolve) => setImmediate(resolve));
    if (options.fetchSubtitles && videoId) captionTargets.push({ entryIndex: entries.length - 1, videoId });
  }
  return {
    title: feed.title || feedUrl,
    declaredType: declaredFeedView(feed, text),
    feedUrl,
    htmlUrl,
    iconFeed: {
      icon: feed.icon,
      logo: feed.logo,
      image: feed.image,
      itunesImage: feed.itunesImage,
      itunes: feed.itunes,
      favicon: feed.favicon,
      iconUrl: feed.iconUrl
    },
    declaredIconUrl,
    fallbackIconUrl: feed.iconUrl || '',
    entries,
    captionTargets
  };
}

function waitForParserAdmissionRetry(signal) {
  if (signal?.aborted) {
    const error = new Error('Feed request aborted');
    error.name = 'AbortError';
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => {
      const error = new Error('Feed request aborted');
      error.name = 'AbortError';
      finish(error);
    };
    timer = setTimeout(() => finish(), FEED_PARSER_ADMISSION_RETRY_MS);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

async function parseFetchedFeed(fetched, options = {}) {
  const workerFetched = { url: fetched.url, contentType: fetched.contentType };
  const transferList = [];
  if (fetched.body instanceof ArrayBuffer) {
    workerFetched.body = fetched.body;
    transferList.push(fetched.body);
  } else {
    workerFetched.text = fetched.text;
  }
  let parsed;
  for (;;) {
    try {
      parsed = await parseFeedInWorker({
        fetched: workerFetched,
        options: {
          identityFeedUrl: options.identityFeedUrl,
          limit: options.limit,
          fetchSubtitles: !!options.fetchSubtitles
        }
      }, {
        signal: options.signal,
        transferList,
        maxConcurrency: options.maxConcurrency,
        waitForCapacity: true,
        admission: fetched.parserAdmission,
        beforeResultChunk: options.beforeResultChunk,
        onResultRecordDecoded: options.onResultRecordDecoded
      });
      break;
    } catch (error) {
      if (error?.code !== 'FEED_PARSER_ADMISSION_FULL') throw error;
      if (fetched.parserAdmission) throw error;
      await waitForParserAdmissionRetry(options.signal);
    }
  }
  const childNetworkPolicy = childPolicyFromFetch(fetched, parsed.feedUrl);
  const icon = options.fetchIcon !== false
    ? await resolveFeedIcon({
      feed: parsed.iconFeed,
      feedUrl: parsed.feedUrl,
      htmlUrl: parsed.htmlUrl,
      fetchedUrl: fetched.url,
      timeoutMs: Math.min(options.iconTimeoutMs || options.timeoutMs || 15000, 5000),
      networkPolicy: childNetworkPolicy,
      userAgent: options.imageUserAgent || '',
      signal: options.signal,
      deadline: options.deadline,
      networkClient: options.networkClient,
      fetchImpl: options.fetchImpl
    })
    : { iconUrl: parsed.declaredIconUrl, iconSourceUrl: parsed.declaredIconUrl };
  const entries = parsed.entries;
  const captionTargets = parsed.captionTargets;
  if (captionTargets.length) {
    await mapWithConcurrency(captionTargets, 3, async ({ entryIndex, videoId }) => {
      const subtitles = await fetchCaptions(videoId, {
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        deadline: options.deadline,
        networkClient: options.networkClient,
        fetchImpl: options.fetchImpl
      });
      const entry = entries[entryIndex];
      entry.subtitles = subtitles;
      entry.subtitleStatus = subtitles.length ? 'available' : 'missing';
    });
  }
  return {
    title: parsed.title,
    declaredType: parsed.declaredType || '',
    feedUrl: parsed.feedUrl,
    htmlUrl: parsed.htmlUrl,
    iconUrl: icon.iconUrl || parsed.fallbackIconUrl,
    iconSourceUrl: icon.iconSourceUrl || parsed.fallbackIconUrl,
    entries
  };
}

function isLoginPage(text, url = '') {
  const html = String(text || '').slice(0, 65536);
  if (!/<(?:!doctype html|html|form|title)\b/i.test(html)) return false;
  return /<input\b[^>]*\btype\s*=\s*['"]?password\b/i.test(html)
    || /<title[^>]*>\s*(?:登录|请先登录|sign in|log in|login)/i.test(html)
    || /\/(?:sign[-_]?in|log[-_]?in)(?:[/?#.]|$)/i.test(url);
}

async function parseFeedUrl(url, options = {}) {
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 60000);
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const abortFromExternal = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener?.('abort', abortFromExternal, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const assertWithinBudget = () => {
    if (Date.now() < deadline && !controller.signal.aborted) return;
    const error = new Error('Feed request aborted');
    error.name = 'AbortError';
    throw error;
  };
  const fetchWithinBudget = (target, networkPolicy, requestHeaders = options.requestHeaders || {}) => {
    const remainingMs = deadline - Date.now();
    assertWithinBudget();
    return fetchText(target, {
      timeoutMs: remainingMs,
      maxBytes: FEED_MAX_BYTES,
      transferBody: true,
      signal: controller.signal,
      networkPolicy,
      headers: requestHeaders,
      networkClient: options.networkClient,
      fetchImpl: options.fetchImpl,
      acquireBodyAdmission: () => acquireFeedParserAdmission({
        byteSize: FEED_MAX_BYTES,
        maxConcurrency: options.maxConcurrency,
        signal: controller.signal
      })
    });
  };
  const parseWithinBudget = async (fetched, parseOptions) => {
    try {
      assertWithinBudget();
      if (typeof options.beforeParse === 'function') await options.beforeParse();
      assertWithinBudget();
      return await parseFetchedFeed(fetched, {
        ...parseOptions,
        timeoutMs: Math.max(1, deadline - Date.now()),
        deadline,
        signal: controller.signal
      });
    } finally {
      fetched.parserAdmission?.release?.();
    }
  };
  try {
    const foloFeed = await parseFoloFeedUrl(url, {
      ...options,
      timeoutMs,
      deadline,
      signal: controller.signal
    });
    if (foloFeed) {
      assertWithinBudget();
      return { ...foloFeed, feedUrl: foloFeed.feedUrl || url, discoveredFromHtml: false };
    }
    const fetched = await fetchWithinBudget(url, options.networkPolicy || explicitFeedRootPolicy(url));
    if (fetched.notModified) {
      return {
        feedUrl: fetched.url || url,
        htmlUrl: '',
        iconUrl: '',
        iconSourceUrl: '',
        entries: [],
        discoveredFromHtml: false,
        notModified: true,
        status: fetched.status,
        etag: fetched.etag || '',
        lastModified: fetched.lastModified || '',
        canonicalFeedUrl: fetched.url || url
      };
    }
    try {
      const parsed = await parseWithinBudget(fetched, { ...options, identityFeedUrl: options.identityFeedUrl || url });
      assertWithinBudget();
      return {
        ...parsed,
        discoveredFromHtml: false,
        notModified: false,
        status: fetched.status,
        etag: fetched.etag || '',
        lastModified: fetched.lastModified || ''
      };
    } catch (directError) {
      if (options.allowDiscovery === false) throw directError;
      const candidates = Array.isArray(directError.feedCandidates) ? directError.feedCandidates : [];
      if (!candidates.length) throw directError;
      const candidatePolicy = childPolicyFromFetch(fetched, url);
      for (const candidate of candidates) {
        try {
          const candidateFetched = await fetchWithinBudget(candidate, candidatePolicy, {});
          if (candidateFetched.notModified) continue;
          const parsed = await parseWithinBudget(candidateFetched, options);
          assertWithinBudget();
          return {
            ...parsed,
            discoveredFromHtml: true,
            notModified: false,
            status: candidateFetched.status,
            etag: candidateFetched.etag || '',
            lastModified: candidateFetched.lastModified || ''
          };
        } catch (error) {
          if (controller.signal.aborted || error?.name === 'AbortError') throw error;
        }
      }
      throw directError;
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener?.('abort', abortFromExternal);
  }
}

function comparableEntryText(value = '') {
  const source = String(value || '');
  const text = /[<&]/.test(source)
    ? decodeInlineHtmlText(stripHtml(source))
      .replace(/&nbsp;/gi, ' ')
      .replace(/&#(x?[\da-f]+);/gi, (_match, code) => {
        const value = Number.parseInt(code.replace(/^x/i, ''), /^x/i.test(code) ? 16 : 10);
        return Number.isFinite(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '';
      })
    : source;
  return text
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .trim();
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
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep the encoded pathname when a publisher emits malformed escapes.
  }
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

module.exports = {
  isLoginPage,
  parseFetchedFeed,
  parseFeedUrl,
  parseFetchedFeedContent,
  discoverFeedCandidates,
  decodeTextBuffer,
  parseFoloShareUrl,
  parseFoloFeedUrl,
  resolveFeedInput,
  fetchReadableArticle,
  fetchReadableArticleSource,
  parseReadableArticleSource,
  resolveFeedIcon,
  isValidIconDataUrl,
  sanitizeContent,
  stripHtml,
  textExcerpt,
  extractImages,
  normalizeAssetUrl,
  hasEscapedFeedHtmlStructure,
  normalizeFeedHtml,
  isEscapedImagePlaceholder,
  isNaturalLanguagePreText,
  isUnsupportedWechatOpenBlock,
  contentBlocks,
  extractArticleActionLinks,
  readableTextFromHtml,
  plainTextExcerptFromHtml,
  isIntentionallyBodylessEntry,
  fetchText,
  fetchImageDataUrl
};
