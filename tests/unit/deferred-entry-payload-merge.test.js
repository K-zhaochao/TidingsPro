const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TidingsService } = require('../../src/main/app-service');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
const { EntryStateDb } = require('../../src/main/entry-state-db');
const aiService = require('../../src/main/ai-service');

test('deferred entry payload keeps stored content when live fields are undefined', async () => {
  const stored = {
    id: 'article', title: 'Stored title', read: false,
    text: 'Stored article text', body: [{ t: 'p', zh: 'Stored article text' }],
    contentHtml: '<p>Stored article text</p>',
    aiSummary: 'Stored summary', translations: { en: { title: 'Translation' } }
  };
  const live = {
    id: 'article', __tidingsDeferredPayload: true, title: 'Updated title', read: true,
    text: undefined, body: undefined, contentHtml: undefined,
    aiSummary: undefined, translations: undefined
  };
  const service = {
    entryOrThrow: () => live,
    store: { flushEntryPersistence: async () => {} },
    entryQueryWorker: { queryEntryPayload: async () => stored }
  };

  const result = await TidingsService.prototype.entryPayload.call(service, 'article');
  assert.equal(result.title, 'Updated title');
  assert.equal(result.read, true);
  assert.equal(result.text, stored.text);
  assert.deepEqual(result.body, stored.body);
  assert.equal(result.contentHtml, stored.contentHtml);
  assert.equal(result.aiSummary, stored.aiSummary);
  assert.deepEqual(result.translations, stored.translations);
  assert.equal(result.__tidingsDeferredPayload, undefined);
});

test('translation progress preserves another language added while the request runs', async (t) => {
  const originalTranslate = aiService.translateParagraphs;
  t.after(() => { aiService.translateParagraphs = originalTranslate; });
  const entry = { id: 'article', translations: {} };
  const data = { settings: { general: { language: 'zh-CN' }, ai: { translateEnabled: true, tokenUsed: 0 } } };
  const store = {
    updateEntry(_id, patch) { Object.assign(entry, patch); },
    updateSettings(patch) { Object.assign(data.settings.ai, patch.ai); }
  };
  const service = {
    data, store,
    assertAiProviderConsent() {},
    async entryPayload() { return { ...entry, translations: { ...entry.translations } }; }
  };
  aiService.translateParagraphs = async (_settings, _entry, _lang, options) => {
    entry.translations = {
      ...entry.translations,
      English: { title: 'Preserved', paragraphs: ['Existing translation'], status: 'done' }
    };
    options.onProgress({ phase: 'item', kind: 'paragraph', index: 0, text: '正在翻译', total: 1, done: 1 });
    return { title: '标题', paragraphs: ['正在翻译'], total: 1, done: 1, usage: 0 };
  };

  await TidingsService.prototype.translate.call(service, 'article');
  assert.equal(entry.translations.English.title, 'Preserved');
  assert.equal(entry.translations['简体中文'].status, 'done');
});

test('deferred restart keeps video type when playable target exists only in media', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-media-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const firstWorker = new EntryQueryWorker(dir);
  const first = new TidingsService(dir, { useEntryStorageWorker: true, entryQueryWorker: firstWorker });
  await first.init();
  const feed = first.store.upsertFeed({ title: 'Source', xmlUrl: 'https://example.com/feed.xml' });
  first.store.upsertEntries(feed.id, [{
    id: 'video-entry', title: 'Video', type: 'videos',
    link: 'https://example.com/article',
    extra: 'x'.repeat(5000),
    media: [{ url: 'https://cdn.example.com/clip.mp4', type: 'video/mp4', role: 'video' }]
  }]);
  await first.store.flushEntryPersistence();
  await firstWorker.close();

  const secondWorker = new EntryQueryWorker(dir);
  t.after(() => secondWorker.close());
  const second = new TidingsService(dir, { useEntryStorageWorker: true, entryQueryWorker: secondWorker });
  await second.init();
  const projected = second.data.entries.find((item) => item.id === 'video-entry');
  assert.equal(projected.type, 'videos');
  assert.equal(projected.__tidingsMediaEvidence, 'videos');
  assert.equal(projected.media, undefined);
  assert.equal((await second.entryPayload('video-entry')).media[0].url, 'https://cdn.example.com/clip.mp4');
});

