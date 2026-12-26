/* Article annotations stay outside feed/provider state and use native CSS ranges. */
const NOTE_COLORS = ['yellow', 'green', 'blue', 'purple', 'pink'];
const noteUi = { deferSelection: false, query: '', color: '', pageRequest: 0, searchTimer: 0, generation: 0, index: null, notes: [], page: [], before: null, history: [], next: null, pending: null, selected: null, source: null, openRequest: 0 };
const noteYield = () => window.scheduler?.yield?.() || new Promise((resolve) => setTimeout(resolve, 0));
function noteErrorKey(error) { return /\b(NOTE_INVALID|NOTE_STORAGE_FAILED|NOTE_ENTRY_MISSING)\b/.exec(error?.code || error?.message || '')?.[1] || 'NOTE_STORAGE_FAILED'; }
function noteError(error) { toast(t(`notes.error.${noteErrorKey(error)}`), 'error'); }
function noteColors(color) {
  return NOTE_COLORS.map((value) => `<button type="button" class="media-tip-btn note-color note-${value}${color === value ? ' selected' : ''}" data-note-color="${value}" aria-label="${esc(t(`notes.color.${value}`))}" title="${esc(t(`notes.color.${value}`))}" aria-pressed="${color === value}"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 8 3 3 7-7"/></svg></button>`).join('');
}
function dismissNotePopover() {
  const popup = $('#notePopover');
  if (!popup) return;
  popup.remove();
  if (noteUi.deferSelection) {
    queueMicrotask(() => { if (noteUi.deferSelection) reconcileNoteSelection(); });
  }
}
const noteHighlights = new Map();

function attachNoteHighlight(note) {
  if (note.start < 0) return;
  const key = `${note.color}:${note.start}:${note.anchor.exact.length}`;
  let item = noteHighlights.get(key);
  if (!item) {
    const range = noteRange(noteUi.index, note.start, note.anchor.exact.length);
    if (!range) return;
    item = { range, uses: 0 };
    noteHighlights.set(key, item);
    CSS.highlights.get(`note-${note.color}`)?.add(range);
  }
  item.uses += 1;
}

function detachNoteHighlight(note) {
  if (!note) return;
  const key = `${note.color}:${note.start}:${note.anchor.exact.length}`;
  const item = noteHighlights.get(key);
  if (!item || --item.uses) return;
  CSS.highlights.get(`note-${note.color}`)?.delete(item.range);
  noteHighlights.delete(key);
}

