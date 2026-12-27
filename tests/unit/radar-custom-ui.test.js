const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { buildDailyBriefInput } = require('../../src/main/brief-service');

const source = fs.readFileSync(path.join(__dirname, '../../renderer/app.js'), 'utf8');
const uiSource = source.slice(source.indexOf('function briefListInput('), source.indexOf('function renderAiFeatureSettings('));

function harness(locale = 'zh-CN') {
  const dom = new JSDOM('<button id="editRadarCustomPrompt">Edit</button>', { runScripts: 'outside-only' });
  dom.window.eval(fs.readFileSync(path.join(__dirname, '../../renderer/i18n.js'), 'utf8'));
  dom.window.eval(fs.readFileSync(path.join(__dirname, '../../renderer/ui-icons.js'), 'utf8'));
  const brief = { style: 'editorial', customPrompt: 'Original instructions' };
  const saves = [];
  const errors = [];
  let dialogClose;
  let failSave = false;
  const context = vm.createContext({
    document: dom.window.document,
    uiIcon: dom.window.tidingsIcon,
    requestAnimationFrame: (fn) => fn(),
    $: (selector) => dom.window.document.querySelector(selector),
    t: (key) => dom.window.TIDINGS_I18N.t(locale, key),
    esc: (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    briefSettings: () => brief,
    listSettingText: (value) => (value || []).join(', '),
    disabledAttr: () => '', switchHtml: () => '', selectHtml: () => '', numberInputHtml: () => '', inputHtml: () => '',
    activateDialog: (_mask, close, input) => { dialogClose = close; input.focus(); return { deactivate() {} }; },
    saveSettings: async (patch) => {
      if (failSave) throw new Error('Save failed');
      saves.push(patch);
      Object.assign(brief, patch.brief);
    },
    errorText: (error) => error.message,
    toast: (error) => errors.push(error)
  });
  vm.runInContext(uiSource, context);
  return { dom, brief, saves, errors, context, close: () => dialogClose(), fail: () => { failSave = true; } };
}

for (const locale of ['zh-CN', 'en-US']) {
  test(`custom radar editor shows only in custom mode and saves full text (${locale})`, async () => {
    const h = harness(locale);
    try {
      assert.doesNotMatch(h.context.renderBriefPreferenceSettings(), /brief-custom-config/);
      h.brief.style = 'custom';
      assert.match(h.context.renderBriefPreferenceSettings(), /Original instructions/);
      const opener = h.dom.window.document.querySelector('button');
      h.context.openRadarCustomPromptDialog(opener);
      const document = h.dom.window.document;
      const input = document.querySelector('textarea');
      assert.equal(input.value, 'Original instructions');
      assert.equal(input.maxLength, 4000);
      assert.match(input.placeholder, locale === 'zh-CN' ? /3 句话/ : /3 sentences/);
      assert.equal(document.querySelector('[role="dialog"]').getAttribute('aria-modal'), 'true');
      input.value = '完整内容\n'.repeat(300);
      input.dispatchEvent(new h.dom.window.Event('input'));
      assert.equal(document.querySelector('[data-custom-count]').textContent, `${input.value.length} / 4,000`);
      assert.equal(h.saves.length, 0, 'editing is a draft until Save');
      document.querySelector('[data-custom-save]').click();
      await new Promise(setImmediate);
      assert.equal(h.saves[0].brief.customPrompt, input.value);
      assert.equal(document.querySelector('[role="dialog"]'), null);
      assert.equal(document.activeElement, opener);
    } finally { h.dom.window.close(); }
  });
}

test('custom editor supports sample, cancellation, Escape and retryable save failure without losing drafts', async () => {
  const h = harness();
  try {
    const document = h.dom.window.document;
    h.context.openRadarCustomPromptDialog(document.querySelector('button'));
    document.querySelector('[data-custom-example]').click();
    assert.match(document.querySelector('textarea').value, /每段末尾保留/);
    document.querySelector('[data-confirm-cancel]').click();
    assert.equal(h.saves.length, 0);
    assert.equal(h.brief.customPrompt, 'Original instructions');
    h.context.openRadarCustomPromptDialog(document.querySelector('button'));
    h.close(); // The shared dialog session routes Escape to this callback.
    assert.equal(document.querySelector('[role="dialog"]'), null);
    h.context.openRadarCustomPromptDialog(document.querySelector('button'));
    h.fail();
    document.querySelector('textarea').value = 'Unsaved full draft';
    document.querySelector('[data-custom-save]').click();
    await new Promise(setImmediate);
    assert.equal(document.querySelector('textarea').value, 'Unsaved full draft');
    assert.equal(document.querySelector('[data-custom-save]').disabled, false);
    assert.equal(h.errors[0], 'Save failed');
  } finally { h.dom.window.close(); }
});

test('inactive custom drafts never enter radar model instructions', () => {
  for (const style of ['editorial', 'minimal', 'deep', 'custom']) {
    const input = buildDailyBriefInput({ settings: { brief: { style, customPrompt: 'My private draft' } } });
    assert.equal(input.settings.customPrompt, 'My private draft');
    assert.equal(input.preferencesSnapshot.customPrompt, style === 'custom' ? 'My private draft' : '');
    assert.equal(input.modelInput.preferencesSnapshot.customPrompt, style === 'custom' ? 'My private draft' : '');
  }
});
