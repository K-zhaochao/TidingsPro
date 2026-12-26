const { parentPort, workerData } = require('node:worker_threads');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { deserialize, serialize } = require('node:v8');
const { EntryStateDb } = require('./entry-state-db');
const { acceptTextFrame, restoreTextFields } = require('./entry-text-frames');
const { LIGHTWEIGHT_ENTRY_COLUMNS, projectLightweightEntryRow } = require('./entry-lightweight-projection');
const { verifyFeedMigrationBackup, streamFeedMigrationBackup } = require('./feed-migration-backup');
const {
  decodeCursor,
  encodeCursor,
  entryListProjectionHints,
  entryQueryFingerprint,
  timeValue
} = require('./entry-query-shared');

const readOnly = workerData.readOnly === true;
const entryStateDb = readOnly ? null : new EntryStateDb(workerData.dataDir);
// The reader can start before a new library exists. Open its connection on
// demand so startup never creates a file or pins a snapshot ahead of a read.
let db = entryStateDb?.db;
const candidateBarrierReleases = new Map();
const writeBarrierReleases = new Map();
const COPY_SUMMARY_LIMIT = 64;
const LOAD_RESULT_CHUNK_ITEMS = 64;
const LOAD_RESULT_FRAME_BYTES = 512 * 1024;
let activeWrite = null;
let activeLoadResult = null;
let shellAggregateCache = null;
db?.exec('PRAGMA busy_timeout = 5000');
function cursorStaleError() {
  const error = new Error('Entry query cursor is stale');
  error.code = 'ENTRY_QUERY_CURSOR_STALE';
  return error;
}

function parseEntryRow(row) {
  const entry = JSON.parse(row.payload);
  return {
    ...entry,
    id: entry.id || row.id,
    feedId: entry.feedId || row.feed_id || '',
    accountId: entry.accountId || row.account_id || '',
    type: entry.type || row.type || 'articles',
    publishedAt: entry.publishedAt || row.published_at || '',
    read: entry.read ?? !!row.is_read
  };
}

function compactEntryForList(entry, view) {
  const common = {
    id: entry.id,
    feedId: entry.feedId,
    accountId: entry.accountId || '',
    title: entry.title,
    sourceTitle: entry.sourceTitle,
    author: entry.author,
    imageUrl: entry.imageUrl,
    duration: entry.duration,
    read: !!entry.read,
    starred: !!entry.starred
  };
  if (view === 'videos') {
    return {
      ...common,
      publishedAt: entry.publishedAt,
      updatedAt: entry.updatedAt,
      duration: entry.duration,
      videoUrl: entry.videoUrl,
      link: entry.link,
      embedUrl: entry.embedUrl,
      subtitles: entry.subtitles,
      subtitleStatus: entry.subtitleStatus
    };
  }
  if (view === 'pictures') {
    return {
      ...common,
      link: entry.link
    };
  }
  return {
    ...common,
    type: entry.type,
    publishedAt: entry.publishedAt,
    updatedAt: entry.updatedAt,
    fullTextStatus: entry.fullTextStatus,
    ...entryListProjectionHints(entry)
  };
}

function canonicalColumn(alias) {
  return `${alias}.canonical_key`;
}

function buildScope(alias, options = {}) {
  const clauses = [];
  const params = [];
  const feedIds = Array.isArray(options.feedIds) ? [...new Set(options.feedIds.filter(Boolean))] : [];
  if (feedIds.length) {
    clauses.push(`${alias}.feed_id IN (${feedIds.map(() => '?').join(', ')})`);
    params.push(...feedIds);
  }
  if (Object.hasOwn(options, 'accountId')) {
    clauses.push(`${alias}.account_id = ?`);
    params.push(String(options.accountId || ''));
  }
  return { clauses, params };
}

function appendScope(conditions, params, alias, options) {
  const scope = buildScope(alias, options);
  conditions.push(...scope.clauses);
  params.push(...scope.params);
}

function appendGroupExists(conditions, params, alias, options, predicate, exists = true) {
  const scope = buildScope(alias, options);
  conditions.push(`${exists ? '' : 'NOT '}EXISTS (
    SELECT 1 FROM entries ${alias}
    WHERE ${[
      ...scope.clauses,
      `${canonicalColumn(alias)} = ${canonicalColumn('e')}`,
      predicate
    ].join(' AND ')}
  )`);
  params.push(...scope.params);
}

