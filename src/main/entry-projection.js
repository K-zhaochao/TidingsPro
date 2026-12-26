const { entryListProjectionHints } = require('./entry-query-shared');

const DEFERRED_ENTRY_MARKER = '__tidingsDeferredPayload';
const DEFERRED_ENTRY_FIELDS = [
  'contentHtml', 'text', 'body', 'summary', 'aiSummary',
  'translations', 'subtitles', 'attachments', 'images', 'media'
];
const MAX_ENTRY_PROJECTION_BYTES = 4 * 1024;
const MAX_ENTRY_IDENTITY_BYTES = 2 * 1024;

// Exclude DEFERRED_ENTRY_FIELDS as we copy. Deleting fields from every new
// object leaves a much larger property dictionary in the resident list.
function entryMetadata({
  contentHtml, text, body, summary, aiSummary, translations, subtitles, attachments, images, media, ...metadata
}) {
  return metadata;
}

function mediaEvidence(entry = {}) {
  const media = Array.isArray(entry.media) ? entry.media : [];
  if (entry.type === 'audio' && (entry.audioUrl || media.some((item) => /^audio\//i.test(item?.type || '')))) return 'audio';
  if (entry.type === 'pictures' && (entry.imageUrl || (Array.isArray(entry.images) && entry.images.length)
    || media.some((item) => item?.role === 'image' || /^image\//i.test(item?.type || '')))) return 'pictures';
  if (entry.type === 'videos' && (entry.embedUrl || entry.videoUrl || media.some((item) =>
    /^video\//i.test(item?.type || '') || /\.(?:mp4|webm|ogg|ogv|m4v)(?:[?#]|$)/i.test(item?.url || '')
  ))) return 'videos';
  return '';
}

function projectEntry(entry = {}, hints = null, options = {}) {
  let identityBytes = 0;
  for (const field of ['id', 'feedId', 'accountId', 'remoteId']) {
    const bytes = Buffer.byteLength(String(entry[field] || ''));
    if (bytes > MAX_ENTRY_IDENTITY_BYTES) {
      const error = new Error(`Entry ${field} exceeds the startup identity limit`);
      error.code = 'ENTRY_PROJECTION_IDENTITY_TOO_LARGE';
      throw error;
    }
    identityBytes += bytes;
  }
  // A nearly full identity can still exceed the final budget. Keep the
  // exceptional fallback non-mutating so callers retain their source on error.
  if (options.inPlace && identityBytes > MAX_ENTRY_PROJECTION_BYTES - 1024) {
    return projectEntry(entry, hints);
  }
  const projection = options.inPlace ? entry : entryMetadata(entry);
  projection[DEFERRED_ENTRY_MARKER] = true;
  projection.__tidingsMediaEvidence = hints?.mediaEvidence
    || mediaEvidence(entry) || entry.__tidingsMediaEvidence || '';
  projection.__tidingsTextLength = Number(hints?.textLength
    ?? (entry.text === undefined ? entry.__tidingsTextLength : String(entry.text || '').length)) || 0;
  projection.__tidingsHtmlLength = Number(hints?.htmlLength
    ?? (entry.contentHtml === undefined ? entry.__tidingsHtmlLength : String(entry.contentHtml || '').length)) || 0;
  projection.__tidingsHasImage = hints?.hasImage ?? (entry.imageUrl === undefined
    ? !!entry.__tidingsHasImage : !!entry.imageUrl);
  projection.__tidingsRichnessScore = Number(hints?.richness) || (
    (entry.fullTextStatus === 'full' ? 100000 : 0)
    + projection.__tidingsTextLength + projection.__tidingsHtmlLength
    + (projection.__tidingsHasImage ? 500 : 0)
  );
  const hasSourceContent = !!(entry.text || entry.summary || entry.contentHtml
    || (Array.isArray(entry.body) && entry.body.length));
  projection.__tidingsHasContent = hints?.hasContent ?? !!(entry.contentHtml || entry.text
    || (Array.isArray(entry.body) && entry.body.length) || entry.__tidingsHasContent);
  const derived = hints || (hasSourceContent ? entryListProjectionHints(entry) : {
    listExcerpt: entry.listExcerpt || '',
    listHasSubstantialContent: entry.listHasSubstantialContent ?? false
  });
  projection.listExcerpt = derived.listExcerpt || entry.listExcerpt || '';
  projection.listHasSubstantialContent = derived.listHasSubstantialContent ?? entry.listHasSubstantialContent ?? false;
  if (options.inPlace) {
    for (const field of DEFERRED_ENTRY_FIELDS) delete projection[field];
  }
  if (Buffer.byteLength(JSON.stringify(projection)) <= MAX_ENTRY_PROJECTION_BYTES) return projection;

  const minimal = {
    [DEFERRED_ENTRY_MARKER]: true,
    __tidingsMinimalProjection: true,
    __tidingsHasContent: projection.__tidingsHasContent,
    __tidingsTextLength: projection.__tidingsTextLength,
    __tidingsHtmlLength: projection.__tidingsHtmlLength,
    __tidingsHasImage: projection.__tidingsHasImage,
    __tidingsRichnessScore: projection.__tidingsRichnessScore,
    listExcerpt: projection.listExcerpt,
    listHasSubstantialContent: projection.listHasSubstantialContent,
    __tidingsMediaEvidence: projection.__tidingsMediaEvidence
  };
  const fields = {
    id: 0, feedId: 0, accountId: 0, provider: 128, remoteId: 0,
    type: 32, publishedAt: 64, updatedAt: 64, read: 0, starred: 0,
    title: 512, link: 2048, sourceTitle: 512, author: 256,
    imageUrl: 2048, audioUrl: 2048, videoUrl: 2048, embedUrl: 2048,
    guid: 512, duration: 0, bodyExpected: 0, fullTextStatus: 32,
    fullTextVersion: 0, fullTextFetchedAt: 64
  };
  for (const [field, maxBytes] of Object.entries(fields)) {
    const value = projection[field];
    if (value === undefined) continue;
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) continue;
    if (typeof value === 'string' && maxBytes > 0 && Buffer.byteLength(value) > maxBytes) continue;
    minimal[field] = value;
  }
  if (Buffer.byteLength(JSON.stringify(minimal)) <= MAX_ENTRY_PROJECTION_BYTES) return minimal;
  for (const field of ['imageUrl', 'audioUrl', 'videoUrl', 'embedUrl', 'link', 'title', 'sourceTitle', 'author', 'guid']) {
    delete minimal[field];
    if (Buffer.byteLength(JSON.stringify(minimal)) <= MAX_ENTRY_PROJECTION_BYTES) break;
  }
  if (Buffer.byteLength(JSON.stringify(minimal)) > MAX_ENTRY_PROJECTION_BYTES) {
    const error = new Error('Entry identity exceeds the startup projection limit');
    error.code = 'ENTRY_PROJECTION_IDENTITY_TOO_LARGE';
    throw error;
  }
  return minimal;
}

module.exports = {
  DEFERRED_ENTRY_MARKER,
  DEFERRED_ENTRY_FIELDS,
  MAX_ENTRY_IDENTITY_BYTES,
  MAX_ENTRY_PROJECTION_BYTES,
  entryMetadata,
  projectEntry
};
