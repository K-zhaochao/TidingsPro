const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const COLORS = new Set(['yellow', 'green', 'blue', 'purple', 'pink']);
const invalid = () => Object.assign(new Error('NOTE_INVALID'), { code: 'NOTE_INVALID' });

function validateNote(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const anchor = input.anchor;
  if (typeof input.entryId !== 'string' || !input.entryId || input.entryId.length > 256
      || !COLORS.has(input.color) || typeof input.thought !== 'string' || input.thought.length > 10000
      || !anchor || typeof anchor.exact !== 'string' || (!anchor.exact.trim() && !input.thought.trim()) || anchor.exact.length > 20000
      || !Number.isSafeInteger(anchor.start) || anchor.start < 0 || anchor.start > 100000000
      || typeof anchor.prefix !== 'string' || anchor.prefix.length > 64
      || typeof anchor.suffix !== 'string' || anchor.suffix.length > 64) throw invalid();
  return { entryId: input.entryId, color: input.color, thought: input.thought.trim(),
    anchor: { exact: anchor.exact, prefix: anchor.prefix, suffix: anchor.suffix, start: anchor.start } };
}

class NoteStore {
  constructor(dataDir) {
    this.worker = new Worker(__filename, { workerData: { dataDir, notesWorker: true } });
    this.pending = new Map();
    this.nextId = 0;
    this.worker.on('message', ({ id, result, code }) => {
      const task = this.pending.get(id);
      if (!task) return;
      this.pending.delete(id);
      if (code) task.reject(Object.assign(new Error(code), { code }));
      else task.resolve(result);
      if (!this.pending.size) this.worker.unref();
    });
    const fail = () => {
      this.closed = true;
      for (const task of this.pending.values()) task.reject(Object.assign(new Error('NOTE_STORAGE_FAILED'), { code: 'NOTE_STORAGE_FAILED' }));
      this.pending.clear();
    };
    this.worker.on('error', fail);
    this.worker.on('exit', fail);
    this.worker.unref();
  }
  request(method, input = {}) {
    if (this.closed || this.pending.size >= 64) return Promise.reject(Object.assign(new Error('NOTE_STORAGE_FAILED'), { code: 'NOTE_STORAGE_FAILED' }));
    this.worker.ref();
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, method, input });
    });
  }
  async close() {
    if (this.closed) return;
    await this.request('close');
    this.closed = true;
    await this.worker.terminate();
  }
}

