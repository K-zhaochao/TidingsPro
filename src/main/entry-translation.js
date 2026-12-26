const aiService = require('./ai-service');

const SAVE_INTERVAL_MS = 2000;
const SAVE_BATCH_SIZE = 16;

// Runs are shared per article/language. Writes for all languages of an
// article share a queue so that switching languages cannot drop earlier work.
class EntryTranslation {
  constructor(service) {
    this.service = service;
    this.pending = new Map();
    this.writes = new Map();
  }

  running(entryId, lang) {
    return this.pending.has(JSON.stringify([entryId, lang]));
  }

  run(entryId, lang, options = {}) {
    const key = JSON.stringify([entryId, lang]);
    let task = this.pending.get(key);
    if (!task) {
      task = { listeners: new Set() };
      this.pending.set(key, task);
      const emit = (event) => {
        for (const listener of task.listeners) listener({ entryId, lang, ...event });
      };
      task.promise = this.translate(entryId, lang, options, emit).finally(() => this.pending.delete(key));
    }
    if (options.onProgress) task.listeners.add(options.onProgress);
    return task.promise;
  }

  write(entryId, lang, snapshot) {
    const previous = this.writes.get(entryId) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const entry = await this.service.entryPayload(entryId);
      const translations = { ...(entry.translations || {}) };
      const current = translations[lang] || {};
      const paragraphs = [...(current.paragraphs || [])];
      snapshot.paragraphs.forEach((text, index) => {
        if (text) paragraphs[index] = text;
      });
      const record = { ...snapshot, title: snapshot.title || current.title || '', paragraphs };
      this.service.store.updateEntry(entryId, { translations: { ...translations, [lang]: record } });
      return record;
    });
    this.writes.set(entryId, next);
    const release = () => {
      if (this.writes.get(entryId) === next) this.writes.delete(entryId);
    };
    next.then(release, release);
    return next;
  }

  async translate(entryId, lang, options, emit) {
    const { service } = this;
    const settings = service.data.settings;
    const entry = await service.entryPayload(entryId);
    const existing = entry.translations?.[lang] || {};
    const state = {
      title: existing.title || '', paragraphs: [...(existing.paragraphs || [])],
      total: 0, done: 0, failed: 0, status: 'running', error: ''
    };
    const snapshot = () => ({ ...state, paragraphs: [...state.paragraphs] });
    let saving = null;
    let lastSave = 0;
    let savedCount = 0;
    let usage = 0;
    let failure;
    const onProgress = (event) => {
      if (event.phase === 'done') return;
      state.total = event.total;
      state.done = event.done;
      if (event.phase === 'start') {
        emit({ phase: 'start', total: state.total, done: state.done });
        return;
      }
      usage = event.usage || usage;
      if (event.error) {
        state.failed += 1;
        state.error = event.error;
      } else if (event.kind === 'title') state.title = event.text;
      else if (Number.isInteger(event.index)) state.paragraphs[event.index] = event.text;
      // Send only the changed paragraph over IPC. Save the first result
      // promptly, then checkpoint without queuing a full write per token.
      emit(event);
      if (saving || (state.done - savedCount < SAVE_BATCH_SIZE && Date.now() - lastSave < SAVE_INTERVAL_MS)) return;
      lastSave = Date.now();
      savedCount = state.done;
      saving = this.write(entryId, lang, snapshot())
        .catch(() => {}) // The final awaited write below includes all intermediate progress.
        .finally(() => { saving = null; });
    };
    try {
      const result = await aiService.translateParagraphs(settings, entry, lang, {
        signal: service.shutdownController?.signal, concurrency: options.concurrency, onProgress
      });
      state.title = result.title;
      state.paragraphs = result.paragraphs;
      state.total = result.total;
      state.done = result.done;
      state.failed = result.failed ?? state.failed;
      state.status = state.failed ? 'partial' : 'done';
      usage = result.usage;
    } catch (error) {
      failure = error;
      state.status = 'partial';
      state.error = error.code || 'AI_PROVIDER_INVALID_RESPONSE';
    }
    await saving;
    const translation = await this.write(entryId, lang, snapshot());
    if (usage) service.store.updateSettings({ ai: { tokenUsed: service.data.settings.ai.tokenUsed + usage } });
    if (failure) throw failure;
    emit({ phase: 'done', translation, usage });
    return translation;
  }
}

module.exports = { EntryTranslation };
