const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { entryCacheBytes, entryQueryMetadata, timeValue } = require('./entry-query-shared');
const { DEFERRED_ENTRY_MARKER, MAX_ENTRY_IDENTITY_BYTES } = require('./entry-projection');
const { isMainThread } = require('node:worker_threads');
const { LIGHTWEIGHT_ENTRY_COLUMNS, projectLightweightEntryRow, WORKER_ENTRY_COLUMNS, projectWorkerEntryRow } = require('./entry-lightweight-projection');

function entryPublishedAt(entry = {}) {
  return entry.publishedAt || entry.updatedAt || '';
}


class EntryStateDb {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'tidings-entries.sqlite3');
    this.db = new DatabaseSync(this.file);
    this.batchDepth = 0;
    this.batchRollbackOnly = false;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY,
        feed_id TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT 'articles',
        published_at TEXT NOT NULL DEFAULT '',
        is_read INTEGER NOT NULL DEFAULT 0,
        account_id TEXT NOT NULL DEFAULT '',
        timeline_at TEXT NOT NULL DEFAULT '',
        timeline_ms INTEGER NOT NULL DEFAULT 0,
        canonical_key TEXT NOT NULL DEFAULT '',
        richness INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        cache_bytes INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entries_startup ON entries(published_at DESC, id);
      CREATE INDEX IF NOT EXISTS idx_entries_feed ON entries(feed_id);
      CREATE INDEX IF NOT EXISTS idx_entries_type_published ON entries(type, published_at DESC);
      CREATE INDEX IF NOT EXISTS idx_entries_read_published ON entries(is_read, published_at DESC);
      CREATE TABLE IF NOT EXISTS corrupt_entries (
        quarantine_id INTEGER PRIMARY KEY AUTOINCREMENT,
        original_id TEXT NOT NULL DEFAULT '',
        feed_id TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT 'articles',
        published_at TEXT NOT NULL DEFAULT '',
        is_read INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        error TEXT NOT NULL DEFAULT '',
        quarantined_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_corrupt_entries_original_id ON corrupt_entries(original_id);
      CREATE TABLE IF NOT EXISTS entry_projection_skips (
        id TEXT PRIMARY KEY,
        load_token TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS entry_storage_meta (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO entry_storage_meta(key, value) VALUES ('revision', 0);
    `);
    if (!this.db.prepare('PRAGMA table_info(entry_projection_skips)').all()
      .some((column) => column.name === 'load_token')) {
      this.db.exec("ALTER TABLE entry_projection_skips ADD COLUMN load_token TEXT NOT NULL DEFAULT ''");
    }
    this.ensureEntriesColumns();
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS replace_entry_ids (id TEXT PRIMARY KEY)');
    this.upsertStatement = this.db.prepare(`
      INSERT INTO entries(
        id, feed_id, type, published_at, is_read, account_id, timeline_at, timeline_ms,
        canonical_key, richness, is_starred, cache_bytes, payload
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        feed_id=excluded.feed_id,
        type=excluded.type,
        published_at=excluded.published_at,
        is_read=excluded.is_read,
        account_id=excluded.account_id,
        timeline_at=excluded.timeline_at,
        timeline_ms=excluded.timeline_ms,
        canonical_key=excluded.canonical_key,
        richness=excluded.richness,
        is_starred=excluded.is_starred,
        cache_bytes=excluded.cache_bytes,
        payload=excluded.payload
    `);
    this.entryPayloadStatement = this.db.prepare('SELECT payload FROM entries WHERE id = ?');
    this.replaceSeenStatement = this.db.prepare('INSERT OR IGNORE INTO replace_entry_ids(id) VALUES (?)');
  }

  ensureEntriesColumns() {
    const columns = new Set(
      this.db.prepare('PRAGMA table_info(entries)').all().map((row) => row.name)
    );
    const queryColumns = ['account_id', 'timeline_at', 'timeline_ms', 'canonical_key', 'richness', 'is_starred', 'cache_bytes'];
    const backfillAll = queryColumns.some((column) => !columns.has(column));
    if (!columns.has('account_id')) {
      this.db.exec(`ALTER TABLE entries ADD COLUMN account_id TEXT NOT NULL DEFAULT ''`);
    }
    if (!columns.has('timeline_at')) {
      this.db.exec(`ALTER TABLE entries ADD COLUMN timeline_at TEXT NOT NULL DEFAULT ''`);
    }
    if (!columns.has('timeline_ms')) {
      this.db.exec(`ALTER TABLE entries ADD COLUMN timeline_ms INTEGER NOT NULL DEFAULT 0`);
    }
    if (!columns.has('canonical_key')) {
      this.db.exec(`ALTER TABLE entries ADD COLUMN canonical_key TEXT NOT NULL DEFAULT ''`);
    }
    if (!columns.has('richness')) {
      this.db.exec(`ALTER TABLE entries ADD COLUMN richness INTEGER NOT NULL DEFAULT 0`);
    }
    if (!columns.has('is_starred')) {
      this.db.exec(`ALTER TABLE entries ADD COLUMN is_starred INTEGER NOT NULL DEFAULT 0`);
    }
    if (!columns.has('cache_bytes')) {
      this.db.exec(`ALTER TABLE entries ADD COLUMN cache_bytes INTEGER NOT NULL DEFAULT 0`);
    }
    this.backfillEntryQueryColumns({ all: backfillAll });
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_entries_timeline_id ON entries(timeline_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_entries_account_timeline_id ON entries(account_id, timeline_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_entries_timeline_canonical ON entries(timeline_ms DESC, canonical_key DESC);
      CREATE INDEX IF NOT EXISTS idx_entries_type_query_timeline
        ON entries(type, timeline_ms DESC, canonical_key DESC);
      CREATE INDEX IF NOT EXISTS idx_entries_account_query_timeline
        ON entries(account_id, timeline_ms DESC, canonical_key DESC);
      CREATE INDEX IF NOT EXISTS idx_entries_feed_query_timeline
        ON entries(feed_id, timeline_ms DESC, canonical_key DESC);
      CREATE INDEX IF NOT EXISTS idx_entries_canonical_rank
        ON entries(canonical_key, richness DESC);
      CREATE INDEX IF NOT EXISTS idx_entries_account_canonical
        ON entries(account_id, canonical_key, richness DESC);
      CREATE INDEX IF NOT EXISTS idx_entries_feed_canonical
        ON entries(feed_id, canonical_key, richness DESC);
    `);
  }

  backfillEntryQueryColumns({ all = false } = {}) {
    const select = this.db.prepare(`
      SELECT rowid, id, feed_id, type, published_at, is_read, payload
      FROM entries
      WHERE rowid > ? ${all ? '' : "AND canonical_key = ''"}
      ORDER BY rowid
      LIMIT 500
    `);
    const update = this.db.prepare(`
      UPDATE entries
      SET account_id = ?, timeline_at = ?, timeline_ms = ?, canonical_key = ?, richness = ?, is_starred = ?, cache_bytes = ?
      WHERE id = ?
    `);
    let lastRowId = 0;
    while (true) {
      const rows = select.all(lastRowId);
      if (!rows.length) return;
      this.runInBatch(() => {
        for (const row of rows) {
          let metadata = {
            accountId: '',
            timelineAt: row.published_at || '',
            timelineMs: timeValue(row.published_at),
            canonicalKey: `id:${row.id}`,
            richness: 0,
            isStarred: 0,
            cacheBytes: 0
          };
          try {
            const entry = JSON.parse(row.payload);
            metadata = entryQueryMetadata({
              ...entry,
              id: entry.id || row.id,
              publishedAt: entry.publishedAt || row.published_at || ''
            });
          } catch {}
          update.run(
            metadata.accountId,
            metadata.timelineAt,
            metadata.timelineMs,
            metadata.canonicalKey,
            metadata.richness,
            metadata.isStarred,
            metadata.cacheBytes,
            row.id
          );
        }
      });
      lastRowId = rows.at(-1).rowid;
    }
  }

  beginBatch() {
    if (this.batchDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
      this.batchRollbackOnly = false;
    }
    this.batchDepth += 1;
  }

  commitBatch() {
    if (this.batchDepth <= 0) throw new Error('Entry state batch is not active');
    this.batchDepth -= 1;
    if (this.batchDepth > 0) return;
    if (this.batchRollbackOnly) {
      this.batchRollbackOnly = false;
      this.db.exec('ROLLBACK');
      this.replacingEntries = false;
      const error = new Error('Entry state batch was rolled back');
      error.code = 'ENTRY_STATE_BATCH_ROLLED_BACK';
      throw error;
    }
    try {
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      this.replacingEntries = false;
      throw error;
    }
  }

  rollbackBatch() {
    if (this.batchDepth <= 0) return;
    this.batchRollbackOnly = true;
    this.batchDepth -= 1;
    if (this.batchDepth > 0) return;
    this.batchRollbackOnly = false;
    this.db.exec('ROLLBACK');
    this.replacingEntries = false;
  }

  async withBatch(fn) {
    this.beginBatch();
    try {
      const result = await fn();
      this.commitBatch();
      return result;
    } catch (error) {
      this.rollbackBatch();
      throw error;
    }
  }

  withBatchSync(fn, options = {}) {
    const outermost = this.batchDepth === 0;
    this.beginBatch();
    try {
      const result = fn();
      if (outermost && typeof options.beforeCommit === 'function') options.beforeCommit();
      this.commitBatch();
      return result;
    } catch (error) {
      this.rollbackBatch();
      throw error;
    }
  }

  runInBatch(fn) {
    if (this.batchDepth > 0) return fn();
    return this.withBatchSync(fn);
  }

  readRevision() {
    return Number(this.db.prepare(
      `SELECT value FROM entry_storage_meta WHERE key = 'revision'`
    ).get()?.value) || 0;
  }

  advanceRevision() {
    this.db.prepare(
      `UPDATE entry_storage_meta SET value = value + 1 WHERE key = 'revision'`
    ).run();
    return this.readRevision();
  }

  loadEntries(legacyEntries = [], options = {}) {
    const count = Number(this.db.prepare('SELECT COUNT(*) AS count FROM entries').get().count) || 0;
    if (!count && legacyEntries.length) this.upsertEntries(legacyEntries);
    const lightweight = options.lightweight === true;
    const workerProjection = lightweight && !isMainThread;
    const fallback = workerProjection && this.db.prepare(
      `SELECT ${LIGHTWEIGHT_ENTRY_COLUMNS} FROM entries WHERE rowid = ?`
    );
    const rows = this.db.prepare(lightweight ? `
      SELECT ${workerProjection ? WORKER_ENTRY_COLUMNS : `rowid, ${LIGHTWEIGHT_ENTRY_COLUMNS}`}
      FROM entries
      ORDER BY published_at DESC, id
    ` : `
      SELECT id, feed_id, type, published_at, is_read, payload
      FROM entries
      ORDER BY published_at DESC, id
    `).iterate();
    const entries = [];
    const corruptRows = [];
    const skippedRowids = [];
    let skippedOversizedEntries = 0;
    for (const row of rows) {
      try {
        if (workerProjection) {
          entries.push(projectWorkerEntryRow(row, () => projectLightweightEntryRow(fallback.get(row.rowid))));
        } else if (lightweight) {
          entries.push(projectLightweightEntryRow(row));
        } else {
          const entry = JSON.parse(row.payload);
          if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !entry.id || entry.id !== row.id) {
            throw new Error('Entry payload identity does not match its SQLite row');
          }
          entries.push(entry);
        }
      } catch (error) {
        if (error.code === 'ENTRY_PROJECTION_IDENTITY_TOO_LARGE') {
          skippedOversizedEntries += 1;
          skippedRowids.push(row.rowid);
          continue;
        }
        corruptRows.push({ id: row.id, error: error.message || String(error) });
      }
    }
    if (lightweight) {
      const loadToken = crypto.randomUUID();
      const protect = this.db.prepare(`
        INSERT INTO entry_projection_skips(id, load_token)
        SELECT id, ? FROM entries WHERE rowid = ?
        ON CONFLICT(id) DO UPDATE SET load_token = excluded.load_token
      `);
      this.runInBatch(() => {
        skippedRowids.forEach((rowid) => protect.run(loadToken, rowid));
        this.db.prepare('DELETE FROM entry_projection_skips WHERE load_token <> ?').run(loadToken);
      });
    }
    if (corruptRows.length) this.quarantineCorruptRows(corruptRows);
    this.lastLoadRecovery = { quarantinedEntries: corruptRows.length, skippedOversizedEntries };
    return entries;
  }

  getEntry(id) {
    const row = this.entryPayloadStatement.get(String(id || ''));
    return row ? JSON.parse(row.payload) : null;
  }

  assertRevision(expected) {
    if (this.readRevision() === Number(expected)) return;
    const error = new Error('Entries changed during feed migration');
    error.code = 'ENTRY_SNAPSHOT_STALE';
    throw error;
  }

  mergeMigrationEntries(mappings = [], localFeedId, remoteFeedId, manualType = '') {
    this.runInBatch(() => {
      for (const mapping of mappings) {
        const local = this.getEntry(mapping.localEntryId);
        const remote = this.getEntry(mapping.remoteEntryId);
        if (!local || !remote || local.feedId !== localFeedId || remote.feedId !== remoteFeedId) {
          const error = new Error('Feed migration entry changed during reconciliation');
          error.code = 'ENTRY_SNAPSHOT_STALE';
          throw error;
        }
        for (const key of ['aiSummary', 'translations', 'attachments', 'subtitles', 'subtitleStatus']) {
          const value = local[key];
          if (value === undefined || value === null || value === '') continue;
          if ((key === 'translations' || key === 'attachments') && !Object.keys(value || {}).length) continue;
          if (key === 'subtitles' && !Array.isArray(value)) continue;
          remote[key] = structuredClone(value);
        }
        if (local.fullTextStatus === 'full') {
          for (const key of [
            'contentHtml', 'text', 'body', 'bodyExpected', 'fullTextStatus', 'fullTextError',
            'fullTextVersion', 'fullTextFetchedAt'
          ]) {
            if (local[key] !== undefined) remote[key] = structuredClone(local[key]);
          }
        }
        if (manualType) remote.type = manualType;
        this.upsertEntries([remote]);
      }
    });
  }

  setMigrationFeedType(feedId, type) {
    if (!type) return;
    this.runInBatch(() => {
      this.db.prepare("UPDATE entries SET type = ?, payload = json_set(payload, '$.type', ?) WHERE feed_id = ?")
        .run(type, type, feedId);
    });
  }

  getEntriesByFeed(feedId, options = {}) {
    const afterRowid = Math.max(0, Number(options.afterRowid) || 0);
    const limit = Math.max(1, Math.min(16, Number(options.limit) || 8));
    const rows = this.db.prepare('SELECT rowid, payload FROM entries WHERE feed_id = ? AND rowid > ? ORDER BY rowid LIMIT ?')
      .all(String(feedId || ''), afterRowid, limit);
    return {
      entries: rows.map((row) => JSON.parse(row.payload)),
      nextRowid: rows.length === limit ? rows.at(-1).rowid : null
    };
  }

  quarantineCorruptRows(rows = []) {
    if (!rows.length) return;
    const quarantine = this.db.prepare(`
      INSERT INTO corrupt_entries(
        original_id, feed_id, type, published_at, is_read, payload, error, quarantined_at
      ) SELECT id, feed_id, type, published_at, is_read, payload, ?, ?
        FROM entries WHERE id = ?
    `);
    const remove = this.db.prepare('DELETE FROM entries WHERE id = ?');
    const quarantinedAt = new Date().toISOString();
    this.runInBatch(() => {
      for (const row of rows) {
        quarantine.run(row.error || '', quarantinedAt, row.id);
        remove.run(row.id);
      }
    });
  }

  upsertEntries(entries = []) {
    if (!entries.length) return;
    this.runInBatch(() => {
      for (const entry of entries) {
        let stored = entry;
        if (entry?.[DEFERRED_ENTRY_MARKER] === true) {
          const previous = this.getEntry(entry.id);
          if (!previous) {
            const error = new Error('Deferred entry payload is no longer available');
            error.code = 'ENTRY_DEFERRED_PAYLOAD_MISSING';
            throw error;
          }
          stored = { ...previous };
          for (const [key, value] of Object.entries(entry)) {
            if (key !== DEFERRED_ENTRY_MARKER && key !== '__tidingsMinimalProjection'
                && key !== '__tidingsMediaEvidence' && key !== '__tidingsHasContent'
                && key !== '__tidingsRichnessScore' && key !== '__tidingsTextLength'
                && key !== '__tidingsHtmlLength' && key !== '__tidingsHasImage'
                && key !== 'listExcerpt'
                && key !== 'listHasSubstantialContent' && value !== undefined) stored[key] = value;
          }
        }
        const metadata = entryQueryMetadata(stored);
        this.upsertStatement.run(
          stored.id,
          stored.feedId || '',
          stored.type || 'articles',
          entryPublishedAt(stored),
          stored.read ? 1 : 0,
          metadata.accountId,
          metadata.timelineAt,
          metadata.timelineMs,
          metadata.canonicalKey,
          metadata.richness,
          metadata.isStarred,
          metadata.cacheBytes,
          JSON.stringify(stored)
        );
      }
    });
  }

  beginReplaceEntries() {
    if (this.replacingEntries) throw new Error('Entry replacement is already active');
    this.db.exec('DELETE FROM replace_entry_ids');
    this.replacingEntries = true;
  }

  appendReplaceEntries(entries = []) {
    if (!this.replacingEntries) throw new Error('Entry replacement is not active');
    this.upsertEntries(entries);
    for (const entry of entries) this.replaceSeenStatement.run(entry.id);
  }

  finishReplaceEntries() {
    if (!this.replacingEntries) return;
    this.db.exec(`
      DELETE FROM entries
      WHERE id NOT IN (SELECT id FROM replace_entry_ids)
        AND id NOT IN (SELECT id FROM entry_projection_skips)
        AND length(CAST(id AS BLOB)) <= ${MAX_ENTRY_IDENTITY_BYTES}
        AND length(CAST(feed_id AS BLOB)) <= ${MAX_ENTRY_IDENTITY_BYTES}
        AND (
          NOT json_valid(payload)
          OR (
            length(CAST(COALESCE(json_extract(payload, '$.accountId'), '') AS BLOB)) <= ${MAX_ENTRY_IDENTITY_BYTES}
            AND length(CAST(COALESCE(json_extract(payload, '$.remoteId'), '') AS BLOB)) <= ${MAX_ENTRY_IDENTITY_BYTES}
          )
        )
    `);
    this.db.exec('DELETE FROM replace_entry_ids');
    this.replacingEntries = false;
  }

  replaceEntries(entries = []) {
    this.runInBatch(() => {
      this.beginReplaceEntries();
      this.appendReplaceEntries(entries);
      this.finishReplaceEntries();
    });
  }

  clearEntryCachesPage(options = {}) {
    const result = {
      entries: 0,
      fullText: 0,
      aiSummary: 0,
      translations: 0,
      subtitles: 0,
      bytesBefore: 0,
      bytesAfter: 0
    };
    const select = this.db.prepare('SELECT rowid, id FROM entries WHERE rowid > ? ORDER BY rowid LIMIT ?');
    const afterRowid = Math.max(0, Number(options.afterRowid) || 0);
    const limit = Math.max(1, Math.min(256, Number(options.limit) || 128));
    const rows = select.all(afterRowid, limit);
    this.runInBatch(() => {
        for (const row of rows) {
          const entry = this.getEntry(row.id);
          const before = entryCacheBytes(entry);
          result.bytesBefore += before;
          if (!before) continue;
          if (entry.contentHtml || entry.fullTextStatus || entry.fullTextError
              || Number(entry.fullTextVersion) > 0 || entry.fullTextFetchedAt
              || (entry.attachments && Object.keys(entry.attachments).length)) result.fullText += 1;
          if (entry.aiSummary) result.aiSummary += 1;
          if (entry.translations && Object.keys(entry.translations).length) result.translations += 1;
          if ((Array.isArray(entry.subtitles) && entry.subtitles.length)
              || (entry.subtitleStatus && entry.subtitleStatus !== 'missing')) result.subtitles += 1;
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
          this.upsertEntries([entry]);
          result.entries += 1;
          result.bytesAfter += entryCacheBytes(entry);
        }
        if (result.entries) this.advanceRevision();
    });
    result.nextRowid = rows.length === limit ? rows.at(-1).rowid : null;
    return result;
  }

  clearEntryCaches() {
    const total = { entries: 0, fullText: 0, aiSummary: 0,
      translations: 0, subtitles: 0, bytesBefore: 0, bytesAfter: 0 };
    let afterRowid = 0;
    do {
      const page = this.clearEntryCachesPage({ afterRowid });
      for (const key of Object.keys(total)) total[key] += page[key];
      afterRowid = page.nextRowid;
    } while (afterRowid !== null);
    return total;
  }

  beginCacheLimitEnforcement(options = {}) {
    const limitBytes = Math.max(0, Number(options.limitBytes) || 0);
    const reservedBytes = Math.max(0, Number(options.reservedBytes) || 0);
    const cacheBytes = Number(this.db.prepare('SELECT COALESCE(SUM(cache_bytes), 0) AS total FROM entries').get()?.total) || 0;
    this.db.exec(`
      CREATE TEMP TABLE IF NOT EXISTS cache_limit_candidates (
        id TEXT PRIMARY KEY,
        sort_time INTEGER NOT NULL,
        order_rowid INTEGER NOT NULL,
        cache_bytes INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS cache_limit_candidates_order
        ON cache_limit_candidates(sort_time, order_rowid);
      DELETE FROM cache_limit_candidates;
    `);
    const state = {
      token: crypto.randomUUID(),
      revision: this.readRevision(),
      limitBytes,
      reservedBytes,
      cacheBytes,
      phase: cacheBytes + reservedBytes <= limitBytes ? 'done' : 'scan'
    };
    this.cacheLimitEnforcement = state;
    return {
      token: state.token, revision: state.revision,
      limit: limitBytes, bytesBefore: cacheBytes + reservedBytes,
      bytesAfter: cacheBytes + reservedBytes, done: state.phase === 'done'
    };
  }

  cacheLimitState(token, phase) {
    const state = this.cacheLimitEnforcement;
    if (!state || state.token !== token || state.phase !== phase) {
      const error = new Error('Cache limit scan is no longer active');
      error.code = 'ENTRY_CACHE_SCAN_STALE';
      throw error;
    }
    if (state.revision !== this.readRevision()) {
      const error = new Error('Entries changed during cache limit scan');
      error.code = 'ENTRY_CACHE_SCAN_STALE';
      throw error;
    }
    return state;
  }

  scanCacheLimitPage(options = {}) {
    const state = this.cacheLimitState(String(options.token || ''), 'scan');
    const afterRowid = Math.max(0, Number(options.afterRowid) || 0);
    const limit = Math.max(1, Math.min(128, Number(options.limit) || 128));
    const rows = this.db.prepare(`
      SELECT rowid, id, cache_bytes, published_at,
        CASE WHEN json_valid(payload) THEN substr(json_extract(payload, '$.fullTextFetchedAt'), 1, 64) ELSE '' END AS fetched_at,
        CASE WHEN json_valid(payload) THEN substr(json_extract(payload, '$.createdAt'), 1, 64) ELSE '' END AS created_at
      FROM entries WHERE rowid > ? AND cache_bytes > 0 ORDER BY rowid LIMIT ?
    `).all(afterRowid, limit);
    const insert = this.db.prepare(`
      INSERT OR REPLACE INTO cache_limit_candidates(id, sort_time, order_rowid, cache_bytes)
      VALUES (?, ?, ?, ?)
    `);
    this.runInBatch(() => {
      for (const row of rows) {
        const timestamp = new Date(row.fetched_at || row.published_at || row.created_at || 0).getTime();
        insert.run(row.id, Number.isNaN(timestamp) ? 0 : timestamp, row.rowid, row.cache_bytes);
      }
    });
    const nextRowid = rows.length === limit ? rows.at(-1).rowid : null;
    if (nextRowid === null) state.phase = 'clear';
    return { nextRowid, scanned: rows.length, revision: state.revision };
  }

  clearCacheLimitPage(options = {}) {
    const state = this.cacheLimitState(String(options.token || ''), 'clear');
    const limit = Math.max(1, Math.min(128, Number(options.limit) || 128));
    const candidates = this.db.prepare(`
      SELECT id, cache_bytes FROM cache_limit_candidates
      ORDER BY sort_time, order_rowid LIMIT ?
    `).all(limit);
    const removeCandidate = this.db.prepare('DELETE FROM cache_limit_candidates WHERE id = ?');
    const result = { clearedIds: [], skippedIds: [], removedBytes: 0, revision: state.revision };
    this.runInBatch(() => {
      for (const candidate of candidates) {
        if (state.cacheBytes + state.reservedBytes - result.removedBytes <= state.limitBytes) break;
        if (result.clearedIds.length && result.removedBytes >= 8 * 1024 * 1024) break;
        let entry;
        try { entry = this.getEntry(candidate.id); }
        catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          result.skippedIds.push(candidate.id);
        }
        if (entry) {
          const storedBytes = Number(this.db.prepare('SELECT cache_bytes FROM entries WHERE id = ?')
            .get(candidate.id)?.cache_bytes) || 0;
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
          this.upsertEntries([entry]);
          result.removedBytes += storedBytes;
          result.clearedIds.push(candidate.id);
        }
        removeCandidate.run(candidate.id);
      }
      if (result.clearedIds.length) result.revision = this.advanceRevision();
    });
    state.cacheBytes = Math.max(0, state.cacheBytes - result.removedBytes);
    state.revision = result.revision;
    const remaining = Number(this.db.prepare('SELECT COUNT(*) AS count FROM cache_limit_candidates').get()?.count) || 0;
    result.bytesAfter = state.cacheBytes + state.reservedBytes;
    result.done = result.bytesAfter <= state.limitBytes || remaining === 0;
    if (result.done) {
      state.phase = 'done';
      this.db.exec('DELETE FROM cache_limit_candidates');
    }
    return result;
  }

  removeFeedEntries(feedIds = []) {
    const ids = [...new Set(feedIds.filter(Boolean))];
    if (!ids.length) return;
    const statement = this.db.prepare('DELETE FROM entries WHERE feed_id = ?');
    const unprotect = this.db.prepare(`
      DELETE FROM entry_projection_skips
      WHERE id IN (SELECT id FROM entries WHERE feed_id = ?)
    `);
    this.runInBatch(() => {
      ids.forEach((id) => {
        unprotect.run(id);
        statement.run(id);
      });
    });
  }

  removeEntries(entryIds = []) {
    const ids = [...new Set(entryIds.filter(Boolean))];
    if (!ids.length) return;
    const statement = this.db.prepare('DELETE FROM entries WHERE id = ?');
    const unprotect = this.db.prepare('DELETE FROM entry_projection_skips WHERE id = ?');
    this.runInBatch(() => {
      ids.forEach((id) => {
        unprotect.run(id);
        statement.run(id);
      });
    });
  }

  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}

module.exports = { EntryStateDb };
