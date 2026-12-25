const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TidingsService } = require('../../src/main/app-service');
const { EntryQueryWorker } = require('../../src/main/entry-query-worker');
const aiService = require('../../src/main/ai-service');

async function deferredService(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-entry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'export.md');
  const service = new TidingsService(dir, {
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: output }) }
  });
  await service.init();
  t.after(async () => service.noteStore?.close());
  const feed = service.store.upsertFeed({ title: 'Source', xmlUrl: 'https://example.com/feed.xml' });
  service.store.upsertEntries(feed.id, [{
    id: 'deferred-entry', title: 'Deferred article', type: 'articles',
    link: 'https://example.com/article', read: false,
    summary: 'A passage.', text: 'A passage. This is the complete article evidence.',
    body: [{ t: 'p', zh: 'A passage. This is the complete article evidence.' }]
  }]);
  const index = service.data.entries.findIndex((entry) => entry.id === 'deferred-entry');
  const full = structuredClone(service.data.entries[index]);
  service.data.entries[index] = {
    id: full.id, feedId: full.feedId, title: full.title, type: full.type,
    link: full.link, read: true, publishedAt: full.publishedAt,
    listExcerpt: 'A passage.', fullTextStatus: full.fullTextStatus,
    __tidingsDeferredPayload: true
  };
  let reads = 0;
  service.entryQueryWorker = {
    async queryEntryPayload(id) {
      assert.equal(id, full.id);
      reads += 1;
      return structuredClone(full);
    }
  };
  return { service, full, output, reads: () => reads };
}

test('deferred detail, note and Markdown export fetch one body without retaining it', async (t) => {
  const { service, output, reads } = await deferredService(t);
  const detail = await service.getEntryDetail('deferred-entry');
  assert.equal(detail.body[0].zh, 'A passage. This is the complete article evidence.');
  assert.equal(detail.read, true);

  const saved = await service.saveNote({
    entryId: 'deferred-entry', title: 'Deferred article', link: 'https://example.com/article',
    color: 'yellow', thought: '', anchor: { exact: 'passage', prefix: 'A ', suffix: '.', start: 2 }
  });
  assert.equal((await service.getNoteArticle(saved.id)).article.body[0].zh, detail.body[0].zh);

  await service.exportEntryToMarkdown('deferred-entry');
  assert.match(fs.readFileSync(output, 'utf8'), /complete article evidence/);
  assert.ok(reads() >= 3);
  assert.equal(service.data.entries[0].body, undefined);
  assert.equal(service.data.entries[0].text, undefined);
});

test('deferred detail keeps stored body when live projection contains undefined and hides projection hints', async (t) => {
  const { service, full } = await deferredService(t);
  full.contentHtml = '<p>Stored article body</p>';
  service.data.entries[0].contentHtml = undefined;
  service.data.entries[0].body = undefined;
  service.data.entries[0].summary = undefined;
  service.data.entries[0].__tidingsMinimalProjection = true;
  service.data.entries[0].__tidingsMediaEvidence = 'pictures';
  service.data.entries[0].__tidingsHasContent = true;

  const payload = await service.entryPayload('deferred-entry');
  const detail = await service.getEntryDetail('deferred-entry');

  assert.equal(payload.contentHtml, '<p>Stored article body</p>');
  assert.equal(payload.summary, 'A passage.');
  assert.equal(Object.keys(payload).some((key) => key.startsWith('__tidings')), false);
  assert.equal(detail.rawHtml, '<p>Stored article body</p>');
  assert.equal(detail.body[0].zh, 'A passage. This is the complete article evidence.');
});

test('radar reads only selected deferred entries and keeps the full excerpt', async (t) => {
  const { service, reads } = await deferredService(t);
  service.data.entries[0].read = false;
  const input = await service.buildUnreadBriefInput('articles', { limit: 10 });
  assert.equal(input.references.length, 1);
  assert.match(input.references[0].excerpt, /complete article evidence/);
  assert.equal(reads(), 1);
  assert.equal(service.data.entries[0].text, undefined);
});

