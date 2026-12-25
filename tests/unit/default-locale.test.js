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
  assert.equal(first.load().settings.general.language, 'fr-FR');
  first.updateSettings({ general: { language: 'ko-KR' } });

  const reopened = new JsonStore(dataDir, { initialLocale: 'en-US' });
  assert.equal(reopened.load().settings.general.language, 'ko-KR');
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
