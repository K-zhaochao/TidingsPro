const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NoteStore, validateNote } = require('../../src/main/note-store');
const { locate } = require('../../src/shared/note-anchor');
const { TidingsService } = require('../../src/main/app-service');
const note = () => ({ entryId: 'article', title: 'Title', link: 'https://example.com', color: 'yellow', thought: '',
  anchor: { exact: 'passage', prefix: 'A ', suffix: '.', start: 2 } });

test('quote anchors relocate after edits and refuse ambiguous matches', () => {
  assert.equal(locate('A passage.', note().anchor), 2);
  assert.equal(locate('New introduction. A passage.', note().anchor), 20);
  assert.equal(locate('Changed passage!', note().anchor), 8);
  assert.equal(locate('passage passage', note().anchor), -1);
  assert.equal(locate('A passage. A passage.', { ...note().anchor, start: 100 }), -1);
  assert.equal(locate('removed', note().anchor), -1);
});

test('notes validate anchors, colors, bounds and standalone thoughts', () => {
  for (const patch of [{ color: 'red' }, { anchor: null }, { thought: 'x'.repeat(10001) }, { entryId: '' }]) {
    assert.throws(() => validateNote({ ...note(), ...patch }), { code: 'NOTE_INVALID' });
  }
  assert.equal(validateNote({ ...note(), thought: 'Thinking', anchor: { exact: '', prefix: '', suffix: '', start: 0 } }).thought, 'Thinking');
  assert.throws(() => validateNote({ ...note(), anchor: { exact: '', prefix: '', suffix: '', start: 0 } }), { code: 'NOTE_INVALID' });
});

test('notes persist edits and deletes, preserve original anchors, and paginate 2000 records without duplicates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-unit-'));
  let store = new NoteStore(dir);
  try {
    for (let i = 0; i < 2000; i += 1) await store.request('save', { ...note(), thought: `Thought ${i}` });
    const first = await store.request('list');
    assert.equal(first.items.length, 10);
    const edited = await store.request('save', { ...first.items[0], color: 'green', thought: 'Edited', anchor: { ...note().anchor, exact: 'forged' } });
    assert.equal(edited.anchor.exact, 'passage');
    await store.close(); store = new NoteStore(dir);
    assert.equal((await store.request('list')).items[0].thought, 'Edited');
    const ids = new Set(); let before;
    do {
      const page = await store.request('list', { before, limit: 50 });
      assert.ok(page.items.length <= 50);
      page.items.forEach((item) => { assert.ok(!ids.has(item.id)); ids.add(item.id); });
      before = page.next;
    } while (before);
    assert.equal(ids.size, 2000);
    await store.request('delete', { id: edited.id });
    assert.notEqual((await store.request('list')).items[0].id, edited.id);
    assert.equal((await store.request('list', { entryId: 'other' })).items.length, 0);
  } finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


