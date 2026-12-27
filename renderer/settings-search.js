// Search localized labels without mounting hidden panes or reading form values.
window.createSettingsSearch = function ({ $, t, esc, settingsNavItems, platformInfo, state, SHORTCUTS }) {
  const input = $('#settingsSearch');
  const list = $('#settingsMatches');
  const pane = $('#settingsPane');
  let results = [];
  let selected = 0;
  const normalize = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const titles = (prefix, names) => names.map(name => [`${prefix}.${name}.title`]);

  function entries() {
    const platform = platformInfo();
    const options = {
      general: [
        ['china.mode'], ['china.hubSettings', '#mainlandBase'], ['search.pinyin'],
        ...titles('settings.general', ['autoLaunch', 'language', 'categoryDisplay', 'refresh',
          'performance', 'initialUnread', 'markRead', 'dimRead'])
      ],
      appearance: [
        ['reading.title', '.reading-type-panel'],
        ...['font', 'size', 'spacing'].map(name => [`reading.${name}`,
          `[data-setting="appearance.reading${name[0].toUpperCase() + name.slice(1)}"]`]),
        ...titles('settings.appearance', [...(platform.dockBadge ? ['dockUnread', 'unreadDisplayMode'] : []),
          'views', 'theme', 'hideEmptyUnreadFeeds', 'readerProgress'])
      ],
      integrations: titles('integrations.obsidian', ['enabled', 'path', 'aiDescription']),
      ai: [
        ...titles('ai.scene', ['summary', 'translate', 'chat', 'brief']),
        ...titles('ai.radarPrefs', ['autoGenerate', 'dailyTime', 'detail', 'custom', 'focus', 'muted',
          'maxUnread', 'maxTopics', 'maxDeepItems', 'comments', 'commentCandidates', 'sameDay']),
        ['ai.outputLanguage.title'], ['ai.usage.title', '.usage-box']
      ],
      aiProviders: [
        ['ai.provider.add', '#btnAiProviderAdd'], ['ai.provider.apiKey', '.ai-key-field'],
        ['ai.provider.model', '[data-ai-provider-field="model"]'],
        ['ai.provider.baseUrl', '[data-ai-provider-field="endpoint"]'],
        ['ai.provider.temperature', '[data-ai-provider-field="temperature"]']
      ],
      data: [
        ['data.config.exportTitle'], ['data.config.importTitle'],
        ...titles('data', ['clearCache', 'cacheLimit', 'radarHistory', 'logs'])
      ],
      shortcut: Object.keys(SHORTCUTS.DEFAULT_SHORTCUTS).map(key => [
        `settings.shortcuts.${key}`, `[data-shortcut-row="${key}"]`
      ]),
      feeds: [['feeds.manager.import', '#settingsImportOpml'], ['feeds.manager.export', '#settingsExportOpml']],
      about: platform.isWindows ? [
        ['updates.title', '.windows-update'], ['updates.mode', '[data-setting="windowsUpdates.mode"]'],
        ['updates.route', '[data-setting="windowsUpdates.route"]']
      ] : []
    };
    return settingsNavItems().flatMap(({ key: tab, label: group }) => [
      { tab, label: group },
      ...(options[tab] || []).map(([key, selector]) => ({ tab, label: t(key), group, selector }))
    ]);
  }

  function reset() {
    input.value = '';
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    list.hidden = true;
    list.replaceChildren();
    results = [];
  }

  function select(index) {
    if (!results.length) return;
    list.children[selected]?.setAttribute('aria-selected', 'false');
    selected = (index + results.length) % results.length;
    const item = list.children[selected];
    item.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', item.id);
    item.scrollIntoView({ block: 'nearest' });
  }

  function search() {
    const term = normalize(input.value);
    if (!term) return reset();
    results = entries().filter(entry => normalize(entry.label).includes(term));
    list.innerHTML = results.map(({ label, group }, index) => `
      <div id="setting-match-${index}" role="option" aria-selected="false" data-match="${index}">
        ${esc(label)}<small>${esc(group || '')}</small>
      </div>`).join('') || `<p role="status">${esc(t('settings.noResults'))}</p>`;
    input.removeAttribute('aria-activedescendant');
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    select(0);
  }

  function jump(index) {
    const result = results[index];
    if (!result) return;
    reset();
    const { tab, selector, label, group } = result;
    if (tab !== state.settingsTab) $(`[data-settings-tab="${CSS.escape(tab)}"]`)?.click();
    const title = selector ? pane.querySelector(selector)
      : [...pane.querySelectorAll('.sr-title')].find(node => node.textContent.trim() === label);
    const target = title?.closest('.set-row, .export-setting-row, .ai-feature-top, .brief-setting-row, label:not(.switch)') ||
      title || (group && tab === 'aiProviders' && $('#btnAiProviderAdd')) || pane.firstElementChild;
    if (!target) return;
    const details = target.closest('details');
    if (details) details.open = true;
    const control = 'input:enabled, button:enabled, select:enabled, textarea:enabled';
    const focus = target.matches(control) ? target : target.querySelector(control) || target;
    if (!focus.matches(control)) focus.tabIndex = -1;
    focus.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'center' });
    target.classList.add('setting-found');
    setTimeout(() => target.classList.remove('setting-found'), 1600);
  }

  function handleKey(event) {
    if (event.isComposing || event.keyCode === 229) return event.key === 'Escape';
    if (SHORTCUTS.matchesSpec(event, 'Mod+F')) {
      input.focus();
      input.select();
    } else if (event.target !== input || list.hidden) return false;
    else if (event.key === 'Escape') reset();
    else if (event.key === 'ArrowDown') select(selected + 1);
    else if (event.key === 'ArrowUp') select(selected - 1);
    else if (event.key === 'Enter') jump(selected);
    else return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }

  input.addEventListener('input', search);
  input.addEventListener('blur', reset);
  list.addEventListener('mousedown', event => event.preventDefault());
  list.addEventListener('click', event => {
    const option = event.target.closest('[data-match]');
    if (option) jump(Number(option.dataset.match));
  });
  return { reset, handleKey };
};
