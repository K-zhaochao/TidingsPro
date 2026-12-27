// The drawer shares the reader's measured headings and the current feed/filter.
// Switching layouts never remounts the article (selection, media and notes survive).
window.createReaderPanel = function ({
  $, t, esc, state, navigation, switchLayout, jump, items, loadMore, openArticle, onError
}) {
  const panel = $('#readerPanel');
  const body = $('#contentBody');
  const outline = $('#readerOutline');
  const articles = $('#readerArticles');
  const progress = $('#readerProgress');
  const pageSize = 40;
  let activeRow;
  let showingArticles = false;
  let startId;
  let page = 0;
  $('#closeDirectory').innerHTML = window.tidingsIcon('close', 16);

  // Electron keeps this origin's storage in the current library's sessionData.
  // Keep the in-memory preference usable even if local storage is unavailable.
  const layoutKey = 'tidings.readerLayout';
  let layout = 'expanded';
  try {
    const saved = window.localStorage.getItem(layoutKey);
    if (saved === 'wide' || saved === 'directory') layout = saved;
  } catch { /* Use the default three columns. */ }

  function rememberLayout() {
    layout = !state.reading ? 'expanded' : panel.hidden ? 'wide' : 'directory';
    try {
      window.localStorage.setItem(layoutKey, layout);
    } catch { /* Keep the choice for this session. */ }
  }

  // Keep the same line in view across reflow, including inside a long paragraph.
  function rememberPosition() {
    const top = body.scrollTop;
    const max = body.scrollHeight - body.clientHeight;
    if (top <= 1) return () => { body.scrollTop = 0; };
    const wrap = body.querySelector('.cb-wrap');
    const x = (wrap || body).getBoundingClientRect().left + 20;
    const y = body.getBoundingClientRect().top + 54;
    const caret = document.caretPositionFromPoint?.(x, y);
    const anchor = caret && body.contains(caret.offsetNode) && caret.offsetNode.nodeType === Node.TEXT_NODE
      ? caret : null;
    const oldY = anchor?.getClientRect()?.top;
    return () => {
      const newMax = body.scrollHeight - body.clientHeight;
      const newY = anchor?.getClientRect()?.top;
      if (max - top <= 1) body.scrollTop = newMax;
      else if (oldY != null && newY != null) body.scrollTop += newY - oldY;
      else body.scrollTop = newMax * top / Math.max(1, max);
    };
  }

  function syncToolbar() {
    const sidebar = $('#btnSidebar');
    const directory = $('#btnDirectory');
    if (!sidebar || !directory) return;
    const setButton = (button, icon, label, expanded) => {
      if (button.getAttribute('aria-label') !== label) {
        button.innerHTML = window.tidingsIcon(icon, 17) + `<span>${esc(label)}</span>`;
        button.setAttribute('aria-label', label);
        button.dataset.tooltip = label;
      }
      button.setAttribute('aria-expanded', String(expanded));
    };
    sidebar.hidden = !state.activeArticle && !state.reading;
    directory.hidden = !state.reading;
    setButton(sidebar, 'sidebar', t(state.reading ? 'reader.expand' : 'reader.collapse'), !state.reading);
    setButton(directory, 'list', t('reader.directory'), !panel.hidden);
    directory.dataset.tooltip = t(panel.hidden ? 'reader.directory' : 'reader.close');
    panel.setAttribute('aria-label', t('reader.directory'));
  }

  function highlight(index) {
    if (panel.hidden || showingArticles) return;
    const row = outline.children[index + 1];
    if (activeRow === row) return;
    activeRow?.removeAttribute('aria-current');
    activeRow = row;
    row?.setAttribute('aria-current', 'location');
    if (row && !outline.matches(':hover, :focus-within')) row.scrollIntoView({ block: 'nearest', container: 'nearest' });
  }

  function setProgress(percent) {
    if (panel.hidden || showingArticles) return;
    progress.hidden = percent < 0;
    if (progress.hidden) return;
    progress.querySelector('progress').value = percent;
    progress.querySelector('span').textContent = `${percent}%`;
  }

  function renderOutline() {
    const { headings, activeIndex, percent } = navigation;
    const level = headings.reduce((low, item) => Math.min(low, item.level), 6);
    outline.innerHTML = `<button type="button" data-section="-1">${esc(t('reader.start'))}</button>`
      + (headings.length ? headings.map((h, i) => `
        <button type="button" data-section="${i}" style="--depth:${h.level - level}">
          <span>${String(i + 1).padStart(2, '0')}</span>${esc(h.title)}
        </button>`).join('') : `<p>${esc(t('article.sectionsEmpty'))}</p>`);
    progress.querySelector('progress').setAttribute('aria-label', t('settings.appearance.readerProgress.title'));
    setProgress(percent);
    highlight(activeIndex);
  }

  function renderArticles(requestedPage) {
    const retainFocus = articles.contains(document.activeElement);
    const entries = items();
    const current = entries.findIndex(item => item.id === state.activeArticle);
    const last = Math.max(0, Math.ceil(entries.length / pageSize) - 1);
    page = Math.max(0, Math.min(last, requestedPage ?? Math.floor(current / pageSize)));
    const more = !state.showRadar && state.articleListPage.nextCursor != null;
    const slice = entries.slice(page * pageSize, (page + 1) * pageSize);
    articles.innerHTML = (slice.map(item => `
      <button type="button" data-entry="${esc(item.id)}" ${item.id === state.activeArticle ? 'aria-current="page"' : ''}>
        ${esc(item.title)}
      </button>`).join('') || `<p>${esc(t('list.emptyArticles'))}</p>`)
      + `<div class="directory-pages">
          ${page ? `<button type="button" data-page="-1">${esc(t('notes.previous'))}</button>` : ''}
          ${page < last || more ? `<button type="button" data-page="1">${esc(t(page < last ? 'notes.next' : 'reader.more'))}</button>` : ''}
        </div>`;
    articles.scrollTop = 0;
    const selected = articles.querySelector('[aria-current]');
    selected?.scrollIntoView({ block: 'nearest', container: 'nearest' });
    if (retainFocus) (selected || articles).focus({ preventScroll: true });
  }

  function refresh() {
    if (panel.hidden) return;
    if (state.showNotes) showingArticles = false;
    $('#showArticles').hidden = state.showNotes;
    $('#showArticles').setAttribute('aria-pressed', String(showingArticles));
    $('#showOutline').setAttribute('aria-pressed', String(!showingArticles));
    articles.hidden = !showingArticles;
    outline.hidden = showingArticles;
    progress.hidden = showingArticles;
    if (showingArticles) renderArticles();
    else renderOutline();
  }

  function setVisible(visible) {
    if (visible === !panel.hidden) return;
    const restoreFocus = panel.contains(document.activeElement);
    panel.hidden = !visible;
    $('#app').classList.toggle('directory-open', visible);
    if (visible) refresh();
    else {
      activeRow = null;
      outline.replaceChildren();
      articles.replaceChildren();
    }
    syncToolbar();
    if (restoreFocus) $(state.reading ? '#btnDirectory' : '#btnSidebar')?.focus({ preventScroll: true });
  }

  function toggleDirectory() {
    const restore = rememberPosition();
    setVisible(panel.hidden);
    rememberLayout();
    switchLayout();
    restore();
  }

  function setReading(reading, withDirectory) {
    if (reading) {
      startId = state.activeArticle;
      showingArticles = false;
    }
    state.reading = reading;
    $('#app').classList.toggle('reading', reading);
    setVisible(reading && withDirectory);
    syncToolbar();
  }

  // Media and empty views need navigation. Never save a temporary expansion
  // as a user choice. Apply this before the new article measures its outline.
  function restoreLayout(hasArticle) {
    const reading = hasArticle && layout !== 'expanded';
    if (reading !== state.reading) setReading(reading, layout === 'directory');
  }

  function toggleReading(withDirectory = false) {
    const restore = rememberPosition();
    setReading(!state.reading, withDirectory);
    rememberLayout();
    switchLayout();
    restore();
    return !state.reading && startId !== state.activeArticle;
  }

  function dismissOverlay() {
    if (!panel.hidden && getComputedStyle(panel).getPropertyValue('--overlay').trim() === '1') toggleDirectory();
  }

  $('#contentHead').addEventListener('click', event => {
    if (!event.target.closest('#btnDirectory')) return;
    toggleDirectory();
    if (!panel.hidden && !event.detail) $(showingArticles ? '#showArticles' : '#showOutline').focus();
  });
  $('#closeDirectory').addEventListener('click', toggleDirectory);
  body.addEventListener('pointerdown', dismissOverlay, { passive: true });
  panel.addEventListener('keydown', event => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const { key, target } = event;
    if (['ArrowLeft', 'ArrowRight'].includes(key) && target.matches('#showOutline, #showArticles') && !state.showNotes) {
      event.preventDefault();
      const tab = $(showingArticles ? '#showOutline' : '#showArticles');
      tab.click();
      tab.focus();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
    // The reader also binds up/down to switch articles. Inside the drawer,
    // navigation moves focus only, until the reader confirms with Enter.
    event.preventDefault();
    const nav = showingArticles ? articles : outline;
    const rows = Array.from(nav.querySelectorAll('button:enabled'));
    if (!rows.length) return;
    const from = rows.indexOf(target);
    if (key === 'Home') rows[0].focus();
    else if (key === 'End') rows.at(-1).focus();
    else if (from < 0) (nav.querySelector('[aria-current]') || rows[0]).focus();
    else if (key === 'ArrowUp' && from === 0) $(showingArticles ? '#showArticles' : '#showOutline').focus();
    else rows[from + (key === 'ArrowDown' ? 1 : -1)]?.focus();
  });
  $('#showArticles').addEventListener('click', () => { showingArticles = true; refresh(); });
  $('#showOutline').addEventListener('click', () => { showingArticles = false; refresh(); });
  outline.addEventListener('click', event => {
    const button = event.target.closest('[data-section]');
    if (!button) return;
    const index = Number(button.dataset.section);
    if (index < 0) body.scrollTop = 0;
    else jump(index);
    dismissOverlay();
  });
  articles.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    const { entry, page: step } = button.dataset;
    if (entry) {
      if (entry !== state.activeArticle) openArticle(entry);
      dismissOverlay();
      return;
    }
    if (!step) return;
    const next = page + Number(step);
    try {
      if (next * pageSize >= items().length) {
        button.disabled = true;
        await loadMore();
      }
      if (!button.isConnected || panel.hidden || !showingArticles) return;
      renderArticles(next);
      articles.querySelector('button')?.focus({ preventScroll: true });
    } catch (error) {
      button.disabled = false;
      onError(error);
    }
  });

  return { restoreLayout, syncToolbar, refresh, toggleReading, toggleDirectory, highlight, setProgress };
};