function representativeWhere(options = {}, cursor = null) {
  const conditions = [];
  const params = [];
  appendScope(conditions, params, 'e', options);

  const richerScope = buildScope('richer', options);
  conditions.push(`NOT EXISTS (
    SELECT 1 FROM entries richer
    WHERE ${[
      ...richerScope.clauses,
      `${canonicalColumn('richer')} = ${canonicalColumn('e')}`,
      `(richer.richness > e.richness
        OR (richer.richness = e.richness AND richer.rowid < e.rowid))`
    ].join(' AND ')}
  )`);
  params.push(...richerScope.params);

  const view = options.view || 'articles';
  if (view === 'articles') conditions.push(`(e.type = '' OR e.type = 'articles')`);
  else if (view !== 'all') {
    conditions.push('e.type = ?');
    params.push(view);
  }

  if (options.read !== undefined) {
    appendGroupExists(conditions, params, 'read_copy', options, 'read_copy.is_read = 0', !options.read);
  }
  if (options.starred !== undefined) {
    appendGroupExists(conditions, params, 'starred_copy', options, 'starred_copy.is_starred = 1', !!options.starred);
  }
  if (cursor) {
    const cursorMs = timeValue(cursor.lastTimelineAt);
    conditions.push(`(e.timeline_ms < ? OR (e.timeline_ms = ? AND ${canonicalColumn('e')} < ?))`);
    params.push(cursorMs, cursorMs, cursor.lastCanonicalKey);
  }
  return { sql: conditions.length ? conditions.join(' AND ') : '1', params };
}

function queryCandidateGroups(options, cursor, limit) {
  const where = representativeWhere(options, cursor);
  return db.prepare(`
    SELECT
      ${canonicalColumn('e')} AS canonical_key,
      e.id AS representative_id,
      e.timeline_at AS representative_timeline_at,
      e.timeline_ms AS representative_timeline_ms,
      e.feed_id, e.type, e.published_at, e.is_read, e.account_id, e.payload
    FROM entries e
    WHERE ${where.sql}
    ORDER BY e.timeline_ms DESC, ${canonicalColumn('e')} DESC
    LIMIT ?
  `).all(...where.params, limit + 1);
}

function countCandidateGroups(options) {
  const scope = buildScope('e', options);
  const params = [...scope.params];
  const having = [];
  const view = options.view || 'articles';
  if (view !== 'all') {
    const representativeScope = buildScope('representative', options);
    const typePredicate = view === 'articles'
      ? `(COALESCE((
          SELECT representative.type
          FROM entries representative
          WHERE ${[
            ...representativeScope.clauses,
            `${canonicalColumn('representative')} = ${canonicalColumn('e')}`
          ].join(' AND ')}
          ORDER BY representative.richness DESC, representative.rowid ASC
          LIMIT 1
        ), 'articles') IN ('', 'articles'))`
      : `(
          SELECT representative.type
          FROM entries representative
          WHERE ${[
            ...representativeScope.clauses,
            `${canonicalColumn('representative')} = ${canonicalColumn('e')}`
          ].join(' AND ')}
          ORDER BY representative.richness DESC, representative.rowid ASC
          LIMIT 1
        ) = ?`;
    having.push(typePredicate);
    params.push(...representativeScope.params);
    if (view !== 'articles') params.push(view);
  }
  if (options.read !== undefined) having.push(`MIN(e.is_read) = ${options.read ? 1 : 0}`);
  if (options.starred !== undefined) having.push(`MAX(e.is_starred) = ${options.starred ? 1 : 0}`);
  return Number(db.prepare(`
    SELECT COUNT(*) AS count FROM (
      SELECT ${canonicalColumn('e')}
      FROM entries e
      ${scope.clauses.length ? `WHERE ${scope.clauses.join(' AND ')}` : ''}
      GROUP BY ${canonicalColumn('e')}
      ${having.length ? `HAVING ${having.join(' AND ')}` : ''}
    )
  `).get(...params).count) || 0;
}

function queryGroupRows(options, candidates) {
  if (!candidates.length) return [];
  const selectedValues = candidates.map(() => '(?, ?)').join(', ');
  const selectedParams = candidates.flatMap((row) => [row.canonical_key, row.representative_id]);
  const conditions = [];
  const params = [];
  appendScope(conditions, params, 'e', options);
  return db.prepare(`
    WITH selected(canonical_key, representative_id) AS (VALUES ${selectedValues}),
    ranked AS (
      SELECT
        e.id, e.feed_id, e.is_read, e.is_starred, e.account_id, e.rowid AS source_rowid,
        ${canonicalColumn('e')} AS canonical_key, selected.representative_id,
        COUNT(*) OVER (PARTITION BY ${canonicalColumn('e')}) AS total_copy_count,
        MIN(e.is_read) OVER (PARTITION BY ${canonicalColumn('e')}) AS all_read,
        MAX(e.is_starred) OVER (PARTITION BY ${canonicalColumn('e')}) AS any_starred,
        ROW_NUMBER() OVER (
          PARTITION BY ${canonicalColumn('e')}
          ORDER BY
            CASE WHEN e.id = selected.representative_id THEN 0 ELSE 1 END,
            CASE WHEN e.account_id = '' THEN 0 ELSE 1 END,
            e.rowid ASC
        ) AS summary_rank
      FROM entries e
      JOIN selected ON selected.canonical_key = ${canonicalColumn('e')}
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
    )
    SELECT * FROM ranked
    WHERE summary_rank <= ?
    ORDER BY canonical_key, summary_rank
  `).all(...selectedParams, ...params, COPY_SUMMARY_LIMIT);
}

