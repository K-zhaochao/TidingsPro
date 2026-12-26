const { AsyncLocalStorage } = require('node:async_hooks');
const { performance } = require('node:perf_hooks');
const { snapshotValue, carriesEntries } = require('./entry-snapshot');

async function snapshotValuesChunked(values = [], options = {}) {
  const chunkSize = Math.max(1, Number(options.chunkSize) || 32);
  const maxSliceMs = Math.max(1, Number(options.maxSliceMs) || 6);
  const snapshot = new Array(values.length);
  let sliceStartedAt = performance.now();
  let sliceItems = 0;
  for (let index = 0; index < values.length; index += 1) {
    snapshot[index] = snapshotValue(values[index]);
    sliceItems += 1;
    if (index + 1 < values.length
        && (sliceItems >= chunkSize || performance.now() - sliceStartedAt >= maxSliceMs)) {
      await new Promise((resolve) => setImmediate(resolve));
      sliceStartedAt = performance.now();
      sliceItems = 0;
    }
  }
  return snapshot;
}

class EntryPersistenceAdapter {
  constructor(worker) {
    if (!worker || typeof worker.applyEntryCommands !== 'function') {
      throw new TypeError('entry storage worker is required');
    }
    this.worker = worker;
    this.batchStorage = new AsyncLocalStorage();
    this.pending = new Set();
    this.activeWriteVersions = new Set();
    this.failure = null;
    this.failedCommands = [];
    this.writeVersion = 0;
    this.flushedVersion = 0;
    this.flushPromise = null;
    this.dispatchTail = null;
  }

  enqueueCommands(commands, options = {}) {
    if (!commands.length) return Promise.resolve();
    this.assertWritable();
    const version = ++this.writeVersion;
    this.activeWriteVersions.add(version);
    const invoke = () => this.worker.applyEntryCommands(commands, { preparedSnapshot: true });
    const queuedBehindDeferred = this.dispatchTail;
    let operation = queuedBehindDeferred
      ? queuedBehindDeferred.then(invoke, invoke)
      : null;
    if (!operation && options.defer === true) {
      operation = new Promise((resolve) => setImmediate(resolve)).then(invoke);
    }
    if (!operation) {
      try {
        operation = Promise.resolve(invoke());
      } catch (error) {
        operation = Promise.reject(error);
      }
    }
    if (queuedBehindDeferred || options.defer === true) {
      const tail = operation.catch(() => {});
      this.dispatchTail = tail;
      tail.finally(() => {
        if (this.dispatchTail === tail) this.dispatchTail = null;
      });
    }
    this.pending.add(operation);
    operation.then(() => {
      if (this.failure || this.activeWriteVersions.values().next().value < version) {
        this.failedCommands.push({ version, commands });
      }
    }, (error) => {
      this.failure ||= error;
      this.failedCommands.push({ version, commands });
    }).finally(() => {
      this.pending.delete(operation);
      this.activeWriteVersions.delete(version);
      if (!this.failure && !this.activeWriteVersions.size) this.failedCommands = [];
    });
    return operation;
  }

  enqueue(method, args, options = {}) {
    this.assertWritable();
    // Entry batches carry plain JSON records. Copy their containers now,
    // sharing immutable strings until the worker serializes each bounded frame.
    // Ordinary writes must still enter the worker queue before the next read.
    const snapshot = options.prepared === true || carriesEntries(method);
    const command = {
      method,
      args: options.preparedSnapshot === true ? args : (snapshot ? snapshotValue(args) : structuredClone(args))
    };
    const batch = this.batchStorage.getStore();
    if (batch) {
      batch.commands.push(command);
      batch.deferDispatch ||= options.prepared === true || options.preparedSnapshot === true;
      return;
    }
    this.enqueueCommands([command], { defer: options.prepared === true || options.preparedSnapshot === true });
  }

  upsertEntries(entries = []) {
    if (entries.length) this.enqueue('upsertEntries', [entries]);
  }