function clearNoteHighlights() {
  noteHighlights.clear();
  for (const color of NOTE_COLORS) window.CSS?.highlights?.delete(`note-${color}`);
  window.CSS?.highlights?.delete('note-focus');
}
function invalidateArticleNotes() {
  noteUi.generation += 1;
  noteUi.loaded = false;
  noteUi.index = null;
  noteUi.notes = [];
  if (!$('#notePopover textarea') || $('#notePopover')?.dataset.entryId !== state.activeArticle) dismissNotePopover();
  clearNoteHighlights();
  if (!state.showNotes || noteUi.selected?.entryId !== state.activeArticle) $('#noteContext')?.remove();
}
async function indexNoteText(root, generation) {
  const nodes = [];
  const parts = [];
  let length = 0;
  let previousBlock = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => node.parentElement?.closest('button, .trans-line, script, style, .code-block-actions')
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
  });
  let node;
  while ((node = walker.nextNode())) {
    const block = node.parentElement?.closest('p, li, blockquote, h1, h2, h3, h4, h5, h6, pre, td, th');
    if (previousBlock && block !== previousBlock) { parts.push('\n'); length += 1; }
    previousBlock = block;
    nodes.push({ node, start: length, end: length + node.length });
    parts.push(node.data); length += node.length;
    if (nodes.length % 250 === 0) {
      await noteYield();
      if (generation !== noteUi.generation || !root.isConnected) return null;
    }
  }
  return { root, nodes, text: parts.join('') };
}
function noteRange(index, start, length) {
  // Ranges are in document order. Find both ends without scanning the
  // full article twice for every highlight.
  function nodeAt(offset) {
    let low = 0;
    let high = index.nodes.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (index.nodes[middle].end > offset) high = middle;
      else low = middle + 1;
    }
    return index.nodes[low];
  }
  const first = nodeAt(start);
  const last = nodeAt(start + length - 1);
  if (!length || !first || !last || first.start > start || last.start >= start + length) return null;
  const range = document.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, start + length - last.start);
  return range;
}
async function refreshArticleNotes() {
  const root = $('#contentBody [data-article-body]');
  if (!root || state.originalView) return;
  const entryId = state.activeArticle;
  const generation = ++noteUi.generation;
  try {
    const index = await indexNoteText(root, generation);
    if (!index || generation !== noteUi.generation) return;
    noteUi.index = index;
    noteUi.loaded = false;
    noteUi.notes = [];
    clearNoteHighlights();
    const highlights = Object.fromEntries(NOTE_COLORS.map((color) => [color, new Highlight()]));
    for (const color of NOTE_COLORS) CSS.highlights.set(`note-${color}`, highlights[color]);
    let before = null;
    let deadline = performance.now() + 5;
    do {
      const page = await api.listNotes({ entryId, before, limit: 50 });
      if (generation !== noteUi.generation || state.activeArticle !== entryId) return;
      for (let i = 0; i < page.items.length; i += 1) {
        const note = page.items[i];
        const at = NoteAnchor.locate(index.text, note.anchor);
        note.start = at;
        attachNoteHighlight(note);
        noteUi.notes.push(note);
        if (performance.now() >= deadline) {
          await noteYield();
          deadline = performance.now() + 5;
          if (generation !== noteUi.generation) return;
        }
      }
      before = page.next;
    } while (before);
    noteUi.loaded = true;
    if (state.showNotes && noteUi.selected?.entryId === entryId) {
      focusArticleNote(noteUi.selected, { scroll: !!noteUi.pending });
      noteUi.pending = null;
    }
  } catch (error) { if (generation === noteUi.generation) noteError(error); }
}
function selectedNoteAnchor() {
  const selection = window.getSelection();
  const index = noteUi.index;
  if (!index || !index.root.isConnected || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!index.root.contains(range.startContainer) || !index.root.contains(range.endContainer)) return null;
  const first = index.nodes.find((item) => item.node === range.startContainer);
  const last = index.nodes.find((item) => item.node === range.endContainer);
  if (!first || !last) return null;
  const start = first.start + range.startOffset;
  const end = last.start + range.endOffset;
  const exact = index.text.slice(start, end);
  if (!exact.trim()) return null;
  if (exact.length > 20000) { toast(t('notes.selectionTooLong'), 'info'); return null; }
  const rect = range.getBoundingClientRect();
  return { anchor: { exact, start, prefix: index.text.slice(Math.max(0, start - 64), start), suffix: index.text.slice(end, end + 64) }, rect };
}
function notePopover(rect, { deferMount = false } = {}) {
  dismissNotePopover();
  const element = document.createElement('section');
  element.id = 'notePopover';
  element.className = 'note-popover';
  element.setAttribute('aria-label', t('notes.selectionActions'));
  element.style.left = `${Math.max(12, rect?.left || $('#contentBody').getBoundingClientRect().left + 24)}px`;
  element.style.top = `${Math.max(12, (rect?.bottom || 130) + 8)}px`;
  if (!deferMount) document.body.append(element);
  requestAnimationFrame(() => {
    if (!element.isConnected) return;
    const bounds = element.getBoundingClientRect();
    if (bounds.right > innerWidth - 12) element.style.left = `${Math.max(12, innerWidth - bounds.width - 12)}px`;
    if (bounds.bottom > innerHeight - 12) element.style.top = `${Math.max(12, innerHeight - bounds.height - 12)}px`;
  });
  element.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) { event.stopPropagation(); dismissNotePopover(); $('#contentBody')?.focus(); }
  });
  return element;
}
async function showNoteSelection() {
  if ($('#notePopover textarea')) return;
  if (!noteUi.index) {
    const root = $('#contentBody [data-article-body]');
    if (!root || state.originalView) return;
    const generation = noteUi.generation;
    const index = await indexNoteText(root, generation);
    if (generation !== noteUi.generation || !index) return;
    noteUi.index = index;
  }
  const selected = selectedNoteAnchor();
  if (!selected) return;
  const entryId = state.activeArticle;
  const element = notePopover(selected.rect);
  element.innerHTML = `<div class="note-actions" role="toolbar" aria-label="${esc(t('notes.selectionActions'))}">
    <button type="button" data-note-thought>✎ ${esc(t('notes.write'))}</button>
    <button type="button" data-note-highlight>▰ ${esc(t('notes.highlight'))}</button>
    <button type="button" data-note-ai>✦ ${esc(t('notes.askAi'))}</button>
      </div>`;
  const existing = noteUi.notes.find((note) => note.start === selected.anchor.start && note.anchor.exact === selected.anchor.exact);
  element.querySelector('[data-note-thought]').onclick = () => {
    editNote(existing || { entryId, anchor: selected.anchor, color: 'yellow', thought: '' }, selected.rect);
  };
  element.querySelector('[data-note-highlight]').onclick = () => {
    element.innerHTML = `<div class="note-actions">${noteColors('')}</div>`;
    element.querySelectorAll('[data-note-color]').forEach((button) => {
      button.onclick = () => saveArticleNote({ ...(existing || { entryId, anchor: selected.anchor, thought: '' }), color: button.dataset.noteColor }, element);
    });
    applyFastTooltips(element);
    element.querySelector('button').focus();
  };
  element.querySelector('[data-note-ai]').onclick = () => {
    if (state.activeArticle !== entryId) return;
    dismissNotePopover();
    state.assistantOpen = true;
    renderAssistant();
    const input = $('#assistantInput');
    input.value = t('notes.aiPrompt', { quote: selected.anchor.exact });
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  };
}
function applySavedArticleNote(saved) {
  if (!noteUi.loaded || !noteUi.index?.root.isConnected) { refreshArticleNotes(); return; }
  const previous = noteUi.notes.find((item) => item.id === saved.id);
  detachNoteHighlight(previous);
  const at = NoteAnchor.locate(noteUi.index.text, saved.anchor);
  const next = { ...saved, start: at };
  attachNoteHighlight(next);
  if (previous) Object.assign(previous, next);
  else noteUi.notes.unshift(next);
}
// The list is a two/three-line preview. Keep the full text on the note for
// search, reading and editing without laying out ten 10,000-character inputs.
function notePreview(value) {
  if (value.length <= 320) return value;
  const end = /[\uD800-\uDBFF]/.test(value[319]) ? 319 : 320;
  return value.slice(0, end).trimEnd() + '…';
}

