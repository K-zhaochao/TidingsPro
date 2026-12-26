const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ARTICLE_EXTRACT_VERSION } = require('../../src/main/app-service');
const { JsonStore } = require('../../src/main/store');
const { withDesktop } = require('../perf/desktop-app');

const sentence = 'A thoughtful reader keeps a passage worth revisiting.';
function seed(dir) {
  const store = new JsonStore(dir);
  try {
    store.load();
    seedArticle(store);
  } finally {
    clearTimeout(store.cacheEnforcementTimer);
    store.entryStateDb?.close();
  }
}
function seedArticle(store) {
  store.updateSettings({ general: { language: 'en-US', markReadRule: 'manual' }, brief: { autoGenerateEnabled: false }, ai: { autoSummary: false } });
  const feed = store.upsertFeed({ title: 'Reading journal', xmlUrl: 'https://example.com/notes.xml', type: 'articles' });
  store.upsertEntries(feed.id, [{ id: 'note-article', title: 'A little room for thought', type: 'articles',
    link: 'https://example.com/thought', publishedAt: new Date().toISOString(), fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION,
    body: [{ t: 'p', zh: sentence }, { t: 'p', zh: 'Another paragraph with enough detail to make reading pleasant.' }] }]);
}
async function launch(dir) {
  return electron.launch({ args: ['.'], env: { ...process.env, TIDINGS_DATA_DIR: dir, TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_ENABLE_TEST_API: '1', TIDINGS_UI_LOCALE: 'en-US' } });
}
async function expectColorTooltip(page, color) {
  const button = page.locator(`[data-note-color="${color}"]`);
  await page.mouse.move(2, 2);
  await button.hover();
  await button.focus();
  await expect.poll(async () => {
    await button.hover();
    return button.evaluate((node) => Number(getComputedStyle(node, '::after').opacity));
  }).toBeGreaterThan(0.75);
}
async function selectPassage(page) {
  await expect.poll(() => page.evaluate(() => !!noteUi.index)).toBe(true);
  await page.evaluate(() => {
    const node = document.querySelector('[data-article-body] p').firstChild;
    const range = document.createRange(); range.setStart(node, 2); range.setEnd(node, 19);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    node.parentElement.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  });
  await expect(page.locator('#notePopover')).toBeVisible();
}

