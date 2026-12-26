const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { snapshotValue, carriesEntries } = require('./entry-snapshot');
const { MIN_TEXT_UNITS, prepareTextFrames, nextTextFrame } = require('./entry-text-frames');
const { deserialize, serialize } = require('node:v8');

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_CLOSE_BUDGET_MS = 4_500;
const DEFAULT_TERMINATION_TIMEOUT_MS = 500;
const DEFAULT_WRITE_CHUNK_ITEMS = 64;
const DEFAULT_WRITE_CHUNK_BYTES = 512 * 1024;
const DEFAULT_WORKER_RESOURCE_LIMITS = Object.freeze({
  maxYoungGenerationSizeMb: 16,
  stackSizeMb: 4
});

function workerClosedError() {
  const error = new Error('Entry storage worker is closed');
  error.code = 'ENTRY_QUERY_WORKER_CLOSED';
  return error;
}

function workerFailedError(error) {
  const failure = error instanceof Error ? error : new Error(String(error || 'Entry storage worker failed'));
  if (!failure.code) failure.code = 'ENTRY_QUERY_WORKER_FAILED';
  return failure;
}

function supersededError() {
  const error = new Error('Entry query was superseded by a newer request');
  error.code = 'ENTRY_QUERY_SUPERSEDED';
  return error;
}

function workerTimeoutError(type) {
  const error = new Error(`Entry storage worker ${type} request timed out`);
  error.code = 'ENTRY_QUERY_WORKER_TIMEOUT';
  return error;
}

function workerCloseTimeoutError() {
  const error = new Error('Entry storage worker close timed out');
  error.code = 'ENTRY_QUERY_WORKER_CLOSE_TIMEOUT';
  return error;
}