test('AI and attachment diagnostics consume a deferred article without storing its body in Main', async (t) => {
  const { service, full } = await deferredService(t);
  const original = {
    summarize: aiService.summarize,
    translateParagraphs: aiService.translateParagraphs,
    chat: aiService.chat,
    chatStream: aiService.chatStream
  };
  t.after(() => Object.assign(aiService, original));
  service.data.settings.ai.summaryEnabled = true;
  service.data.settings.ai.translateEnabled = true;
  service.data.settings.ai.chatEnabled = true;
  service.assertAiProviderConsent = () => {};
  service.enrichEntry = (id) => service.entryPayload(id);
  aiService.summarize = async (_settings, entry) => {
    assert.match(entry.text, /complete article evidence/);
    return { content: 'Summary', usage: 1 };
  };
  aiService.translateParagraphs = async (_settings, entry, _lang, options) => {
    assert.match(entry.text, /complete article evidence/);
    options.onProgress({ phase: 'item', kind: 'paragraph', index: 0, text: 'First', total: 2, done: 1 });
    options.onProgress({ phase: 'item', kind: 'paragraph', index: 1, text: 'Second', total: 2, done: 2 });
    return { title: 'Translated', paragraphs: ['First', 'Second'], total: 2, done: 2, usage: 1 };
  };
  aiService.chat = async (_settings, entry) => {
    assert.match(entry.text, /complete article evidence/);
    return { content: 'Answer', usage: 1 };
  };
  aiService.chatStream = aiService.chat;

  assert.equal((await service.summarize('deferred-entry')).content, 'Summary');
  assert.deepEqual((await service.translate('deferred-entry')).paragraphs, ['First', 'Second']);
  assert.equal((await service.chat('deferred-entry', 'Why?')).answer, 'Answer');
  assert.equal((await service.chatStream('deferred-entry', 'Why?')).answer, 'Answer');
  assert.equal(service.data.entries[0].body, undefined);

  full.attachments = { forumComments: { status: 'failed', errorCode: 'COMMENT_TEST_FAILURE' } };
  assert.match(await service.getEntryAttachmentDiagnostic('deferred-entry'), /COMMENT_TEST_FAILURE/);
});

test('manual cache clearing delegates deferred payloads to storage', async (t) => {
  const { service } = await deferredService(t);
  let cleared = 0;
  service.entryQueryWorker.clearEntryCaches = async () => {
    cleared += 1;
    return { entries: 1, fullText: 1, aiSummary: 0, translations: 0, subtitles: 0, bytesBefore: 4096, bytesAfter: 0 };
  };
  const result = await service.clearCache();
  assert.equal(cleared, 1);
  assert.equal(result.entries, 1);
  assert.equal(result.bytesBefore, 4096);
  assert.equal(service.data.entries[0].fullTextStatus, '');
  assert.equal(service.data.entries[0].__tidingsDeferredPayload, true);
});

test('worker-backed restart keeps a light projection and hydrates persisted content', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-deferred-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const firstWorker = new EntryQueryWorker(dir);
  const first = new TidingsService(dir, { useEntryStorageWorker: true, entryQueryWorker: firstWorker });
  await first.init();
  const feed = first.store.upsertFeed({ title: 'Source', xmlUrl: 'https://example.com/feed.xml' });
  first.store.upsertEntries(feed.id, [{
    id: 'persisted-entry', title: 'Persisted', link: 'https://example.com/article',
    type: 'articles', read: false, text: 'Full persisted text',
    body: [{ t: 'p', zh: 'Full persisted text' }],
    contentHtml: '<p>Full persisted text</p>', fullTextStatus: 'full',
    aiSummary: 'Saved summary', translations: { en: { title: 'Saved translation' } }
  }]);
  await first.store.flushEntryPersistence();
  await firstWorker.close();

  const secondWorker = new EntryQueryWorker(dir);
  t.after(() => secondWorker.close());
  const second = new TidingsService(dir, { useEntryStorageWorker: true, entryQueryWorker: secondWorker });
  await second.init();
  const projected = second.data.entries.find((entry) => entry.id === 'persisted-entry');
  assert.equal(projected.__tidingsDeferredPayload, true);
  assert.equal(projected.body, undefined);
  assert.equal(projected.text, undefined);
  assert.equal((await second.getEntryDetail('persisted-entry')).body[0].zh, 'Full persisted text');
  assert.equal(projected.body, undefined);
  second.markRead('persisted-entry');
  assert.equal((await second.getEntryDetail('persisted-entry')).read, true);

  const migration = await second.store.beginFeedMigrationAsync({
    accountId: 'remote-account', feedIds: [feed.id]
  });
  const backup = JSON.parse(fs.readFileSync(path.join(dir, 'sync-migration-backups', migration.backup.file), 'utf8'));
  assert.equal(backup.entries[0].body[0].zh, 'Full persisted text');
  assert.equal(backup.entries[0].read, true);
  assert.equal(backup.entries[0].aiSummary, 'Saved summary');

  const cleared = await second.clearCache();
  assert.equal(cleared.aiSummary, 1);
  const afterClear = await secondWorker.queryEntryPayload('persisted-entry');
  assert.equal(afterClear.contentHtml, '');
  assert.equal(afterClear.aiSummary, '');
  assert.deepEqual(afterClear.translations, {});
  assert.equal(afterClear.body[0].zh, 'Full persisted text');
});