if (!isMainThread && workerData?.notesWorker) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(workerData.dataDir, 'tidings-notes.sqlite3'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL,
      title TEXT NOT NULL, link TEXT NOT NULL, color TEXT NOT NULL, thought TEXT NOT NULL,
      anchor TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS notes_entry_id ON notes(entry_id, id DESC);
    CREATE TABLE IF NOT EXISTS note_articles (hash TEXT PRIMARY KEY, content TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS note_sources (note_id INTEGER PRIMARY KEY, article_hash TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS note_sources_hash ON note_sources(article_hash);`);
  // SQLite's built-in lower() only folds ASCII. Match literal normalized
  // text (including % and _) without treating user input as a LIKE pattern.
  const fold = (value) => String(value ?? '').normalize('NFKC').toLowerCase();
  db.function('note_fold', { deterministic: true, directOnly: true }, fold);
  const listStatements = new Map();
  function list(input) {
    const limit = Math.max(1, Math.min(50, Math.trunc(Number(input.limit)) || 10));
    const before = Number.isSafeInteger(input.before) && input.before > 0 ? input.before : Number.MAX_SAFE_INTEGER;
    const entryId = typeof input.entryId === 'string' ? input.entryId : '';
    if (input.query != null && (typeof input.query !== 'string' || input.query.length > 256)) throw invalid();
    if (input.color && !COLORS.has(input.color)) throw invalid();
    const query = fold(input.query).trim();
    const conditions = ['n.id < ?'];
    const params = [before];
    if (entryId) { conditions.push('n.entry_id = ?'); params.push(entryId); }
    if (input.color) { conditions.push('n.color = ?'); params.push(input.color); }
    if (query) {
      conditions.push(`(instr(note_fold(n.title), ?) OR instr(note_fold(n.thought), ?)
        OR instr(note_fold(json_extract(n.anchor, '$.exact')), ?))`);
      params.push(query, query, query);
    }
    // Highlight hydration only needs the note. The paged sidebar also uses
    // the source key to reuse the exact same saved article across jumps.
    const sql = `SELECT n.*${entryId ? '' : ', s.article_hash AS source_key'} FROM notes AS n
      ${entryId ? '' : 'LEFT JOIN note_sources AS s ON s.note_id = n.id'}
      WHERE ${conditions.join(' AND ')} ORDER BY n.id DESC LIMIT ?`;
    if (!listStatements.has(sql)) listStatements.set(sql, db.prepare(sql));
    const rows = listStatements.get(sql).all(...params, limit + 1);
    const items = rows.slice(0, limit).map(project);
    return { items, next: rows.length > limit ? items.at(-1).id : null };
  }
  const project = (row) => row && ({ id: row.id, entryId: row.entry_id, title: row.title, link: row.link,
    ...(row.source_key ? { sourceKey: row.source_key } : {}),
    color: row.color, thought: row.thought, anchor: JSON.parse(row.anchor), createdAt: row.created_at, updatedAt: row.updated_at });
  parentPort.on('message', ({ id, method, input }) => {
    try {
      let result;
      if (method === 'save') {
        const note = validateNote(input);
        const now = new Date().toISOString();
        let noteId = input.id;
        db.exec('BEGIN');
        try {
          if (noteId !== undefined) {
            if (!Number.isSafeInteger(noteId) || noteId <= 0) throw invalid();
            const changed = db.prepare('UPDATE notes SET color=?, thought=?, updated_at=? WHERE id=? AND entry_id=?')
              .run(note.color, note.thought, now, noteId, note.entryId);
            if (!changed.changes) throw invalid();
          } else {
            const inserted = db.prepare('INSERT INTO notes(entry_id,title,link,color,thought,anchor,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
              .run(note.entryId, String(input.title || '').slice(0, 1000), String(input.link || '').slice(0, 4096), note.color, note.thought, JSON.stringify(note.anchor), now, now);
            noteId = Number(inserted.lastInsertRowid);
          }
          if (input.article && !db.prepare('SELECT 1 FROM note_sources WHERE note_id=?').get(noteId)) {
            const content = JSON.stringify(input.article);
            const hash = require('node:crypto').createHash('sha256').update(content).digest('hex');
            db.prepare('INSERT OR IGNORE INTO note_articles(hash,content) VALUES(?,?)').run(hash, content);
            db.prepare('INSERT INTO note_sources(note_id,article_hash) VALUES(?,?)').run(noteId, hash);
          }
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        result = project(db.prepare('SELECT * FROM notes WHERE id=?').get(noteId));
      } else if (method === 'article') {
        if (!Number.isSafeInteger(input.id) || input.id <= 0) throw invalid();
        const note = project(db.prepare('SELECT * FROM notes WHERE id=?').get(input.id));
        const row = db.prepare('SELECT hash,content FROM note_articles JOIN note_sources ON hash=article_hash WHERE note_id=?').get(input.id);
        result = { note, article: row ? JSON.parse(row.content) : null, key: row?.hash || '' };
      } else if (method === 'list') {
        result = list(input);
      } else if (method === 'export') {
        const fs = require('node:fs');
        const temporary = require('./article-export').temporaryExportPath(input.filePath);
        const copy = input.copy;
        let file;
        let created = false;
        try {
          file = fs.openSync(temporary, 'wx', 0o600);
          created = true;
          fs.writeSync(file, `# ${copy.title}\n\n`);
          let count = 0;
          for (const row of db.prepare('SELECT * FROM notes ORDER BY id DESC').iterate()) {
            const note = project(row);
            const title = note.title.replace(/[\r\n]/g, ' ').replace(/([\[\]#*_`])/g, '\\$1');
            const quote = note.anchor.exact.split('\n').map((line) => `> ${line}`).join('\n');
            const color = copy.colors[note.color];
            fs.writeSync(file, `## ${title}\n\n${copy.source}: ${note.link}\n\n${copy.color}: ${color} · ${note.createdAt}\n\n${note.anchor.exact ? `${quote}\n\n` : ''}${note.thought ? `${copy.thought}:\n\n${note.thought}\n\n` : ''}---\n\n`);
            count += 1;
          }
          fs.fsyncSync(file); fs.closeSync(file); file = undefined;
          fs.renameSync(temporary, input.filePath);
          result = { canceled: false, count };
        } finally {
          if (file !== undefined) fs.closeSync(file);
          if (created) { try { fs.unlinkSync(temporary); } catch {} }
        }
      } else if (method === 'delete') {
        if (!Number.isSafeInteger(input.id) || input.id <= 0) throw invalid();
        db.exec('BEGIN');
        try {
          const source = db.prepare('SELECT article_hash FROM note_sources WHERE note_id=?').get(input.id);
          result = { deleted: !!db.prepare('DELETE FROM notes WHERE id=?').run(input.id).changes };
          db.prepare('DELETE FROM note_sources WHERE note_id=?').run(input.id);
          if (source) db.prepare('DELETE FROM note_articles WHERE hash=? AND NOT EXISTS (SELECT 1 FROM note_sources WHERE article_hash=?)').run(source.article_hash, source.article_hash);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      } else if (method === 'close') { db.close(); result = true; }
      else throw invalid();
      parentPort.postMessage({ id, result });
    } catch (error) { parentPort.postMessage({ id, code: error.code === 'NOTE_INVALID' ? error.code : 'NOTE_STORAGE_FAILED' }); }
  });
}
module.exports = { NoteStore, validateNote };
