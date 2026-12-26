// The same Add dialog owns the destination, progress and submission for both modes.
window.createChinaDirectory = function createChinaDirectory({ $, t, esc, locale, subscribedFeeds }) {
  const catalog = window.TIDINGS_CHINA_FEEDS;
  const form = $('#addModal');
  const submit = $('#addSearch');
  const filter = $('#chinaFilter');
  const list = $('#chinaFeeds');
  const groups = $('#chinaGroups');
  const selected = new Set();
  let visible = [];
  let existing = new Set();
  let active = false;
  let busy = false;
  let group = '';
  let scope = '';

  function updateControls() {
    if (!active) {
      submit.disabled = busy;
      submit.textContent = t(busy ? 'add.submitting' : 'add.submit');
      return;
    }
    $('#chinaCount').textContent = t('china.count', { count: visible.length, selected: selected.size });
    $('#chinaSelect').disabled = busy || !visible.some((item) => !selected.has(item.url) && !existing.has(item.url));
    $('#chinaClear').disabled = busy || !selected.size;
    submit.disabled = busy || !selected.size;
    submit.textContent = busy ? t('add.submitting') : t('china.add', { count: selected.size });
  }

  function renderList({ resetScroll = true } = {}) {
    const query = filter.value.trim().normalize('NFKC').toLowerCase();
    visible = catalog.feeds.filter((feed) => (!group || group === feed.group)
      && (!query || [feed.title, feed.url, feed.description, feed.aliases, catalog.groupName(feed.group, locale())]
        .some((field) => field.toLowerCase().includes(query))));
    list.innerHTML = visible.map(({ url, title, description, group: category }) => {
      const saved = existing.has(url);
      const meta = locale() === 'zh-CN' ? description : catalog.groupName(category, locale());
      return `<label class="china-source${saved ? ' saved' : ''}" title="${esc(url)}">
        <input type="checkbox" value="${esc(url)}" ${busy || saved ? 'disabled' : ''} ${saved || selected.has(url) ? 'checked' : ''}>
        <span><strong>${esc(title)}</strong><small>${esc(saved ? t('china.saved') : meta)}</small>
        <small>${esc(new URL(url).hostname.replace(/^www\./, ''))}</small></span>
      </label>`;
    }).join('') || `<p>${esc(t('china.empty'))}</p>`;
    if (resetScroll) list.scrollTop = 0;
    updateControls();
  }

  function sync(accountId = '') {
    if (!active) return;
    if (scope !== accountId) selected.clear();
    scope = accountId;
    const feeds = subscribedFeeds().filter((feed) => (feed.accountId || '') === accountId);
    const identities = new Set(feeds.map((feed) => catalog.identity(feed.xmlUrl)));
    existing = new Set(catalog.feeds.filter(({ url }) => identities.has(catalog.identity(url))).map((item) => item.url));
    for (const url of existing) selected.delete(url);
    filter.placeholder = t('china.search');
    filter.setAttribute('aria-label', t('china.search'));
    $('#addModalDescription').textContent = t('china.description', { count: catalog.feeds.length });
    groups.innerHTML = ['', ...catalog.groups].map((key) =>
      `<button type="button" data-group="${key}" aria-pressed="${group === key}">${esc(key ? catalog.groupName(key, locale()) : t('china.all'))}</button>`
    ).join('');
    renderList({ resetScroll: false });
  }

  function show(value, accountId, { reset = false } = {}) {
    active = value;
    if (reset) {
      selected.clear();
      filter.value = '';
      group = '';
      list.scrollTop = 0;
    }
    $('#addAddressPanel').hidden = active;
    $('#chinaCatalog').hidden = !active;
    $('#addByAddress').setAttribute('aria-pressed', String(!active));
    $('#addByCatalog').setAttribute('aria-pressed', String(active));
    form.classList.toggle('choosing-feeds', active);
    if (active) sync(accountId);
    else $('#addModalDescription').textContent = t('add.subtitle');
    updateControls();
    return active ? filter : $('#addInput');
  }

  function setBusy(value) {
    busy = value;
    $('#addByAddress').disabled = busy;
    $('#addByCatalog').disabled = busy;
    $('#addInput').disabled = busy;
    if (active) renderList({ resetScroll: false });
    else updateControls();
  }

  filter.addEventListener('input', () => renderList());
  groups.addEventListener('click', (event) => {
    const button = event.target.closest('[data-group]');
    if (!button) return;
    group = button.dataset.group;
    for (const node of groups.children) node.setAttribute('aria-pressed', String(node === button));
    renderList();
  });
  list.addEventListener('change', (event) => {
    const control = event.target;
    if (!control.matches('input[type="checkbox"]') || busy) return;
    if (control.checked) selected.add(control.value);
    else selected.delete(control.value);
    updateControls();
  });
  $('#chinaSelect').addEventListener('click', () => {
    for (const { url } of visible) if (!existing.has(url)) selected.add(url);
    renderList({ resetScroll: false });
  });
  $('#chinaClear').addEventListener('click', () => {
    selected.clear();
    renderList({ resetScroll: false });
  });
  return { show, sync, setBusy, get active() { return active; }, get busy() { return busy; }, urls: () => [...selected] };
};
