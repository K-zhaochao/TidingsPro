const { entryListProjectionHints } = require('./entry-query-shared');
const { projectEntry, MAX_ENTRY_IDENTITY_BYTES, DEFERRED_ENTRY_FIELDS } = require('./entry-projection');

const STRIPPED_ENTRY_JSON = `json_remove(payload,
  '$.contentHtml', '$.text', '$.body', '$.summary', '$.aiSummary',
  '$.translations', '$.subtitles', '$.attachments', '$.images', '$.media')`;
const boundedValue = (field, bytes) => `CASE WHEN length(CAST(json_extract(payload, '$.${field}') AS BLOB)) <= ${bytes}
  THEN json_extract(payload, '$.${field}') ELSE NULL END`;
const OVERSIZED_IDENTITY = `length(CAST(id AS BLOB)) > ${MAX_ENTRY_IDENTITY_BYTES}
  OR length(CAST(feed_id AS BLOB)) > ${MAX_ENTRY_IDENTITY_BYTES}
  OR CASE WHEN json_valid(payload) THEN
    length(CAST(COALESCE(json_extract(payload, '$.accountId'), '') AS BLOB)) > ${MAX_ENTRY_IDENTITY_BYTES}
    OR length(CAST(COALESCE(json_extract(payload, '$.remoteId'), '') AS BLOB)) > ${MAX_ENTRY_IDENTITY_BYTES}
    ELSE 0 END`;
const MINIMAL_ENTRY_JSON = `json_object(
  'id', id, 'feedId', feed_id,
  'type', CASE WHEN length(CAST(type AS BLOB)) <= 32 THEN type ELSE 'articles' END,
  'publishedAt', CASE WHEN length(CAST(published_at AS BLOB)) <= 64 THEN published_at ELSE '' END,
  'read', json(CASE WHEN is_read <> 0 THEN 'true' ELSE 'false' END),
  'starred', json(CASE WHEN is_starred <> 0 THEN 'true' ELSE 'false' END),
  'accountId', ${boundedValue('accountId', 2048)},
  'remoteId', ${boundedValue('remoteId', 2048)},
  'provider', ${boundedValue('provider', 128)},
  'title', ${boundedValue('title', 512)},
  'link', ${boundedValue('link', 2048)},
  'sourceTitle', ${boundedValue('sourceTitle', 512)},
  'author', ${boundedValue('author', 256)},
  'imageUrl', ${boundedValue('imageUrl', 2048)},
  'audioUrl', ${boundedValue('audioUrl', 2048)},
  'videoUrl', ${boundedValue('videoUrl', 2048)},
  'embedUrl', ${boundedValue('embedUrl', 2048)},
  'guid', ${boundedValue('guid', 512)},
  'bodyExpected', json_extract(payload, '$.bodyExpected'),
  'fullTextStatus', ${boundedValue('fullTextStatus', 32)},
  'fullTextVersion', json_extract(payload, '$.fullTextVersion'),
  'fullTextFetchedAt', ${boundedValue('fullTextFetchedAt', 64)})`;

const LIGHTWEIGHT_ENTRY_COLUMNS = `
CASE WHEN length(CAST(id AS BLOB)) <= ${MAX_ENTRY_IDENTITY_BYTES} THEN id ELSE '' END AS id,
        richness,
        CASE WHEN ${OVERSIZED_IDENTITY} THEN 1 ELSE 0 END AS oversized_identity,
        CASE WHEN ${OVERSIZED_IDENTITY} THEN NULL WHEN json_valid(payload) THEN
          CASE WHEN length(CAST(${STRIPPED_ENTRY_JSON} AS BLOB)) <= 16384
            THEN ${STRIPPED_ENTRY_JSON} ELSE ${MINIMAL_ENTRY_JSON} END
          ELSE NULL END AS projected_payload,
        CASE WHEN json_valid(payload) THEN substr(json_extract(payload, '$.summary'), 1, 4096) ELSE '' END AS summary_preview,
        CASE WHEN json_valid(payload) THEN substr(json_extract(payload, '$.text'), 1, 4096) ELSE '' END AS text_preview,
        CASE WHEN json_valid(payload) THEN substr(json_extract(payload, '$.contentHtml'), 1, 4096) ELSE '' END AS html_preview,
        CASE WHEN json_valid(payload) THEN length(json_extract(payload, '$.text')) ELSE 0 END AS text_length,
        CASE WHEN json_valid(payload) THEN length(json_extract(payload, '$.contentHtml')) ELSE 0 END AS html_length,
        CASE WHEN json_valid(payload) THEN json_array_length(payload, '$.body') ELSE 0 END AS body_block_count,
        CASE WHEN json_valid(payload) THEN CASE
          WHEN type = 'audio' AND (
            COALESCE(json_extract(payload, '$.audioUrl'), '') <> ''
            OR EXISTS (SELECT 1 FROM json_each(payload, '$.media') AS item
              WHERE CASE WHEN item.type = 'object'
                THEN json_extract(item.value, '$.type') LIKE 'audio/%' ELSE 0 END)
          ) THEN 'audio'
          WHEN type = 'pictures' AND (
            COALESCE(json_extract(payload, '$.imageUrl'), '') <> ''
            OR json_array_length(payload, '$.images') > 0
            OR EXISTS (SELECT 1 FROM json_each(payload, '$.media') AS item
              WHERE CASE WHEN item.type = 'object' THEN
                json_extract(item.value, '$.role') = 'image'
                OR json_extract(item.value, '$.type') LIKE 'image/%' ELSE 0 END)
          ) THEN 'pictures'
          WHEN type = 'videos' AND (
            COALESCE(json_extract(payload, '$.embedUrl'), '') <> ''
            OR COALESCE(json_extract(payload, '$.videoUrl'), '') <> ''
            OR EXISTS (SELECT 1 FROM json_each(payload, '$.media') AS item
              WHERE CASE WHEN item.type = 'object' THEN
                json_extract(item.value, '$.type') LIKE 'video/%'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.mp4'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.mp4?%'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.mp4#%'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.webm'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.webm?%'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.webm#%'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.ogg'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.ogg?%'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.ogg#%'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.ogv'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.ogv?%'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.ogv#%'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.m4v'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.m4v?%'
                OR lower(COALESCE(json_extract(item.value, '$.url'), '')) LIKE '%.m4v#%'
                ELSE 0 END)
          ) THEN 'videos'
          ELSE '' END ELSE '' END AS media_evidence
`;

