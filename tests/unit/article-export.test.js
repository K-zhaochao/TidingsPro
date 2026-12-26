const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { safeFileName, renderPdfHtml, printArticlePdf, writePrivateExportFile } = require('../../src/main/article-export');
const { TidingsService } = require('../../src/main/app-service');

test('filenames fit byte and character budgets and handle Windows device names', () => {
  for (const title of ['LPT¹.abc', 'com2 .file', 'conout$', 'Aux', 'NUL.jpg']) {
    assert.equal(safeFileName(title, 'win32'), '_' + title);
  }
  for (const title of ['标题'.repeat(100), 'x'.repeat(89) + '😀', '🎉'.repeat(95), 'a\0b\n\\:<>/*?']) {
    const name = safeFileName(title, 'win32');
    assert.ok(name.isWellFormed() && name.length <= 90 && Buffer.byteLength(name) <= 210);
    assert.doesNotMatch(name, /[\0\n\\:<>/*?]/);
  }
  assert.equal(safeFileName('..'), 'untitled');
});

test('an Obsidian export never overwrites an existing note, including concurrent exports', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-unique-'));
  const vault = path.join(dir, '阅读 笔记');
  const service = new TidingsService(dir);
  t.after(() => { service.store.entryStateDb?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await service.init();
  const feed = service.store.upsertFeed({ title: 'Feed', xmlUrl: 'https://example.test/feed' });
  service.store.upsertEntries(feed.id, [{ id: 'saved', title: 'Title', type: 'articles', body: [{ t: 'p', zh: 'Source' }] }]);
  service.store.updateSettings({ integrations: { obsidian: { enabled: true, path: vault, aiDescription: false } } });
  fs.mkdirSync(vault);
  fs.writeFileSync(path.join(vault, 'Title.md'), 'Manual edits');
  const files = await Promise.all([service.exportEntryToObsidian('saved'), service.exportEntryToObsidian('saved')]);
  assert.deepEqual(files.map((item) => path.basename(item.filePath)).sort(), ['Title (2).md', 'Title (3).md']);
  assert.equal(fs.readFileSync(path.join(vault, 'Title.md'), 'utf8'), 'Manual edits');
  assert.equal(fs.readdirSync(vault).length, 3);
  for (const { filePath } of files) {
    assert.match(fs.readFileSync(filePath, 'utf8'), /Source/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  }
});

test('a failed replacement preserves the selected file and removes temporary data', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-export-attempt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, '中文.pdf');
  fs.writeFileSync(target, 'previous');
  const broken = Object.create(fs);
  broken.renameSync = () => { throw new Error('Destination busy'); };
  assert.throws(() => writePrivateExportFile(target, Buffer.from('update'), broken), /busy/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'previous');
  assert.deepEqual(fs.readdirSync(dir), ['中文.pdf']);
});

test('print layout handles Markdown, escapes markup and resolves images only through the entry protocol', () => {
  const result = renderPdfHtml({ id: 'a/b', title: '<title>' },
    '# Title\n\n**bold**\n\n[read](<https://example.test/>)\n\n![pic](<https://example.test/i.png>)\n\n' +
    '<script>test</script>\n\n![denied](file:///tmp/private)\n\n[blocked](javascript:alert)');
  assert.match(result, /<h1>Title<\/h1>/);
  assert.match(result, /<strong>bold<\/strong>/);
  assert.match(result, /<a href="https:\/\/example.test\//);
  assert.match(result, /src="tidings-media:\/\/image\/a%2Fb\?url=https%3A/);
  assert.doesNotMatch(result, /<script>|src="(?:file|http)|href="javascript/);
});

test('long PDF exports clean private temporary HTML and destroy the print window on failure', async () => {
  let filename, destroyed = false;
  class Window {
    constructor(options) {
      assert.equal(options.webPreferences.javascript, false);
      assert.equal(options.webPreferences.sandbox, true);
      this.webContents = { printToPDF: async () => { throw new Error('Printer error'); } };
    }
    async loadFile(file) {
      filename = file;
      assert.equal(fs.readFileSync(file, 'utf8').length, 700_000);
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    destroy() { destroyed = true; }
  }
  await assert.rejects(printArticlePdf(Window, '文'.repeat(700_000)), /Printer error/);
  assert.ok(filename && destroyed);
  assert.equal(fs.existsSync(filename), false);
});
