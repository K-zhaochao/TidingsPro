const { Readable } = require('node:stream');
const sanitizeHtml = require('sanitize-html');
const {
  normalizeAssetUrl,
  normalizeFeedHtml
} = require('./feed-service');
const { childPolicyForRoot, fetchWithPolicy, discardResponseBody } = require('./network-policy');
const { subscriptionChildPolicy } = require('./mainland-network');
const {
  safeReadableToWeb,
  cancelWebReaderSafely,
  cancelWebStreamSafely,
  responseStreamTracker
} = require('./response-stream-guard');

const MAX_ACTIVE_MEDIA_STREAMS = 6;
const MAX_ACTIVE_IMAGE_STREAMS = 8;
const MAX_ACTIVE_ARTICLE_IMAGE_STREAMS = 3;
const MAX_ACTIVE_SCOPE_IMAGE_STREAMS = 4;
const MAX_ACTIVE_BACKGROUND_IMAGE_STREAMS = 1;
const MAX_QUEUED_IMAGE_REQUESTS = 96;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 16384;
const MAX_IMAGE_PIXELS = 40 * 1000 * 1000;
const MAX_IMAGE_HEADER_BYTES = 256 * 1024;
const MAX_GIF_FRAMES = 256;
const MAX_GIF_DECODED_PIXELS = 80 * 1000 * 1000;
const MAX_IMAGE_CACHE_ENTRIES = 24;
const MAX_IMAGE_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const IMAGE_OUTPUT_CHUNK_BYTES = 32 * 1024;
const MEDIA_HEADER_TIMEOUT_MS = 12000;
const MEDIA_BODY_IDLE_TIMEOUT_MS = 30000;
const IMAGE_BODY_IDLE_TIMEOUT_MS = 5000;
const IMAGE_BODY_TIMEOUT_MS = 30000;
const RESPONSE_BODY_CLEANUP_TIMEOUT_MS = 1000;
const IMAGE_TRANSIENT_RETRY_DELAY_MS = 400;
const entryImageSourceCache = new WeakMap();
const serviceEntryIndexCache = new WeakMap();
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const SAFE_SVG_TAGS = [
  'svg', 'g', 'defs', 'title', 'desc', 'path', 'rect', 'circle', 'ellipse',
  'line', 'polyline', 'polygon', 'text', 'tspan', 'linearGradient',
  'radialGradient', 'stop', 'clipPath', 'mask', 'pattern', 'marker', 'symbol', 'use',
  'filter', 'feGaussianBlur'
];
const SAFE_SVG_ATTRIBUTES = [
  'xmlns', 'xmlns:xlink', 'viewBox', 'preserveAspectRatio', 'width', 'height',
  'id', 'class', 'role', 'aria-label', 'aria-hidden', 'x', 'y', 'x1', 'x2',
  'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'transform',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset',
  'opacity', 'offset', 'stop-color', 'stop-opacity', 'font-family', 'font-size',
  'font-style', 'font-weight', 'text-anchor', 'dominant-baseline', 'clip-path',
  'mask', 'gradientUnits', 'gradientTransform', 'spreadMethod', 'patternUnits',
  'patternContentUnits', 'patternTransform', 'markerWidth', 'markerHeight',
  'refX', 'refY', 'orient', 'href', 'xlink:href', 'filter', 'filterUnits',
  'primitiveUnits', 'stdDeviation', 'in', 'result', 'color-interpolation-filters'
];
const SAFE_SVG_TAG_NAMES = new Set(SAFE_SVG_TAGS.map((value) => value.toLowerCase()));
const SAFE_SVG_ATTRIBUTE_NAMES = new Set(SAFE_SVG_ATTRIBUTES.map((value) => value.toLowerCase()));
const BLOCKED_SVG_TAG_NAMES = new Set([
  'script', 'foreignobject', 'iframe', 'object', 'embed', 'image', 'audio', 'video'
]);