function queryShellAggregate(options = {}) {
  const smokeReportBytes = Math.max(0, Number(options.smokeReportBytes) || 0);
  db.exec('BEGIN');
  try {
    const revision = Number(db.prepare(
      `SELECT value FROM entry_storage_meta WHERE key = 'revision'`
    ).get()?.value) || 0;
    if (shellAggregateCache?.revision === revision
        && shellAggregateCache.smokeReportBytes === smokeReportBytes) {
      db.exec('COMMIT');
      return shellAggregateCache.result;
    }
    const canonicalRows = db.prepare(`
      WITH ranked AS (
        SELECT
          type,
          MIN(is_read) OVER (PARTITION BY canonical_key) AS all_read,
          MAX(is_starred) OVER (PARTITION BY canonical_key) AS any_starred,
          ROW_NUMBER() OVER (
            PARTITION BY canonical_key
            ORDER BY richness DESC, rowid ASC
          ) AS representative_rank
        FROM entries
      )
      SELECT type, COUNT(*) AS total, SUM(any_starred) AS starred,
        SUM(CASE WHEN all_read = 0 THEN 1 ELSE 0 END) AS unread
      FROM ranked
      WHERE representative_rank = 1
      GROUP BY type
    `).all();
    const starred = canonicalRows.reduce((count, row) => count + Number(row.starred || 0), 0);
    const starsByAccount = starred ? db.prepare(`
      SELECT account_id, COUNT(DISTINCT canonical_key) AS count
      FROM entries WHERE is_starred = 1 GROUP BY account_id
    `).all() : [];
    const feedRows = db.prepare(`
      SELECT feed_id, type, COUNT(*) AS total,
        SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread,
        MAX(timeline_ms) AS latest_ms
      FROM entries
      GROUP BY feed_id, type
    `).all();
    const cacheBytes = Number(db.prepare(
      'SELECT COALESCE(SUM(cache_bytes), 0) AS total FROM entries'
    ).get()?.total) || 0;
    db.exec('COMMIT');

    const views = Object.fromEntries(['all', 'articles', 'x', 'pictures', 'videos', 'audio']
      .map((view) => [view, { total: 0, unread: 0 }]));
    for (const row of canonicalRows) {
      const type = row.type || 'articles';
      const total = Number(row.total) || 0;
      const unread = Number(row.unread) || 0;
      views.all.total += total;
      views.all.unread += unread;
      const view = type === '' ? 'articles' : type;
      if (views[view]) {
        views[view].total += total;
        views[view].unread += unread;
      }
    }
    const feeds = {};
    for (const row of feedRows) {
      const feedId = String(row.feed_id || '');
      if (!feedId) continue;
      const record = feeds[feedId] ||= { latestMs: 0, views: {} };
      const type = row.type || 'articles';
      const total = Number(row.total) || 0;
      const unread = Number(row.unread) || 0;
      record.latestMs = Math.max(record.latestMs, Number(row.latest_ms) || 0);
      record.views[type] ||= { total: 0, unread: 0 };
      record.views[type].total += total;
      record.views[type].unread += unread;
    }
    const result = {
      revision,
      views,
      feeds,
      favoriteCounts: {
        total: starred,
        byAccount: Object.fromEntries(starsByAccount.map((row) => [row.account_id || '', Number(row.count)]))
      },
      dockUnread: views.all.unread,
      cacheBytes: cacheBytes + smokeReportBytes
    };
    shellAggregateCache = { revision, smokeReportBytes, result };
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

async function queryEntries(options = {}, requestId = 0) {
  const view = options.view || 'articles';
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 100));
  const cursor = decodeCursor(options.cursor);
  const queryFingerprint = entryQueryFingerprint({ ...options, view });
  if (options.cursor && (!cursor || cursor.queryFingerprint !== queryFingerprint)) throw cursorStaleError();
  let candidateRows;
  let rows;
  let total;
  let snapshotRevision;
  db.exec('BEGIN');
  try {
    snapshotRevision = Number(db.prepare(
      `SELECT value FROM entry_storage_meta WHERE key = 'revision'`
    ).get()?.value) || 0;
    if (options.cursor && cursor.revision !== snapshotRevision) throw cursorStaleError();
    candidateRows = queryCandidateGroups({ ...options, view }, cursor, limit);
    if (options.testCandidateCheckpoint) {
      parentPort.postMessage({ id: requestId, checkpoint: 'candidates-selected' });
      await new Promise((resolve) => candidateBarrierReleases.set(requestId, resolve));
      candidateBarrierReleases.delete(requestId);
    }
    const pageCandidates = candidateRows.slice(0, limit);
    rows = queryGroupRows(options, pageCandidates);
    total = cursor ? cursor.total : countCandidateGroups({ ...options, view });
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }

  const parsedByCanonical = new Map();
  let parseFailures = 0;
  for (const row of candidateRows.slice(0, limit)) {
    try {
      parsedByCanonical.set(row.canonical_key, compactEntryForList(parseEntryRow(row), view));
    } catch {
      parseFailures += 1;
    }
  }
  const copiesByCanonical = new Map();
  for (const row of rows) {
    if (!copiesByCanonical.has(row.canonical_key)) copiesByCanonical.set(row.canonical_key, []);
    copiesByCanonical.get(row.canonical_key).push(row);
  }
  const pageCandidates = candidateRows.slice(0, limit);
  const items = pageCandidates.map((row) => {
    const entry = parsedByCanonical.get(row.canonical_key);
    if (!entry) return null;
    const copies = copiesByCanonical.get(row.canonical_key) || [];
    const totalCopyCount = Number(copies[0]?.total_copy_count) || 0;
    const hasMoreCopies = totalCopyCount > copies.length;
    if (!hasMoreCopies) {
      copies.sort((left, right) => (
        Number(!!left.account_id) - Number(!!right.account_id)
        || left.source_rowid - right.source_rowid
      ));
    }
    return {
      ...entry,
      read: !!copies[0]?.all_read,
      starred: !!copies[0]?.any_starred,
      duplicateIds: [...new Set(copies.map((copy) => copy.id))],
      feedIds: [...new Set(copies.map((copy) => copy.feed_id).filter(Boolean))],
      copies: copies.map((copy) => ({
        id: copy.id,
        feedId: copy.feed_id,
        accountId: copy.account_id || ''
      })),
      totalCopyCount,
      hasMoreCopies
    };
  }).filter(Boolean);
  const last = pageCandidates.at(-1);

  const result = {
    items,
    cursor: options.cursor || null,
    nextCursor: candidateRows.length > limit && last
      ? encodeCursor({
          revision: snapshotRevision,
          queryFingerprint,
          total,
          lastTimelineAt: last.representative_timeline_at,
          lastCanonicalKey: last.canonical_key
        })
      : null,
    total
  };
  if (options.includeDiagnostics) {
    result.diagnostics = {
      candidateRows: candidateRows.length,
      scannedRows: rows.length,
      parsedRows: parsedByCanonical.size,
      parseFailures
    };
    if (options.includePayloadDiagnostics) {
      result.diagnostics.sourcePayloadBytes = pageCandidates.reduce(
        (totalBytes, row) => totalBytes + Buffer.byteLength(row.payload || ''),
        0
      );
      result.diagnostics.serializedItemsBytes = Buffer.byteLength(JSON.stringify(items));
    }
    result.diagnostics.countedRows = cursor ? 0 : total;
  }
  return result;
}