function positiveTimeout(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function isWriteJob(job) {
  return job?.type === 'applyEntryCommands' || job?.type === 'loadEntries'
    || job?.type === 'clearEntryCachesPage' || job?.type === 'restoreMigrationBackup'
    || job?.type === 'beginCacheLimitEnforcement' || job?.type === 'scanCacheLimitPage'
    || job?.type === 'clearCacheLimitPage';
}

function isChunkedWriteJob(job) {
  return job?.type === 'applyEntryCommands' || job?.type === 'loadEntries';
}

function isQueueBarrier(job) {
  return job?.type === 'resetDiagnostics' || job?.type === 'flush' || job?.type === 'close';
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

function approximateSerializedBytes(value, seen = new Set()) {
  // V8 stores a string as one or two bytes per UTF-16 unit. The upper
  // bound is constant-time and never flattens an unselected item's text.
  if (typeof value === 'string') return value.length * 2 + 8;
  if (typeof value === 'number' || typeof value === 'bigint') return 16;
  if (typeof value === 'boolean') return 4;
  if (value === null || value === undefined) return 2;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value.byteLength + 16;
  if (typeof value !== 'object' || seen.has(value)) return 8;
  seen.add(value);
  let bytes = Array.isArray(value) ? 16 : 32;
  if (Array.isArray(value)) {
    for (const item of value) bytes += approximateSerializedBytes(item, seen);
  } else {
    for (const key of Object.keys(value)) {
      bytes += key.length * 2 + approximateSerializedBytes(value[key], seen);
    }
  }
  return bytes;
}

function emptyDiagnostics() {
  const calls = () => ({ loadEntries: 0, applyEntryCommands: 0, queryEntries: 0, queryShellAggregate: 0, flush: 0, close: 0 });
  return {
    workerStartCount: 0,
    callCount: 0,
    completedCallCount: 0,
    successfulCallCount: 0,
    canceledCallCount: 0,
    failedCallCount: 0,
    attemptCount: 0,
    calls: calls(),
    completedCalls: calls(),
    successfulCalls: calls(),
    canceledCalls: calls(),
    attempts: calls(),
    upsertCallCount: 0,
    upsertEntryCount: 0
  };
}

class EntryQueryWorker {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.nextJobId = 1;
    this.pending = new Map();
    this.queue = [];
    this.activeJob = null;
    this.activeQueryJob = null;
    this.closing = false;
    this.closed = false;
    this.closePromise = null;
    this.workerFactory = options.workerFactory || ((filename, workerOptions) => new Worker(filename, workerOptions));
    this.workerOptions = { resourceLimits: DEFAULT_WORKER_RESOURCE_LIMITS };
    this.requestTimeoutMs = positiveTimeout(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    this.closeTimeoutMs = Math.max(2, positiveTimeout(options.closeTimeoutMs, DEFAULT_CLOSE_BUDGET_MS));
    const defaultTerminationTimeoutMs = Math.min(
      DEFAULT_TERMINATION_TIMEOUT_MS,
      Math.max(1, Math.floor(this.closeTimeoutMs / 2))
    );
    this.terminationTimeoutMs = Math.min(
      positiveTimeout(options.terminationTimeoutMs, defaultTerminationTimeoutMs),
      this.closeTimeoutMs - 1
    );
    this.closeDrainTimeoutMs = this.closeTimeoutMs - this.terminationTimeoutMs;
    this.setTimer = options.setTimer || setTimeout;
    this.clearTimer = options.clearTimer || clearTimeout;
    this.writeChunkItems = Math.max(1, Number(options.writeChunkItems) || DEFAULT_WRITE_CHUNK_ITEMS);
    this.writeChunkBytes = Math.max(1024, Number(options.writeChunkBytes) || DEFAULT_WRITE_CHUNK_BYTES);
    this.worker = null;
    this.queryWorker = null;
    this.restartPromise = null;
    this.queryRestartPromise = null;
    this.diagnostics = emptyDiagnostics();
  }

  readDiagnostics() {
    const writeThreadId = Number(this.worker?.threadId);
    const queryThreadId = Number(this.queryWorker?.threadId);
    return {
      threadId: Number.isInteger(queryThreadId) && queryThreadId > 0
        ? queryThreadId
        : (Number.isInteger(writeThreadId) && writeThreadId > 0 ? writeThreadId : 0),
      ...structuredClone(this.diagnostics)
    };
  }

  get activeJobs() {
    return [this.activeJob, this.activeQueryJob].filter(Boolean);
  }

  resetDiagnostics() {
    return this.enqueue('resetDiagnostics', null);
  }

  startWorker() {
    if (this.closed || this.worker) return this.worker;
    const worker = this.workerFactory(path.join(__dirname, 'entry-query-worker-thread.js'), {
      ...this.workerOptions,
      workerData: { dataDir: this.dataDir, readOnly: false }
    });
    this.worker = worker;
    this.diagnostics.workerStartCount += 1;
    worker.on('message', (message) => this.handleMessage('write', worker, message));
    worker.on('error', (error) => this.handleFatal('write', worker, workerFailedError(error)));
    worker.on('exit', (code) => {
      if (this.closed || worker !== this.worker) return;
      const error = new Error(`Entry storage worker exited with code ${code}`);
      error.code = 'ENTRY_QUERY_WORKER_EXIT';
      this.handleFatal('write', worker, error);
    });
    return worker;
  }

  startQueryWorker() {
    if (this.closed || this.queryWorker) return this.queryWorker;
    const worker = this.workerFactory(path.join(__dirname, 'entry-query-worker-thread.js'), {
      ...this.workerOptions,
      workerData: { dataDir: this.dataDir, readOnly: true }
    });
    this.queryWorker = worker;
    this.diagnostics.workerStartCount += 1;
    worker.on('message', (message) => this.handleMessage('query', worker, message));
    worker.on('error', (error) => this.handleFatal('query', worker, workerFailedError(error)));
    worker.on('exit', (code) => {
      if (this.closed || worker !== this.queryWorker) return;
      const error = new Error(`Entry query worker exited with code ${code}`);
      error.code = 'ENTRY_QUERY_WORKER_EXIT';
      this.handleFatal('query', worker, error);
    });
    return worker;
  }

  queryEntries(options = {}) {
    const consumerId = String(options.consumerKey || options.consumerId || 'default');
    const payload = { ...options };
    const testCandidateBarrier = typeof payload.testCandidateBarrier?.reached === 'function'
      && typeof payload.testCandidateBarrier?.release?.then === 'function'
      ? payload.testCandidateBarrier
      : null;
    delete payload.consumerId;
    delete payload.consumerKey;
    delete payload.testCandidateBarrier;
    delete payload.testCandidateCheckpoint;
    if (testCandidateBarrier) payload.testCandidateCheckpoint = true;
    return this.enqueue('queryEntries', payload, { consumerId, testCandidateBarrier });
  }

  queryShellAggregate(options = {}) {
    return this.enqueue('queryShellAggregate', {
      smokeReportBytes: Math.max(0, Number(options.smokeReportBytes) || 0)
    }, { consumerId: 'shell-aggregate' });
  }

  queryEntryPayload(entryId) {
    return this.enqueue('queryEntryPayload', { entryId: String(entryId || '') });
  }

  queryEntryRevision() {
    return this.enqueue('queryEntryRevision', null);
  }

  queryEntriesByFeed(feedId, options = {}) {
    return this.enqueue('queryEntriesByFeed', {
      feedId: String(feedId || ''),
      afterRowid: Math.max(0, Number(options.afterRowid) || 0),
      limit: Math.max(1, Math.min(options.lightweight ? 128 : 16, Number(options.limit) || 8)),
      lightweight: options.lightweight === true
    });
  }

  queryMigrationIdentityPage(feedId, options = {}) {
    return this.enqueue('queryMigrationIdentityPage', {
      feedId: String(feedId || ''),
      afterRowid: Math.max(0, Number(options.afterRowid) || 0),
      limit: Math.max(1, Math.min(256, Number(options.limit) || 128))
    });
  }

  restoreMigrationBackup(options = {}) {
    return this.enqueue('restoreMigrationBackup', {
      backupFile: String(options.backupFile || ''),
      sha256: String(options.sha256 || ''),
      migrationId: String(options.migrationId || ''),
      feedIds: [...new Set(options.feedIds || [])],
      remoteFeedIds: [...new Set(options.remoteFeedIds || [])],
      entryCount: Math.max(0, Number(options.entryCount) || 0),
      testCrashAfterEntries: Math.max(0, Number(options.testCrashAfterEntries) || 0)
    });
  }

  async clearEntryCaches() {
    const total = { entries: 0, fullText: 0, aiSummary: 0,
      translations: 0, subtitles: 0, bytesBefore: 0, bytesAfter: 0 };
    let afterRowid = 0;
    do {
      const page = await this.enqueue('clearEntryCachesPage', { afterRowid, limit: 128 });
      for (const key of Object.keys(total)) total[key] += page[key];
      afterRowid = page.nextRowid;
    } while (afterRowid !== null);
    return total;
  }

  async enforceCacheLimit(limitBytes, options = {}) {
    const reserve = Math.max(0, Number(options.reservedBytes) || 0);
    const begin = await this.enqueue('beginCacheLimitEnforcement', {
      limitBytes: Math.max(0, Number(limitBytes) || 0), reservedBytes: reserve
    });
    const result = {
      limit: begin.limit, bytesBefore: begin.bytesBefore, bytesAfter: begin.bytesAfter,
      entries: 0,
      ...(options.collectClearedIds === true ? { clearedIds: [] } : {}),
      ...(options.collectPages === true ? { pages: [] } : {})
    };
    if (begin.done) return result;
    let afterRowid = 0;
    do {
      const page = await this.enqueue('scanCacheLimitPage', {
        token: begin.token, afterRowid, limit: 128
      });
      afterRowid = page.nextRowid;
      if (afterRowid !== null) await nextTurn();
    } while (afterRowid !== null);
    while (true) {
      const page = await this.enqueue('clearCacheLimitPage', { token: begin.token, limit: 128 });
      const reported = {
        clearedIds: page.clearedIds,
        bytesBefore: result.bytesAfter,
        bytesAfter: page.bytesAfter
      };
      result.bytesAfter = page.bytesAfter;
      result.entries += page.clearedIds.length;
      result.clearedIds?.push(...page.clearedIds);
      result.pages?.push(reported);
      if (page.clearedIds.length) await options.onPage?.(reported);
      if (page.done) return result;
      await nextTurn();
    }
  }

  loadEntries(legacyEntries = [], options = {}) {
    const entries = Array.isArray(legacyEntries) ? snapshotValue(legacyEntries) : [];
    const testChunkObserver = typeof options.testChunkObserver === 'function'
      ? options.testChunkObserver
      : null;
    const testLoadResultObserver = typeof options.testLoadResultObserver === 'function'
      ? options.testLoadResultObserver
      : null;
    const payload = {
      ...options,
      commands: entries.length ? [{ method: 'upsertEntries', args: [entries] }] : [],
      legacyEntryCount: entries.length
    };
    delete payload.testChunkObserver;
    delete payload.testLoadResultObserver;
    return this.enqueue('loadEntries', payload, { testChunkObserver, testLoadResultObserver });
  }

  applyEntryCommands(commands = [], options = {}) {
    if (!Array.isArray(commands) || !commands.length) return Promise.resolve(null);
    const testChunkObserver = typeof options.testChunkObserver === 'function'
      ? options.testChunkObserver
      : null;
    const testWriteBarrier = typeof options.testWriteBarrier?.reached === 'function'
      && typeof options.testWriteBarrier?.release?.then === 'function'
      ? options.testWriteBarrier
      : null;
    const payload = {
      ...options,
      // Capture mutable containers now, but leave the immutable article text
      // for the bounded write frames. A whole-batch clone duplicates every
      // string on the main thread before a queued read can even start.
      commands: options.preparedSnapshot === true ? commands : commands.map((command) =>
        carriesEntries(command?.method) ? snapshotValue(command) : structuredClone(command))
    };
    delete payload.testChunkObserver;
    delete payload.testWriteBarrier;
    delete payload.preparedSnapshot;
    if (testWriteBarrier) payload.testWriteCheckpoint = true;
    return this.enqueue('applyEntryCommands', payload, { testChunkObserver, testWriteBarrier });
  }

  flush() {
    return this.enqueue('flush', null);
  }

  enqueue(type, payload, metadata = {}) {
    if (this.closing || this.closed) return Promise.reject(workerClosedError());
    return this.enqueueInternal(type, payload, metadata);
  }

  enqueueInternal(type, payload, metadata = {}) {
    return new Promise((resolve, reject) => {
      const job = {
        id: this.nextJobId++,
        type,
        payload,
        retries: 0,
        consumerId: metadata.consumerId || '',
        testCandidateBarrier: metadata.testCandidateBarrier || null,
        testChunkObserver: metadata.testChunkObserver || null,
        testWriteBarrier: metadata.testWriteBarrier || null,
        testLoadResultObserver: metadata.testLoadResultObserver || null,
        started: false,
        timeoutTimer: null,
        writeTransfer: null,
        loadResult: null,
        resolve,
        reject
      };
      if (type === 'queryEntries') this.supersedeQueuedQueries(job.consumerId);
      this.pending.set(job.id, job);
      this.queue.push(job);
      this.pump();
    });
  }

  supersedeQueuedQueries(consumerId) {
    const kept = [];
    for (const job of this.queue) {
      if (job.type !== 'queryEntries' || job.consumerId !== consumerId) {
        kept.push(job);
        continue;
      }
      this.pending.delete(job.id);
      job.reject(supersededError());
    }
    this.queue = kept;
  }

  pump() {
    if (this.closed || !this.queue.length) return;
    const first = this.queue[0];
    if (isQueueBarrier(first)) {
      if (this.activeJob || this.activeQueryJob || this.restartPromise || this.queryRestartPromise) return;
      const job = this.queue.shift();
      if (job.type === 'resetDiagnostics') {
        this.pending.delete(job.id);
        this.diagnostics = emptyDiagnostics();
        job.resolve(this.readDiagnostics());
        this.pump();
        return;
      }
      this.dispatchJob(job, 'write');
      return;
    }

    let barrierIndex = this.queue.findIndex(isQueueBarrier);
    let schedulingLimit = barrierIndex < 0 ? this.queue.length : barrierIndex;
    if (!this.activeJob && !this.restartPromise) {
      const writeIndex = this.queue.findIndex((job, index) => index < schedulingLimit && isWriteJob(job));
      if (writeIndex >= 0 && !this.pending.has(this.queue[writeIndex].waitForReader)) {
        this.dispatchJob(this.queue.splice(writeIndex, 1)[0], 'write');
      }
    }
    barrierIndex = this.queue.findIndex(isQueueBarrier);
    schedulingLimit = barrierIndex < 0 ? this.queue.length : barrierIndex;
    if (!this.activeQueryJob && !this.queryRestartPromise) {
      const queryIndex = this.queue.findIndex((job, index) => index < schedulingLimit
        && ['queryEntries', 'queryShellAggregate', 'queryEntryPayload', 'queryEntryRevision', 'queryEntriesByFeed',
          'queryMigrationIdentityPage'].includes(job.type));
      if (queryIndex >= 0) this.dispatchJob(this.queue.splice(queryIndex, 1)[0], 'query');
    }
    if (!this.activeJob && !this.activeQueryJob && this.queue.length && isQueueBarrier(this.queue[0])) {
      this.pump();
    }
  }

  dispatchJob(job, lane) {
    const queryLane = lane === 'query';
    if (queryLane) this.activeQueryJob = job;
    else this.activeJob = job;
    // Start the independent reader alongside a bulk writer so the first
    // interactive query during import need not wait for worker startup.
    if (job.type === 'applyEntryCommands' && !this.queryWorker && !this.queryRestartPromise
        && job.payload.commands.some((item) => carriesEntries(item?.method)
          && item.args?.[0]?.length > DEFAULT_WRITE_CHUNK_ITEMS)) {
      try { this.startQueryWorker(); } catch { /* A read can retry without interrupting this write. */ }
    }
    let worker;
    try {
      worker = queryLane ? this.startQueryWorker() : this.startWorker();
      if (!job.started) {
        job.started = true;
        this.diagnostics.callCount += 1;
        if (Object.hasOwn(this.diagnostics.calls, job.type)) this.diagnostics.calls[job.type] += 1;
      }
      this.diagnostics.attemptCount += 1;
      if (Object.hasOwn(this.diagnostics.attempts, job.type)) this.diagnostics.attempts[job.type] += 1;
      if (isChunkedWriteJob(job)) {
        this.startWriteTransfer(job, worker);
      } else {
        worker.postMessage({ id: job.id, type: job.type, payload: job.type === 'restoreMigrationBackup'
          ? { ...job.payload, testCrashAfterEntries: job.retries ? 0 : job.payload.testCrashAfterEntries }
          : job.payload });
      }
      if ((queryLane ? this.activeQueryJob === job && this.queryWorker === worker
        : this.activeJob === job && this.worker === worker)) this.armJobTimeout(job, lane, worker);
    } catch (error) {
      this.handleFatal(lane, worker, workerFailedError(error));
    }
  }

  clearJobTimeout(job) {
    if (!job?.timeoutTimer) return;
    this.clearTimer(job.timeoutTimer);
    job.timeoutTimer = null;
  }

  startWriteTransfer(job, worker) {
    job.writeTransfer = {
      commandIndex: 0, itemOffset: 0, sequence: 0, sentItems: 0,
      serializedCommand: null, serializedOffset: 0
    };
    if (job.type === 'loadEntries') {
      job.loadResult = { entries: [], frames: [] };
    }
    worker.postMessage({ id: job.id, type: job.type === 'loadEntries'
      ? 'loadEntriesBegin'
      : 'applyEntryCommandsBegin', payload: {
      testDelayMs: job.payload?.testDelayMs,
      testFailAfterChunks: job.payload?.testFailAfterChunks,
      testCrashAfterChunks: job.retries === 0 ? job.payload?.testCrashAfterChunks : 0,
      testCrashAfterResultFrames: job.retries === 0 ? job.payload?.testCrashAfterResultFrames : 0,
      testWriteCheckpoint: job.payload?.testWriteCheckpoint === true,
      migratedLegacyEntries: Number(job.payload?.legacyEntryCount) > 0,
      lightweight: job.payload?.lightweight === true
    } });
  }

  nextWriteChunk(job) {
    const transfer = job.writeTransfer;
    const commands = job.payload?.commands || [];
    if (transfer?.text) {
      const chunk = nextTextFrame(transfer.text, this.writeChunkBytes);
      if (transfer.text.index === transfer.text.values.length) transfer.text = null;
      return { sequence: transfer.sequence++, ...chunk };
    }
    if (transfer?.serializedCommand) {
      const start = transfer.serializedOffset;
      const end = Math.min(transfer.serializedCommand.byteLength, start + this.writeChunkBytes);
      // V8 owns a standalone ArrayBuffer. Transfer it directly when it fits
      // so a large refresh does not allocate and copy the entire feed twice.
      const serialized = transfer.serializedCommand;
      const frame = start === 0 && end === serialized.byteLength
        ? serialized : new Uint8Array(serialized.subarray(start, end));
      transfer.serializedOffset = end;
      const commandComplete = end === transfer.serializedCommand.byteLength;
      if (commandComplete) {
        transfer.serializedCommand = null;
        transfer.serializedOffset = 0;
      }
      return { sequence: transfer.sequence++, frame, commandComplete };
    }
    if (!transfer || transfer.commandIndex >= commands.length) return null;
    const command = commands[transfer.commandIndex] || {};
    const args = Array.isArray(command.args) ? command.args : [];
    const items = Array.isArray(args[0]) ? args[0] : null;
    let chunkCommand;
    let firstChunk = true;
    if (!items || !items.length) {
      const commandIndex = transfer.commandIndex;
      chunkCommand = { method: command.method, args };
      transfer.commandIndex += 1;
      transfer.itemOffset = 0;
      return {
        sequence: transfer.sequence++,
        frame: serialize({ commandIndex, firstChunk, command: chunkCommand }),
        commandComplete: true
      };
    } else {
      const start = transfer.itemOffset;
      let end = start;
      let estimatedBytes = 1024;
      while (end < items.length && end - start < this.writeChunkItems) {
        const itemBytes = approximateSerializedBytes(items[end]) + 16;
        if (end > start && estimatedBytes + itemBytes > this.writeChunkBytes) break;
        estimatedBytes += itemBytes;
        end += 1;
      }
      firstChunk = start === 0;
      chunkCommand = { method: command.method, args: [items.slice(start, end), ...args.slice(1)] };
      const text = end === start + 1 && estimatedBytes >= MIN_TEXT_UNITS * 2
        ? prepareTextFrames(chunkCommand) : null;
      if (text?.values.length) transfer.text = text;
      let serializedCommand = serialize({
        commandIndex: transfer.commandIndex, firstChunk,
        command: transfer.text?.command || chunkCommand,
        ...(transfer.text && { fields: transfer.text.fields })
      });
      while (serializedCommand.byteLength > this.writeChunkBytes && end - start > 1) {
        end = start + Math.max(1, Math.floor((end - start) / 2));
        chunkCommand = { method: command.method, args: [items.slice(start, end), ...args.slice(1)] };
        serializedCommand = serialize({ commandIndex: transfer.commandIndex, firstChunk, command: chunkCommand });
      }
      const count = end - start;
      transfer.sentItems += count;
      transfer.itemOffset = end;
      if (transfer.itemOffset >= items.length) {
        transfer.commandIndex += 1;
        transfer.itemOffset = 0;
      }
      transfer.serializedCommand = serializedCommand;
      transfer.serializedOffset = 0;
      return this.nextWriteChunk(job);
    }
  }

  sendNextWriteChunk(job, worker) {
    if (this.activeJob !== job || this.worker !== worker) return;
    const startedAt = job.testChunkObserver ? performance.now() : 0;
    const chunk = this.nextWriteChunk(job);
    if (!chunk) {
      worker.postMessage({ id: job.id, type: job.type === 'loadEntries'
        ? 'loadEntriesCommit'
        : 'applyEntryCommandsCommit' });
      this.armJobTimeout(job, 'write', worker);
      return;
    }
    const serializedAt = job.testChunkObserver ? performance.now() : 0;
    const byteLength = chunk.frame.byteLength;
    worker.postMessage({
      id: job.id,
      type: job.type === 'loadEntries' ? 'loadEntriesChunk' : 'applyEntryCommandsChunk',
      payload: { sequence: chunk.sequence, frame: chunk.frame, commandComplete: chunk.commandComplete, textPart: chunk.textPart }
    }, [chunk.frame.buffer]);
    if (job.testChunkObserver) {
      const postedAt = performance.now();
      job.testChunkObserver({
        sequence: chunk.sequence,
        byteLength,
        commandComplete: chunk.commandComplete,
        serializeMs: serializedAt - startedAt,
        postMessageMs: postedAt - serializedAt,
        totalMs: postedAt - startedAt
      });
    }
    this.armJobTimeout(job, 'write', worker);
  }

  armJobTimeout(job, lane, worker) {
    this.clearJobTimeout(job);
    const timer = this.setTimer(() => {
      if (job.timeoutTimer !== timer) return;
      job.timeoutTimer = null;
      const currentJob = lane === 'query' ? this.activeQueryJob : this.activeJob;
      const currentWorker = lane === 'query' ? this.queryWorker : this.worker;
      if (currentJob !== job || currentWorker !== worker) return;
      this.handleFatal(lane, worker, workerTimeoutError(job.type));
    }, this.requestTimeoutMs);
    job.timeoutTimer = timer;
    timer?.unref?.();
  }

  terminateWorkerWithin(worker) {
    if (!worker) return Promise.resolve();
    try { worker.unref?.(); } catch {}
    let termination;
    try {
      termination = Promise.resolve(worker.terminate?.());
    } catch (error) {
      termination = Promise.reject(error);
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) this.clearTimer(timer);
        resolve();
      };
      timer = this.setTimer(finish, this.terminationTimeoutMs);
      termination.then(finish, finish);
    });
  }

  handleMessage(lane, worker, message = {}) {
    const queryLane = lane === 'query';
    if ((queryLane ? worker !== this.queryWorker : worker !== this.worker) || !message) return;
    const job = queryLane ? this.activeQueryJob : this.activeJob;
    if (!job || job.id !== message.id) return;
    if (message.checkpoint === 'entry-command-begin' || message.checkpoint === 'load-entries-begin') {
      this.clearJobTimeout(job);
      if (message.checkpoint === 'load-entries-begin' && message.needsLegacyEntries === false) {
        job.writeTransfer.commandIndex = job.payload?.commands?.length || 0;
      }
      nextTurn().then(() => {
        try { this.sendNextWriteChunk(job, worker); } catch (error) {
          this.handleFatal(lane, worker, workerFailedError(error));
        }
      });
      return;
    }
    if (message.checkpoint === 'entry-command-chunk' || message.checkpoint === 'load-entries-chunk') {
      this.clearJobTimeout(job);
      nextTurn().then(() => {
        try { this.sendNextWriteChunk(job, worker); } catch (error) {
          this.handleFatal(lane, worker, workerFailedError(error));
        }
      });
      return;
    }
    if (message.checkpoint === 'migration-progress') {
      this.armJobTimeout(job, lane, worker);
      return;
    }
    if (message.checkpoint === 'entry-command-paused') {
      this.clearJobTimeout(job);
      const barrier = job.testWriteBarrier;
      try { barrier?.reached?.(); } catch (error) {
        this.handleFatal(lane, worker, workerFailedError(error));
        return;
      }
      Promise.resolve(barrier?.release).then(() => {
        if (this.activeJob !== job || this.worker !== worker) return;
        try {
          worker.postMessage({ id: job.id, type: 'testReleaseWriteBarrier' });
          this.armJobTimeout(job, 'write', worker);
        } catch (error) {
          this.handleFatal(lane, worker, workerFailedError(error));
        }
      }, (error) => this.handleFatal(lane, worker, workerFailedError(error)));
      return;
    }
    if (message.checkpoint === 'load-entries-result') {
      this.clearJobTimeout(job);
      const frame = message.payload?.frame;
      if (!(frame instanceof Uint8Array) || !frame.byteLength) {
        this.handleFatal(lane, worker, workerFailedError(new Error('Entry storage load result frame is invalid')));
        return;
      }
      job.testLoadResultObserver?.({
        byteLength: frame.byteLength,
        chunkComplete: message.payload.chunkComplete === true
      });
      job.loadResult.frames.push(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength));
      if (message.payload.chunkComplete === true) {
        const serializedEntries = job.loadResult.frames.length === 1
          ? job.loadResult.frames[0]
          : Buffer.concat(job.loadResult.frames);
        job.loadResult.entries.push(...deserialize(serializedEntries));
        job.loadResult.frames = [];
      }
      nextTurn().then(() => {
        if (this.activeJob !== job || this.worker !== worker) return;
        try {
          worker.postMessage({ id: job.id, type: 'loadEntriesResultAck' });
          this.armJobTimeout(job, 'write', worker);
        } catch (error) {
          this.handleFatal(lane, worker, workerFailedError(error));
        }
      });
      return;
    }
    if (message.checkpoint === 'candidates-selected') {
      this.clearJobTimeout(job);
      const barrier = job.testCandidateBarrier;
      try {
        barrier?.reached?.();
      } catch (error) {
        this.handleFatal(lane, worker, workerFailedError(error));
        return;
      }
      Promise.resolve(barrier?.release).then(() => {
        if (this.activeQueryJob !== job || this.queryWorker !== worker) return;
        try {
          worker.postMessage({ id: job.id, type: 'testReleaseCandidateBarrier' });
          this.armJobTimeout(job, 'query', worker);
        } catch (error) {
          this.handleFatal(lane, worker, workerFailedError(error));
        }
      }, (error) => this.handleFatal(lane, worker, workerFailedError(error)));
      return;
    }
    this.clearJobTimeout(job);
    if (queryLane) this.activeQueryJob = null;
    else this.activeJob = null;
    this.pending.delete(job.id);
    this.diagnostics.completedCallCount += 1;
    if (Object.hasOwn(this.diagnostics.completedCalls, job.type)) this.diagnostics.completedCalls[job.type] += 1;
    if (message.ok) {
      this.diagnostics.successfulCallCount += 1;
      if (Object.hasOwn(this.diagnostics.successfulCalls, job.type)) this.diagnostics.successfulCalls[job.type] += 1;
      if (job.type === 'applyEntryCommands') {
        for (const command of job.payload?.commands || []) {
          if (command?.method !== 'upsertEntries') continue;
          this.diagnostics.upsertCallCount += 1;
          this.diagnostics.upsertEntryCount += Array.isArray(command.args?.[0]) ? command.args[0].length : 0;
        }
      }
      job.resolve(job.type === 'loadEntries'
        ? { ...message.result, entries: job.loadResult?.entries || [] }
        : message.result);
    } else {
      const error = new Error(message.error?.message || 'Entry storage worker request failed');
      error.code = message.error?.code || 'ENTRY_QUERY_WORKER_FAILED';
      if (job.type === 'queryEntries' && error.code === 'ENTRY_QUERY_CURSOR_STALE') {
        this.diagnostics.canceledCallCount += 1;
        this.diagnostics.canceledCalls.queryEntries += 1;
      } else {
        this.diagnostics.failedCallCount += 1;
      }
      job.reject(error);
    }
    this.pump();
  }

  handleFatal(lane, worker, error) {
    const queryLane = lane === 'query';
    const currentWorker = queryLane ? this.queryWorker : this.worker;
    if (this.closed || (worker && worker !== currentWorker)) return;
    if (queryLane) this.queryWorker = null;
    else this.worker = null;
    const job = queryLane ? this.activeQueryJob : this.activeJob;
    this.clearJobTimeout(job);
    if (queryLane) this.activeQueryJob = null;
    else this.activeJob = null;
    if (job) job.writeTransfer = null;
    if (job) job.loadResult = null;
    const termination = this.terminateWorkerWithin(worker);
    if (job) {
      if (job.retries < 1 && (isWriteJob(job) || job.type === 'queryEntries'
        || job.type === 'queryShellAggregate' || job.type === 'flush')) {
        job.retries += 1;
        // A read submitted while this write was running can still be opening
        // its SQLite snapshot. Do not race that read with a cold worker retry.
        // Older readers and future queries stay independent of the writer.
        if (isWriteJob(job) && this.activeQueryJob?.id > job.id) job.waitForReader = this.activeQueryJob.id;
        this.queue.unshift(job);
      } else {
        this.pending.delete(job.id);
        this.diagnostics.completedCallCount += 1;
        this.diagnostics.failedCallCount += 1;
        if (Object.hasOwn(this.diagnostics.completedCalls, job.type)) this.diagnostics.completedCalls[job.type] += 1;
        job.reject(error);
      }
    }
    const restart = termination.finally(() => {
      if (queryLane && this.queryRestartPromise === restart) this.queryRestartPromise = null;
      if (!queryLane && this.restartPromise === restart) this.restartPromise = null;
      this.pump();
    });
    if (queryLane) this.queryRestartPromise = restart;
    else this.restartPromise = restart;
  }

  cancelQueuedQueries(error = workerClosedError()) {
    const kept = [];
    for (const job of this.queue) {
      if (job.type !== 'queryEntries' && job.type !== 'queryShellAggregate') {
        kept.push(job);
        continue;
      }
      this.pending.delete(job.id);
      job.reject(error);
    }
    this.queue = kept;
  }

  async cancelActiveQuery(error = workerClosedError()) {
    const job = this.activeQueryJob;
    if (!job) return;
    const worker = this.queryWorker;
    this.queryWorker = null;
    this.activeQueryJob = null;
    this.clearJobTimeout(job);
    this.pending.delete(job.id);
    job.reject(error);
    await this.terminateWorkerWithin(worker);
  }

  async restartForRepair(error = workerFailedError(new Error('Entry storage worker restarted for repair'))) {
    if (this.closed || this.closing) throw workerClosedError();
    const workers = [this.worker, this.queryWorker].filter(Boolean);
    this.worker = null;
    this.queryWorker = null;
    const jobs = [...this.pending.values()];
    for (const job of jobs) {
      this.clearJobTimeout(job);
      job.reject(error);
    }
    this.pending.clear();
    this.queue = [];
    this.activeJob = null;
    this.activeQueryJob = null;
    await Promise.all(workers.map((worker) => this.terminateWorkerWithin(worker)));
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const closedError = workerClosedError();
    this.cancelQueuedQueries(closedError);
    this.closePromise = (async () => {
      let failure = null;
      let deadlineTimer = null;
      const deadline = new Promise((_, reject) => {
        deadlineTimer = this.setTimer(() => reject(workerCloseTimeoutError()), this.closeDrainTimeoutMs);
      });
      const gracefulClose = (async () => {
        await this.cancelActiveQuery(closedError);
        await Promise.all([this.restartPromise, this.queryRestartPromise]);
        if (this.activeJob || this.queue.length) await this.enqueueInternal('close', null);
        else if (this.worker) {
          await new Promise((resolve, reject) => {
            const job = {
              id: this.nextJobId++, type: 'close', payload: null, retries: 0, consumerId: '',
              started: true, timeoutTimer: null, writeTransfer: null, loadResult: null, resolve, reject
            };
            this.activeJob = job;
            this.pending.set(job.id, job);
            try {
              this.worker.postMessage({ id: job.id, type: 'close', payload: null });
              this.armJobTimeout(job, 'write', this.worker);
            } catch (error) {
              this.handleFatal('write', this.worker, workerFailedError(error));
            }
          });
        }
      })();
      try {
        await Promise.race([gracefulClose, deadline]);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        if (deadlineTimer) this.clearTimer(deadlineTimer);
        this.closed = true;
        const workers = [this.worker, this.queryWorker].filter(Boolean);
        this.worker = null;
        this.queryWorker = null;
        this.clearJobTimeout(this.activeJob);
        this.clearJobTimeout(this.activeQueryJob);
        for (const job of this.pending.values()) {
          this.clearJobTimeout(job);
          job.reject(failure || closedError);
        }
        this.pending.clear();
        this.queue = [];
        this.activeJob = null;
        this.activeQueryJob = null;
        await Promise.all(workers.map((worker) => this.terminateWorkerWithin(worker)));
      }
    })();
    return this.closePromise;
  }
}

module.exports = { EntryQueryWorker };