test('cache clearing and article removal keep notes; Markdown export includes every page and cancel writes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-export-'));
  const exported = path.join(dir, 'notes.md');
  let canceled = true;
  const service = new TidingsService(dir, { dialog: { showSaveDialog: async () => ({ canceled, filePath: exported }) } });
  await service.init();
  try {
    const feed = service.store.upsertFeed({ title: 'Notes source', xmlUrl: 'https://example.com/rss' });
    service.store.upsertEntries(feed.id, [{ id: 'article', title: 'Original article', type: 'articles', link: 'https://example.com/article', body: [{ t: 'p', zh: 'A passage.' }], text: 'A passage.' }]);
    for (let i = 0; i < 12; i += 1) await service.saveNote({ ...note(), thought: `Thought ${i}` });
    const saved = (await service.listNotes()).items[0];
    await service.clearCache();
    assert.equal((await service.getNoteArticle(saved.id)).article.body[0].zh, 'A passage.');
    assert.equal((await service.listNotes()).items.length, 10);
    service.store.removeFeeds([feed.id]);
    assert.equal((await service.getNoteArticle(saved.id)).article.body[0].zh, 'A passage.');
    assert.equal((await service.listNotes()).items.length, 10);
    assert.equal((await service.exportNotes()).canceled, true);
    assert.equal(fs.existsSync(exported), false);
    canceled = false;
    const result = await service.exportNotes();
    assert.equal(result.count, 12);
    const markdown = fs.readFileSync(exported, 'utf8');
    assert.equal((markdown.match(/^## Original article$/gm) || []).length, 12);
    assert.ok(markdown.includes('https://example.com/article'));
    assert.ok(markdown.includes('> passage'));
    assert.ok(markdown.includes('Thought 0') && markdown.includes('Thought 11'));
    assert.ok(!markdown.includes('undefined'));
    assert.throws(() => service.saveNote({ ...note(), thought: 'New' }), { code: 'NOTE_ENTRY_MISSING' });
  } finally { await service.noteStore?.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


test('article context is deduplicated, versioned and kept through edits and restarts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-context-'));
  let store = new NoteStore(dir);
  const article = { id: 'article', title: 'Original', body: [{ t: 'p', zh: 'A passage.' }] };
  try {
    const first = await store.request('save', { ...note(), article });
    const second = await store.request('save', { ...note(), thought: 'Second', article });
    const revised = { ...article, body: [{ t: 'p', zh: 'A revised passage.' }] };
    const third = await store.request('save', { ...note(), article: revised });
    await store.request('save', { ...first, thought: 'Updated thought', article: revised });
    await store.close(); store = new NoteStore(dir);
    const one = await store.request('article', { id: first.id });
    const two = await store.request('article', { id: second.id });
    const three = await store.request('article', { id: third.id });
    assert.deepEqual(one.article, article);
    assert.equal(one.key, two.key);
    assert.notEqual(one.key, three.key);
    assert.deepEqual(three.article, revised);
    await store.request('delete', { id: first.id });
    assert.deepEqual((await store.request('article', { id: second.id })).article, article);
    await store.request('delete', { id: second.id });
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(dir, 'tidings-notes.sqlite3'), { readOnly: true });
    assert.equal(db.prepare('SELECT count(*) AS total FROM note_articles').get().total, 1);
    db.close();
    const legacy = await store.request('save', note());
    assert.equal((await store.request('article', { id: legacy.id })).article, null);
    await assert.rejects(() => store.request('article', { id: 'bad' }), { code: 'NOTE_INVALID' });
  } finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('note search filters quotes, titles and thoughts with literal Unicode text, color and stable cursors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-filter-'));
  const store = new NoteStore(dir);
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const article = { id: 'article', title: 'Title', text: 'A passage.' };
  const first = await store.request('save', { ...note(), title: 'Ｃａｆé %_', article });
  await store.request('save', { ...note(), thought: '北京 café', color: 'green', article });
  await store.request('save', { ...note(), thought: 'café', entryId: 'other', color: 'pink' });
  const last = await store.request('save', {
    ...note(), anchor: { ...note().anchor, exact: 'Café 原文', prefix: 'not indexed' }, article
  });
  const page = (options) => store.request('list', options);
  const hits = await page({ query: ' CAFÉ ', limit: 2 });
  assert.equal(hits.items.length, 2);
  assert.equal(hits.items[0].id, last.id);
  const rest = await page({ query: 'café', before: hits.next });
  assert.equal(rest.items.length, 2);
  assert.equal(rest.items.at(-1).id, first.id);
  assert.equal(rest.next, null);
  assert.equal(hits.items[0].sourceKey, rest.items.at(-1).sourceKey);
  assert.match(hits.items[0].sourceKey, /^[0-9a-f]{64}$/);
  assert.deepEqual((await page({ color: 'yellow', query: 'CAFÉ' })).items.map((row) => row.id), [last.id, first.id]);
  assert.equal((await page({ query: '北京', entryId: 'article' })).items.length, 1);
  for (const query of ['not indexed', "' OR 1=1 --", 'absent']) assert.equal((await page({ query })).items.length, 0);
  assert.equal((await page({ query: '%_' })).items.length, 1);
  for (const options of [{ query: 'x'.repeat(257) }, { query: {} }, { color: 'orange' }]) {
    await assert.rejects(page(options), { code: 'NOTE_INVALID' });
  }
});