  upsertPreparedEntries(entries = []) {
    if (entries.length) this.enqueue('upsertEntries', [entries], { prepared: true });
  }

  async upsertPreparedEntriesAsync(entries = [], options = {}) {
    if (!entries.length) return true;
    const snapshot = await snapshotValuesChunked(entries, options);
    if (typeof options.isCurrent === 'function' && !options.isCurrent()) return false;
    this.enqueue('upsertEntries', [snapshot], { preparedSnapshot: true });
    return true;
  }

  replaceEntries(entries = []) {
    this.enqueue('replaceEntries', [entries]);
  }

  replaceEntriesPrepared(entries = []) {
    // Repair already owns an immutable array of lightweight Entry references.
    // The worker serializes bounded frames; cloning the whole library here
    // would recreate the startup memory spike we are recovering from.
    this.enqueue('replaceEntries', [entries], { preparedSnapshot: true });
  }

  removeFeedEntries(feedIds = []) {
    if (feedIds.length) this.enqueue('removeFeedEntries', [feedIds]);
  }

  removeEntries(entryIds = []) {
    if (entryIds.length) this.enqueue('removeEntries', [entryIds]);
  }

  async withBatch(fn) {
    const parent = this.batchStorage.getStore();
    if (parent) {
      try {
        return await fn();
      } catch (error) {
        parent.rollbackOnly = true;
        throw error;
      }
    }
    const batch = { commands: [], deferDispatch: false };
    const result = await this.batchStorage.run(batch, fn);
    if (batch.rollbackOnly) {
      const error = new Error('Entry persistence batch was rolled back');
      error.code = 'ENTRY_STATE_BATCH_ROLLED_BACK';
      throw error;
    }
    await this.enqueueCommands(batch.commands, { defer: batch.deferDispatch });
    return result;
  }

  withBatchSync(fn, options = {}) {
    const parent = this.batchStorage.getStore();
    if (parent) {
      try {
        return fn();
      } catch (error) {
        parent.rollbackOnly = true;
        throw error;
      }
    }
    const batch = { commands: [], deferDispatch: false };
    const result = this.batchStorage.run(batch, fn);
    if (batch.rollbackOnly) {
      const error = new Error('Entry persistence batch was rolled back');
      error.code = 'ENTRY_STATE_BATCH_ROLLED_BACK';
      throw error;
    }
    if (typeof options.beforeCommit === 'function') options.beforeCommit();
    this.enqueueCommands(batch.commands, { defer: batch.deferDispatch });
    return result;
  }

  async flush() {
    const batch = this.batchStorage.getStore();
    if (batch) {
      const error = new Error('Cannot flush an active entry persistence batch');
      error.code = 'ENTRY_STATE_BATCH_ACTIVE';
      throw error;
    }
    const requestedVersion = this.writeVersion;
    const failureAtStart = this.failure;
    while (this.flushedVersion < requestedVersion) {
      let operation = this.flushPromise;
      if (!operation) {
        operation = this.flushPendingWrites();
        this.flushPromise = operation;
      }
      try {
        await operation;
      } finally {
        if (this.flushPromise === operation) this.flushPromise = null;
      }
    }
    if (failureAtStart && this.failure === failureAtStart) throw failureAtStart;
  }

  async flushPendingWrites() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    if (this.failure) {
      throw this.failure;
    }
    const barrierVersion = this.writeVersion;
    if (barrierVersion <= this.flushedVersion) return;
    await this.worker.flush();
    this.flushedVersion = barrierVersion;
  }

  async settlePendingWrites() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  clearFailure() {
    this.failure = null;
  }

  assertWritable() {
    if (this.failure) throw this.failure;
  }

  replayFailedCommands() {
    const failed = this.failedCommands.sort((a, b) => a.version - b.version);
    this.failedCommands = [];
    for (const item of failed) this.enqueueCommands(item.commands, { defer: true });
  }

  discardFailedCommands() {
    this.failedCommands = [];
  }
}

module.exports = { EntryPersistenceAdapter };