function patchSavedNoteRow(saved) {
  const note = noteUi.page.find((item) => item.id === saved.id);
  const row = $(`#listBody [data-note-id="${saved.id}"]`);
  if (!note || !row) { renderNotesPage(); return; }
  Object.assign(note, saved);
  if (noteUi.selected?.id === saved.id) noteUi.selected = { ...noteUi.selected, ...saved };
  const quote = row.querySelector('.note-quote');
  if (quote) quote.className = `note-quote note-${saved.color}`;
  const dot = row.querySelector('.note-dot');
  if (dot) dot.className = `note-dot note-${saved.color}`;
  let thought = row.querySelector('.note-thought');
  if (!saved.thought) thought?.remove();
  else {
    if (!thought) {
      thought = document.createElement('button'); thought.type = 'button'; thought.className = 'note-thought';
      thought.dataset.noteRead = '';
      row.insertBefore(thought, row.querySelector('footer'));
      thought.onclick = () => openNote(note, { thought: true });
    }
    thought.textContent = notePreview(saved.thought);
  }
}
async function saveArticleNote(note, element) {
  if (element.getAttribute('aria-busy') === 'true') return;
  const buttons = element.querySelectorAll('button');
  const input = element.querySelector('textarea');
  const submitted = input?.value;
  element.setAttribute('aria-busy', 'true');
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const id = Number(element.dataset.noteId) || note.id;
    const saved = await api.saveNote({ id, entryId: note.entryId, anchor: note.anchor, color: note.color, thought: note.thought });
    // Saving is asynchronous. Later keystrokes belong to the same note, even
    // when the first insert has only just assigned its permanent id.
    const current = element.isConnected && element === $('#notePopover');
    const revised = current && input && (input.value !== submitted || input.dataset.composing === '1');
    if (revised) {
      element.dataset.noteId = saved.id;
    } else {
      if (current) {
        dismissNotePopover();
        window.getSelection()?.removeAllRanges();
      }
      toast(t('notes.saved'), 'success');
    }
    if (state.activeArticle === note.entryId) applySavedArticleNote(saved);
    if (state.showNotes) {
      patchSavedNoteRow(saved);
      if (noteUi.color || noteUi.query) renderNotesPage();
      if (noteUi.selected?.id === saved.id) focusArticleNote(saved, { scroll: false });
    }
  } catch (error) {
    noteError(error);
  } finally {
    if (element.isConnected) {
      element.removeAttribute('aria-busy');
      buttons.forEach((button) => { button.disabled = false; });
    }
  }
}

