const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createDefaultSettings, normalizeUiLocale } = require('../../src/main/defaults');
const { JsonStore } = require('../../src/main/store');

test('normalizes supported host locales and falls back to English', () => {
  assert.equal(normalizeUiLocale('zh-CN'), 'zh-CN');
  assert.equal(normalizeUiLocale('zh_Hans_CN'), 'zh-CN');
  assert.equal(normalizeUiLocale('zh-TW'), 'en-US');
  assert.equal(normalizeUiLocale('zh-Hant-HK'), 'en-US');
  assert.equal(normalizeUiLocale('en-GB'), 'en-US');
  assert.equal(normalizeUiLocale('ja'), 'ja-JP');
  assert.equal(normalizeUiLocale('ko_KR'), 'ko-KR');
  assert.equal(normalizeUiLocale('fr-CA'), 'fr-FR');
  assert.equal(normalizeUiLocale('de-DE'), 'de-DE');
  assert.equal(normalizeUiLocale('es-MX'), 'es-ES');
  assert.equal(normalizeUiLocale('pt-PT'), 'pt-BR');
  assert.equal(normalizeUiLocale('ar-SA'), 'en-US');
  assert.equal(normalizeUiLocale(''), 'en-US');
});

test('builds fresh-install UI and AI defaults from the host locale', () => {
  assert.equal(createDefaultSettings('en-GB').general.language, 'en-US');
  assert.equal(createDefaultSettings('en-GB').ai.outputLanguage, 'English');
  assert.equal(createDefaultSettings('ja-JP').general.language, 'ja-JP');
  assert.equal(createDefaultSettings('ja-JP').ai.outputLanguage, '日本語');
  assert.equal(createDefaultSettings('ar-SA').general.language, 'en-US');
});

test('uses the host locale only for a fresh store and preserves an existing choice', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-default-locale-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const first = new JsonStore(dataDir, { initialLocale: 'fr-CA' });
  try {
    assert.equal(first.load().settings.general.language, 'fr-FR');
    first.updateSettings({ general: { language: 'ko-KR' } });
  } finally {
    first.entryStateDb?.close();
  }

  const reopened = new JsonStore(dataDir, { initialLocale: 'en-US' });
  try {
    assert.equal(reopened.load().settings.general.language, 'ko-KR');
  } finally {
    reopened.entryStateDb?.close();
  }
});

test('Chinese navigation and preferences have complete labels with only product and technical names in Latin script', () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../renderer/i18n.js'), 'utf8'), context);
  const { catalogs, LOCALES } = context.window.TIDINGS_I18N;
  const zh = catalogs['zh-CN'];
  const terms = new Set(['AI', 'API', 'CPU', 'Dock', 'Esc', 'Finder', 'ID', 'JSON', 'Markdown', 'OPML',
    'Obsidian', 'PDF', 'RSS', 'Tidings', 'macOS', 'HTTP', 'OpenAI', 'DeepSeek']);
  for (const key of Object.keys(catalogs['en-US'])) {
    assert.ok(zh[key], `Missing Chinese translation for ${key}`);
    if (!/^(nav|view|settings|actions|reading|reader|assistant|data|ai\.(provider|usage|outputLanguage|scene))\./.test(key)) continue;
    if (key === 'ai.provider.customParamsPlaceholder') continue; // JSON example
    const words = zh[key].replace(/\{\w+\}/g, '').match(/[a-zA-Z]+/g) || [];
    assert.deepEqual(words.filter(word => !terms.has(word)), [], key);
  }
  for (const language of LOCALES) assert.match(language.zhLabel, /^\p{Script=Han}/u);
});

test('migration commit errors have localized copy and English fallback', () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../renderer/i18n.js'), 'utf8'), context);
  const t = context.window.TIDINGS_I18N.t;
  assert.match(t('zh-CN', 'error.entryMigrationBusy'), /订阅正在迁移/);
  assert.match(t('en-US', 'error.entryMigrationBusy'), /feed is being migrated/i);
  assert.equal(t('ja-JP', 'error.entryMigrationBusy'), t('en-US', 'error.entryMigrationBusy'));
  assert.match(fs.readFileSync(path.join(__dirname, '../../renderer/app.js'), 'utf8'),
    /ENTRY_MIGRATION_BUSY: 'error\.entryMigrationBusy'/);
});

test('paged article, reader, video and search dates agree with the full snapshot in each supported locale', (t) => {
  const { TidingsService } = require('../../src/main/app-service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-dates-'));
  const service = new TidingsService(dir);
  service.init();
  t.after(() => {
    clearTimeout(service.store.cacheEnforcementTimer);
    service.store.entryStateDb?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const feed = service.addFeed({ title: 'Dates', xmlUrl: 'https://example.org/news' });
  const entry = {
    id: 'date-sample', feedId: feed.id, title: 'Calendar', type: 'articles', link: 'https://example.org/date',
    publishedAt: '2026-04-22T12:30:00.000Z', body: [{ t: 'p', zh: 'Sample' }]
  };
  service.store.upsertEntries(feed.id, [entry]);
  for (const language of ['en-US', 'zh-CN', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'pt-BR', 'invalid_locale']) {
    service.data.settings.general.language = language;
    const expected = new Intl.DateTimeFormat(normalizeUiLocale(language), {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
    }).format(new Date(entry.publishedAt));
    assert.equal(service.buildSnapshot().articles.articles.items[0].date, expected);
    assert.equal(service.toArticleItem(entry).date, expected);
    assert.equal(service.getEntryDetail(entry.id).date, expected);
    assert.equal(service.toVideo(entry).time, expected);
    assert.equal(service.searchLibrary({ type: 'articles', query: 'calendar' }).items[0].date, expected);
  }
});