test('Highlights, thoughts, colors, AI context and restart recovery in both themes and languages', async () => {
  test.setTimeout(90000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-e2e-'));
  seed(dir);
  let app = await launch(dir);
  try {
    let page = await app.firstWindow();
    const errors = []; page.on('pageerror', (error) => errors.push(error.message));
    await page.locator('#listBody .art-item').first().click();
    await expect(page.locator('[data-article-body]')).toContainText(sentence);
    await selectPassage(page);
    await page.screenshot({ path: '/tmp/tidings-notes-selection-en.png' });
    await page.locator('[data-note-highlight]').click();
    await expect(page.locator('[data-note-color="green"]')).toHaveAttribute('data-tooltip', 'Mint green');
    await expectColorTooltip(page, 'green');
    await page.locator('[data-note-color="green"]').click();
    await expect.poll(() => page.evaluate(() => CSS.highlights.get('note-green')?.size || 0)).toBe(1);
    await selectPassage(page);
    await page.locator('[data-note-thought]').click();
    await page.locator('#notePopover textarea').fill('Keep this thought. <script> must remain text.');
    await page.evaluate(() => renderContent());
    await expect(page.locator('#notePopover textarea')).toHaveValue('Keep this thought. <script> must remain text.');
    await page.locator('[data-note-color="purple"]').click();
    await page.locator('[data-note-save]').click();
    await expect.poll(() => page.evaluate(async () => (await tidings.listNotes()).items.length)).toBe(1);
    await selectPassage(page);
    await page.locator('[data-note-ai]').click();
    await expect(page.locator('#assistantInput')).toHaveValue(/thoughtful reader/);
    await page.locator('#assistantClose').click();
    await page.locator('[data-feed-action="notes"]').click();
    await expect(page.locator('.note-row')).toHaveCount(1);
    await expect(page.locator('.note-thought')).toContainText('<script>');
    const exportPath = path.join(dir, 'exported-notes.md');
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }); }, exportPath);
    await page.locator('[data-notes-export]').click();
    await expect.poll(() => fs.existsSync(exportPath)).toBe(true);
    expect(fs.readFileSync(exportPath, 'utf8')).toContain('Keep this thought. <script> must remain text.');
    await expect.poll(() => page.evaluate(async () => (await tidings.listNotes()).items.length)).toBe(1);
    await page.locator('[data-note-open]').first().click();
    await expect.poll(() => page.evaluate(() => CSS.highlights.get('note-purple')?.size || 0)).toBe(1);
    await page.screenshot({ path: '/tmp/tidings-notes-light-en.png' });
    await page.evaluate(async () => {
      await tidings.updateSettings({ general: { language: 'zh-CN' }, appearance: { theme: 'dark' } });
      appData.settings.general.language = 'zh-CN'; appData.settings.appearance.theme = 'dark';
      document.documentElement.dataset.theme = 'dark'; renderAll(); await renderNotesPage();
    });
    await expect(page.locator('#listTitle')).toHaveText('笔记');
    await page.locator('.note-row [data-note-edit]').first().click();
    await expect(page.locator('[data-note-color="pink"]')).toHaveAttribute('data-tooltip', '柔桃粉');
    await page.locator('#notePopover textarea').fill('重启后仍保留的想法');
    await expectColorTooltip(page, 'pink');
    await page.locator('[data-note-color="pink"]').click();
    await page.screenshot({ path: '/tmp/tidings-notes-dark-zh.png' });
    await page.locator('[data-note-save]').click();
    await expect(page.locator('.note-thought').first()).toHaveText('重启后仍保留的想法');
    expect(errors).toEqual([]);
    await app.close(); app = await launch(dir);
    page = await app.firstWindow();
    await page.locator('#listBody .art-item').first().click();
    await expect.poll(() => page.evaluate(() => CSS.highlights.get('note-pink')?.size || 0)).toBe(1);
    await page.locator('[data-feed-action="notes"]').click();
    await expect(page.locator('.note-thought').first()).toHaveText('重启后仍保留的想法');
    await page.locator('[data-note-delete]').first().click();
    await page.locator('[data-note-delete]').first().click();
    await expect(page.locator('.note-row')).toHaveCount(0);
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


