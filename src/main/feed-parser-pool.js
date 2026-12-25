const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Worker } = require('node:worker_threads');

const DEFAULT_POOL_SIZE = Math.max(1, Math.min(2, os.availableParallelism?.() || os.cpus().length || 1));
const MAX_POOL_SIZE = 2;
const DEFAULT_QUEUE_CAPACITY = 32;
const MAX_QUEUE_CAPACITY = 256;
const MAX_ADMISSION_WAITERS = 256;
const DEFAULT_CLOSE_TIMEOUT_MS = 1000;
const DEFAULT_PENDING_BYTES_PER_WORKER = 32 * 1024 * 1024;
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const MAX_RESULT_CHUNK_BYTES = 64 * 1024;
const MAX_RESULT_RECORD_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_RESULT_BYTES = 64 * 1024 * 1024;
const MAX_RESULT_ENTRIES = 10_000;
const DEFAULT_WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 512,
  maxYoungGenerationSizeMb: 128,
  stackSizeMb: 4
});

function boundedInteger(value, fallback, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed === 0) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(parsed)));
}

function abortError() {
  const error = new Error('Feed request aborted');
  error.name = 'AbortError';
  return error;
}

function admissionFullError() {
  return Object.assign(new Error('Feed parser admission queue is full'), { code: 'FEED_PARSER_ADMISSION_FULL' });
}

function protocolError(message) {
  return Object.assign(new Error(message || 'Feed parser worker protocol error'), {
    code: 'FEED_PARSER_PROTOCOL_ERROR'
  });
}

function taskBodyFootprint(payload, transferList = []) {
  const transferred = new Set(transferList.filter((value) => value instanceof ArrayBuffer));
  const body = payload?.fetched?.body ?? payload?.body;
  if (body instanceof ArrayBuffer) {
    return { byteSize: body.byteLength, releasesOnDispatch: transferred.has(body) };
  }
  const text = payload?.fetched?.text ?? payload?.text;
  return {
    byteSize: typeof text === 'string' ? Buffer.byteLength(text) : 0,
    releasesOnDispatch: false
  };
}

function deserializeError(value = {}) {
  const error = new Error(value.message || 'Feed parser worker failed');
  error.name = value.name || 'Error';
  for (const key of ['code', 'status', 'retryAfterMs', 'feedCandidates']) {
    if (value[key] !== undefined) error[key] = value[key];
  }
  return error;
}

function terminateWorker(worker) {
  if (!worker) return Promise.resolve();
  try {
    worker.unref?.();
  } catch {
    // Termination is still attempted below.
  }
  try {
    return Promise.resolve(worker.terminate?.());
  } catch (error) {
    return Promise.reject(error);
  }
}

function terminateWorkerWithin(worker, timeoutMs) {
  const termination = terminateWorker(worker);
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    termination.then(finish, finish);
  });
}

class FeedParserPool {
  constructor(size = DEFAULT_POOL_SIZE, options = {}) {
    if (size && typeof size === 'object') {
      options = size;
      size = options.size ?? DEFAULT_POOL_SIZE;
    }
    this.workerPath = options.workerPath || path.join(__dirname, 'feed-parser-worker.js');
    this.workerFactory = typeof options.workerFactory === 'function'
      ? options.workerFactory
      : () => new Worker(this.workerPath, { resourceLimits: DEFAULT_WORKER_RESOURCE_LIMITS });
    this.queue = [];
    this.admissionWaiters = [];
    this.byteAdmissionWaiters = [];
    this.admissions = new Set();
    this.pendingBytes = 0;
    this.nextId = 1;
    this.closed = false;
    this.closePromise = null;
    this.dispatching = false;
    // This caps all admitted work, including tasks currently running in a slot.
    this.maxQueue = boundedInteger(options.maxQueue, DEFAULT_QUEUE_CAPACITY, MAX_QUEUE_CAPACITY);
    this.maxWaiters = boundedInteger(options.maxWaiters, MAX_ADMISSION_WAITERS, MAX_ADMISSION_WAITERS);
    this.closeTimeoutMs = boundedInteger(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS, 30_000);
    const slotCount = boundedInteger(size, 1, MAX_POOL_SIZE);
    this.maxPendingBytesPerWorker = boundedInteger(
      options.maxPendingBytesPerWorker,
      DEFAULT_PENDING_BYTES_PER_WORKER,
      MAX_PENDING_BYTES
    );
    this.maxPendingBytes = boundedInteger(
      options.maxPendingBytes,
      this.maxPendingBytesPerWorker * slotCount,
      MAX_PENDING_BYTES
    );
    this.slots = Array.from({ length: slotCount }, () => ({ worker: null, task: null }));
  }