function delay(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

function approximateSerializedBytes(value, seen = new Set()) {
  if (typeof value === 'string') return Buffer.byteLength(value) + 8;
  if (typeof value === 'number' || typeof value === 'bigint') return 16;
  if (typeof value === 'boolean') return 4;
  if (value === null || value === undefined) return 2;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value.byteLength + 16;
  if (typeof value !== 'object' || seen.has(value)) return 8;
  seen.add(value);
  let bytes = Array.isArray(value) ? 16 : 32;
  if (Array.isArray(value)) {
    for (const item of value) bytes += approximateSerializedBytes(item, seen);
  } else {
    for (const [key, item] of Object.entries(value)) {
      bytes += Buffer.byteLength(key) + approximateSerializedBytes(item, seen);
    }
  }
  return bytes;
}

function nextLoadResultFrame() {
  if (!activeLoadResult) return null;
  if (activeLoadResult.serializedChunk) {
    const start = activeLoadResult.serializedOffset;
    const end = Math.min(activeLoadResult.serializedChunk.byteLength, start + LOAD_RESULT_FRAME_BYTES);
    const frame = new Uint8Array(end - start);
    frame.set(activeLoadResult.serializedChunk.subarray(start, end));
    activeLoadResult.serializedOffset = end;
    const chunkComplete = end === activeLoadResult.serializedChunk.byteLength;
    if (chunkComplete) {
      activeLoadResult.serializedChunk = null;
      activeLoadResult.serializedOffset = 0;
    }
    return { frame, chunkComplete };
  }
  const entries = activeLoadResult.entries;
  if (activeLoadResult.entryOffset >= entries.length) return null;
  const start = activeLoadResult.entryOffset;
  let end = start;
  let estimatedBytes = 1024;
  while (end < entries.length && end - start < LOAD_RESULT_CHUNK_ITEMS) {
    const itemBytes = approximateSerializedBytes(entries[end]) + 16;
    if (end > start && estimatedBytes + itemBytes > LOAD_RESULT_FRAME_BYTES) break;
    estimatedBytes += itemBytes;
    end += 1;
  }
  let serializedChunk = serialize(entries.slice(start, end));
  while (serializedChunk.byteLength > LOAD_RESULT_FRAME_BYTES && end - start > 1) {
    end = start + Math.max(1, Math.floor((end - start) / 2));
    serializedChunk = serialize(entries.slice(start, end));
  }
  // The receiver retains each decoded chunk. Release the worker's copies as
  // soon as their serialized frame is ready instead of keeping both full sets
  // of article bodies alive for the entire startup transfer.
  entries.fill(null, start, end);
  activeLoadResult.entryOffset = end;
  activeLoadResult.serializedChunk = serializedChunk;
  activeLoadResult.serializedOffset = 0;
  return nextLoadResultFrame();
}

function sendNextLoadResultFrame() {
  const resultState = activeLoadResult;
  if (!resultState) return;
  const chunk = nextLoadResultFrame();
  if (!chunk) {
    activeLoadResult = null;
    parentPort.postMessage({ id: resultState.id, ok: true, result: resultState.metadata });
    return;
  }
  parentPort.postMessage({
    id: resultState.id,
    checkpoint: 'load-entries-result',
    payload: chunk
  }, [chunk.frame.buffer]);
  resultState.sentFrames += 1;
  if (resultState.testCrashAfterResultFrames === resultState.sentFrames) {
    setImmediate(() => process.exit(92));
  }
}

function applyEntryCommand(command = {}) {
  const args = Array.isArray(command.args) ? command.args : [];
  if (command.method !== 'replaceEntries') entryStateDb.finishReplaceEntries();
  if (command.method === 'upsertEntries') entryStateDb.upsertEntries(...args);
  else if (command.method === 'assertRevision') entryStateDb.assertRevision(...args);
  else if (command.method === 'mergeMigrationEntries') entryStateDb.mergeMigrationEntries(...args);
  else if (command.method === 'setMigrationFeedType') entryStateDb.setMigrationFeedType(...args);
  else if (command.method === 'replaceEntries') {
    if (command.firstChunk) {
      entryStateDb.finishReplaceEntries();
      entryStateDb.beginReplaceEntries();
    }
    entryStateDb.appendReplaceEntries(...args);
  }
  else if (command.method === 'removeFeedEntries') entryStateDb.removeFeedEntries(...args);
  else if (command.method === 'removeEntries') entryStateDb.removeEntries(...args);
  else {
    const error = new Error(`Unsupported entry storage command: ${command.method || ''}`);
    error.code = 'ENTRY_STORAGE_COMMAND_UNSUPPORTED';
    throw error;
  }
}

function rollbackActiveWrite() {
  if (!activeWrite || !entryStateDb) return;
  activeWrite = null;
  try { entryStateDb.rollbackBatch(); } catch {}
}

function migrationIdentityHash(value) {
  return value ? crypto.createHash('sha256').update(value).digest('base64url') : '';
}

function migrationLinkKey(link) {
  try {
    const parsed = new URL(link || '');
    parsed.hash = '';
    return `${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ''}${parsed.pathname.replace(/\/+$/, '') || '/'}${parsed.search}`;
  } catch {
    return '';
  }
}

function queryMigrationIdentityPage(payload = {}) {
  const afterRowid = Math.max(0, Number(payload.afterRowid) || 0);
  const limit = Math.max(1, Math.min(256, Number(payload.limit) || 128));
  db.exec('BEGIN');
  try {
    const revision = Number(db.prepare("SELECT value FROM entry_storage_meta WHERE key = 'revision'").get()?.value) || 0;
    const rows = db.prepare(`
      SELECT rowid, id, json_extract(payload, '$.link') AS link,
        json_extract(payload, '$.title') AS title,
        json_extract(payload, '$.guid') AS guid
      FROM entries WHERE feed_id = ? AND rowid > ? ORDER BY rowid LIMIT ?
    `).iterate(String(payload.feedId || ''), afterRowid, limit);
    const identities = [];
    let nextRowid = null;
    for (const row of rows) {
      const link = migrationLinkKey(row.link);
      const title = String(row.title || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
      const guid = String(row.guid || '').trim();
      identities.push({
        id: row.id,
        linkAndTitle: migrationIdentityHash(link ? `${link}\u0000${title}` : ''),
        link: migrationIdentityHash(link),
        guid: migrationIdentityHash(guid)
      });
      nextRowid = row.rowid;
    }
    db.exec('COMMIT');
    return { identities, nextRowid: identities.length === limit ? nextRowid : null, revision };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

async function restoreMigrationBackup(payload, requestId) {
  if (!entryStateDb) throw new Error('Read-only entry worker cannot restore a migration backup');
  const backupFile = String(payload?.backupFile || '');
  if (!backupFile || path.basename(backupFile) !== backupFile || !backupFile.endsWith('.json')) {
    const error = new Error('Feed migration backup is invalid');
    error.code = 'SYNC_MIGRATION_BACKUP_CORRUPT';
    throw error;
  }
  const backupPath = path.join(workerData.dataDir, 'sync-migration-backups', backupFile);
  let lastProgressAt = 0;
  const progress = () => {
    const now = Date.now();
    if (now - lastProgressAt < 1000) return;
    lastProgressAt = now;
    parentPort.postMessage({ id: requestId, checkpoint: 'migration-progress' });
  };
  await verifyFeedMigrationBackup(backupPath, payload.sha256, progress);
  const feedIds = new Set((payload.feedIds || []).map(String));
  const remoteFeedIds = new Set((payload.remoteFeedIds || []).map(String));
  let header = null;
  let writtenEntries = 0;
  entryStateDb.beginBatch();
  try {
    const entryCount = await streamFeedMigrationBackup(backupPath, {
      migrationId: String(payload.migrationId || ''),
      onHeader: async (parsed) => {
        if (parsed.feeds.length !== feedIds.size
            || parsed.feeds.some((feed) => !feedIds.has(feed.id))) {
          const error = new Error('Feed migration backup is invalid');
          error.code = 'SYNC_MIGRATION_BACKUP_CORRUPT';
          throw error;
        }
        header = { categories: parsed.categories, feeds: parsed.feeds };
        entryStateDb.removeFeedEntries([...remoteFeedIds]);
      },
      onEntry: async (entry) => {
        if (!feedIds.has(entry.feedId)) {
          const error = new Error('Feed migration backup contains an unrelated article');
          error.code = 'SYNC_MIGRATION_BACKUP_CORRUPT';
          throw error;
        }
        if (!db.prepare('SELECT 1 FROM entries WHERE id = ?').get(entry.id)) {
          entryStateDb.upsertEntries([entry]);
        }
        writtenEntries += 1;
        if (writtenEntries === Number(payload.testCrashAfterEntries)) process.exit(93);
        progress();
      }
    });
    if (entryCount !== Number(payload.entryCount)) {
      const error = new Error('Feed migration backup entry count does not match');
      error.code = 'SYNC_MIGRATION_BACKUP_CORRUPT';
      throw error;
    }
    entryStateDb.advanceRevision();
    entryStateDb.commitBatch();
    return { ...header, entryCount };
  } catch (error) {
    entryStateDb.rollbackBatch();
    throw error;
  }
}

parentPort.on('message', async (message) => {
  const { id, type, payload } = message || {};
  try {
    if (type === 'testReleaseCandidateBarrier') {
      candidateBarrierReleases.get(id)?.();
      return;
    }
    if (type === 'testReleaseWriteBarrier') {
      writeBarrierReleases.get(id)?.();
      return;
    }
    if (type === 'applyEntryCommandsBegin' || type === 'loadEntriesBegin') {
      if (!entryStateDb) {
        const error = new Error('Read-only entry worker cannot accept writes');
        error.code = 'ENTRY_STORAGE_PROTOCOL_ERROR';
        throw error;
      }
      if (activeWrite || activeLoadResult) {
        const error = new Error('Entry storage write is already active');
        error.code = 'ENTRY_STORAGE_PROTOCOL_ERROR';
        throw error;
      }
      if (payload?.testDelayMs) await delay(Number(payload.testDelayMs) || 0);
      entryStateDb.beginBatch();
      activeWrite = {
        id,
        type: type === 'loadEntriesBegin' ? 'loadEntries' : 'applyEntryCommands',
        nextSequence: 0,
        commandIndex: -1,
        frames: [],
        testFailAfterChunks: Math.max(0, Number(payload?.testFailAfterChunks) || 0),
        testCrashAfterChunks: Math.max(0, Number(payload?.testCrashAfterChunks) || 0),
        testCrashAfterResultFrames: Math.max(0, Number(payload?.testCrashAfterResultFrames) || 0),
        testWriteCheckpoint: payload?.testWriteCheckpoint === true,
        writeCheckpointReached: false,
        migratedLegacyEntries: payload?.migratedLegacyEntries === true,
        lightweight: payload?.lightweight === true
      };
      const needsLegacyEntries = activeWrite.type === 'loadEntries'
        && Number(db.prepare('SELECT COUNT(*) AS count FROM entries').get().count) === 0
        && payload?.migratedLegacyEntries === true;
      activeWrite.needsLegacyEntries = needsLegacyEntries;
      parentPort.postMessage({
        id,
        checkpoint: activeWrite.type === 'loadEntries' ? 'load-entries-begin' : 'entry-command-begin',
        ...(activeWrite.type === 'loadEntries' ? { needsLegacyEntries } : {})
      });
      return;
    }
    if (type === 'applyEntryCommandsChunk' || type === 'loadEntriesChunk') {
      const expectedType = type === 'loadEntriesChunk' ? 'loadEntries' : 'applyEntryCommands';
      if (!activeWrite || activeWrite.id !== id || activeWrite.type !== expectedType
          || payload?.sequence !== activeWrite.nextSequence) {
        const error = new Error('Entry storage write chunk is out of sequence');
        error.code = 'ENTRY_STORAGE_PROTOCOL_ERROR';
        throw error;
      }
      const sourceFrame = payload?.frame;
      const frame = sourceFrame instanceof Uint8Array
        ? Buffer.from(sourceFrame.buffer, sourceFrame.byteOffset, sourceFrame.byteLength)
        : Buffer.alloc(0);
      if (!frame.length) {
        const error = new Error('Entry storage write chunk is empty');
        error.code = 'ENTRY_STORAGE_PROTOCOL_ERROR';
        throw error;
      }
      if (payload.textPart) {
        acceptTextFrame(activeWrite, frame, payload.textPart);
      } else {
        activeWrite.frames ||= [];
        activeWrite.frames.push(frame);
      }
      if (payload.commandComplete === true) {
        const serializedCommand = activeWrite.frames.length === 1
          ? activeWrite.frames[0]
          : Buffer.concat(activeWrite.frames);
        activeWrite.frames = [];
        const decoded = deserialize(serializedCommand);
        restoreTextFields(activeWrite, decoded);
        const continuesCommand = decoded?.commandIndex === activeWrite.commandIndex && decoded.firstChunk === false;
        const startsCommand = decoded?.commandIndex === activeWrite.commandIndex + 1 && decoded.firstChunk === true;
        if (!continuesCommand && !startsCommand) {
          const error = new Error('Entry storage write command is out of sequence');
          error.code = 'ENTRY_STORAGE_PROTOCOL_ERROR';
          throw error;
        }
        activeWrite.commandIndex = decoded.commandIndex;
        applyEntryCommand({ ...decoded.command, firstChunk: decoded.firstChunk });
      }
      activeWrite.nextSequence += 1;
      if (activeWrite.testWriteCheckpoint && !activeWrite.writeCheckpointReached) {
        activeWrite.writeCheckpointReached = true;
        parentPort.postMessage({ id, checkpoint: 'entry-command-paused' });
        await new Promise((resolve) => writeBarrierReleases.set(id, resolve));
        writeBarrierReleases.delete(id);
      }
      if (activeWrite.testCrashAfterChunks === activeWrite.nextSequence) process.exit(91);
      if (activeWrite.testFailAfterChunks === activeWrite.nextSequence) {
        const error = new Error('Injected entry storage chunk failure');
        error.code = 'ENTRY_STORAGE_CHUNK_TEST_FAILURE';
        throw error;
      }
      parentPort.postMessage({
        id,
        checkpoint: activeWrite.type === 'loadEntries' ? 'load-entries-chunk' : 'entry-command-chunk'
      });
      return;
    }
    if (type === 'applyEntryCommandsCommit' || type === 'loadEntriesCommit') {
      const expectedType = type === 'loadEntriesCommit' ? 'loadEntries' : 'applyEntryCommands';
      if (!activeWrite || activeWrite.id !== id || activeWrite.type !== expectedType || activeWrite.frames?.length
          || activeWrite.textParts?.length || activeWrite.textValues?.length) {
        const error = new Error('Entry storage write commit has no active transaction');
        error.code = 'ENTRY_STORAGE_PROTOCOL_ERROR';
        throw error;
      }
      entryStateDb.finishReplaceEntries();
      const entries = expectedType === 'loadEntries'
        ? entryStateDb.loadEntries([], { lightweight: activeWrite.lightweight }) : null;
      const metadata = expectedType === 'loadEntries' ? {
        quarantinedEntries: entryStateDb.lastLoadRecovery?.quarantinedEntries || 0,
        skippedOversizedEntries: entryStateDb.lastLoadRecovery?.skippedOversizedEntries || 0,
        migratedLegacyEntries: activeWrite.migratedLegacyEntries === true
      } : null;
      const testCrashAfterResultFrames = activeWrite.testCrashAfterResultFrames;
      entryStateDb.advanceRevision();
      entryStateDb.commitBatch();
      activeWrite = null;
      if (expectedType === 'loadEntries') {
        activeLoadResult = {
          id, entries, entryOffset: 0, serializedChunk: null, serializedOffset: 0, metadata,
          sentFrames: 0, testCrashAfterResultFrames
        };
        sendNextLoadResultFrame();
      } else {
        parentPort.postMessage({ id, ok: true, result: null });
      }
      return;
    }
    if (type === 'loadEntriesResultAck') {
      if (!activeLoadResult || activeLoadResult.id !== id) {
        const error = new Error('Entry storage load result acknowledgement is invalid');
        error.code = 'ENTRY_STORAGE_PROTOCOL_ERROR';
        throw error;
      }
      sendNextLoadResultFrame();
      return;
    }
    if (type === 'close') {
      rollbackActiveWrite();
      if (entryStateDb) entryStateDb.close();
      else db?.close();
      parentPort.postMessage({ id, ok: true, result: null });
      return;
    }
    if (readOnly && !db) {
      db = new DatabaseSync(path.join(workerData.dataDir, 'tidings-entries.sqlite3'), { readOnly: true });
      db.exec('PRAGMA busy_timeout = 5000');
    }
    if (payload?.testDelayMs) await delay(Number(payload.testDelayMs) || 0);
    if (type === 'queryEntries' || type === 'queryShellAggregate'
        || type === 'queryEntryPayload' || type === 'queryEntryRevision' || type === 'queryEntriesByFeed'
        || type === 'queryMigrationIdentityPage') await nextTurn();
    let result = null;
    if (type === 'queryEntries') result = await queryEntries(payload || {}, id);
    else if (type === 'queryShellAggregate') result = queryShellAggregate(payload || {});
    else if (type === 'queryEntryRevision') {
      result = Number(db.prepare("SELECT value FROM entry_storage_meta WHERE key = 'revision'").get()?.value) || 0;
    }
    else if (type === 'queryEntryPayload') {
      const row = db.prepare('SELECT payload FROM entries WHERE id = ?').get(String(payload?.entryId || ''));
      result = row ? JSON.parse(row.payload) : null;
    } else if (type === 'queryEntriesByFeed') {
      const afterRowid = Math.max(0, Number(payload?.afterRowid) || 0);
      const lightweight = payload?.lightweight === true;
      const limit = Math.max(1, Math.min(lightweight ? 128 : 16, Number(payload?.limit) || 8));
      let entries;
      let nextRowid = null;
      let revision;
      db.exec('BEGIN');
      try {
        revision = Number(db.prepare("SELECT value FROM entry_storage_meta WHERE key = 'revision'").get()?.value) || 0;
        if (lightweight) {
          entries = [];
          let count = 0;
          for (const row of db.prepare(`SELECT rowid, ${LIGHTWEIGHT_ENTRY_COLUMNS}
            FROM entries WHERE feed_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`)
            .iterate(String(payload?.feedId || ''), afterRowid, limit)) {
            try { entries.push(projectLightweightEntryRow(row)); }
            catch (error) {
              if (error.code !== 'ENTRY_PROJECTION_IDENTITY_TOO_LARGE') throw error;
            }
            nextRowid = row.rowid;
            count += 1;
          }
          if (count < limit) nextRowid = null;
        } else {
          const rows = db.prepare('SELECT rowid, payload FROM entries WHERE feed_id = ? AND rowid > ? ORDER BY rowid LIMIT ?')
            .all(String(payload?.feedId || ''), afterRowid, limit);
          entries = rows.map((row) => JSON.parse(row.payload));
          nextRowid = rows.length === limit ? rows.at(-1).rowid : null;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      result = { entries, nextRowid, revision };
    } else if (type === 'queryMigrationIdentityPage') result = queryMigrationIdentityPage(payload || {});
    else if (type === 'restoreMigrationBackup') result = await restoreMigrationBackup(payload || {}, id);
    else if (type === 'clearEntryCachesPage') result = entryStateDb.clearEntryCachesPage(payload || {});
    else if (type === 'beginCacheLimitEnforcement') result = entryStateDb.beginCacheLimitEnforcement(payload || {});
    else if (type === 'scanCacheLimitPage') result = entryStateDb.scanCacheLimitPage(payload || {});
    else if (type === 'clearCacheLimitPage') result = entryStateDb.clearCacheLimitPage(payload || {});
    else if (type !== 'flush') throw new Error(`Unsupported entry storage worker command: ${type}`);
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    rollbackActiveWrite();
    if (activeLoadResult?.id === id) activeLoadResult = null;
    parentPort.postMessage({
      id,
      ok: false,
      error: {
        message: error?.message || String(error),
        code: error?.code || 'ENTRY_QUERY_WORKER_FAILED'
      }
    });
  }
});