for (const count of [10, 50, 200, 2000]) {
  test(`notes render a bounded page and remain responsive at ${count} annotations`, async () => {
    test.setTimeout(60000);
    await withDesktop('tidings-notes-perf-', async (store) => {
      seedArticle(store);
      const { NoteStore } = require('../../src/main/note-store');
      const notes = new NoteStore(store.dataDir);
      try {
        for (let i = 0; i < count; i += 1) await notes.request('save', {
          entryId: 'note-article', title: `Thought ${i}`, link: 'https://example.com/thought',
          color: 'yellow', thought: `My thought ${i}`, anchor: { exact: sentence, prefix: '', suffix: '', start: 0 }
        });
      } finally { await notes.close(); }
    }, async (page) => {
      await page.locator('#listBody .art-item').first().click();
      await expect.poll(() => page.evaluate(() => noteUi.notes.length), { timeout: 20000 }).toBe(count);
      const originalArticle = await page.locator('[data-article-body]').elementHandle();
      await page.locator('[data-feed-action="notes"]').click();
      await expect(page.locator('.note-row')).toHaveCount(10);
      await expect.poll(() => page.evaluate(() => noteUi.loaded && !!noteUi.source)).toBe(true);
      expect(await originalArticle.evaluate((node) => node === document.querySelector('[data-article-body]'))).toBe(true);
      const metrics = await page.evaluate(async () => {
        const longTasks = []; const frames = []; const feedback = []; const jumps = [];
        const observer = new PerformanceObserver((list) => list.getEntries().forEach((e) => longTasks.push(e.duration)));
        observer.observe({ type: 'longtask' });
        const list = document.querySelector('#listBody');
        for (let i = 0; i < 60; i += 1) {
          const start = performance.now(); list.scrollTop = (i % 30) * 40;
          await new Promise(requestAnimationFrame); frames.push(performance.now() - start);
        }
        for (let i = 0; i < 12; i += 1) {
          const start = performance.now(); document.querySelector('[data-note-edit]').click();
          await new Promise(requestAnimationFrame); feedback.push(performance.now() - start);
          document.querySelector('[data-note-cancel]').click();
          await new Promise(requestAnimationFrame);
        }
        const bodyBefore = document.querySelector('[data-article-body]');
        for (let i = 0; i < 12; i += 1) {
          const start = performance.now(); await openNote(noteUi.page[i % 10]);
          await new Promise(requestAnimationFrame); jumps.push(performance.now() - start);
        }
        const sameBody = bodyBefore === document.querySelector('[data-article-body]');
        const lastNote = noteUi.selected.id === noteUi.page[1].id;
        observer.disconnect();
        const p95 = (items) => items.sort((a, b) => a - b)[Math.ceil(items.length * .95) - 1];
        return { dom: document.querySelectorAll('.note-row').length, frameP95: p95(frames.slice(5)), feedbackP95: p95(feedback), jumpP95: p95(jumps), sameBody, lastNote, maxLongTask: Math.max(0, ...longTasks) };
      });
      console.log(JSON.stringify({ notes: count, ...metrics }));
      expect(metrics.dom).toBe(10);
      expect(metrics.feedbackP95).toBeLessThanOrEqual(100);
      expect(metrics.jumpP95).toBeLessThanOrEqual(100);
      expect(metrics.sameBody && metrics.lastNote).toBe(true);
      expect(metrics.frameP95).toBeLessThanOrEqual(20);
      expect(metrics.maxLongTask).toBeLessThanOrEqual(50);
      if (count > 10) {
        await page.locator('[data-note-next]').click();
        await expect(page.locator('.note-row')).toHaveCount(10);
        await expect(page.locator('.note-source').first()).toHaveText(`Thought ${count - 11}`);
      }
    }, process.env.TIDINGS_NOTES_INSTALLED, 'en-US');
  });
}