  byteLimitFor(maxConcurrency) {
    const concurrency = [
      boundedInteger(maxConcurrency, this.slots.length, this.slots.length),
      ...this.activeTasks().map((task) => task.maxConcurrency),
      ...this.queue.map((task) => task.maxConcurrency),
      ...this.admissionWaiters.map((task) => task.maxConcurrency),
      ...[...this.admissions].map((admission) => admission.maxConcurrency)
    ].reduce((limit, value) => Math.min(limit, value), this.slots.length);
    return Math.min(this.maxPendingBytes, this.maxPendingBytesPerWorker * concurrency);
  }

  canReserveBytes(byteSize, maxConcurrency) {
    return this.pendingBytes + byteSize <= this.byteLimitFor(maxConcurrency);
  }

  reserveBytes(byteSize, maxConcurrency) {
    const admission = {
      byteSize,
      maxConcurrency: boundedInteger(maxConcurrency, this.slots.length, this.slots.length),
      claimed: false,
      released: false,
      release: () => this.releaseAdmission(admission)
    };
    Object.defineProperty(admission, 'pool', { value: this });
    this.pendingBytes += byteSize;
    this.admissions.add(admission);
    return admission;
  }

  releaseAdmission(admission) {
    if (!admission || admission.pool !== this || admission.released) return;
    admission.released = true;
    this.admissions.delete(admission);
    this.pendingBytes = Math.max(0, this.pendingBytes - admission.byteSize);
    this.admitWaitingBytes();
  }

  claimAdmission(admission, byteSize, maxConcurrency) {
    if (!admission || admission.pool !== this || admission.released || admission.claimed) {
      throw admissionFullError();
    }
    if (byteSize > admission.byteSize) {
      admission.release();
      throw admissionFullError();
    }
    admission.claimed = true;
    if (byteSize < admission.byteSize) {
      this.pendingBytes -= admission.byteSize - byteSize;
      admission.byteSize = byteSize;
      this.admitWaitingBytes();
    }
    return admission;
  }