// Cache only the localized controls. A fresh element and fresh handlers for
// each edit keep user text, selections and pending saves isolated.
let noteEditorTemplate;
function noteEditorFields() {
  const locale = currentLocale();
  if (noteEditorTemplate?.lang === locale) return document.importNode(noteEditorTemplate.content, true);
  const template = document.createElement('template');
  template.lang = locale;
  template.innerHTML = `<strong>${esc(t('notes.write'))}</strong>
    <blockquote></blockquote>
    <textarea maxlength="10000" aria-label="${esc(t('notes.thought'))}" placeholder="${esc(t('notes.placeholder'))}"></textarea>
    <div class="note-actions">${noteColors('')}</div>
    <div class="note-editor-footer"><button type="button" data-note-cancel>${esc(t('common.cancel'))}</button><button type="button" data-note-save>${esc(t('common.save'))}</button></div>`;
  noteEditorTemplate = template;
  return document.importNode(template.content, true);
}

function editNote(note, rect) {
  // Mount the fully populated editor once. Keep focus synchronous so the
  // first keystroke or composition goes directly into this note's textarea.
  const element = notePopover(rect, { deferMount: true });
  element.classList.add('note-editor');
  element.setAttribute('role', 'dialog');
  element.setAttribute('aria-label', t('notes.write'));
  element.dataset.entryId = note.entryId;
  if (note.id) element.dataset.noteId = note.id;
  const fields = noteEditorFields();
  const quote = fields.querySelector('blockquote');
  if (note.anchor.exact) quote.textContent = note.anchor.exact;
  else quote.remove();
  const input = fields.querySelector('textarea');
  input.value = note.thought || '';
  input.addEventListener('compositionstart', () => { input.dataset.composing = '1'; });
  input.addEventListener('compositionend', () => { delete input.dataset.composing; });
  let color = note.color;
  const colors = fields.querySelectorAll('[data-note-color]');
  const selectColor = (value) => {
    color = value;
    for (const button of colors) {
      const selected = button.dataset.noteColor === value;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
  };
  selectColor(color);
  for (const button of colors) button.onclick = () => selectColor(button.dataset.noteColor);
  fields.querySelector('[data-note-cancel]').onclick = dismissNotePopover;
  fields.querySelector('[data-note-save]').onclick = () => saveArticleNote({ ...note, color, thought: input.value }, element);
  applyFastTooltips(fields);
  element.append(fields);
  document.body.append(element);
  input.focus({ preventScroll: true });
}
function restoreNoteSource() {
  const source = noteUi.source;
  if (source && appData.content[source.entryId] === source.article) {
    if (source.previous) appData.content[source.entryId] = source.previous;
    else delete appData.content[source.entryId];
  }
  noteUi.source = null;
}
function syncNotesLayout() {
  $('#app')?.classList.toggle('notes-mode', !!state.showNotes);
  $('#btnRefresh').hidden = !!state.showNotes;
  $('#listBody').setAttribute('role', state.showNotes ? 'list' : 'listbox');
  $('#listBody').setAttribute('aria-label', t(state.showNotes ? 'notes.title' : 'accessibility.articleList'));
  if (!state.showNotes) {
    clearTimeout(noteUi.searchTimer);
    noteUi.deferSelection = false;
    noteUi.pageRequest += 1;
    noteUi.query = '';
    noteUi.color = '';
    $('#notesTools')?.remove(); $('#noteContext')?.remove();
    if (noteUi.source) restoreNoteSource();
    noteUi.openRequest += 1;
    noteUi.pending = null;
    noteUi.selected = null;
    CSS.highlights?.delete('note-focus');
  }
}
function selectNoteRow(note) {
  noteUi.selected = note;
  document.querySelectorAll('#listBody [data-note-id]').forEach((row) => {
    const active = Number(row.dataset.noteId) === note.id;
    if (row.classList.contains('active') === active) return;
    row.classList.toggle('active', active);
    row.querySelector('[data-note-open]')?.setAttribute('aria-current', active ? 'true' : 'false');
  });
}
function renderNoteContext(note, status) {
  let bar = $('#noteContext');
  if (!bar) {
    bar = document.createElement('div'); bar.id = 'noteContext'; bar.className = 'note-context';
    bar.innerHTML = '<span class="note-context-label"><i aria-hidden="true"></i><span></span></span>'
      + '<button type="button" data-note-context-thought></button>';
    $('#contentBody').before(bar);
  }
  const label = bar.querySelector('.note-context-label span');
  const dot = bar.querySelector('i');
  const button = bar.querySelector('button');
  const action = t(note.thought ? 'notes.readThought' : 'notes.write');
  const colorClass = `note-dot note-${note.color}`;
  if (dot.className !== colorClass) dot.className = colorClass;
  if (label.textContent !== t(status)) label.textContent = t(status);
  if (button.textContent !== action) button.textContent = action;
  button.onclick = () => note.thought ? showNoteThought(note) : editNote(note);
}
function rangeForNote(note) {
  const at = NoteAnchor.locate(noteUi.index.text, note.anchor);
  if (at < 0) return null;
  const length = note.anchor.exact.length;
  return noteHighlights.get(`${note.color}:${at}:${length}`)?.range || noteRange(noteUi.index, at, length);
}
function focusArticleNote(note, { scroll = true } = {}) {
  if (state.activeArticle !== note.entryId || !noteUi.index?.root.isConnected) return;
  const range = rangeForNote(note);
  if (!range) CSS.highlights.delete('note-focus');
  else if (!CSS.highlights.get('note-focus')?.has(range)) {
    const highlight = new Highlight(range);
    highlight.priority = 1;
    CSS.highlights.set('note-focus', highlight);
  }
  renderNoteContext(note, range ? 'notes.located' : (note.anchor.exact ? 'notes.anchorMissing' : 'notes.articleThought'));
  if (!scroll) return;
  const body = $('#contentBody');
  const rect = range?.getClientRects()[0];
  body.scrollTo({ top: rect ? Math.max(0, body.scrollTop + rect.top - body.getBoundingClientRect().top - body.clientHeight * .28) : 0, behavior: 'instant' });
}
function showNoteThought(note, rect) {
  if (!rect && noteUi.index?.root.isConnected && state.activeArticle === note.entryId) {
    const passage = rangeForNote(note)?.getClientRects()[0];
    if (passage && passage.bottom > 0 && passage.bottom < innerHeight) rect = { left: $('#contentBody').getBoundingClientRect().left + 24, bottom: passage.bottom };
  }
  const element = notePopover(rect);
  element.classList.add('note-reader');
  element.dataset.noteId = note.id;
  const below = innerHeight - (rect?.bottom || 130) - 20;
  if (below >= 260) element.style.maxHeight = `${below}px`;
  element.dataset.entryId = note.entryId;
  element.setAttribute('role', 'dialog');
  element.setAttribute('aria-label', t('notes.thought'));
  element.innerHTML = `<header><span><i class="note-dot note-${note.color}" aria-hidden="true"></i>${esc(t('notes.thought'))}</span><button type="button" data-note-close aria-label="${esc(t('common.close'))}">×</button></header>
    <div class="note-reader-body" tabindex="0">${note.anchor.exact ? `<blockquote class="note-${note.color}">${esc(note.anchor.exact)}</blockquote>` : ''}
    <div class="note-full-thought">${esc(note.thought || t('notes.noThought'))}</div></div>
    <footer><time>${esc(new Date(note.createdAt).toLocaleDateString(currentLocale()))}</time><button type="button" data-note-edit>${esc(t('notes.edit'))}</button></footer>`;
  element.querySelector('[data-note-close]').onclick = dismissNotePopover;
  element.querySelector('[data-note-edit]').onclick = () => editNote(note, element.getBoundingClientRect());
  element.querySelector('[data-note-close]').focus({ preventScroll: true });
}
async function openNote(note, { thought = false } = {}) {
  noteUi.deferSelection = false;
  const request = ++noteUi.openRequest;
  const selection = ++state.selectionGeneration;
  selectNoteRow(note);
  dismissNotePopover();
  // Reuse only an identical snapshot, or a legacy live article which
  // has not been replaced by a new shell/detail response.
  const sourceKey = note.sourceKey || `live:${note.entryId}`;
  const current = appData.content[note.entryId];
  // Legacy notes have no saved copy of their source. When the live article
  // is already open, reuse its text index and all resolved annotations.
  if (!note.sourceKey && !noteUi.source && current && state.activeArticle === note.entryId
      && !state.originalView && noteUi.index?.root.isConnected && noteUi.loaded
      && noteUi.index.root.closest('.cb-wrap')?.dataset.entryId === note.entryId) {
    noteUi.source = { entryId: note.entryId, key: sourceKey, article: current, previous: current };
  }
  if (noteUi.source?.key === sourceKey && state.activeArticle === note.entryId
      && appData.content[note.entryId] === noteUi.source.article
      && !state.originalView && noteUi.index?.root.isConnected) {
    focusArticleNote(note);
    if (thought) showNoteThought(note);
    return;
  }
  renderNoteContext(note, 'common.loading');
  try {
    const result = await api.getNoteArticle(note.id);
    if (!state.showNotes || request !== noteUi.openRequest || selection !== state.selectionGeneration) return;
    const article = result.article;
    if (!article) {
      restoreNoteSource();
      state.activeArticle = ''; renderContent();
      $('#contentTitle').textContent = note.title || t('notes.article');
      $('#contentBody').innerHTML = `<section class="note-unavailable"><h2>${esc(note.title || t('notes.article'))}</h2><p>${esc(t('notes.entryMissing'))}</p>
        ${note.anchor.exact ? `<blockquote class="note-quote note-${note.color}">${esc(note.anchor.exact)}</blockquote>` : ''}
        <div class="note-full-thought">${esc(note.thought)}</div></section>`;
      if (thought) showNoteThought(note);
      return;
    }
    const sameSource = noteUi.source && noteUi.source.key === result.key && state.activeArticle === note.entryId && !state.originalView;
    if (!sameSource) {
      restoreNoteSource();
      noteUi.source = { entryId: article.id, article, key: result.key, previous: appData.content[article.id] };
      appData.content[article.id] = article;
      noteUi.pending = note;
      openArticle(article.id);
    } else if (noteUi.loaded) focusArticleNote(note);
    else noteUi.pending = note;
    if (thought) showNoteThought(note);
  } catch (error) { if (request === noteUi.openRequest && state.showNotes) { renderNoteContext(note, `notes.error.${noteErrorKey(error)}`); noteError(error); } }
}
async function selectNotesScope() {
  beginScopeChange(false);
  state.showFavorites = false;
  state.showRadar = false;
  state.showNotes = true;
  state.activeAccountId = null;
  state.activeFeedId = '';
  state.activeCategoryId = '';
  noteUi.before = null; noteUi.history = [];
  renderViewMeta();
  updateFeedSelection();
  renderList();
}
function noteRowMarkup(note) {
  const active = noteUi.selected?.id === note.id;
  return `<article class="note-row${active ? ' active' : ''}" data-note-id="${note.id}" role="listitem">
    <button type="button" class="note-open" data-note-open aria-current="${active ? 'true' : 'false'}" aria-label="${esc(t('notes.openContext', { title: note.title || t('notes.article') }))}">
      <span class="note-source">${esc(note.title || t('notes.article'))}</span>
      ${note.anchor.exact ? `<span class="note-quote note-${note.color}">${esc(notePreview(note.anchor.exact))}</span>` : ''}
    </button>
    ${note.thought ? `<button type="button" class="note-thought" data-note-read title="${esc(t('notes.readThought'))}">${esc(notePreview(note.thought))}</button>` : ''}
    <footer><i class="note-dot note-${note.color}" aria-hidden="true"></i><time>${esc(new Date(note.createdAt).toLocaleDateString(currentLocale()))}</time><button type="button" data-note-edit title="${esc(t('notes.edit'))}">${esc(t('notes.edit'))}</button><button type="button" data-note-delete title="${esc(t('common.delete'))}">${esc(t('common.delete'))}</button></footer>
  </article>`;
}
function renderNotesTools(body) {
  let tools = $('#notesTools');
  if (tools?.dataset.locale === currentLocale()) return;
  if (!tools) {
    tools = document.createElement('div');
    tools.id = 'notesTools';
    tools.className = 'notes-tools';
    body.before(tools);
  }
  tools.dataset.locale = currentLocale();
  tools.innerHTML = `<input type="search" id="noteSearch" maxlength="256" autocomplete="off"
      placeholder="${esc(t('notes.search'))}" aria-label="${esc(t('notes.search'))}">
    <select id="noteColorFilter" aria-label="${esc(t('notes.colorFilter'))}">
      <option value="">${esc(t('notes.allColors'))}</option>
      ${NOTE_COLORS.map((color) => `<option value="${color}">${esc(t('notes.color.' + color))}</option>`).join('')}
    </select>
    <button type="button" data-notes-export><svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M10 2v10m-4-4 4 4 4-4M3 13v4h14v-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>${esc(t('notes.export'))}</button>`;
  const input = tools.querySelector('#noteSearch');
  const color = tools.querySelector('#noteColorFilter');
  input.value = noteUi.query;
  color.value = noteUi.color;
  function search(immediate = false) {
    clearTimeout(noteUi.searchTimer);
    noteUi.pageRequest += 1;
    noteUi.openRequest += 1;
    const update = () => {
      if (!state.showNotes || !tools.isConnected) return;
      noteUi.query = input.value.trim();
      noteUi.color = color.value;
      noteUi.before = null;
      noteUi.history = [];
      renderNotesPage();
    };
    if (immediate) update();
    else noteUi.searchTimer = setTimeout(update, 160);
  }
  input.oncompositionstart = () => clearTimeout(noteUi.searchTimer);
  input.oncompositionend = () => search();
  input.oninput = (event) => { if (!event.isComposing) search(!input.value); };
  input.onkeydown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') { event.preventDefault(); search(true); }
    if (event.key === 'Escape' && input.value) {
      event.preventDefault();
      event.stopPropagation();
      input.value = '';
      search(true);
    }
  };
  color.onchange = () => search(true);
  tools.querySelector('button').onclick = async (event) => {
    const button = event.currentTarget; button.disabled = true;
    try { const result = await api.exportNotes(); if (!result.canceled) toast(t('notes.exported', { count: result.count }), 'success'); } catch (error) { noteError(error); }
    finally { if (button.isConnected) button.disabled = false; }
  };
}

