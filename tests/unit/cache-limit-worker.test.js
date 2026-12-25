const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EntryStateDb } = require('../../src/main/entry-state-db');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');

function seedCache(dir, count) {
  const db = new EntryStateDb(dir);
  for (let index = 0; index < count; index += 1) {
    db.upsertEntries([{
      id: `entry-${index}`, feedId: 'feed-a',
      publishedAt: new Date(Date.UTC(2020, 0, 1) + index * 1000).toISOString(),
      read: index % 2 === 0, starred: index % 3 === 0,
      text: `Original source ${index}`, body: [{ t: 'p', zh: `Original source ${index}` }],
      contentHtml: 'C'.repeat(1000), aiSummary: `AI ${index}`,
      translations: { en: { text: `Translated ${index}` } },
      attachments: { hero: { url: `https://example.com/${index}.png` } },
      subtitles: [{ text: `Caption ${index}` }]
    }]);
  }
  db.close();
}

test('SQLite cache limit clears oldest cached fields in pages while retaining article and state', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-cache-limit-worker-'));
  seedCache(dir, 300);
  const worker = new EntryQueryWorker(dir);
  t.after(async () => {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const pages = [];
  const result = await worker.enforceCacheLimit(0, {
    onPage: (page) => pages.push(page)
  });
  assert.equal(result.entries, 300);
  assert.equal(result.bytesAfter, 0);
  assert.equal(result.bytesBefore > 300_000, true);
  assert.equal(result.clearedIds, undefined);
  assert.equal(pages.length, 3);
  assert.equal(pages.every((page) => page.clearedIds.length <= 128), true);
  assert.deepEqual(pages.flatMap((page) => page.clearedIds).slice(0, 3),
    ['entry-0', 'entry-1', 'entry-2']);
  const entry = await worker.queryEntryPayload('entry-270');
  assert.equal(entry.text, 'Original source 270');
  assert.deepEqual(entry.body, [{ t: 'p', zh: 'Original source 270' }]);
  assert.equal(entry.read, true);
  assert.equal(entry.starred, true);
  assert.equal(entry.contentHtml, '');
  assert.equal(entry.aiSummary, '');
  assert.deepEqual(entry.translations, {});
  assert.deepEqual(entry.attachments, {});
  assert.deepEqual(entry.subtitles, []);
  const second = await worker.enforceCacheLimit(0);
  assert.equal(second.entries, 0);
  assert.equal(second.bytesBefore, 0);
});

test('cache cleanup can restart from committed SQLite state after its worker exits', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-cache-limit-restart-'));
  seedCache(dir, 150);
  const worker = new EntryQueryWorker(dir);
  t.after(async () => {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let interrupted = false;
  await assert.rejects(worker.enforceCacheLimit(0, {
    onPage: async () => {
      if (interrupted) return;
      interrupted = true;
      await worker.worker.terminate();
    }
  }), (error) => error.code === 'ENTRY_CACHE_SCAN_STALE');
  assert.equal(interrupted, true);
  const resumed = await worker.enforceCacheLimit(0);
  assert.equal(resumed.bytesAfter, 0);
  assert.equal(resumed.entries > 0, true);
  assert.equal((await worker.queryEntryPayload('entry-149')).text, 'Original source 149');
  assert.equal((await worker.queryEntryPayload('entry-149')).contentHtml, '');
});