  acquire({ signal, timeoutMs, byteSize = 0, maxConcurrency } = {}) {
    if (this.closed) return Promise.reject(Object.assign(new Error('Feed parser pool is closed'), { code: 'FEED_PARSER_POOL_CLOSED' }));
    if (signal?.aborted) return Promise.reject(abortError());
    const requestedBytes = Math.max(0, Math.floor(Number(byteSize) || 0));
    const concurrency = boundedInteger(maxConcurrency, this.slots.length, this.slots.length);
    if (requestedBytes > this.byteLimitFor(concurrency)) return Promise.reject(admissionFullError());
    if (!this.byteAdmissionWaiters.length && this.canReserveBytes(requestedBytes, concurrency)) {
      return Promise.resolve(this.reserveBytes(requestedBytes, concurrency));
    }
    if (this.admissionWaiters.length + this.byteAdmissionWaiters.length >= this.maxWaiters) {
      return Promise.reject(admissionFullError());
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        byteSize: requestedBytes,
        maxConcurrency: concurrency,
        signal,
        resolve,
        reject,
        timer: null,
        settled: false
      };
      waiter.finish = (error, admission) => {
        if (waiter.settled) return;
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        signal?.removeEventListener?.('abort', waiter.onAbort);
        if (error) reject(error);
        else resolve(admission);
      };
      waiter.onAbort = () => {
        const index = this.byteAdmissionWaiters.indexOf(waiter);
        if (index >= 0) this.byteAdmissionWaiters.splice(index, 1);
        waiter.finish(abortError());
        this.admitWaitingBytes();
      };
      const delay = Number(timeoutMs);
      if (Number.isFinite(delay) && delay > 0) {
        waiter.timer = setTimeout(() => {
          const index = this.byteAdmissionWaiters.indexOf(waiter);
          if (index >= 0) this.byteAdmissionWaiters.splice(index, 1);
          const error = abortError();
          error.code = 'FEED_PARSER_TIMEOUT';
          waiter.finish(error);
          this.admitWaitingBytes();
        }, delay);
      }
      signal?.addEventListener?.('abort', waiter.onAbort, { once: true });
      this.byteAdmissionWaiters.push(waiter);
      if (signal?.aborted) waiter.onAbort();
    });
  }

  admitWaitingBytes() {
    while (!this.closed && this.byteAdmissionWaiters.length) {
      const waiter = this.byteAdmissionWaiters[0];
      if (waiter.settled) {
        this.byteAdmissionWaiters.shift();
        continue;
      }
      if (!this.canReserveBytes(waiter.byteSize, waiter.maxConcurrency)) break;
      this.byteAdmissionWaiters.shift();
      waiter.finish(null, this.reserveBytes(waiter.byteSize, waiter.maxConcurrency));
    }
  }

  run(payload, {
    signal,
    timeoutMs,
    transferList,
    maxConcurrency,
    waitForCapacity = false,
    admission,
    beforeResultChunk,
    onResultRecordDecoded
  } = {}) {
    if (this.closed) {
      admission?.release?.();
      return Promise.reject(Object.assign(new Error('Feed parser pool is closed'), { code: 'FEED_PARSER_POOL_CLOSED' }));
    }
    if (signal?.aborted) {
      admission?.release?.();
      return Promise.reject(abortError());
    }
    const normalizedTransferList = Array.isArray(transferList) ? transferList : [];
    const footprint = taskBodyFootprint(payload, normalizedTransferList);
    const waitsForAdmission = this.admissionWaiters.length || !this.hasCapacity();
    if (waitsForAdmission && !waitForCapacity) {
      admission?.release?.();
      return Promise.reject(Object.assign(new Error('Feed parser queue is full'), { code: 'FEED_PARSER_QUEUE_FULL' }));
    }
    if (waitsForAdmission && this.admissionWaiters.length + this.byteAdmissionWaiters.length >= this.maxWaiters) {
      admission?.release?.();
      return Promise.reject(admissionFullError());
    }
    let taskAdmission = null;
    try {
      if (admission) {
        taskAdmission = this.claimAdmission(admission, footprint.byteSize, maxConcurrency);
      } else if (footprint.byteSize) {
        if (this.byteAdmissionWaiters.length || !this.canReserveBytes(footprint.byteSize, maxConcurrency)) {
          return Promise.reject(waitForCapacity
            ? admissionFullError()
            : Object.assign(new Error('Feed parser queue is full'), { code: 'FEED_PARSER_QUEUE_FULL' }));
        }
        taskAdmission = this.reserveBytes(footprint.byteSize, maxConcurrency);
      }
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const task = {
        id: this.nextId++,
        payload,
        resolve,
        reject,
        signal,
        transferList: normalizedTransferList,
        admission: taskAdmission,
        releasesAdmissionOnDispatch: footprint.releasesOnDispatch,
        maxConcurrency: boundedInteger(maxConcurrency, this.slots.length, this.slots.length),
        beforeResultChunk: typeof beforeResultChunk === 'function' ? beforeResultChunk : null,
        onResultRecordDecoded: typeof onResultRecordDecoded === 'function' ? onResultRecordDecoded : null,
        settled: false,
        slot: null,
        timer: null,
        stream: null
      };
      task.cancel = (error) => {
        if (task.settled) return;
        if (task.slot) this.replaceWorker(task.slot, error);
        else {
          for (const pending of [this.queue, this.admissionWaiters]) {
            const index = pending.indexOf(task);
            if (index >= 0) pending.splice(index, 1);
          }
          this.finishTask(task, error);
          this.dispatch();
        }
      };
      task.onAbort = () => task.cancel(abortError());
      signal?.addEventListener?.('abort', task.onAbort, { once: true });
      if (signal?.aborted) {
        this.finishTask(task, abortError());
        return;
      }
      const delay = Number(timeoutMs);
      if (Number.isFinite(delay) && delay > 0) {
        task.timer = setTimeout(() => {
          const error = abortError();
          error.code = 'FEED_PARSER_TIMEOUT';
          task.cancel(error);
        }, delay);
      }
      if (waitsForAdmission) this.admissionWaiters.push(task);
      else this.queue.push(task);
      this.dispatch();
    });
  }

  activeTasks() {
    return this.slots.map((slot) => slot.task).filter(Boolean);
  }

  hasCapacity() {
    return this.queue.length + this.activeTasks().length < this.maxQueue;
  }

  admitWaitingTasks() {
    while (this.hasCapacity() && this.admissionWaiters.length) {
      const task = this.admissionWaiters.shift();
      if (!task.settled) this.queue.push(task);
    }
  }

  canDispatch(task) {
    const active = this.activeTasks();
    const concurrency = active.reduce(
      (limit, running) => Math.min(limit, running.maxConcurrency),
      task.maxConcurrency
    );
    return active.length < concurrency;
  }

  spawn(slot) {
    if (this.closed) return;
    const worker = this.workerFactory();
    slot.worker = worker;
    worker.on('message', (message) => this.handleWorkerMessage(slot, worker, message));
    worker.on('messageerror', (error) => this.replaceWorker(slot, error, worker));
    worker.on('error', (error) => this.replaceWorker(slot, error, worker));
    worker.on('exit', (code) => {
      if (slot.worker !== worker || this.closed) return;
      this.replaceWorker(slot, new Error(`Feed parser worker exited with code ${code}`), worker);
    });
    worker.unref?.();
  }

  handleWorkerMessage(slot, worker, message) {
    if (slot.worker !== worker || !slot.task || message?.id !== slot.task.id) return;
    const task = slot.task;
    if (Object.hasOwn(message, 'error')) {
      if (message.type || Object.hasOwn(message, 'result')) {
        this.replaceWorker(slot, protocolError('Invalid feed parser error frame'), worker);
        return;
      }
      this.completeWorkerTask(slot, worker, deserializeError(message.error));
      return;
    }
    if (!message.type && Object.hasOwn(message, 'result')) {
      this.replaceWorker(slot, protocolError('Unbounded legacy feed parser result frame'), worker);
      return;
    }
    if (message.type === 'start') {
      const entryCount = Number(message.entryCount);
      if (task.stream || !Number.isSafeInteger(entryCount) || entryCount < 0
        || entryCount > MAX_RESULT_ENTRIES) {
        this.replaceWorker(slot, protocolError('Invalid feed parser start frame'), worker);
        return;
      }
      task.stream = {
        metadata: null,
        entries: new Array(entryCount),
        entryCount,
        resultBytes: 0,
        nextRecordIndex: 0,
        currentRecord: null,
        awaitingAck: null
      };
      return;
    }
    if (message.type === 'record-start') {
      const stream = task.stream;
      const expectedKind = stream?.nextRecordIndex === 0 ? 'metadata' : 'entry';
      const expectedIndex = stream?.nextRecordIndex === 0 ? 0 : stream.nextRecordIndex - 1;
      const byteLength = Number(message.byteLength);
      const chunkCount = Number(message.chunkCount);
      if (!stream || stream.awaitingAck || stream.currentRecord
        || stream.nextRecordIndex > stream.entryCount || message.kind !== expectedKind
        || message.index !== expectedIndex
        || !Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > MAX_RESULT_RECORD_BYTES
        || !Number.isSafeInteger(chunkCount) || chunkCount !== Math.ceil(byteLength / MAX_RESULT_CHUNK_BYTES)
        || stream.resultBytes + byteLength > MAX_TOTAL_RESULT_BYTES) {
        this.replaceWorker(slot, protocolError('Invalid feed parser record start frame'), worker);
        return;
      }
      stream.resultBytes += byteLength;
      stream.currentRecord = {
        kind: message.kind,
        index: message.index,
        byteLength,
        chunkCount,
        nextChunkIndex: 0,
        receivedBytes: 0,
        bytes: new Uint8Array(byteLength),
        value: null
      };
      return;
    }
    if (message.type === 'record-chunk') {
      const stream = task.stream;
      const current = stream?.currentRecord;
      const body = message.body;
      const expectedLength = current
        ? Math.min(MAX_RESULT_CHUNK_BYTES, current.byteLength - current.receivedBytes)
        : 0;
      if (!stream || !current || stream.awaitingAck
        || message.kind !== current.kind || message.index !== current.index
        || message.chunkIndex !== current.nextChunkIndex
        || !(body instanceof ArrayBuffer) || body.byteLength < 1
        || body.byteLength > MAX_RESULT_CHUNK_BYTES || body.byteLength !== expectedLength) {
        this.replaceWorker(slot, protocolError('Invalid feed parser record chunk frame'), worker);
        return;
      }
      current.bytes.set(new Uint8Array(body), current.receivedBytes);
      current.receivedBytes += body.byteLength;
      current.nextChunkIndex += 1;
      const acknowledgement = {
        kind: message.kind,
        index: message.index,
        chunkIndex: message.chunkIndex
      };
      stream.awaitingAck = acknowledgement;
      this.acknowledgeResultChunk(slot, worker, task, stream, acknowledgement, message);
      return;
    }
    if (message.type === 'record-end') {
      const stream = task.stream;
      const current = stream?.currentRecord;
      if (!stream || !current || stream.awaitingAck || current.value === null
        || message.kind !== current.kind || message.index !== current.index
        || message.byteLength !== current.byteLength || message.chunkCount !== current.chunkCount) {
        this.replaceWorker(slot, protocolError('Invalid feed parser record end frame'), worker);
        return;
      }
      if (current.kind === 'metadata') stream.metadata = current.value;
      else stream.entries[current.index] = current.value;
      stream.currentRecord = null;
      stream.nextRecordIndex += 1;
      return;
    }
    if (message.type === 'done') {
      const stream = task.stream;
      if (!stream || stream.awaitingAck || stream.currentRecord || !stream.metadata
        || stream.nextRecordIndex !== stream.entryCount + 1
        || (message.entryCount !== undefined && message.entryCount !== stream.entryCount)) {
        this.replaceWorker(slot, protocolError('Invalid feed parser done frame'), worker);
        return;
      }
      this.completeWorkerTask(slot, worker, null, { ...stream.metadata, entries: stream.entries });
      return;
    }
    this.replaceWorker(slot, protocolError('Unknown feed parser worker frame'), worker);
  }

  acknowledgeResultChunk(slot, worker, task, stream, acknowledgement, message) {
    setImmediate(async () => {
      if (!this.isCurrentResultChunk(slot, worker, task, stream, acknowledgement)) return;
      try {
        await task.beforeResultChunk?.({
          kind: acknowledgement.kind,
          index: acknowledgement.index,
          chunkIndex: acknowledgement.chunkIndex,
          byteLength: message.body.byteLength,
          workerSentAt: Number.isFinite(message.workerSentAt) ? message.workerSentAt : null,
          deliveryDelayMs: Number.isFinite(message.workerSentAt)
            ? Math.max(0, Date.now() - message.workerSentAt)
            : null
        });
      } catch (error) {
        if (this.isCurrentResultChunk(slot, worker, task, stream, acknowledgement)) {
          this.replaceWorker(slot, error, worker);
        }
        return;
      }
      if (!this.isCurrentResultChunk(slot, worker, task, stream, acknowledgement)) return;
      const current = stream.currentRecord;
      if (!current || current.kind !== acknowledgement.kind || current.index !== acknowledgement.index) {
        this.replaceWorker(slot, protocolError('Feed parser record changed before ACK'), worker);
        return;
      }
      if (current.nextChunkIndex === current.chunkCount) {
        if (current.receivedBytes !== current.byteLength) {
          this.replaceWorker(slot, protocolError('Feed parser record length mismatch'), worker);
          return;
        }
        let decodeMs;
        let parseMs;
        let totalMs;
        try {
          const decodeStartedAt = performance.now();
          const decoded = new TextDecoder('utf-8', { fatal: true }).decode(current.bytes);
          const parseStartedAt = performance.now();
          decodeMs = parseStartedAt - decodeStartedAt;
          current.value = JSON.parse(decoded);
          const parsedAt = performance.now();
          parseMs = parsedAt - parseStartedAt;
          totalMs = parsedAt - decodeStartedAt;
        } catch {
          this.replaceWorker(slot, protocolError('Feed parser record is not valid JSON'), worker);
          return;
        }
        if (!current.value || typeof current.value !== 'object' || Array.isArray(current.value)
          || (current.kind === 'metadata' && Object.hasOwn(current.value, 'entries'))) {
          this.replaceWorker(slot, protocolError('Feed parser record JSON is not a valid object'), worker);
          return;
        }
        try {
          await task.onResultRecordDecoded?.({
            taskId: task.id,
            kind: current.kind,
            index: current.index,
            byteLength: current.byteLength,
            decodeMs,
            parseMs,
            totalMs
          });
        } catch (error) {
          if (this.isCurrentResultChunk(slot, worker, task, stream, acknowledgement)) {
            this.replaceWorker(slot, error, worker);
          }
          return;
        }
      }
      stream.awaitingAck = null;
      try {
        worker.postMessage({
          id: task.id,
          type: 'ack',
          kind: acknowledgement.kind,
          index: acknowledgement.index,
          chunkIndex: acknowledgement.chunkIndex
        });
      } catch (error) {
        this.replaceWorker(slot, error, worker);
      }
    });
  }

  isCurrentResultChunk(slot, worker, task, stream, acknowledgement) {
    return !this.closed && slot.worker === worker && slot.task === task && !task.settled
      && task.stream === stream && stream.awaitingAck === acknowledgement;
  }

  completeWorkerTask(slot, worker, error, result) {
    if (slot.worker !== worker || !slot.task) return;
    const task = slot.task;
    slot.task = null;
    task.slot = null;
    this.finishTask(task, error, result);
    try {
      worker.unref?.();
    } catch (unrefError) {
      this.replaceWorker(slot, unrefError, worker);
    }
    this.dispatch();
  }

  replaceWorker(slot, error, expectedWorker = slot.worker) {
    if (slot.worker !== expectedWorker) return;
    const worker = slot.worker;
    const task = slot.task;
    slot.worker = null;
    slot.task = null;
    if (task) {
      task.slot = null;
      this.finishTask(task, error instanceof Error ? error : new Error(String(error || 'Feed parser worker failed')));
    }
    terminateWorker(worker).catch(() => {});
    if (!this.closed) this.dispatch();
  }

  finishTask(task, error, result) {
    if (task.settled) return;
    task.settled = true;
    task.admission?.release();
    task.admission = null;
    task.stream = null;
    if (task.timer) clearTimeout(task.timer);
    task.signal?.removeEventListener?.('abort', task.onAbort);
    if (error) task.reject(error);
    else task.resolve(result);
  }

  dispatch() {
    if (this.closed || this.dispatching) return;
    this.dispatching = true;
    try {
      this.admitWaitingTasks();
      let madeProgress;
      do {
        this.admitWaitingTasks();
        madeProgress = false;
        for (const slot of this.slots) {
          if (slot.task) continue;
          const candidate = this.queue.find((task) => !task.settled);
          if (!candidate || !this.canDispatch(candidate)) continue;
          let task;
          while ((task = this.queue.shift())?.settled) task = null;
          if (!task) continue;
          madeProgress = true;
          slot.task = task;
          task.slot = slot;
          try {
            if (!slot.worker) this.spawn(slot);
            if (!slot.worker) throw Object.assign(new Error('Feed parser pool is closed'), { code: 'FEED_PARSER_POOL_CLOSED' });
            slot.worker.ref?.();
            slot.worker.postMessage({ id: task.id, payload: task.payload }, task.transferList);
            if (task.releasesAdmissionOnDispatch) {
              task.admission?.release();
              task.admission = null;
            }
          } catch (error) {
            this.replaceWorker(slot, error);
          }
        }
      } while (madeProgress && this.queue.length && this.slots.some((slot) => !slot.task));
    } finally {
      this.dispatching = false;
      const nextTask = this.queue.find((task) => !task.settled);
      if (!this.closed && this.slots.some((slot) => !slot.task)
        && ((this.admissionWaiters.length && this.hasCapacity()) || (nextTask && this.canDispatch(nextTask)))) {
        queueMicrotask(() => this.dispatch());
      }
    }
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const error = Object.assign(new Error('Feed parser pool is closed'), { code: 'FEED_PARSER_POOL_CLOSED' });
    for (const task of this.queue.splice(0)) this.finishTask(task, error);
    for (const task of this.admissionWaiters.splice(0)) this.finishTask(task, error);
    for (const waiter of this.byteAdmissionWaiters.splice(0)) waiter.finish(error);
    for (const admission of [...this.admissions]) admission.release();
    const terminations = this.slots.map((slot) => {
      const worker = slot.worker;
      const task = slot.task;
      slot.worker = null;
      slot.task = null;
      if (task) {
        task.slot = null;
        this.finishTask(task, error);
      }
      return terminateWorkerWithin(worker, this.closeTimeoutMs);
    });
    this.closePromise = Promise.allSettled(terminations).then(() => undefined);
    return this.closePromise;
  }
}

let pool = null;
let poolEnabled = true;
let poolClosePromise = null;

function closedPoolError() {
  return Object.assign(new Error('Feed parser pool is closed'), { code: 'FEED_PARSER_POOL_CLOSED' });
}

function parseFeedInWorker(payload, options) {
  if (!poolEnabled) return Promise.reject(closedPoolError());
  pool ||= new FeedParserPool();
  return pool.run(payload, options);
}

function acquireFeedParserAdmission(options) {
  if (!poolEnabled) return Promise.reject(closedPoolError());
  pool ||= new FeedParserPool();
  return pool.acquire(options);
}

function closeFeedParserPool() {
  poolEnabled = false;
  if (poolClosePromise) return poolClosePromise;
  const active = pool;
  pool = null;
  poolClosePromise = Promise.resolve()
    .then(() => active?.close())
    .finally(() => {
      poolClosePromise = null;
    });
  return poolClosePromise;
}

async function enableFeedParserPool() {
  while (poolClosePromise) await poolClosePromise;
  poolEnabled = true;
}

module.exports = {
  FeedParserPool,
  parseFeedInWorker,
  acquireFeedParserAdmission,
  closeFeedParserPool,
  enableFeedParserPool
};