// Updating a filter or finishing another save may remove the current row.
// Wait for the draft to close before automatically changing its article.
function reconcileNoteSelection() {
  if (!state.showNotes) return;
  noteUi.deferSelection = !!$('#notePopover textarea');
  if (noteUi.deferSelection) return;
  const selected = noteUi.page.find((note) => note.id === noteUi.selected?.id);
  if (noteUi.page.length && (!selected || !noteUi.source)) openNote(selected || noteUi.page[0]);
  else if (!noteUi.page.length) {
    noteUi.openRequest += 1;
    noteUi.selected = null;
    noteUi.pending = null;
    restoreNoteSource();
    state.activeArticle = '';
    renderContent();
  }
}

async function renderNotesPage() {
  const body = $('#listBody');
  state.listVirtualActive = false;
  body.classList.remove('is-virtual');
  $('#listTitle').textContent = t('notes.title');
  ['#btnUnreadBrief', '#btnUnread', '#btnMarkAllRead'].forEach((selector) => { if ($(selector)) $(selector).hidden = true; });
  renderNotesTools(body);
  const request = (noteUi.pageRequest || 0) + 1;
  noteUi.pageRequest = request;
  if (!body.querySelector('.notes-page')) body.innerHTML = `<div class="placeholder">${esc(t('common.loading'))}</div>`;
  try {
    const { query, color, before } = noteUi;
    const page = await api.listNotes({ query, color, before, limit: 10 });
    if (!state.showNotes || request !== noteUi.pageRequest) return;
    if (!page.items.length && noteUi.history.length) {
      noteUi.before = noteUi.history.pop() ?? null;
      return renderNotesPage();
    }
    // Shell refreshes must not reconstruct an unchanged page or its input.
    const pageKey = JSON.stringify([currentLocale(), before, query, color, page.next]);
    if (body.querySelector('.notes-page') && noteUi.pageKey === pageKey && JSON.stringify(noteUi.page) === JSON.stringify(page.items)) return;
    noteUi.page = page.items; noteUi.next = page.next; noteUi.pageKey = pageKey;
    const filtered = !!(query || color);
    body.innerHTML = `<div class="notes-page">${page.items.length ? page.items.map(noteRowMarkup).join('') : `<div class="notes-empty"><h3>${esc(t(filtered ? 'notes.noMatch' : 'notes.emptyTitle'))}</h3><p>${esc(t(filtered ? 'notes.changeFilter' : 'notes.empty'))}</p></div>`}
      ${page.items.length && (noteUi.history.length || page.next) ? `<nav class="notes-paging" aria-label="${esc(t('notes.pages'))}"><button type="button" data-note-prev ${noteUi.history.length ? '' : 'disabled'}>${esc(t('notes.previous'))}</button><button type="button" data-note-next ${page.next ? '' : 'disabled'}>${esc(t('notes.next'))}</button></nav>` : ''}</div>`;
    body.scrollTop = 0;
    body.querySelectorAll('[data-note-id]').forEach((row) => {
      const note = page.items.find((item) => item.id === Number(row.dataset.noteId));
      row.querySelector('[data-note-open]').onclick = () => openNote(note);
      row.querySelector('[data-note-read]')?.addEventListener('click', () => openNote(note, { thought: true }));
      row.onclick = (event) => { if (!event.target.closest('button')) openNote(note); };
      row.querySelector('[data-note-edit]').onclick = () => editNote(note);
      row.querySelector('[data-note-delete]').onclick = async () => {
        const button = row.querySelector('[data-note-delete]');
        if (!button.dataset.confirm) { button.dataset.confirm = 'true'; button.textContent = t('notes.confirmDelete'); return; }
        try {
          const popup = $('#notePopover');
          await api.deleteNote(note.id);
          const annotation = noteUi.notes.find((item) => item.id === note.id);
          detachNoteHighlight(annotation);
          noteUi.notes = noteUi.notes.filter((item) => item.id !== note.id);
          if (noteUi.selected?.id === note.id) { noteUi.selected = null; CSS.highlights.delete('note-focus'); $('#noteContext')?.remove(); }
          if (popup?.isConnected && popup.dataset.noteId === String(note.id)) dismissNotePopover();
          renderNotesPage();
        } catch (error) { noteError(error); }
      };
    });
    body.querySelector('[data-note-prev]')?.addEventListener('click', () => { noteUi.before = noteUi.history.pop() ?? null; renderNotesPage(); });
    body.querySelector('[data-note-next]')?.addEventListener('click', () => { noteUi.history.push(noteUi.before); noteUi.before = noteUi.next; renderNotesPage(); });
    reconcileNoteSelection();
  } catch (error) {
    if (!state.showNotes || request !== noteUi.pageRequest) return;
    body.innerHTML = `<div class="placeholder">${esc(t(`notes.error.${noteErrorKey(error)}`))}</div>`;
  }
}
document.addEventListener('pointerup', (event) => {
  if (!event.target.closest('[data-article-body]')) return;
  if (window.getSelection()?.isCollapsed && noteUi.index) {
    const caret = document.caretPositionFromPoint(event.clientX, event.clientY);
    const point = noteUi.index.nodes.find((item) => item.node === caret?.offsetNode);
    if (point) {
      const offset = point.start + caret.offset;
      const contains = (item) => item.start >= 0 && item.start <= offset && item.start + item.anchor.exact.length > offset;
      const note = noteUi.notes.find((item) => item.id === noteUi.selected?.id && contains(item)) || noteUi.notes.find(contains);
      if (note) {
        if (state.showNotes) { selectNoteRow(note); focusArticleNote(note, { scroll: false }); }
        showNoteThought(note, { left: event.clientX, bottom: event.clientY }); return;
      }
    }
  }
  setTimeout(showNoteSelection, 0);
});
document.addEventListener('keyup', (event) => { if (event.key.startsWith('Arrow') && event.shiftKey) showNoteSelection(); });
document.addEventListener('pointerdown', (event) => {
  if (!event.target.closest('#notePopover') && !$('#notePopover textarea')) dismissNotePopover();
});
document.addEventListener('wheel', (event) => {
  if (!event.target.closest?.('#notePopover') && !$('#notePopover textarea')) dismissNotePopover();
}, { capture: true, passive: true });