test('deferred restart still chooses the richer canonical duplicate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-duplicate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const firstWorker = new EntryQueryWorker(dir);
  const first = new TidingsService(dir, { useEntryStorageWorker: true, entryQueryWorker: firstWorker });
  await first.init();
  const shortFeed = first.store.upsertFeed({ title: 'Short', xmlUrl: 'https://example.com/short.xml' });
  const richFeed = first.store.upsertFeed({ title: 'Rich', xmlUrl: 'https://example.com/rich.xml' });
  const common = {
    title: 'Same story', link: 'https://example.com/story', type: 'articles',
    publishedAt: '2026-09-24T00:00:00Z'
  };
  first.store.upsertEntries(shortFeed.id, [{ ...common, id: 'a-short', text: 'A short note.' }]);
  first.store.upsertEntries(richFeed.id, [{ ...common, id: 'z-rich', text: 'Long article. '.repeat(100) }]);
  await first.store.flushEntryPersistence();
  await firstWorker.close();

  const secondWorker = new EntryQueryWorker(dir);
  t.after(() => secondWorker.close());
  const second = new TidingsService(dir, { useEntryStorageWorker: true, entryQueryWorker: secondWorker });
  await second.init();
  assert.equal(second.timelineEntries()[0].id, 'z-rich');
  assert.equal(second.data.entries.find((item) => item.id === 'z-rich').text, undefined);
});

test('deferred restart recognizes every supported media-only video URL form', async (t) => {
  const targets = [
    'clip.mp4', 'clip.webm?token=1', 'clip.ogg#t=1',
    'clip.ogv?token=1#t=1', 'clip.m4v'
  ];
  for (const target of targets) {
    await t.test(target, async (subtest) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-video-'));
      subtest.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const firstWorker = new EntryQueryWorker(dir);
      const first = new TidingsService(dir, { useEntryStorageWorker: true, entryQueryWorker: firstWorker });
      await first.init();
      const feed = first.store.upsertFeed({ title: 'Source', xmlUrl: 'https://example.com/feed.xml' });
      first.store.upsertEntries(feed.id, [{
        id: 'video-entry', title: 'Video', type: 'videos', link: 'https://example.com/article',
        media: [{ url: `https://cdn.example.com/${target}`, type: '' }]
      }]);
      assert.equal(first.data.entries.find((item) => item.id === 'video-entry').type, 'videos');
      await first.store.flushEntryPersistence();
      await firstWorker.close();

      const secondWorker = new EntryQueryWorker(dir);
      subtest.after(() => secondWorker.close());
      const second = new TidingsService(dir, { useEntryStorageWorker: true, entryQueryWorker: secondWorker });
      await second.init();
      assert.equal(second.data.entries.find((item) => item.id === 'video-entry').type, 'videos');
    });
  }
});

test('an oversized projection identity never quarantines a valid stored article', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-identity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new EntryStateDb(dir);
  t.after(() => db.close());
  const entry = {
    id: 'long-remote-id', feedId: 'feed', type: 'articles', read: true,
    remoteId: 'r'.repeat(2049), text: 'Preserve this valid article'
  };
  db.upsertEntries([entry]);

  assert.deepEqual(db.loadEntries([], { lightweight: true }), []);
  assert.equal(db.lastLoadRecovery.skippedOversizedEntries, 1);
  assert.deepEqual(db.loadEntries([], { lightweight: true }), []);
  assert.equal(db.lastLoadRecovery.skippedOversizedEntries, 1);
  db.replaceEntries([]);
  assert.equal(db.getEntry(entry.id).text, entry.text);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM entries').get().count, 1);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS count FROM corrupt_entries').get().count, 0);
});