test('selected passage reaches an OpenAI-compatible chat endpoint after explicit send', async () => {
  let requestBody;
  const server = require('node:http').createServer((req, res) => {
    let body = ''; req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requestBody = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"A considered answer to your passage."}}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-ai-')); seed(dir);
  const store = new JsonStore(dir); store.load();
  store.updateSettings({ ai: { provider: 'ollama', endpoint: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test-key', model: 'test-model' } });
  const { disclosureFor } = require('../../src/main/ai-consent');
  const disclosure = disclosureFor(store.getData().settings, 'chat');
  store.updateSettings({ privacy: { aiProviderConsents: { [disclosure.fingerprint]: { version: disclosure.version, providerId: disclosure.providerId, endpointOrigin: disclosure.endpointOrigin, acceptedAt: new Date().toISOString() } } } });
  const app = await launch(dir);
  try {
    const page = await app.firstWindow();
    await page.locator('#listBody .art-item').first().click();
    await selectPassage(page);
    await page.locator('[data-note-ai]').click();
    expect(requestBody).toBeUndefined();
    const input = page.locator('#assistantInput');
    await page.evaluate(() => renderContent());
    await expect(input).toHaveValue(/thoughtful reader/);
    await input.fill(`${await input.inputValue()} Explain this idea.`);
    await page.locator('#assistantSend').click();
    await expect(page.locator('#assistantLog')).toContainText('A considered answer to your passage.');
    expect(requestBody.stream).toBe(true);
    expect(requestBody.messages.some((message) => message.role === 'user' && message.content.includes('thoughtful reader') && message.content.includes('Explain this idea.'))).toBe(true);
  } finally { await app.close(); await new Promise((resolve) => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('multi-paragraph highlights relocate without a permanent article thought button', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-anchors-')); seed(dir);
  const app = await launch(dir);
  try {
    const page = await app.firstWindow();
    await page.locator('#listBody .art-item').first().click();
    await expect.poll(() => page.evaluate(() => !!noteUi.index)).toBe(true);
    await page.evaluate(() => {
      const paragraphs = document.querySelectorAll('[data-article-body] p');
      const range = document.createRange(); range.setStart(paragraphs[0].firstChild, 2); range.setEnd(paragraphs[1].firstChild, 7);
      getSelection().removeAllRanges(); getSelection().addRange(range);
      paragraphs[1].dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    await page.locator('[data-note-highlight]').click();
    await page.locator('[data-note-color="blue"]').click();
    await expect.poll(() => page.evaluate(() => CSS.highlights.get('note-blue')?.size || 0)).toBe(1);
    const quote = await page.evaluate(async () => (await tidings.listNotes()).items[0].anchor.exact);
    expect(quote).toContain('\nAnother');
    await page.evaluate(async () => {
      document.querySelector('[data-article-body] p').prepend(document.createTextNode('New intro. '));
      await refreshArticleNotes();
    });
    expect(await page.evaluate(() => noteUi.notes[0].start)).toBe(13);
    await expect(page.locator('#btnArticleNote, .article-note-button')).toHaveCount(0);
    await page.locator('[data-feed-action="notes"]').click();
    await expect(page.locator('.note-row')).toHaveCount(1);
    await page.locator('[data-note-open]').last().click();
    await expect.poll(() => page.evaluate(() => CSS.highlights.get('note-blue')?.size || 0)).toBe(1);
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('notes keep the article alongside the list, focus exact passages and expand long thoughts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-reading-')); seed(dir);
  const store = new JsonStore(dir); store.load();
  const entry = store.getData().entries.find((item) => item.id === 'note-article');
  const paragraphs = Array.from({ length: 45 }, (_, i) => ({ t: 'p', zh: `Paragraph ${i}. A little context before the highlighted thought. Reading slowly gives an idea room to grow and lets us return to the details later.` }));
  store.updateEntry(entry.id, { body: paragraphs });
  const app = await launch(dir);
  try {
    const page = await app.firstWindow();
    await page.locator('#listBody .art-item').first().click();
    await expect.poll(() => page.evaluate(() => !!noteUi.index)).toBe(true);
    const longThought = `${'A long reflection, with room for context and detail.\n\n'.repeat(120)}The final thought is visible too.`;
    const ids = await page.evaluate(async (thought) => {
      const save = async (quote, color, thought) => {
        const start = noteUi.index.text.indexOf(quote);
        return tidings.saveNote({ entryId: state.activeArticle, color, thought, anchor: { exact: quote, start, prefix: noteUi.index.text.slice(Math.max(0, start - 64), start), suffix: noteUi.index.text.slice(start + quote.length, start + quote.length + 64) } });
      };
      const first = await save('Paragraph 8. A little context before the highlighted thought.', 'green', 'A short thought.');
      const second = await save('Paragraph 32. A little context before the highlighted thought.', 'purple', thought);
      return [first.id, second.id];
    }, longThought);
    await page.locator('[data-feed-action="notes"]').click();
    await expect(page.locator('.note-row.active')).toHaveAttribute('data-note-id', String(ids[1]));
    await expect(page.locator('#contentBody')).toContainText('Paragraph 32.');
    await expect(page.locator('#noteContext')).toContainText('Highlight located');
    expect((await page.locator('.note-thought').first().textContent()).length).toBeLessThanOrEqual(321);
    const initial = await page.evaluate(() => {
      window.notesReadingBody = document.querySelector('[data-article-body]');
      const range = [...CSS.highlights.get('note-focus')][0];
      const rect = range.getClientRects()[0]; const body = document.querySelector('#contentBody').getBoundingClientRect();
      const tools = document.querySelector('#notesTools').getBoundingClientRect();
      const list = document.querySelector('#listBody').getBoundingClientRect();
      return { quote: range.toString(), top: rect.top, bottom: rect.bottom, bodyTop: body.top, bodyBottom: body.bottom, toolsBottom: tools.bottom, listTop: list.top };
    });
    expect(initial.quote).toContain('Paragraph 32.');
    expect(initial.top).toBeGreaterThan(initial.bodyTop);
    expect(initial.bottom).toBeLessThan(initial.bodyBottom);
    expect(initial.toolsBottom).toBeLessThanOrEqual(initial.listTop + 1);
    await page.screenshot({ path: '/tmp/tidings-notes-reading-layout.png' });
    await page.locator(`[data-note-id="${ids[0]}"] [data-note-open]`).click();
    await expect.poll(() => page.evaluate(() => [...CSS.highlights.get('note-focus')][0].toString())).toContain('Paragraph 8.');
    expect(await page.evaluate(() => window.notesReadingBody === document.querySelector('[data-article-body]'))).toBe(true);
    await page.evaluate(() => moveActive(-1));
    await expect.poll(() => page.evaluate(() => [...CSS.highlights.get('note-focus')][0].toString())).toContain('Paragraph 32.');
    await page.locator(`[data-note-id="${ids[1]}"] [data-note-read]`).click();
    await expect(page.locator('.note-full-thought')).toHaveText(longThought);
    const reader = page.locator('.note-reader-body');
    await reader.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await expect(page.locator('.note-reader')).toBeVisible();
    expect(await reader.evaluate((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 2)).toBe(true);
    await page.locator('[data-note-close]').click();
    const point = await page.evaluate(() => { const rect = [...CSS.highlights.get('note-focus')][0].getClientRects()[0]; return { x: rect.left + 8, y: rect.top + rect.height / 2 }; });
    await page.mouse.click(point.x, point.y);
    await expect(page.locator('.note-full-thought')).toHaveText(longThought);
    await page.screenshot({ path: '/tmp/tidings-notes-redesign-en-light.png' });
    await page.locator('[data-note-close]').click();
    await page.evaluate(async () => {
      await tidings.updateSettings({ general: { language: 'zh-CN' }, appearance: { theme: 'dark' } });
      appData.settings.general.language = 'zh-CN'; appData.settings.appearance.theme = 'dark';
      document.documentElement.dataset.theme = 'dark'; renderAll();
    });
    await expect(page.locator('[data-notes-export]')).toHaveText('导出全部笔记');
    await page.locator(`[data-note-id="${ids[1]}"] [data-note-read]`).click();
    await expect(page.getByRole('dialog', { name: '我的想法' })).toBeVisible();
    const popup = await page.locator('.note-reader').boundingBox();
    expect(popup.y + popup.height).toBeLessThanOrEqual((await page.evaluate(() => innerHeight)) - 10);
    await page.screenshot({ path: '/tmp/tidings-notes-redesign-zh-dark.png' });
    await page.locator('[data-note-close]').click();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1060, 720));
    await page.locator(`[data-note-id="${ids[1]}"] [data-note-read]`).click();
    await expect(page.locator('.note-reader')).toBeVisible();
    await page.screenshot({ path: '/tmp/tidings-notes-redesign-compact.png' });
    const compact = await page.locator('.note-reader').boundingBox();
    expect(compact.x).toBeGreaterThanOrEqual(10);
    expect(compact.x + compact.width).toBeLessThanOrEqual((await page.evaluate(() => innerWidth)) - 10);
    expect(compact.y + compact.height).toBeLessThanOrEqual((await page.evaluate(() => innerHeight)) - 10);
    await page.locator('[data-note-close]').click();
    await page.locator('[data-feed-action="favorite"]').click();
    await expect(page.locator('#notesTools')).toHaveCount(0);
    await expect(page.locator('#noteContext')).toHaveCount(0);
    await expect(page.locator('#btnRefresh')).toBeVisible();
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('saved article context survives cache clearing, feed removal and restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-context-e2e-')); seed(dir);
  let app = await launch(dir);
  try {
    let page = await app.firstWindow();
    await page.locator('#listBody .art-item').first().click();
    await selectPassage(page);
    await page.locator('[data-note-thought]').click();
    await page.locator('#notePopover textarea').fill('The article and its context should stay with this thought.');
    await page.locator('[data-note-save]').click();
    await expect.poll(() => page.evaluate(async () => (await tidings.listNotes()).items.length)).toBe(1);
    await page.evaluate(async () => {
      const article = await tidings.getEntryDetail('note-article');
      await tidings.clearCache(); await tidings.removeFeeds([article.feedId]);
    });
    await app.close(); app = await launch(dir); page = await app.firstWindow();
    await page.locator('[data-feed-action="notes"]').click();
    await expect(page.locator('#contentBody')).toContainText(sentence);
    await expect(page.locator('#contentBody')).toContainText('Another paragraph');
    await expect(page.locator('#noteContext')).toContainText('Highlight located');
    await page.locator('[data-note-context-thought]').click();
    await expect(page.locator('.note-full-thought')).toContainText('context should stay');
    expect(await page.evaluate(async () => await tidings.getEntryDetail('note-article'))).toBeNull();
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rapid note selection ignores late article responses and missing legacy sources remain readable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-switch-')); seed(dir);
  const { NoteStore } = require('../../src/main/note-store');
  const store = new NoteStore(dir);
  const notes = [];
  for (let i = 0; i < 3; i += 1) notes.push(await store.request('save', { entryId: `missing-${i}`, title: `Original ${i}`, color: 'pink', thought: `Thought ${i}`, anchor: { exact: `Passage ${i}`, start: 0, prefix: '', suffix: '' } }));
  await store.close();
  const app = await launch(dir);
  try {
    const page = await app.firstWindow();
    const payload = notes.map((note) => ({ noteId: note.id, article: { id: note.entryId, title: note.title, body: [{ t: 'p', zh: note.anchor.exact }], canAi: false, fullTextStatus: 'full' } }));
    await app.evaluate(({ ipcMain }, sources) => {
      ipcMain.removeHandler('tidings:getNoteArticle');
      ipcMain.handle('tidings:getNoteArticle', async (_event, id) => {
        await new Promise((resolve) => setTimeout(resolve, id === sources[0].noteId ? 250 : 10));
        return { ok: true, data: { article: sources.find((source) => source.noteId === id)?.article || null, saved: true, key: String(id) } };
      });
    }, payload);
    await page.locator('[data-feed-action="notes"]').click();
    await expect(page.locator('.note-row')).toHaveCount(3);
    await page.evaluate(([first, last]) => {
      document.querySelector(`[data-note-id="${first}"] [data-note-open]`).click();
      document.querySelector(`[data-note-id="${last}"] [data-note-open]`).click();
    }, [notes[0].id, notes[1].id]);
    await expect(page.locator('#contentBody')).toContainText('Passage 1');
    await page.waitForTimeout(350);
    await expect(page.locator('#contentBody')).toContainText('Passage 1');
    await expect(page.locator('.note-row.active')).toHaveAttribute('data-note-id', String(notes[1].id));
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('tidings:getNoteArticle');
      ipcMain.handle('tidings:getNoteArticle', () => ({ ok: true, data: { article: null, saved: false } }));
    });
    await page.locator(`[data-note-id="${notes[0].id}"] [data-note-open]`).click();
    await expect(page.locator('.note-unavailable')).toContainText('The original article was removed');
    await expect(page.locator('.note-unavailable')).toContainText('Passage 0');
    await expect(page.locator('.note-unavailable')).toContainText('Thought 0');
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('notes combine title, quote, thought and color filters and recover the previous page after deletion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-search-'));
  seed(dir);
  const app = await launch(dir);
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentTitle')).toContainText('A little room');
    await page.evaluate(async (exact) => {
      for (let i = 0; i < 12; i += 1) {
        await window.tidings.saveNote({
          entryId: 'note-article', color: i === 11 ? 'green' : 'yellow',
          thought: i === 11 ? '笔记 %_' : 'Topic ' + i,
          anchor: { exact, start: 0, prefix: '', suffix: '' }
        });
      }
    }, sentence);
    await page.locator('[data-feed-action="notes"]').click();
    await expect.poll(() => page.evaluate(() => CSS.highlights.get('note-yellow')?.size)).toBe(1);
    const input = page.locator('#noteSearch');
    const rows = page.locator('.note-row');
    await expect(rows).toHaveCount(10);
    await input.fill('笔记 %_');
    await expect(rows).toHaveCount(1);
    await expect(input).toBeFocused();
    await page.locator('#noteColorFilter').selectOption('yellow');
    await expect(page.locator('.notes-empty')).toContainText('No matching notes');
    await input.fill('ＷＯＲＴＨ');
    await expect(rows).toHaveCount(10);
    await input.fill('LITTLE ROOM');
    await input.press('Enter');
    await expect(page.locator('[data-note-next]')).toBeEnabled();
    await page.locator('[data-note-next]').click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Topic 0');
    await rows.first().locator('[data-note-delete]').click();
    await rows.first().locator('[data-note-delete]').click();
    await expect(rows).toHaveCount(10);
    await expect(page.locator('[data-note-next]')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => CSS.highlights.get('note-yellow')?.size)).toBe(1);
    await input.press('Escape');
    await expect(input).toHaveValue('');
    await page.locator('#noteColorFilter').selectOption('green');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('笔记 %_');
    await expect(page.locator('#contentBody')).toContainText(sentence);

    await rows.first().locator('[data-note-edit]').click();
    const draft = page.locator('#notePopover textarea');
    await draft.fill('保持筛选时的草稿');
    await input.fill('no matching passage');
    await expect(page.locator('.notes-empty')).toBeVisible();
    await expect(draft).toHaveValue('保持筛选时的草稿');
    await page.locator('[data-note-cancel]').click();
    await expect(page.locator('#contentBody')).not.toContainText(sentence);
    await input.fill('');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('笔记 %_');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a pending save keeps the next note editor, its draft and IME focus intact', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-save-race-'));
  seed(dir);
  const app = await launch(dir);
  try {
    const page = await app.firstWindow();
    await page.locator('#listBody .art-item').first().click();
    await expect.poll(() => page.evaluate(() => noteUi.loaded)).toBe(true);
    const saved = await page.evaluate(async () => {
      const first = { entryId: state.activeArticle, color: 'yellow', thought: 'First saved note',
        anchor: { exact: 'thoughtful reader', start: 2, prefix: '', suffix: '' } };
      editNote(first);
      // Both actions start in the same turn so the original IPC cannot finish
      // before the second editor opens.
      const pending = saveArticleNote(first, document.querySelector('#notePopover'));
      editNote({ ...first, color: 'green', thought: '', anchor: { exact: 'passage', start: 28, prefix: '', suffix: '' } });
      const input = document.querySelector('#notePopover textarea');
      input.value = '第二条的草稿';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
      await pending;
      return (await tidings.listNotes({ entryId: first.entryId })).items.map((note) => note.thought);
    });
    expect(saved).toEqual(['First saved note']);
    const draft = page.locator('#notePopover textarea');
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue('第二条的草稿');
    await page.keyboard.press('Escape');
    await expect(draft).toHaveCount(0);
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('typing during the first save keeps the draft and updates the inserted note only once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-notes-edit-race-'));
  seed(dir);
  const app = await launch(dir);
  try {
    const page = await app.firstWindow();
    await page.locator('#listBody .art-item').first().click();
    await expect.poll(() => page.evaluate(() => noteUi.loaded)).toBe(true);
    const first = await page.evaluate(async () => {
      const note = {
        entryId: state.activeArticle, color: 'green', thought: 'Initial thought',
        anchor: { exact: 'thoughtful reader', start: 2, prefix: '', suffix: '' }
      };
      editNote(note);
      const popover = document.querySelector('#notePopover');
      const input = popover.querySelector('textarea');
      const pending = saveArticleNote(note, popover);
      input.value = '保存期间新增的文字 <em>仍为纯文本</em>';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await pending;
      return (await tidings.listNotes({ entryId: note.entryId })).items;
    });
    expect(first).toHaveLength(1);
    expect(first[0].thought).toBe('Initial thought');
    const editor = page.locator('#notePopover');
    await expect(editor.locator('textarea')).toHaveValue('保存期间新增的文字 <em>仍为纯文本</em>');
    await expect(editor.locator('textarea')).toBeFocused();
    await editor.locator('[data-note-color="blue"]').click();
    await editor.locator('[data-note-save]').click();
    await expect(editor).toHaveCount(0);
    const saved = await page.evaluate(async () => (await tidings.listNotes({ entryId: state.activeArticle })).items);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      id: first[0].id, color: 'blue', thought: '保存期间新增的文字 <em>仍为纯文本</em>'
    });
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