function projectLightweightEntryRow(row) {
  if (row.oversized_identity) {
    const error = new Error('Entry identity exceeds the startup projection limit');
    error.code = 'ENTRY_PROJECTION_IDENTITY_TOO_LARGE';
    throw error;
  }
  const entry = JSON.parse(row.projected_payload);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || !entry.id || entry.id !== row.id) {
    throw new Error('Entry payload identity does not match its SQLite row');
  }
  const hints = entryListProjectionHints({
    ...entry,
    summary: row.summary_preview || '',
    text: row.text_preview || '',
    contentHtml: row.html_preview || ''
  });
  hints.hasContent = !!(row.text_preview || row.html_preview || row.body_block_count);
  hints.richness = row.richness;
  hints.textLength = row.text_length;
  hints.htmlLength = row.html_length;
  hints.mediaEvidence = row.media_evidence || '';
  return projectEntry(entry, hints);
}

// The storage worker can parse an ordinary sized row once, rather than
// evaluating every SQLite JSON path for every article on each launch. Read
// one bounded value at a time. Never sort or post raw payloads to Main.
const WORKER_ROW_LIMIT = 32 * 1024;
const WORKER_ENTRY_COLUMNS = `
  rowid, richness,
  CASE WHEN octet_length(id) <= ${MAX_ENTRY_IDENTITY_BYTES} THEN id END AS id,
  CASE WHEN type = 'articles' AND octet_length(payload) <= ${WORKER_ROW_LIMIT}
    AND octet_length(feed_id) <= ${MAX_ENTRY_IDENTITY_BYTES}
    THEN payload END AS bounded_payload`;

function projectWorkerEntryRow(row, fallback) {
  if (row.id == null || !row.bounded_payload) return fallback();
  let entry;
  try { entry = JSON.parse(row.bounded_payload); } catch { return fallback(); }
  if (!entry?.id || entry.id !== row.id || entry.type !== 'articles') return fallback();
  const { summary = '', text = '', contentHtml = '' } = entry;
  // SQLite counts Unicode code points, stops at NUL and stringifies
  // non-string fields differently. Let the original path handle these.
  for (const value of [summary, text, contentHtml]) {
    if (typeof value !== 'string' || /[\0\ud800-\udbff]/.test(value)) return fallback();
  }
  const preview = {};
  for (const key of Object.keys(entry)) {
    if (key === '__proto__') return fallback();
    if (!DEFERRED_ENTRY_FIELDS.includes(key)) preview[key] = entry[key];
  }
  const hints = entryListProjectionHints({
    ...preview,
    summary: summary.slice(0, 4096),
    text: text.slice(0, 4096),
    contentHtml: contentHtml.slice(0, 4096)
  });
  hints.hasContent = !!(text || contentHtml || (Array.isArray(entry.body) && entry.body.length));
  hints.richness = row.richness;
  hints.textLength = text.length;
  hints.htmlLength = contentHtml.length;
  // Keep the SQL media checks and oversized metadata fallback in one place.
  if (row.bounded_payload.length > 4096 && Buffer.byteLength(JSON.stringify(preview)) > 16384) return fallback();
  return projectEntry(preview, hints, { inPlace: true });
}

module.exports = {
  LIGHTWEIGHT_ENTRY_COLUMNS, projectLightweightEntryRow, WORKER_ENTRY_COLUMNS, projectWorkerEntryRow
};
