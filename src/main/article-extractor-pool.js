const path = require('node:path');
const { Worker } = require('node:worker_threads');

const WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 512,
  maxYoungGenerationSizeMb: 128,
  stackSizeMb: 4
});

class ArticleExtractorPool {
  constructor(options = {}) {
    this.sequence = 0;
    this.queue = [];
    this.closed = false;
    this.workerFactory = typeof options.workerFactory === 'function'
      ? options.workerFactory
      : () => new Worker(path.join(__dirname, 'article-extractor-worker.js'), {
        resourceLimits: WORKER_RESOURCE_LIMITS
      });
    this.sourceFetcher = typeof options.sourceFetcher === 'function'
      ? options.sourceFetcher
      : (url, fetchOptions) => require('./feed-service').fetchReadableArticleSource(url, fetchOptions);
    this.workers = Array.from({ length: Math.max(1, Number(options.size) || 3) }, () => null);
  }

  createWorker() {
    const state = { worker: this.workerFactory(), busy: false, task: null, failed: false };
    state.worker.on('message', (message) => {
      if (state.failed || this.closed) return;
      const task = state.task;
      if (!task || message?.id !== task.id) return;
      state.busy = false;
      state.task = null;
      if (message.error) task.reject(new Error(message.error));
      else task.resolve(message.result);
      this.dispatch();
    });
    state.worker.once('error', (error) => this.handleWorkerFailure(state, error));
    state.worker.once('exit', (code) => {
      if (this.closed || state.failed) return;
      const error = new Error(`Article extractor worker exited with code ${code}`);
      error.code = 'ARTICLE_EXTRACTOR_WORKER_EXIT';
      this.handleWorkerFailure(state, error);
    });
    return state;
  }

  handleWorkerFailure(state, error) {
    if (!state || state.failed || this.closed) return;
    state.failed = true;
    const task = state.task;
    state.busy = false;
    state.task = null;
    task?.reject(error instanceof Error ? error : new Error(String(error || 'Article extractor worker failed')));
    const index = this.workers.indexOf(state);
    state.worker.removeAllListeners();
    Promise.resolve(state.worker.terminate?.()).catch(() => {});
    if (index >= 0) this.workers[index] = null;
    queueMicrotask(() => this.dispatch());
  }

  run(url, options = {}, priority = 0) {
    if (this.closed) return Promise.reject(new Error('Article extractor pool is closed'));
    return new Promise((resolve, reject) => {
      this.queue.push({ id: ++this.sequence, type: 'extract-readable', url, options, priority, resolve, reject });
      this.queue.sort((a, b) => b.priority - a.priority || a.id - b.id);
      this.dispatch();
    });
  }

  rebuildCachedBlocks(source = {}, priority = 0) {
    if (this.closed) return Promise.reject(new Error('Article extractor pool is closed'));
    return new Promise((resolve, reject) => {
      this.queue.push({ id: ++this.sequence, type: 'rebuild-cached-blocks', source, priority, resolve, reject });
      this.queue.sort((a, b) => b.priority - a.priority || a.id - b.id);
      this.dispatch();
    });
  }

  dispatch() {
    if (this.closed) return;
    for (let index = 0; index < this.workers.length && this.queue.length; index += 1) {
      let state = this.workers[index];
      if (state?.busy) continue;
      if (!state) {
        try {
          state = this.createWorker();
          this.workers[index] = state;
        } catch (error) {
          this.queue.shift().reject(error);
          if (this.queue.length) setImmediate(() => this.dispatch());
          continue;
        }
      }
      const task = this.queue.shift();
      state.busy = true;
      state.task = task;
      Promise.resolve()
        .then(() => task.type === 'rebuild-cached-blocks'
          ? task.source
          : this.sourceFetcher(task.url, task.options))
        .then((source) => {
          if (this.closed || state.failed || state.task !== task) return;
          try {
            state.worker.postMessage({ id: task.id, type: task.type, url: task.url, source });
          } catch (error) {
            this.handleWorkerFailure(state, error);
          }
        })
        .catch((error) => {
          if (this.closed || state.failed || state.task !== task) return;
          state.busy = false;
          state.task = null;
          task.reject(error instanceof Error ? error : new Error(String(error || 'Article fetch failed')));
          queueMicrotask(() => this.dispatch());
        });
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const error = new Error('Article extractor pool is closed');
    for (const task of this.queue.splice(0)) task.reject(error);
    await Promise.allSettled(this.workers.map(async (state) => {
      if (!state) return;
      state.task?.reject(error);
      state.task = null;
      state.busy = false;
      state.failed = true;
      state.worker.removeAllListeners();
      await state.worker.terminate?.();
    }));
  }
}

module.exports = { ArticleExtractorPool };