function mediaError(message, status = 403) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function mediaRequestTarget(requestUrl, service, hydratedEntry = null) {
  const url = new URL(requestUrl);
  if (url.protocol !== 'tidings-media:' || url.hostname !== 'stream') throw mediaError('Invalid media request');
  const entryId = decodeURIComponent(url.pathname.replace(/^\//, ''));
  const source = normalizeAssetUrl(url.searchParams.get('url') || '');
  const projectedEntry = resolveServiceEntryById(service, entryId);
  const entry = projectedEntry && hydratedEntry?.id === projectedEntry.id ? hydratedEntry : projectedEntry;
  const boundSources = new Set([entry?.videoUrl, entry?.audioUrl, entry?.type === 'videos' ? entry?.link : '']
    .map((value) => normalizeAssetUrl(value || ''))
    .filter(Boolean));
  for (const media of Array.isArray(entry?.media) ? entry.media : []) {
    const mediaSource = normalizeAssetUrl(media?.url || '');
    if (!mediaSource) continue;
    if (/^(?:audio|video)\//i.test(String(media?.type || ''))
      || /\.(?:mp3|m4a|m4b|aac|wav|flac|oga|opus|mp4|webm|ogg|ogv|m4v)(?:[?#]|$)/i.test(mediaSource)) {
      boundSources.add(mediaSource);
    }
  }
  if (!entry || !source || !boundSources.has(source)) {
    throw mediaError('Media URL is not bound to the stored entry');
  }
  const feed = service.data.feeds.find((item) => item.id === entry.feedId);
  return { entry, feed, source };
}

async function mediaRequestTargetWithDeferredPayload(requestUrl, service) {
  try {
    return mediaRequestTarget(requestUrl, service);
  } catch (error) {
    const url = new URL(requestUrl);
    if (url.protocol !== 'tidings-media:' || url.hostname !== 'stream') throw error;
    const entryId = decodeURIComponent(url.pathname.replace(/^\//, ''));
    const projectedEntry = resolveServiceEntryById(service, entryId);
    if (!projectedEntry?.__tidingsDeferredPayload || typeof service.entryPayload !== 'function') throw error;
    const hydratedEntry = await service.entryPayload(entryId);
    return mediaRequestTarget(requestUrl, service, hydratedEntry);
  }
}

function sameTuple(left = [], right = []) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function decodeHtmlAttribute(value = '') {
  return String(value || '').replace(/&(?:#(\d+)|#x([\da-fA-F]+)|amp|quot|apos|lt|gt|nbsp);/g, (match, decimal, hex) => {
    if (decimal) return String.fromCodePoint(Number(decimal) || 0);
    if (hex) return String.fromCodePoint(parseInt(hex, 16) || 0);
    return {
      '&amp;': '&',
      '&quot;': '"',
      '&apos;': '\'',
      '&lt;': '<',
      '&gt;': '>',
      '&nbsp;': ' '
    }[match] || match;
  });
}

function pushNormalizedImageSource(values, value) {
  const raw = typeof value === 'string' ? value : (value?.src || value?.url || '');
  const source = normalizeAssetUrl(decodeHtmlAttribute(raw));
  if (/^https?:\/\//i.test(source)) values.add(source);
}

function extractImageSourcesFromHtml(html, values) {
  for (const tag of String(html || '').match(/<img\b[^>]*>/gi) || []) {
    const match = tag.match(/\bsrc\s*=\s*(["'])(.*?)\1/i);
    if (match) pushNormalizedImageSource(values, match[2]);
  }
}

function entryImageSourceState(entry = {}) {
  let state = entryImageSourceCache.get(entry);
  if (!state) {
    state = {
      explicitKey: null,
      explicitValues: new Set(),
      htmlKey: null,
      htmlValues: new Set(),
      combinedKey: null,
      combinedValues: new Set()
    };
    entryImageSourceCache.set(entry, state);
  }
  return state;
}

function explicitEntryImageSources(entry = {}) {
  const state = entryImageSourceState(entry);
  const cacheKey = [entry.imageUrl, entry.images, entry.media, entry.body, entry.attachments];
  if (sameTuple(state.explicitKey || [], cacheKey)) return state.explicitValues;
  const values = new Set();
  pushNormalizedImageSource(values, entry.imageUrl);
  for (const value of entry.images || []) pushNormalizedImageSource(values, value);
  for (const value of entry.media || []) {
    if (!value?.type || /^image\//i.test(value.type)) pushNormalizedImageSource(values, value);
  }
  const addBlocks = (blocks = []) => {
    for (const block of blocks || []) {
      if (block?.t === 'img') pushNormalizedImageSource(values, block);
      extractImageSourcesFromHtml(block?.html, values);
    }
  };
  addBlocks(entry.body);
  for (const comment of entry.attachments?.forumComments?.comments || []) {
    addBlocks(comment?.body);
    extractImageSourcesFromHtml(comment?.html, values);
  }
  state.explicitKey = cacheKey;
  state.explicitValues = values;
  return state.explicitValues;
}

function htmlEntryImageSources(entry = {}) {
  const state = entryImageSourceState(entry);
  const cacheKey = [entry.contentHtml];
  if (sameTuple(state.htmlKey || [], cacheKey)) return state.htmlValues;
  const values = new Set();
  if (entry.contentHtml) {
    extractImageSourcesFromHtml(entry.contentHtml, values);
    extractImageSourcesFromHtml(normalizeFeedHtml(entry.contentHtml), values);
  }
  state.htmlKey = cacheKey;
  state.htmlValues = values;
  return state.htmlValues;
}

function entryHasImageSource(entry = {}, source = '') {
  if (!source) return false;
  if (explicitEntryImageSources(entry).has(source)) return true;
  return htmlEntryImageSources(entry).has(source);
}

function entryImageSources(entry = {}) {
  const state = entryImageSourceState(entry);
  const explicitValues = explicitEntryImageSources(entry);
  const htmlValues = htmlEntryImageSources(entry);
  const combinedKey = [state.explicitValues, state.htmlValues];
  if (sameTuple(state.combinedKey || [], combinedKey)) return state.combinedValues;
  const values = new Set(explicitValues);
  for (const source of htmlValues) values.add(source);
  state.combinedKey = combinedKey;
  state.combinedValues = values;
  return state.combinedValues;
}

function resolveServiceEntryById(service, entryId) {
  const id = String(entryId || '');
  if (!id || !service || !service.data) return null;
  if (typeof service.ensureEntryIndex === 'function') {
    service.ensureEntryIndex();
    return service.entryById?.get?.(id) || null;
  }
  const entries = Array.isArray(service.data.entries) ? service.data.entries : [];
  const revision = Number(service.store?.canonicalEntryRevision ?? -1);
  const cached = serviceEntryIndexCache.get(service);
  if (cached && cached.entries === entries && cached.revision === revision) {
    return cached.byId.get(id) || null;
  }
  const byId = new Map();
  for (const entry of entries) byId.set(entry.id, entry);
  serviceEntryIndexCache.set(service, { entries, revision, byId });
  return byId.get(id) || null;
}

function imageRequestTarget(requestUrl, service, hydratedEntry = null) {
  const url = new URL(requestUrl);
  if (url.protocol !== 'tidings-media:' || url.hostname !== 'image') throw mediaError('Invalid image request');
  const entryId = decodeURIComponent(url.pathname.replace(/^\//, ''));
  const source = normalizeAssetUrl(url.searchParams.get('url') || '');
  const generation = String(url.searchParams.get('g') || '').slice(0, 80);
  const requestedLane = String(url.searchParams.get('p') || 'legacy');
  const lane = ['article', 'scope', 'background'].includes(requestedLane) ? requestedLane : 'legacy';
  const projectedEntry = resolveServiceEntryById(service, entryId);
  const entry = projectedEntry && hydratedEntry?.id === projectedEntry.id ? hydratedEntry : projectedEntry;
  if (!entry || !source || !entryHasImageSource(entry, source)) {
    throw mediaError('Image URL is not bound to the stored entry');
  }
  const feed = service.data.feeds.find((item) => item.id === entry.feedId);
  return { entry, feed, source, generation, lane };
}

async function imageRequestTargetWithDeferredPayload(requestUrl, service, beforeHydrate) {
  try {
    return imageRequestTarget(requestUrl, service);
  } catch (error) {
    const url = new URL(requestUrl);
    if (url.protocol !== 'tidings-media:' || url.hostname !== 'image') throw error;
    const entryId = decodeURIComponent(url.pathname.replace(/^\//, ''));
    const projectedEntry = resolveServiceEntryById(service, entryId);
    if (!projectedEntry?.__tidingsDeferredPayload || typeof service.entryPayload !== 'function') throw error;
    await beforeHydrate();
    const hydratedEntry = await service.entryPayload(entryId);
    return imageRequestTarget(requestUrl, service, hydratedEntry);
  }
}

function imageReferrer(value, source) {
  try {
    const referrer = new URL(String(value || ''));
    const target = new URL(String(source || ''));
    if (!['http:', 'https:'].includes(referrer.protocol) || !['http:', 'https:'].includes(target.protocol)) return '';
    if (referrer.protocol === 'https:' && target.protocol === 'http:') return '';
    if (referrer.origin !== target.origin) return `${referrer.origin}/`;
    referrer.username = '';
    referrer.password = '';
    referrer.hash = '';
    return referrer.toString();
  } catch {
    return '';
  }
}

function entryNetworkRoot(service, entry, feed, source) {
  const account = (service.data.settings?.sync?.accounts || [])
    .find((item) => item.id === entry.accountId);
  return account?.serverUrl || feed?.xmlUrl || entry.link || source;
}

function hasRequestSensitiveVary(response) {
  const values = String(response.headers?.get?.('vary') || '')
    .toLowerCase()
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return values.some((value) => value === '*' || ['accept', 'referer', 'user-agent'].includes(value));
}

function mediaResponseHeaders(response) {
  const headers = new Headers({
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = response.headers?.get?.(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

function imageResponseHeaders(response) {
  const headers = new Headers({
    'access-control-allow-origin': '*',
    'cache-control': response.headers?.get?.('cache-control') || 'no-store',
    'x-content-type-options': 'nosniff'
  });
  for (const name of ['content-type', 'content-length', 'etag', 'last-modified']) {
    const value = response.headers?.get?.(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

function readUInt24LE(buffer, offset) {
  return buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16);
}

function parsePngDimensions(buffer) {
  if (buffer.length < PNG_SIGNATURE.length) return null;
  if (!buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw mediaError('Upstream image is not a valid PNG', 415);
  }
  if (buffer.length < 24) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') {
    throw mediaError('Upstream image is not a valid PNG', 415);
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20)
  };
}

function parseJpegDimensions(buffer) {
  if (buffer.length < 2) return null;
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    throw mediaError('Upstream image is not a valid JPEG', 415);
  }
  let offset = 2;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      throw mediaError('Upstream image is not a valid JPEG', 415);
    }
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) return null;
    const marker = buffer[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) {
      throw mediaError('Upstream image is missing a JPEG frame header', 415);
    }
    if (offset + 2 > buffer.length) return null;
    const length = buffer.readUInt16BE(offset);
    if (length < 2) throw mediaError('Upstream image is not a valid JPEG', 415);
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (offset + length > buffer.length) return null;
      if (length < 7) throw mediaError('Upstream image is not a valid JPEG', 415);
      return {
        height: buffer.readUInt16BE(offset + 3),
        width: buffer.readUInt16BE(offset + 5)
      };
    }
    offset += length;
  }
  return null;
}

function parseWebpDimensions(buffer) {
  if (buffer.length < 16) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
    throw mediaError('Upstream image is not a valid WebP', 415);
  }
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    if (buffer.length < 30) return null;
    return {
      width: readUInt24LE(buffer, 24) + 1,
      height: readUInt24LE(buffer, 27) + 1
    };
  }
  if (chunk === 'VP8 ') {
    if (buffer.length < 30) return null;
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) {
      throw mediaError('Upstream image is not a valid WebP', 415);
    }
    return {
      width: buffer.readUInt16LE(26) & 0x3fff,
      height: buffer.readUInt16LE(28) & 0x3fff
    };
  }
  if (chunk === 'VP8L') {
    if (buffer.length < 25) return null;
    if (buffer[20] !== 0x2f) throw mediaError('Upstream image is not a valid WebP', 415);
    const bits = buffer.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1
    };
  }
  throw mediaError('Upstream image uses an unsupported WebP container', 415);
}

function validateImageDimensions(width, height, { maxPixels, maxDimension }) {
  const normalizedWidth = Number(width || 0);
  const normalizedHeight = Number(height || 0);
  if (!normalizedWidth || !normalizedHeight) throw mediaError('Upstream image dimensions are invalid', 415);
  if (normalizedWidth > maxDimension
      || normalizedHeight > maxDimension
      || normalizedWidth * normalizedHeight > maxPixels) {
    throw mediaError('Upstream image exceeds pixel limit', 413);
  }
}

function gifDimensionGuard({
  maxPixels,
  maxDimension,
  maxHeaderBytes,
  maxGifFrames,
  maxGifDecodedPixels
}) {
  let pending = Buffer.alloc(0);
  let state = 'header';
  let skipBytes = 0;
  let afterSkip = '';
  let width = 0;
  let height = 0;
  let frameCount = 0;
  let decodedPixels = 0;
  let offset = 0;
  const fail = () => {
    throw mediaError('Upstream image is not a valid GIF', 415);
  };
  const skip = (bytes, nextState) => {
    skipBytes = bytes;
    afterSkip = nextState;
    state = 'skip';
  };
  const consume = (length) => {
    pending = pending.subarray(length);
    offset += length;
    if (!frameCount && offset > maxHeaderBytes) {
      throw mediaError('Upstream image dimensions could not be validated', 415);
    }
  };
  const guard = (chunk) => {
    if (state === 'done') {
      if (chunk?.byteLength || chunk?.length) fail();
      return;
    }
    const bytes = Buffer.from(chunk);
    pending = pending.length ? Buffer.concat([pending, bytes]) : bytes;
    while (pending.length) {
      if (state === 'skip') {
        const consumed = Math.min(skipBytes, pending.length);
        consume(consumed);
        skipBytes -= consumed;
        if (skipBytes) break;
        state = afterSkip;
        continue;
      }
      if (state === 'header') {
        if (pending.length < 13) break;
        if (!/^(?:GIF87a|GIF89a)$/.test(pending.subarray(0, 6).toString('ascii'))) fail();
        width = pending.readUInt16LE(6);
        height = pending.readUInt16LE(8);
        validateImageDimensions(width, height, { maxPixels, maxDimension });
        const packed = pending[10];
        consume(13);
        if (packed & 0x80) skip(3 * (2 ** ((packed & 0x07) + 1)), 'block');
        else state = 'block';
        continue;
      }
      if (state === 'block') {
        const marker = pending[0];
        consume(1);
        if (marker === 0x3b) {
          state = 'done';
          if (pending.length) fail();
          break;
        }
        if (marker === 0x21) {
          state = 'extension-label';
          continue;
        }
        if (marker === 0x2c) {
          state = 'image-descriptor';
          continue;
        }
        fail();
      }
      if (state === 'extension-label') {
        consume(1);
        state = 'sub-block-size';
        continue;
      }
      if (state === 'image-descriptor') {
        if (pending.length < 9) break;
        const left = pending.readUInt16LE(0);
        const top = pending.readUInt16LE(2);
        const frameWidth = pending.readUInt16LE(4);
        const frameHeight = pending.readUInt16LE(6);
        const packed = pending[8];
        if (!frameWidth || !frameHeight || left + frameWidth > width || top + frameHeight > height) fail();
        validateImageDimensions(frameWidth, frameHeight, { maxPixels, maxDimension });
        consume(9);
        frameCount += 1;
        decodedPixels += width * height;
        if (frameCount > maxGifFrames) throw mediaError('Upstream GIF exceeds frame limit', 413);
        if (decodedPixels > maxGifDecodedPixels) {
          throw mediaError('Upstream GIF exceeds decoded pixel limit', 413);
        }
        if (packed & 0x80) skip(3 * (2 ** ((packed & 0x07) + 1)), 'lzw-code-size');
        else state = 'lzw-code-size';
        continue;
      }
      if (state === 'lzw-code-size') {
        const codeSize = pending[0];
        consume(1);
        if (codeSize < 2 || codeSize > 8) fail();
        state = 'sub-block-size';
        continue;
      }
      if (state === 'sub-block-size') {
        const length = pending[0];
        consume(1);
        if (!length) state = 'block';
        else skip(length, 'sub-block-size');
      }
    }
  };
  guard.finish = () => {
    if (state !== 'done' || !frameCount || pending.length) fail();
  };
  return guard;
}

function avifDimensionGuard({ maxPixels, maxDimension, maxHeaderBytes }) {
  let pending = Buffer.alloc(0);
  let offset = 0;
  let leaf = null;
  let sawFtyp = false;
  let sawAvifBrand = false;
  let sawAvisBrand = false;
  let sawMeta = false;
  let sawIinf = false;
  let sawIprp = false;
  let sawIpco = false;
  let sawIpma = false;
  let primaryItemId = null;
  let propertyCount = 0;
  const ispeProperties = new Map();
  const itemProperties = new Map();
  const itemTypes = new Map();
  const containers = [{ type: 'root', end: Number.POSITIVE_INFINITY, prefixBytes: 0, prefix: Buffer.alloc(0) }];
  const fail = () => {
    throw mediaError('Upstream image is not a valid AVIF', 415);
  };
  const primaryIspeIndexes = () => {
    const associations = itemProperties.get(primaryItemId);
    if (!associations) return [];
    return [...associations].filter((index) => ispeProperties.has(index));
  };
  const consume = (length) => {
    const result = pending.subarray(0, length);
    pending = pending.subarray(length);
    offset += length;
    if (primaryIspeIndexes().length !== 1 && offset > maxHeaderBytes) {
      throw mediaError('Upstream image dimensions could not be validated', 415);
    }
    return result;
  };
  const parsePitm = (payload) => {
    const version = payload[0];
    if ((version === 0 && payload.length !== 6) || (version === 1 && payload.length !== 8)) fail();
    if (version > 1 || payload.readUIntBE(1, 3) !== 0 || primaryItemId !== null) fail();
    primaryItemId = version === 0 ? payload.readUInt16BE(4) : payload.readUInt32BE(4);
    if (!primaryItemId) fail();
  };
  const parseIpma = (payload) => {
    if (payload.length < 8) fail();
    const version = payload[0];
    const flags = payload.readUIntBE(1, 3);
    if (version > 1 || (flags & ~1)) fail();
    const itemIdBytes = version === 0 ? 2 : 4;
    const associationBytes = flags & 1 ? 2 : 1;
    const entryCount = payload.readUInt32BE(4);
    let cursor = 8;
    for (let entryIndex = 0; entryIndex < entryCount; entryIndex += 1) {
      if (cursor + itemIdBytes + 1 > payload.length) fail();
      const itemId = itemIdBytes === 2 ? payload.readUInt16BE(cursor) : payload.readUInt32BE(cursor);
      cursor += itemIdBytes;
      const associationCount = payload[cursor];
      cursor += 1;
      if (!itemId || cursor + associationCount * associationBytes > payload.length) fail();
      let associations = itemProperties.get(itemId);
      if (!associations) {
        associations = new Set();
        itemProperties.set(itemId, associations);
      }
      for (let index = 0; index < associationCount; index += 1) {
        const raw = associationBytes === 2 ? payload.readUInt16BE(cursor) : payload[cursor];
        cursor += associationBytes;
        const propertyIndex = raw & (associationBytes === 2 ? 0x7fff : 0x7f);
        if (propertyIndex) associations.add(propertyIndex);
      }
    }
    if (cursor !== payload.length) fail();
    sawIpma = true;
  };
  const parseIinf = (payload) => {
    if (sawIinf || payload.length < 6) fail();
    const version = payload[0];
    if (version > 1 || payload.readUIntBE(1, 3) !== 0) fail();
    const countBytes = version === 0 ? 2 : 4;
    if (payload.length < 4 + countBytes) fail();
    const entryCount = countBytes === 2 ? payload.readUInt16BE(4) : payload.readUInt32BE(4);
    let cursor = 4 + countBytes;
    for (let entryIndex = 0; entryIndex < entryCount; entryIndex += 1) {
      if (cursor + 8 > payload.length) fail();
      const size32 = payload.readUInt32BE(cursor);
      if (payload.toString('ascii', cursor + 4, cursor + 8) !== 'infe') fail();
      const headerBytes = size32 === 1 ? 16 : 8;
      if (cursor + headerBytes > payload.length || size32 === 0) fail();
      let boxSize = size32;
      if (size32 === 1) {
        const extended = payload.readBigUInt64BE(cursor + 8);
        if (extended > BigInt(Number.MAX_SAFE_INTEGER)) fail();
        boxSize = Number(extended);
      }
      if (boxSize < headerBytes || cursor + boxSize > payload.length) fail();
      const entry = payload.subarray(cursor + headerBytes, cursor + boxSize);
      const entryVersion = entry[0];
      const itemIdBytes = entryVersion === 2 ? 2 : entryVersion === 3 ? 4 : 0;
      if (!itemIdBytes
          || entry.length < 4 + itemIdBytes + 7
          || entry.readUIntBE(1, 3) !== 0) fail();
      const itemId = itemIdBytes === 2 ? entry.readUInt16BE(4) : entry.readUInt32BE(4);
      const itemTypeOffset = 4 + itemIdBytes + 2;
      const itemType = entry.toString('ascii', itemTypeOffset, itemTypeOffset + 4);
      if (!itemId || itemTypes.has(itemId) || !entry.subarray(itemTypeOffset + 4).includes(0)) fail();
      itemTypes.set(itemId, itemType);
      cursor += boxSize;
    }
    if (cursor !== payload.length) fail();
    sawIinf = true;
  };
  const finishLeaf = () => {
    const completed = leaf;
    leaf = null;
    if (completed.type === 'ftyp') {
      const payload = Buffer.concat(completed.chunks);
      if (sawFtyp || payload.length < 8 || (payload.length - 8) % 4) fail();
      sawFtyp = true;
      const brands = [payload.toString('ascii', 0, 4)];
      for (let index = 8; index < payload.length; index += 4) {
        brands.push(payload.toString('ascii', index, index + 4));
      }
      sawAvifBrand = brands.includes('avif');
      sawAvisBrand = brands.includes('avis');
      if (!sawAvifBrand || sawAvisBrand) fail();
    } else if (completed.type === 'ispe') {
      const payload = Buffer.concat(completed.chunks);
      if (payload.length !== 12 || payload.subarray(0, 4).some((value) => value !== 0)) fail();
      const dimensions = {
        width: payload.readUInt32BE(4),
        height: payload.readUInt32BE(8)
      };
      validateImageDimensions(dimensions.width, dimensions.height, { maxPixels, maxDimension });
      ispeProperties.set(completed.propertyIndex, dimensions);
    } else if (completed.type === 'pitm') {
      parsePitm(Buffer.concat(completed.chunks));
    } else if (completed.type === 'iinf') {
      parseIinf(Buffer.concat(completed.chunks));
    } else if (completed.type === 'ipma') {
      parseIpma(Buffer.concat(completed.chunks));
    }
  };
  const guard = (chunk) => {
    const bytes = Buffer.from(chunk);
    pending = pending.length ? Buffer.concat([pending, bytes]) : bytes;
    while (pending.length) {
      if (leaf) {
        if (leaf.remaining === Number.POSITIVE_INFINITY) {
          consume(pending.length);
          break;
        }
        const length = Math.min(leaf.remaining, pending.length);
        const value = consume(length);
        if (leaf.chunks) leaf.chunks.push(value);
        leaf.remaining -= length;
        if (leaf.remaining) break;
        finishLeaf();
        continue;
      }
      let parent = containers[containers.length - 1];
      while (parent.end === offset && containers.length > 1) {
        containers.pop();
        parent = containers[containers.length - 1];
      }
      if (offset > parent.end) fail();
      if (parent.prefixBytes) {
        const length = Math.min(parent.prefixBytes, pending.length);
        parent.prefix = Buffer.concat([parent.prefix, consume(length)]);
        parent.prefixBytes -= length;
        if (parent.prefixBytes) break;
        if (parent.type === 'meta' && parent.prefix.some((value) => value !== 0)) fail();
        continue;
      }
      if (parent.end !== Number.POSITIVE_INFINITY && parent.end - offset < 8) fail();
      if (pending.length < 8) break;
      const size32 = pending.readUInt32BE(0);
      const type = pending.toString('ascii', 4, 8);
      const headerBytes = size32 === 1 ? 16 : 8;
      if (pending.length < headerBytes) break;
      let boxSize = size32;
      if (size32 === 1) {
        const extended = pending.readBigUInt64BE(8);
        if (extended > BigInt(Number.MAX_SAFE_INTEGER)) fail();
        boxSize = Number(extended);
      } else if (size32 === 0) {
        boxSize = parent.end === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : parent.end - offset;
      }
      if (boxSize !== Number.POSITIVE_INFINITY && boxSize < headerBytes) fail();
      const boxEnd = boxSize === Number.POSITIVE_INFINITY ? boxSize : offset + boxSize;
      if (boxEnd > parent.end) fail();
      consume(headerBytes);
      const payloadBytes = boxSize === Number.POSITIVE_INFINITY ? boxSize : boxSize - headerBytes;
      if (parent.type === 'root' && type === 'moov') fail();
      const isContainer = (type === 'meta' && parent.type === 'root')
        || (type === 'iprp' && parent.type === 'meta')
        || (type === 'ipco' && parent.type === 'iprp');
      if (isContainer) {
        if (boxSize === Number.POSITIVE_INFINITY || (type === 'meta' && payloadBytes < 4)) fail();
        if (type === 'meta') {
          if (sawMeta) fail();
          sawMeta = true;
        } else if (type === 'iprp') {
          if (sawIprp) fail();
          sawIprp = true;
        } else {
          if (sawIpco) fail();
          sawIpco = true;
        }
        containers.push({
          type,
          end: boxEnd,
          prefixBytes: type === 'meta' ? 4 : 0,
          prefix: Buffer.alloc(0)
        });
        continue;
      }
      const inspectFtyp = type === 'ftyp' && parent.type === 'root';
      const inspectIspe = type === 'ispe' && parent.type === 'ipco';
      const inspectPitm = type === 'pitm' && parent.type === 'meta';
      const inspectIinf = type === 'iinf' && parent.type === 'meta';
      const inspectIpma = type === 'ipma' && parent.type === 'iprp';
      if (parent.type === 'ipco') propertyCount += 1;
      if (inspectIspe && payloadBytes !== 12) fail();
      if (inspectFtyp && payloadBytes > maxHeaderBytes) fail();
      if (boxSize === Number.POSITIVE_INFINITY && (type !== 'mdat' || parent.type !== 'root')) fail();
      leaf = {
        type: inspectFtyp
          ? 'ftyp'
          : inspectIspe
            ? 'ispe'
            : inspectPitm
              ? 'pitm'
                : inspectIinf
                  ? 'iinf'
                  : inspectIpma
                    ? 'ipma'
                    : type,
        remaining: payloadBytes,
        chunks: inspectFtyp || inspectIspe || inspectPitm || inspectIinf || inspectIpma ? [] : null,
        propertyIndex: inspectIspe ? propertyCount : 0
      };
      if (!leaf.remaining) finishLeaf();
    }
  };
  guard.finish = () => {
    while (containers.length > 1 && containers[containers.length - 1].end === offset) containers.pop();
    const completeToEnd = leaf?.remaining === Number.POSITIVE_INFINITY && leaf.type === 'mdat';
    const primaryIspe = primaryIspeIndexes();
    const invalidPropertyReference = [...itemProperties.values()]
      .some((indexes) => [...indexes].some((index) => index > propertyCount));
    if ((!completeToEnd && leaf)
        || containers.length !== 1
        || pending.length
        || !sawFtyp
        || !sawAvifBrand
        || sawAvisBrand
        || !sawMeta
        || !sawIinf
        || !sawIprp
        || !sawIpco
        || !sawIpma
        || invalidPropertyReference
        || itemTypes.get(primaryItemId) !== 'av01'
        || primaryIspe.length !== 1) fail();
  };
  return guard;
}

function imageDimensionGuard(mime, {
  maxPixels = MAX_IMAGE_PIXELS,
  maxDimension = MAX_IMAGE_DIMENSION,
  maxHeaderBytes = MAX_IMAGE_HEADER_BYTES,
  maxGifFrames = MAX_GIF_FRAMES,
  maxGifDecodedPixels = MAX_GIF_DECODED_PIXELS
} = {}) {
  const normalized = String(mime || '').toLowerCase();
  if (normalized === 'image/gif') {
    return gifDimensionGuard({
      maxPixels,
      maxDimension,
      maxHeaderBytes,
      maxGifFrames,
      maxGifDecodedPixels
    });
  }
  if (normalized === 'image/avif') {
    return avifDimensionGuard({ maxPixels, maxDimension, maxHeaderBytes });
  }
  const parser = normalized === 'image/png'
    ? parsePngDimensions
    : (normalized === 'image/jpeg' || normalized === 'image/jpg')
      ? parseJpegDimensions
      : normalized === 'image/webp'
        ? parseWebpDimensions
        : null;
  if (!parser) return null;
  let header = Buffer.alloc(0);
  let inspected = false;
  const guard = (chunk) => {
    if (inspected) return;
    const raw = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : Buffer.from(chunk || '');
    if (!raw.length) return;
    const remaining = maxHeaderBytes - header.length;
    if (remaining > 0) {
      const prefix = raw.length > remaining ? raw.subarray(0, remaining) : raw;
      header = header.length ? Buffer.concat([header, prefix]) : Buffer.from(prefix);
    }
    const dimensions = parser(header);
    if (dimensions) {
      validateImageDimensions(dimensions.width, dimensions.height, { maxPixels, maxDimension });
      inspected = true;
      header = Buffer.alloc(0);
      return;
    }
    if (header.length >= maxHeaderBytes) {
      throw mediaError('Upstream image dimensions could not be validated', 415);
    }
  };
  guard.finish = () => {
    if (!inspected) throw mediaError('Upstream image dimensions could not be validated', 415);
  };
  return guard;
}

function parseSvgLength(value) {
  const text = String(value ?? '').trim();
  if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:px)?$/i.test(text)) return null;
  const number = Number(text.replace(/px$/i, ''));
  return Number.isFinite(number) && number > 0 ? number : null;
}

function parseSvgViewBox(value) {
  const parts = String(value ?? '').trim().split(/[\s,]+/).filter(Boolean);
  if (parts.length !== 4) return null;
  const numbers = parts.map(Number);
  if (!numbers.every(Number.isFinite) || numbers[2] <= 0 || numbers[3] <= 0) return null;
  return { width: numbers[2], height: numbers[3] };
}

function sanitizeSvgImage(body, { maxPixels = MAX_IMAGE_PIXELS, maxDimension = MAX_IMAGE_DIMENSION } = {}) {
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    throw mediaError('Upstream SVG is not valid UTF-8', 415);
  }
  source = source.replace(/^\uFEFF/, '').trim();
  if (!source || /<!DOCTYPE\b|<!ENTITY\b/i.test(source)) {
    throw mediaError('Upstream SVG contains unsafe declarations', 415);
  }
  const withoutDeclaration = source.replace(/^<\?xml(?:\s[^?]*)?\?>\s*/i, '');
  if (/<\?/.test(withoutDeclaration)) throw mediaError('Upstream SVG contains unsafe processing instructions', 415);

  let rootAttributes = null;
  let firstTag = '';
  let depth = 0;
  let rootTagCount = 0;
  try {
    const sanitized = sanitizeHtml(withoutDeclaration, {
      allowedTags: SAFE_SVG_TAGS,
      allowedAttributes: { '*': SAFE_SVG_ATTRIBUTES },
      allowedSchemes: [],
      allowedSchemesAppliedToAttributes: ['href', 'xlink:href'],
      allowProtocolRelative: false,
      parser: {
        xmlMode: true,
        lowerCaseTags: false,
        lowerCaseAttributeNames: false,
        recognizeSelfClosing: true
      },
      onOpenTag(name, attributes) {
        const normalizedName = String(name || '').toLowerCase();
        if (depth === 0) {
          rootTagCount += 1;
          firstTag = normalizedName;
          rootAttributes = { ...attributes };
        }
        depth += 1;
        if (BLOCKED_SVG_TAG_NAMES.has(normalizedName)) {
          throw mediaError('Upstream SVG contains unsafe elements', 415);
        }
        // Unknown presentation wrappers are removed by sanitize-html while
        // their safe children survive. A feed should not lose the whole image
        // merely because its SVG generator emitted an unsupported visual tag.
        if (!SAFE_SVG_TAG_NAMES.has(normalizedName)) return;
        for (const [attributeName, rawValue] of Object.entries(attributes || {})) {
          const normalizedAttribute = attributeName.toLowerCase();
          const value = String(rawValue || '').trim();
          if (normalizedAttribute.startsWith('on')) {
            throw mediaError('Upstream SVG contains unsafe attributes', 415);
          }
          if (['href', 'xlink:href', 'src'].includes(normalizedAttribute)) {
            if (!/^#[A-Za-z_][\w:.-]*$/.test(value)) {
              throw mediaError('Upstream SVG contains external references', 415);
            }
          }
          if (value.includes('\\')) throw mediaError('Upstream SVG contains unsafe attribute values', 415);
          const urlFunctions = [...value.matchAll(/url\s*\(\s*(['"]?)(.*?)\1\s*\)/gi)];
          const unmatchedUrlValue = value.replace(/url\s*\(\s*(['"]?)(.*?)\1\s*\)/gi, '');
          if (/url\s*\(/i.test(unmatchedUrlValue)) {
            throw mediaError('Upstream SVG contains unsafe URL references', 415);
          }
          for (const match of urlFunctions) {
            if (!/^#[A-Za-z_][\w:.-]*$/.test(match[2].trim())) {
              throw mediaError('Upstream SVG contains external URL references', 415);
            }
          }
          if (!SAFE_SVG_ATTRIBUTE_NAMES.has(normalizedAttribute)) continue;
        }
      },
      onCloseTag() {
        depth = Math.max(0, depth - 1);
      }
    }).trim();
    if (firstTag !== 'svg' || rootTagCount !== 1 || !/^<svg\b[\s\S]*<\/svg>$/.test(sanitized)) {
      throw mediaError('Upstream image is not a valid SVG', 415);
    }
    const namespace = String(rootAttributes?.xmlns || '').trim();
    if (namespace !== 'http://www.w3.org/2000/svg') {
      throw mediaError('Upstream image is not a valid SVG', 415);
    }
    const widthPresent = Object.hasOwn(rootAttributes || {}, 'width');
    const heightPresent = Object.hasOwn(rootAttributes || {}, 'height');
    const viewBoxPresent = Object.hasOwn(rootAttributes || {}, 'viewBox');
    const width = parseSvgLength(rootAttributes?.width);
    const height = parseSvgLength(rootAttributes?.height);
    const viewBox = parseSvgViewBox(rootAttributes?.viewBox);
    if ((widthPresent && !width) || (heightPresent && !height) || (viewBoxPresent && !viewBox)) {
      throw mediaError('Upstream SVG dimensions are invalid', 415);
    }
    if (viewBox) validateImageDimensions(viewBox.width, viewBox.height, { maxPixels, maxDimension });
    let renderedWidth = width;
    let renderedHeight = height;
    if (viewBox && renderedWidth && !renderedHeight) {
      renderedHeight = renderedWidth * viewBox.height / viewBox.width;
    } else if (viewBox && renderedHeight && !renderedWidth) {
      renderedWidth = renderedHeight * viewBox.width / viewBox.height;
    } else if (viewBox && !renderedWidth && !renderedHeight) {
      renderedWidth = viewBox.width;
      renderedHeight = viewBox.height;
    }
    if (!renderedWidth || !renderedHeight) throw mediaError('Upstream SVG dimensions are invalid', 415);
    validateImageDimensions(renderedWidth, renderedHeight, { maxPixels, maxDimension });
    const safeBody = Buffer.from(sanitized, 'utf8');
    if (safeBody.length > MAX_IMAGE_BYTES) throw mediaError('Upstream image exceeds size limit', 413);
    return safeBody;
  } catch (error) {
    if (error?.status) throw error;
    throw mediaError('Upstream image is not a valid SVG', 415);
  }
}

async function cancelResponseBody(response, timeoutMs = RESPONSE_BODY_CLEANUP_TIMEOUT_MS) {
  const body = response?.body;
  if (!body) return true;
  let cleanup;
  if (typeof body.cancel === 'function') {
    try {
      cleanup = cancelWebStreamSafely(body, 'Response body canceled', { swallowErrors: false })
        .then(() => true, () => false);
    } catch {
      return false;
    }
  } else if (typeof body.destroy === 'function') {
    cleanup = new Promise((resolve) => {
      if (body.destroyed || body.readableEnded) {
        resolve(true);
        return;
      }
      let settled = false;
      const finish = (cleaned = true) => {
        if (settled) return;
        settled = true;
        body.removeListener?.('close', finish);
        body.removeListener?.('end', finish);
        body.removeListener?.('error', finish);
        resolve(cleaned);
      };
      body.once?.('close', finish);
      body.once?.('end', finish);
      body.once?.('error', finish);
      try {
        body.destroy();
      } catch {
        finish(false);
      }
      if (typeof body.once !== 'function') finish(body.destroyed === true);
    });
  } else {
    discardResponseBody(response);
    return true;
  }
  let timer = null;
  try {
    return await Promise.race([
      cleanup,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(1, timeoutMs));
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function trackedWebStream(body, {
  maxBytes = Number.POSITIVE_INFINITY,
  idleTimeoutMs = 0,
  timeoutMs = 0,
  cleanupTimeoutMs = RESPONSE_BODY_CLEANUP_TIMEOUT_MS,
  release,
  abort,
  signal,
  cancelOnComplete = false,
  abortMessage = 'Image request aborted',
  idleTimeoutMessage = 'Upstream image stream idle timeout',
  timeoutMessage = 'Upstream image stream exceeded total timeout',
  maxOutputChunkBytes = 0,
  inspectChunk,
  onChunk,
  onComplete,
  traceKind = '',
  traceTransport = ''
} = {}) {
  const trace = traceKind
    ? responseStreamTracker.begin({ kind: traceKind, transport: traceTransport || 'unknown' })
    : null;
  let webBody = body;
  if (body?.pipe && Readable.toWeb) webBody = safeReadableToWeb(body);
  if (!webBody?.getReader) {
    trace?.finish({ state: 'errored', reason: 'stream-unavailable' });
    abort?.();
    release?.();
    return null;
  }
  const reader = webBody.getReader();
  let size = 0;
  let finished = false;
  let lifetimeTimer = null;
  let idleTimer = null;
  let timeoutError = null;
  let cancelStarted = false;
  let cancelPromise = Promise.resolve();
  let finishPromise = Promise.resolve();
  let abortHandler = null;
  let pendingOutput = null;
  let pendingOutputOffset = 0;
  const clearLifetimeTimer = () => {
    if (!lifetimeTimer) return;
    clearTimeout(lifetimeTimer);
    lifetimeTimer = null;
  };
  const clearIdleTimer = () => {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  };
  const stop = () => {
    if (finished) return;
    finished = true;
    clearLifetimeTimer();
    clearIdleTimer();
    signal?.removeEventListener?.('abort', abortHandler);
    return true;
  };
  const finish = () => {
    if (!stop()) return;
    trace?.finish({ state: 'completed' });
    release?.();
  };
  const cancelUpstream = (reason) => {
    if (cancelStarted) return cancelPromise;
    cancelStarted = true;
    trace?.finish({ state: 'canceled', reason: reason || abortMessage });
    try {
      abort?.();
    } catch {}
    cancelPromise = cancelWebReaderSafely(reader, reason, webBody);
    return cancelPromise;
  };
  const cancelAndFinish = (reason) => {
    if (!stop()) return finishPromise;
    let timer = null;
    finishPromise = Promise.race([
      cancelUpstream(reason),
      new Promise((resolve) => {
        timer = setTimeout(resolve, Math.max(1, cleanupTimeoutMs));
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer);
      release?.();
    });
    return finishPromise;
  };
  let outputController = null;
  const fail = (error) => {
    if (finished) return;
    const failure = error instanceof Error ? error : mediaError(String(error || abortMessage), 499);
    trace?.finish({
      state: failure.status === 499 ? 'canceled' : 'errored',
      reason: failure.message
    });
    void cancelAndFinish(failure.message);
    try {
      outputController?.error(failure);
    } catch {}
  };
  const triggerTimeout = (message) => {
    if (finished || timeoutError) return;
    timeoutError = mediaError(message, 504);
    fail(timeoutError);
  };
  if (timeoutMs > 0) {
    lifetimeTimer = setTimeout(() => triggerTimeout(timeoutMessage), timeoutMs);
    lifetimeTimer.unref?.();
  }
  return new ReadableStream({
    start(controller) {
      outputController = controller;
      if (!signal) return;
      abortHandler = () => {
        fail(mediaError(abortMessage, 499));
      };
      signal.addEventListener?.('abort', abortHandler, { once: true });
      if (signal.aborted) abortHandler();
    },
    async pull(controller) {
      if (finished) return;
      if (pendingOutput) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (finished) return;
        const end = Math.min(pendingOutput.byteLength, pendingOutputOffset + maxOutputChunkBytes);
        controller.enqueue(pendingOutput.subarray(pendingOutputOffset, end));
        pendingOutputOffset = end;
        if (pendingOutputOffset >= pendingOutput.byteLength) {
          pendingOutput = null;
          pendingOutputOffset = 0;
        }
        return;
      }
      if (idleTimeoutMs > 0) {
        clearIdleTimer();
        idleTimer = setTimeout(() => triggerTimeout(idleTimeoutMessage), idleTimeoutMs);
        idleTimer.unref?.();
      }
      try {
        const result = await reader.read();
        clearIdleTimer();
        if (finished) return;
        if (timeoutError) throw timeoutError;
        if (result.done) {
          inspectChunk?.finish?.();
          onComplete?.(size);
          trace?.finish({ state: 'completed' });
          if (cancelOnComplete) await cancelAndFinish('Media stream complete');
          else finish();
          controller.close();
          return;
        }
        const chunkBytes = Number(result.value?.byteLength || result.value?.length || 0);
        size += chunkBytes;
        trace?.recordChunk(chunkBytes);
        if (size > maxBytes) {
          trace?.finish({ state: 'errored', reason: 'size-limit' });
          void cancelAndFinish('Image exceeds size limit');
          controller.error(mediaError('Upstream image exceeds size limit', 413));
          return;
        }
        inspectChunk?.(result.value);
        onChunk?.(result.value);
        if (maxOutputChunkBytes > 0 && result.value.byteLength > maxOutputChunkBytes) {
          pendingOutput = result.value;
          pendingOutputOffset = maxOutputChunkBytes;
          controller.enqueue(result.value.subarray(0, maxOutputChunkBytes));
        } else {
          controller.enqueue(result.value);
        }
      } catch (error) {
        fail(timeoutError || error);
      }
    },
    cancel(reason) {
      clearLifetimeTimer();
      clearIdleTimer();
      return cancelAndFinish(reason);
    }
  });
}

function registerMediaProtocol(protocolApi, service, options = {}) {
  let activeStreams = 0;
  let activeImageStreams = 0;
  const activeImageStreamsByLane = { article: 0, scope: 0, background: 0, legacy: 0 };
  const imageControllers = new Set();
  const queuedImageRequests = [];
  const imageCache = new Map();
  let imageCacheBytes = 0;
  const fetchPolicy = options.fetchWithPolicy || fetchWithPolicy;
  const childPolicy = options.childPolicyForRoot || childPolicyForRoot;
  const browserUserAgent = String(options.userAgent || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 512);
  const mediaBodyIdleTimeoutMs = Number.isFinite(options.mediaBodyIdleTimeoutMs)
    ? Math.max(0, Number(options.mediaBodyIdleTimeoutMs))
    : MEDIA_BODY_IDLE_TIMEOUT_MS;
  const imageBodyIdleTimeoutMs = Number.isFinite(options.imageBodyIdleTimeoutMs)
    ? Math.max(0, Number(options.imageBodyIdleTimeoutMs))
    : IMAGE_BODY_IDLE_TIMEOUT_MS;
  const imageBodyTimeoutMs = Number.isFinite(options.imageBodyTimeoutMs)
    ? Math.max(0, Number(options.imageBodyTimeoutMs))
    : IMAGE_BODY_TIMEOUT_MS;
  const responseBodyCleanupTimeoutMs = Number.isFinite(options.responseBodyCleanupTimeoutMs)
    ? Math.max(1, Number(options.responseBodyCleanupTimeoutMs))
    : RESPONSE_BODY_CLEANUP_TIMEOUT_MS;
  const maxImagePixels = Number.isFinite(options.maxImagePixels)
    ? Math.max(1, Number(options.maxImagePixels))
    : MAX_IMAGE_PIXELS;
  const maxImageDimension = Number.isFinite(options.maxImageDimension)
    ? Math.max(1, Number(options.maxImageDimension))
    : MAX_IMAGE_DIMENSION;
  const maxImageHeaderBytes = Number.isFinite(options.maxImageHeaderBytes)
    ? Math.max(64, Number(options.maxImageHeaderBytes))
    : MAX_IMAGE_HEADER_BYTES;
  const settleQueuedImageRequest = (pending, method, value) => {
    if (!pending || pending.settled) return false;
    pending.settled = true;
    pending.signal?.removeEventListener?.('abort', pending.abortHandler);
    pending.abortHandler = null;
    pending[method](value);
    return true;
  };
  const imageLaneAvailable = (lane) => {
    if (activeImageStreams >= MAX_ACTIVE_IMAGE_STREAMS) return false;
    if (lane === 'article') return activeImageStreamsByLane.article < MAX_ACTIVE_ARTICLE_IMAGE_STREAMS;
    if (lane === 'scope') {
      return activeImageStreams < MAX_ACTIVE_IMAGE_STREAMS - MAX_ACTIVE_ARTICLE_IMAGE_STREAMS
        && activeImageStreamsByLane.scope < MAX_ACTIVE_SCOPE_IMAGE_STREAMS;
    }
    if (lane === 'background') {
      return activeImageStreams < MAX_ACTIVE_BACKGROUND_IMAGE_STREAMS
        && activeImageStreamsByLane.background < MAX_ACTIVE_BACKGROUND_IMAGE_STREAMS;
    }
    return true;
  };
  const releaseImageSlot = (lane = 'legacy') => {
    activeImageStreams = Math.max(0, activeImageStreams - 1);
    activeImageStreamsByLane[lane] = Math.max(0, activeImageStreamsByLane[lane] - 1);
    while (activeImageStreams < MAX_ACTIVE_IMAGE_STREAMS && queuedImageRequests.length) {
      const index = queuedImageRequests.findIndex((pending) => imageLaneAvailable(pending.lane));
      if (index < 0) break;
      const [pending] = queuedImageRequests.splice(index, 1);
      if (pending?.signal?.aborted) {
        settleQueuedImageRequest(pending, 'reject', mediaError('Image request aborted', 499));
        continue;
      }
      activeImageStreams += 1;
      activeImageStreamsByLane[pending.lane] += 1;
      let released = false;
      settleQueuedImageRequest(pending, 'resolve', () => {
        if (released) return;
        released = true;
        releaseImageSlot(pending.lane);
      });
    }
  };
  const acquireImageSlot = (signal, generation = '', lane = 'legacy') => {
    if (signal?.aborted) throw mediaError('Image request aborted', 499);
    if (imageLaneAvailable(lane)) {
      activeImageStreams += 1;
      activeImageStreamsByLane[lane] += 1;
      let released = false;
      return Promise.resolve(() => {
        if (released) return;
        released = true;
        releaseImageSlot(lane);
      });
    }
    if (queuedImageRequests.length >= MAX_QUEUED_IMAGE_REQUESTS) {
      throw mediaError('Image proxy busy', 503);
    }
    return new Promise((resolve, reject) => {
      const pending = {
        resolve,
        reject,
        signal,
        generation,
        lane,
        settled: false,
        abortHandler: null
      };
      pending.abortHandler = () => {
        const index = queuedImageRequests.indexOf(pending);
        if (index !== -1) queuedImageRequests.splice(index, 1);
        settleQueuedImageRequest(pending, 'reject', mediaError('Image request aborted', 499));
      };
      signal?.addEventListener?.('abort', pending.abortHandler, { once: true });
      const laneRank = { article: 0, scope: 1, background: 2, legacy: 3 }[lane];
      const insertion = queuedImageRequests.findIndex((queued) => (
        { article: 0, scope: 1, background: 2, legacy: 3 }[queued.lane]
      ) > laneRank);
      if (insertion < 0) queuedImageRequests.push(pending);
      else queuedImageRequests.splice(insertion, 0, pending);
    });
  };
  service.cancelProtocolImageRequests = (request = '') => {
    const scoped = request && typeof request === 'object';
    const lane = scoped ? String(request.lane || '') : '';
    const current = String(scoped ? request.activeGeneration || '' : request || '').slice(0, 80);
    const shouldKeep = (target) => {
      if (scoped && lane && target?._tidingsLane !== lane && target?.lane !== lane) return true;
      return !!current && (target?._tidingsGeneration === current || target?.generation === current);
    };
    let canceled = 0;
    for (let index = queuedImageRequests.length - 1; index >= 0; index -= 1) {
      const pending = queuedImageRequests[index];
      if (shouldKeep(pending)) continue;
      queuedImageRequests.splice(index, 1);
      if (settleQueuedImageRequest(pending, 'reject', mediaError('Image request aborted', 499))) {
        canceled += 1;
      }
    }
    for (const controller of [...imageControllers]) {
      if (shouldKeep(controller)) continue;
      controller.abort();
      imageControllers.delete(controller);
      canceled += 1;
    }
    return canceled;
  };
  service.clearProtocolImageCache = () => {
    const clearedEntries = imageCache.size;
    imageCache.clear();
    imageCacheBytes = 0;
    const canceled = Number(service.cancelProtocolImageRequests?.() || 0);
    return { clearedEntries, canceled };
  };
  const cachedImage = (source) => {
    const cached = imageCache.get(source);
    if (!cached) return null;
    if (cached.expiresAt <= Date.now()) {
      imageCache.delete(source);
      imageCacheBytes = Math.max(0, imageCacheBytes - cached.bytes);
      return null;
    }
    imageCache.delete(source);
    imageCache.set(source, cached);
    return cached;
  };
  const rememberImage = (source, body, headers, ttlMs) => {
    const bytes = body.length;
    if (!bytes || bytes > MAX_IMAGE_CACHE_BYTES || ttlMs <= 0) return;
    const previous = imageCache.get(source);
    if (previous) {
      imageCache.delete(source);
      imageCacheBytes = Math.max(0, imageCacheBytes - previous.bytes);
    }
    while (imageCache.size >= MAX_IMAGE_CACHE_ENTRIES || imageCacheBytes + bytes > MAX_IMAGE_CACHE_BYTES) {
      const oldestKey = imageCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = imageCache.get(oldestKey);
      imageCache.delete(oldestKey);
      imageCacheBytes = Math.max(0, imageCacheBytes - (oldest?.bytes || 0));
    }
    imageCache.set(source, {
      body,
      bytes,
      headers: [...headers.entries()],
      expiresAt: Date.now() + Math.min(ttlMs, MAX_IMAGE_CACHE_TTL_MS)
    });
    imageCacheBytes += bytes;
  };
  const cachedImageBody = (body) => {
    let delivered = false;
    return new ReadableStream({
      pull(controller) {
        if (delivered) {
          controller.close();
          return;
        }
        delivered = true;
        controller.enqueue(body);
      }
    });
  };
  protocolApi.handle('tidings-media', async (request) => {
    const requestUrl = new URL(request.url);
    if (requestUrl.hostname === 'image') {
      let response;
      let releaseSlot = null;
      let controller = null;
      let abort = null;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (abort) request.signal?.removeEventListener?.('abort', abort);
        if (controller) imageControllers.delete(controller);
        if (releaseSlot) {
          releaseSlot();
          releaseSlot = null;
        }
      };
      try {
        const generation = String(requestUrl.searchParams.get('g') || '').slice(0, 80);
        const requestedLane = String(requestUrl.searchParams.get('p') || 'legacy');
        const lane = ['article', 'scope', 'background'].includes(requestedLane) ? requestedLane : 'legacy';
        const target = await imageRequestTargetWithDeferredPayload(request.url, service, async () => {
          releaseSlot = await acquireImageSlot(request.signal, generation, lane);
        });
        if (!releaseSlot) releaseSlot = await acquireImageSlot(request.signal, generation, lane);
        const { entry, feed, source } = target;
        controller = new AbortController();
        controller._tidingsGeneration = generation;
        controller._tidingsLane = lane;
        imageControllers.add(controller);
        abort = () => controller.abort();
        request.signal?.addEventListener?.('abort', abort, { once: true });
        if (request.signal?.aborted) throw mediaError('Image request aborted', 499);
        const cached = cachedImage(source);
        if (cached) {
          const body = trackedWebStream(cachedImageBody(cached.body), {
            maxOutputChunkBytes: IMAGE_OUTPUT_CHUNK_BYTES,
            timeoutMs: imageBodyTimeoutMs,
            cleanupTimeoutMs: responseBodyCleanupTimeoutMs,
            release,
            abort,
            signal: controller.signal,
            abortMessage: 'Image request aborted',
            timeoutMessage: 'Cached image delivery exceeded total timeout',
            traceKind: `image:${lane}`,
            traceTransport: 'cache'
          });
          return new Response(body, { status: 200, headers: cached.headers });
        }
        const referrer = imageReferrer(entry.link, source);
        const timer = setTimeout(() => controller.abort(), MEDIA_HEADER_TIMEOUT_MS);
        try {
          const policy = await subscriptionChildPolicy(entryNetworkRoot(service, entry, feed, source),
            entry.accountId ? null : service.data.settings?.network, {
            signal: controller.signal,
            timeoutMs: MEDIA_HEADER_TIMEOUT_MS
          }, childPolicy);
          let fetchError = null;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              response = await fetchPolicy(source, {
                policy,
                signal: controller.signal,
                maxRedirects: 3,
                headers: {
                  Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.1',
                  ...(browserUserAgent ? { 'User-Agent': browserUserAgent } : {}),
                  ...(referrer ? { Referer: referrer } : {})
                }
              });
              fetchError = null;
            } catch (error) {
              fetchError = error;
            }
            const transientStatus = [408, 425, 429].includes(response?.status) || response?.status >= 500;
            const retry = attempt === 0 && !controller.signal.aborted && (fetchError || transientStatus);
            if (!retry) break;
            const cleaned = !response
              || await cancelResponseBody(response, responseBodyCleanupTimeoutMs);
            response = null;
            if (!cleaned) {
              controller.abort();
              throw mediaError('Upstream image cleanup timed out', 504);
            }
            await new Promise((resolve) => setTimeout(resolve, IMAGE_TRANSIENT_RETRY_DELAY_MS));
            if (controller.signal.aborted) break;
          }
          if (fetchError) throw fetchError;
          if (controller.signal.aborted) throw mediaError('Image request aborted', 499);
        } finally {
          clearTimeout(timer);
        }
        if (response.status !== 200) {
          const upstreamStatus = response.status >= 400 && response.status <= 599
            ? response.status
            : 502;
          throw mediaError(`Upstream image returned HTTP ${response.status}`, upstreamStatus);
        }
        const mime = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!/^image\//.test(mime)) throw mediaError('Upstream response is not an image', 415);
        const declared = Number(response.headers?.get?.('content-length') || 0);
        if (declared > MAX_IMAGE_BYTES) throw mediaError('Upstream image exceeds size limit', 413);
        const headers = imageResponseHeaders(response);
        const cacheControl = String(headers.get('cache-control') || '').toLowerCase();
        const maxAgeSeconds = Number(cacheControl.match(/(?:^|,)\s*max-age=(\d+)/)?.[1] || 0);
        const requestSensitiveVary = hasRequestSensitiveVary(response);
        const isSvg = mime === 'image/svg+xml';
        const inspectChunk = isSvg ? null : imageDimensionGuard(mime, {
          maxPixels: maxImagePixels,
          maxDimension: maxImageDimension,
          maxHeaderBytes: maxImageHeaderBytes
        });
        if (!isSvg && !inspectChunk) throw mediaError('Upstream image format cannot be safely validated', 415);
        if (requestSensitiveVary) headers.set('cache-control', 'no-store');
        const cacheable = !requestSensitiveVary
          && !/(?:^|,)\s*(?:no-store|no-cache|private)(?:\s*(?:=|,|$))/.test(cacheControl)
          && maxAgeSeconds > 0;
        if (isSvg) {
          const boundedBody = trackedWebStream(response.body, {
            maxBytes: MAX_IMAGE_BYTES,
            idleTimeoutMs: imageBodyIdleTimeoutMs,
            timeoutMs: imageBodyTimeoutMs,
            cleanupTimeoutMs: responseBodyCleanupTimeoutMs,
            release,
            abort,
            signal: controller.signal,
            traceKind: `image:svg:${lane}`,
            traceTransport: response?.network?.transport || 'unknown'
          });
          if (!boundedBody) throw mediaError('Upstream SVG body is unavailable', 502);
          const sourceBody = Buffer.from(await new Response(boundedBody).arrayBuffer());
          const safeBody = sanitizeSvgImage(sourceBody, {
            maxPixels: maxImagePixels,
            maxDimension: maxImageDimension
          });
          headers.set('content-type', 'image/svg+xml; charset=utf-8');
          headers.set('content-length', String(safeBody.length));
          headers.delete('etag');
          headers.delete('last-modified');
          if (cacheable) rememberImage(source, safeBody, headers, maxAgeSeconds * 1000);
          return new Response(safeBody, { status: 200, headers });
        }
        const chunks = [];
        const body = trackedWebStream(response.body, {
          maxOutputChunkBytes: IMAGE_OUTPUT_CHUNK_BYTES,
          maxBytes: MAX_IMAGE_BYTES,
          idleTimeoutMs: imageBodyIdleTimeoutMs,
          timeoutMs: imageBodyTimeoutMs,
          cleanupTimeoutMs: responseBodyCleanupTimeoutMs,
          release,
          abort,
          signal: controller.signal,
          inspectChunk,
          onChunk: cacheable ? (chunk) => chunks.push(Buffer.from(chunk)) : null,
          onComplete: cacheable ? () => rememberImage(source, Buffer.concat(chunks), headers, maxAgeSeconds * 1000) : null,
          traceKind: `image:${lane}`,
          traceTransport: response?.network?.transport || 'unknown'
        });
        return new Response(body, {
          status: 200,
          headers
        });
      } catch (error) {
        controller?.abort();
        if (response) await cancelResponseBody(response, responseBodyCleanupTimeoutMs);
        release();
        return new Response(error.message || 'Image proxy failed', {
          status: Number(error.status) || 502,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
        });
      }
    }
    if (activeStreams >= MAX_ACTIVE_MEDIA_STREAMS) return new Response('Media proxy busy', { status: 503 });
    activeStreams += 1;
    let response;
    let controller = null;
    let abortRequest = null;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (abortRequest) request.signal?.removeEventListener?.('abort', abortRequest);
      activeStreams = Math.max(0, activeStreams - 1);
    };
    try {
      const { entry, feed, source } = await mediaRequestTargetWithDeferredPayload(request.url, service);
      const range = request.headers.get('range') || '';
      if (range && !/^bytes=\d*-\d*$/.test(range)) throw mediaError('Unsupported media range', 416);
      controller = new AbortController();
      abortRequest = () => controller.abort();
      request.signal?.addEventListener?.('abort', abortRequest, { once: true });
      if (request.signal?.aborted) throw mediaError('Media request aborted', 499);
      const timer = setTimeout(() => controller.abort(), MEDIA_HEADER_TIMEOUT_MS);
      try {
        const policy = await subscriptionChildPolicy(entryNetworkRoot(service, entry, feed, source),
          entry.accountId ? null : service.data.settings?.network, {
          signal: controller.signal,
          timeoutMs: MEDIA_HEADER_TIMEOUT_MS
        }, childPolicy);
        response = await fetchPolicy(source, {
          policy,
          signal: controller.signal,
          maxRedirects: 3,
          headers: {
            Accept: 'video/*,audio/*;q=0.9,*/*;q=0.1',
            ...(browserUserAgent ? { 'User-Agent': browserUserAgent } : {}),
            ...(imageReferrer(entry.link, source) ? { Referer: imageReferrer(entry.link, source) } : {}),
            ...(range ? { Range: range } : {})
          }
        });
      } finally {
        clearTimeout(timer);
      }
      if (![200, 206].includes(response.status)) throw mediaError(`Upstream media returned HTTP ${response.status}`, 502);
      const mime = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
      if (mime && !/^(video|audio)\//.test(mime) && mime !== 'application/octet-stream') {
        throw mediaError('Upstream response is not media', 415);
      }
      const stream = trackedWebStream(response.body, {
        idleTimeoutMs: mediaBodyIdleTimeoutMs,
        cleanupTimeoutMs: responseBodyCleanupTimeoutMs,
        release,
        abort: () => controller.abort(),
        signal: controller.signal,
        abortMessage: 'Media request aborted',
        idleTimeoutMessage: 'Upstream media stream idle timeout',
        cancelOnComplete: true,
        traceKind: 'media:stream',
        traceTransport: response?.network?.transport || 'unknown'
      });
      return new Response(stream, {
        status: response.status,
        headers: mediaResponseHeaders(response)
      });
    } catch (error) {
      controller?.abort();
      if (response) await cancelResponseBody(response, responseBodyCleanupTimeoutMs);
      release();
      return new Response(error.message || 'Media proxy failed', {
        status: Number(error.status) || 502,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
      });
    }
  });
}

module.exports = {
  MAX_ACTIVE_IMAGE_STREAMS,
  MAX_ACTIVE_ARTICLE_IMAGE_STREAMS,
  MAX_ACTIVE_SCOPE_IMAGE_STREAMS,
  MAX_ACTIVE_BACKGROUND_IMAGE_STREAMS,
  MAX_QUEUED_IMAGE_REQUESTS,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_HEADER_BYTES,
  MAX_IMAGE_PIXELS,
  MAX_GIF_DECODED_PIXELS,
  MAX_GIF_FRAMES,
  MAX_ACTIVE_MEDIA_STREAMS,
  MEDIA_BODY_IDLE_TIMEOUT_MS,
  RESPONSE_BODY_CLEANUP_TIMEOUT_MS,
  cancelResponseBody,
  entryImageSources,
  entryNetworkRoot,
  hasRequestSensitiveVary,
  imageDimensionGuard,
  imageRequestTarget,
  imageResponseHeaders,
  mediaRequestTarget,
  registerMediaProtocol,
  trackedWebStream
};
