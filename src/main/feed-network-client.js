const path = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  cancelWebReaderSafely,
  cancelWebStreamSafely,
  responseStreamTracker
} = require('./response-stream-guard');

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const DEFAULT_PROXY_CHUNK_BYTES = 64 * 1024;
const MAX_PROXY_CHUNK_BYTES = 256 * 1024;
const DEFAULT_CLOSE_TIMEOUT_MS = 1_000;
const RESPONSE_HEADER_NAMES = new Set([
  'cache-control',
  'content-encoding',
  'content-length',
  'content-type',
  'date',
  'etag',
  'expires',
  'last-modified',
  'location',
  'retry-after',
  'vary'
]);

function boundedInteger(value, fallback, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(parsed)));
}

function abortError(message = 'The operation was aborted', code = 'ABORT_ERR') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = code;
  return error;
}

function closedError() {
  return Object.assign(new Error('Feed network client is closed'), { code: 'FEED_NETWORK_CLIENT_CLOSED' });
}

function protocolError(message) {
  return Object.assign(new Error(message || 'Feed network worker protocol error'), {
    code: 'FEED_NETWORK_PROTOCOL_ERROR'
  });
}

function workerFailureError(error, code = 'FEED_NETWORK_WORKER_FAILED') {
  if (error instanceof Error && error.code) return error;
  const failure = error instanceof Error ? error : new Error(String(error || 'Feed network worker failed'));
  failure.code = code;
  return failure;
}

function serializeError(error) {
  const value = {
    name: error?.name || 'Error',
    message: error?.message || String(error)
  };
  for (const key of ['code', 'status', 'retryAfterMs', 'location']) {
    if (error?.[key] !== undefined) value[key] = error[key];
  }
  return value;
}

function deserializeError(value = {}) {
  const error = new Error(value.message || 'Feed network request failed');
  error.name = value.name || 'Error';
  for (const key of ['code', 'status', 'retryAfterMs', 'location']) {
    if (value[key] !== undefined) error[key] = value[key];
  }
  return error;
}

function normalizeHeaders(headers = {}) {
  const result = {};
  let entries = [];
  if (headers && typeof headers.entries === 'function') entries = [...headers.entries()];
  else if (headers && typeof headers === 'object') entries = Object.entries(headers);
  for (const [name, value] of entries) {
    const normalizedName = String(name);
    const normalizedValue = Array.isArray(value) ? value.join(', ') : String(value ?? '');
    if (!normalizedName || /[\r\n]/.test(normalizedName) || /[\r\n]/.test(normalizedValue)) {
      throw Object.assign(new Error('Invalid network request header'), { code: 'NETWORK_HEADER_INVALID' });
    }
    result[normalizedName] = normalizedValue;
  }
  return result;
}

function responseHeaderEntries(headers) {
  if (!headers) return [];
  let entries;
  if (typeof headers.entries === 'function') {
    entries = [...headers.entries()];
  } else if (typeof headers.forEach === 'function') {
    entries = [];
    headers.forEach((value, name) => entries.push([String(name).toLowerCase(), String(value ?? '')]));
  } else if (typeof headers === 'object') {
    entries = Object.entries(headers);
  } else return [];
  return entries
    .map(([name, value]) => [
      String(name).toLowerCase(),
      Array.isArray(value) ? value.join(', ') : String(value ?? '')
    ])
    .filter(([name]) => RESPONSE_HEADER_NAMES.has(name));
}

function exactArrayBuffer(value) {
  const view = Buffer.isBuffer(value)
    ? value
    : value instanceof Uint8Array
      ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      : value instanceof ArrayBuffer
        ? Buffer.from(value)
        : Buffer.from(value || '');
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

function bodyReader(body) {
  if (!body) {
    return { next: async () => ({ done: true }), cancel: async () => {} };
  }
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    return {
      next: () => reader.read(),
      cancel: (reason) => cancelWebReaderSafely(reader, reason, body)
    };
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    const iterator = body[Symbol.asyncIterator]();
    return {
      next: () => iterator.next(),
      cancel: async (reason) => {
        // The operation already propagates `reason` through the worker protocol.
        // Passing it to destroy() would emit an unhandled Node stream error when
        // cancellation happens before an iterator read installs its listener.
        body.destroy?.();
        await iterator.return?.();
      }
    };
  }
  throw protocolError('Proxy response body is not streamable');
}

function terminateWithin(worker, timeoutMs) {
  if (!worker) return Promise.resolve();
  let termination;
  try {
    worker.unref?.();
    termination = Promise.resolve(worker.terminate?.());
  } catch (error) {
    termination = Promise.reject(error);
  }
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

class FeedNetworkClient {
  constructor(options = {}) {
    this.workerPath = options.workerPath || path.join(__dirname, 'feed-network-worker.js');
    this.workerFactory = typeof options.workerFactory === 'function'
      ? options.workerFactory
      : () => new Worker(this.workerPath, {
        resourceLimits: {
          maxOldGenerationSizeMb: 128,
          maxYoungGenerationSizeMb: 32,
          stackSizeMb: 4
        }
      });
    this.systemProxyTransport = options.systemProxyTransport || null;
    this.proxyChunkBytes = boundedInteger(
      options.proxyChunkBytes,
      DEFAULT_PROXY_CHUNK_BYTES,
      MAX_PROXY_CHUNK_BYTES
    );
    this.closeTimeoutMs = boundedInteger(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS, 30_000);
    this.worker = null;
    this.workerGeneration = 0;
    this.nextRequestId = 1;
    this.pending = new Map();
    this.proxyOperations = new Map();
    this.closed = false;
    this.closePromise = null;
  }

  ensureWorker() {
    if (this.closed) throw closedError();
    if (this.worker) return this.worker;
    const worker = this.workerFactory(this.workerPath);
    const generation = ++this.workerGeneration;
    this.worker = worker;
    worker.on('message', (message) => this.handleWorkerMessage(worker, generation, message));
    worker.on('messageerror', (error) => this.handleWorkerFailure(worker, generation, error));
    worker.on('error', (error) => this.handleWorkerFailure(worker, generation, error));
    worker.on('exit', (code) => {
      if (this.worker !== worker || this.closed) return;
      this.handleWorkerFailure(
        worker,
        generation,
        Object.assign(new Error(`Feed network worker exited with code ${code}`), {
          code: 'FEED_NETWORK_WORKER_EXIT'
        })
      );
    });
    worker.unref?.();
    return worker;
  }

  fetchBounded(options = {}) {
    if (this.closed) return Promise.reject(closedError());
    if (options.signal?.aborted) return Promise.reject(abortError());
    const method = String(options.method || 'GET').toUpperCase();
    const maxDecodedBytes = boundedInteger(
      options.maxDecodedBytes,
      DEFAULT_MAX_BODY_BYTES,
      MAX_BODY_BYTES
    );
    const maxEncodedBytes = boundedInteger(
      options.maxEncodedBytes,
      maxDecodedBytes,
      MAX_BODY_BYTES
    );
    const timeoutMs = boundedInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    let headers;
    try {
      headers = normalizeHeaders(options.headers);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const task = {
        id: this.nextRequestId++,
        payload: {
          type: 'request',
          id: 0,
          url: String(options.url || ''),
          method,
          headers,
          policy: options.policy || {},
          maxDecodedBytes,
          maxEncodedBytes,
          acquireBodyAdmission: typeof options.acquireBodyAdmission === 'function',
          useSystemProxy: !!this.systemProxyTransport
        },
        signal: options.signal,
        acquireBodyAdmission: typeof options.acquireBodyAdmission === 'function'
          ? options.acquireBodyAdmission
          : null,
        parserAdmission: null,
        resolve,
        reject,
        timer: null,
        onAbort: null,
        settled: false,
        headersReceived: false,
        attempts: 0,
        worker: null,
        generation: 0,
        proxyOperationKeys: new Set()
      };
      task.payload.id = task.id;
      task.onAbort = () => this.cancelTask(task, abortError());
      task.signal?.addEventListener?.('abort', task.onAbort, { once: true });
      task.timer = setTimeout(() => {
        this.cancelTask(task, abortError('Feed network request timed out', 'FEED_NETWORK_TIMEOUT'));
      }, timeoutMs);
      this.pending.set(task.id, task);
      if (task.signal?.aborted) {
        task.onAbort();
        return;
      }
      this.dispatchTask(task);
    });
  }

  dispatchTask(task) {
    if (task.settled) return;
    let worker;
    try {
      worker = this.ensureWorker();
      worker.ref?.();
      task.worker = worker;
      task.generation = this.workerGeneration;
      task.attempts += 1;
      worker.postMessage(task.payload);
    } catch (error) {
      const failedWorker = worker || this.worker;
      if (failedWorker) this.handleWorkerFailure(failedWorker, task.generation || this.workerGeneration, error);
      else this.finishTask(task, workerFailureError(error));
    }
  }

  finishTask(task, error, result) {
    if (!task || task.settled) return;
    task.settled = true;
    this.pending.delete(task.id);
    clearTimeout(task.timer);
    task.signal?.removeEventListener?.('abort', task.onAbort);
    this.cancelTaskProxyOperations(task);
    if (error) {
      task.parserAdmission?.release?.();
      task.parserAdmission = null;
      task.reject(error);
    } else {
      const parserAdmission = task.parserAdmission;
      task.parserAdmission = null;
      task.resolve({ ...result, parserAdmission });
    }
    if (!this.pending.size) this.worker?.unref?.();
  }

  cancelTask(task, error) {
    if (!task || task.settled) return;
    try {
      task.worker?.postMessage({ type: 'cancel', id: task.id });
    } catch {}
    this.finishTask(task, error);
  }

  handleWorkerMessage(worker, generation, message = {}) {
    if (this.worker !== worker || generation !== this.workerGeneration) return;
    if (message.type?.startsWith('proxy-')) {
      this.handleProxyMessage(worker, generation, message);
      return;
    }
    const task = this.pending.get(message.id);
    if (!task || task.worker !== worker || task.generation !== generation || task.settled) return;
    if (message.type === 'response-headers') {
      task.headersReceived = true;
      return;
    }
    if (message.type === 'body-admission') {
      this.handleBodyAdmission(task, message.metadata);
      return;
    }
    if (message.type === 'error') {
      this.finishTask(task, deserializeError(message.error));
      return;
    }
    if (message.type === 'result') {
      if (!(message.result?.body instanceof ArrayBuffer)) {
        this.finishTask(task, protocolError('Feed network worker returned an invalid body'));
        return;
      }
      this.finishTask(task, null, message.result);
      return;
    }
    this.finishTask(task, protocolError('Unknown feed network worker frame'));
  }

  handleBodyAdmission(task, metadata) {
    if (!task.acquireBodyAdmission) {
      this.postToTask(task, { type: 'body-admission-granted', id: task.id });
      return;
    }
    Promise.resolve()
      .then(() => task.acquireBodyAdmission(metadata))
      .then((admission) => {
        if (task.settled || this.pending.get(task.id) !== task) {
          admission?.release?.();
          return;
        }
        task.parserAdmission = admission || null;
        this.postToTask(task, { type: 'body-admission-granted', id: task.id });
      })
      .catch((error) => {
        if (task.settled || this.pending.get(task.id) !== task) return;
        this.postToTask(task, {
          type: 'body-admission-error',
          id: task.id,
          error: serializeError(error)
        });
      });
  }

  postToTask(task, message, transferList) {
    if (task.settled || task.worker !== this.worker) return;
    try {
      if (transferList?.length) task.worker.postMessage(message, transferList);
      else task.worker.postMessage(message);
    } catch (error) {
      this.handleWorkerFailure(task.worker, task.generation, error);
    }
  }

  proxyOperationKey(generation, operationId) {
    return `${generation}:${operationId}`;
  }

  handleProxyMessage(worker, generation, message) {
    const task = this.pending.get(message.id);
    if (!task || task.worker !== worker || task.generation !== generation || task.settled) return;
    if (message.type === 'proxy-resolve') {
      this.resolveProxyForWorker(task, worker, generation, message);
      return;
    }
    if (message.type === 'proxy-fetch') {
      this.fetchProxyForWorker(task, message);
      return;
    }
    const key = this.proxyOperationKey(generation, message.operationId);
    const operation = this.proxyOperations.get(key);
    if (!operation || operation.task !== task || operation.closed) return;
    if (message.type === 'proxy-pull') {
      if (operation.sequence !== 0 || operation.awaitingAck || operation.pumping) {
        this.failProxyOperation(operation, protocolError('Invalid initial proxy body pull'));
        return;
      }
      this.pumpProxyOperation(operation);
      return;
    }
    if (message.type === 'proxy-ack') {
      if (!operation.awaitingAck || message.seq !== operation.sequence - 1) {
        this.failProxyOperation(operation, protocolError('Invalid proxy body acknowledgement'));
        return;
      }
      operation.awaitingAck = false;
      setImmediate(() => this.pumpProxyOperation(operation));
      return;
    }
    if (message.type === 'proxy-cancel') {
      this.cancelProxyOperation(operation, message.consumed ? null : abortError());
    }
  }

  resolveProxyForWorker(task, worker, generation, message) {
    const transport = this.systemProxyTransport;
    if (!transport || typeof transport.resolveProxy !== 'function') {
      this.postToTask(task, {
        type: 'proxy-error',
        id: task.id,
        operationId: message.operationId,
        error: serializeError(Object.assign(new Error('System proxy transport is unavailable'), {
          code: 'NETWORK_SYSTEM_PROXY_REQUIRED'
        }))
      });
      return;
    }
    Promise.resolve()
      .then(() => transport.resolveProxy(String(message.url || '')))
      .then((rules) => {
        if (task.settled || this.pending.get(task.id) !== task
            || task.worker !== worker || task.generation !== generation) return;
        this.postToTask(task, {
          type: 'proxy-resolve-result',
          id: task.id,
          operationId: message.operationId,
          rules: String(rules || 'DIRECT')
        });
      })
      .catch((error) => {
        if (task.settled || this.pending.get(task.id) !== task
            || task.worker !== worker || task.generation !== generation) return;
        this.postToTask(task, {
          type: 'proxy-error',
          id: task.id,
          operationId: message.operationId,
          error: serializeError(error)
        });
      });
  }

  fetchProxyForWorker(task, message) {
    const transport = this.systemProxyTransport;
    const key = this.proxyOperationKey(task.generation, message.operationId);
    if (this.proxyOperations.has(key)) {
      this.finishTask(task, protocolError('Duplicate proxy operation id'));
      return;
    }
    const controller = new AbortController();
    const operation = {
      key,
      task,
      operationId: message.operationId,
      controller,
      reader: null,
      closed: false,
      awaitingAck: false,
      pumping: false,
      sequence: 0,
      transferredBytes: 0,
      maxDecodedBytes: boundedInteger(message.maxDecodedBytes, DEFAULT_MAX_BODY_BYTES, MAX_BODY_BYTES),
      maxEncodedBytes: boundedInteger(message.maxEncodedBytes, DEFAULT_MAX_BODY_BYTES, MAX_BODY_BYTES),
      maxTransferBytes: DEFAULT_MAX_BODY_BYTES,
      compressed: false,
      pendingChunk: null,
      pendingOffset: 0,
      trace: responseStreamTracker.begin({ kind: 'feed:proxy', transport: 'electron-proxy' })
    };
    this.proxyOperations.set(key, operation);
    task.proxyOperationKeys.add(key);
    if (!transport || typeof transport.fetch !== 'function') {
      this.failProxyOperation(operation, Object.assign(new Error('System proxy transport is unavailable'), {
        code: 'NETWORK_SYSTEM_PROXY_REQUIRED'
      }));
      return;
    }
    const requestOptions = message.options || {};
    Promise.resolve()
      .then(() => transport.fetch(String(message.url || ''), {
        method: requestOptions.method || 'GET',
        headers: normalizeHeaders(requestOptions.headers),
        body: requestOptions.body,
        redirect: 'manual',
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store'
      }))
      .then((response) => {
        if (operation.closed || task.settled) {
          operation.trace?.finish({ state: 'canceled', reason: 'closed-before-response' });
          if (typeof response?.body?.cancel === 'function') {
            void cancelWebStreamSafely(response.body, 'Proxy operation closed');
          } else {
            response?.body?.destroy?.();
          }
          return;
        }
        let headerEntries = responseHeaderEntries(response?.headers);
        const decodedFetchBody = typeof response?.body?.getReader === 'function';
        const contentEncoding = headerEntries
          .find(([name]) => name === 'content-encoding')?.[1]?.toLowerCase() || '';
        if (decodedFetchBody) {
          // Fetch exposes decoded bytes while preserving the wire encoding and
          // length headers. Those headers would make the worker decode twice and
          // compare decoded bytes with the encoded budget.
          headerEntries = headerEntries.filter(([name]) => name !== 'content-encoding' && name !== 'content-length');
        }
        operation.compressed = !decodedFetchBody
          && /^(?:gzip|x-gzip|deflate|br)$/.test(contentEncoding);
        operation.maxTransferBytes = decodedFetchBody
          ? operation.maxDecodedBytes
          : operation.compressed
          ? operation.maxEncodedBytes
          : operation.maxDecodedBytes;
        operation.reader = bodyReader(response?.body);
        this.postToTask(task, {
          type: 'proxy-headers',
          id: task.id,
          operationId: operation.operationId,
          metadata: {
            ok: response?.ok === true,
            status: Number(response?.status) || 0,
            url: response?.url || String(message.url || ''),
            headerEntries
          }
        });
      })
      .catch((error) => this.failProxyOperation(operation, error));
  }

  async pumpProxyOperation(operation) {
    if (!operation || operation.closed || operation.awaitingAck || operation.pumping) return;
    operation.pumping = true;
    try {
      if (!operation.pendingChunk || operation.pendingOffset >= operation.pendingChunk.byteLength) {
        operation.pendingChunk = null;
        operation.pendingOffset = 0;
        const frame = await operation.reader.next();
        if (operation.closed) return;
        if (frame.done) {
          operation.trace?.finish({ state: 'completed' });
          this.postToTask(operation.task, {
            type: 'proxy-end',
            id: operation.task.id,
            operationId: operation.operationId
          });
          this.removeProxyOperation(operation);
          return;
        }
        operation.pendingChunk = Buffer.isBuffer(frame.value)
          ? frame.value
          : frame.value instanceof Uint8Array
            ? Buffer.from(frame.value.buffer, frame.value.byteOffset, frame.value.byteLength)
            : Buffer.from(frame.value || '');
        operation.trace?.recordChunk(operation.pendingChunk.byteLength);
      }
      const end = Math.min(operation.pendingChunk.byteLength, operation.pendingOffset + this.proxyChunkBytes);
      const piece = operation.pendingChunk.subarray(operation.pendingOffset, end);
      if (!piece.byteLength) {
        operation.pendingChunk = null;
        operation.pendingOffset = 0;
        setImmediate(() => this.pumpProxyOperation(operation));
        return;
      }
      if (operation.transferredBytes + piece.byteLength > operation.maxTransferBytes) {
        throw Object.assign(new Error(operation.compressed
          ? 'Proxy compressed response exceeded transfer limit'
          : 'Proxy response exceeded transfer limit'), {
          code: operation.compressed
            ? 'NETWORK_RESPONSE_ENCODED_TOO_LARGE'
            : 'NETWORK_RESPONSE_TOO_LARGE'
        });
      }
      operation.pendingOffset = end;
      operation.transferredBytes += piece.byteLength;
      const body = exactArrayBuffer(piece);
      const seq = operation.sequence++;
      operation.awaitingAck = true;
      this.postToTask(operation.task, {
        type: 'proxy-chunk',
        id: operation.task.id,
        operationId: operation.operationId,
        seq,
        body
      }, [body]);
    } catch (error) {
      this.failProxyOperation(operation, error);
    } finally {
      operation.pumping = false;
    }
  }

  removeProxyOperation(operation) {
    if (!operation || operation.closed) return;
    operation.closed = true;
    this.proxyOperations.delete(operation.key);
    operation.task.proxyOperationKeys.delete(operation.key);
  }

  cancelProxyOperation(operation, error = abortError()) {
    if (!operation || operation.closed) return;
    operation.trace?.finish({
      state: error ? 'canceled' : 'completed',
      reason: error?.code || error?.message || ''
    });
    this.removeProxyOperation(operation);
    operation.controller.abort();
    Promise.resolve(operation.reader?.cancel?.(error || undefined)).catch(() => {});
  }

  failProxyOperation(operation, error) {
    if (!operation || operation.closed) return;
    operation.trace?.finish({
      state: 'errored',
      reason: error?.code || error?.message || 'proxy-error'
    });
    const task = operation.task;
    const serialized = serializeError(error);
    this.cancelProxyOperation(operation, error);
    this.postToTask(task, {
      type: 'proxy-error',
      id: task.id,
      operationId: operation.operationId,
      error: serialized
    });
  }

  cancelTaskProxyOperations(task) {
    for (const key of [...task.proxyOperationKeys]) {
      this.cancelProxyOperation(this.proxyOperations.get(key));
    }
  }

  handleWorkerFailure(worker, generation, error) {
    if (!worker || this.worker !== worker || generation !== this.workerGeneration) return;
    this.worker = null;
    const failure = workerFailureError(error);
    const affected = [...this.pending.values()].filter(
      (task) => task.worker === worker && task.generation === generation && !task.settled
    );
    for (const task of affected) this.cancelTaskProxyOperations(task);
    Promise.resolve(worker.terminate?.()).catch(() => {});
    for (const task of affected) {
      const canRetry = !this.closed
        && task.payload.method === 'GET'
        && !task.headersReceived
        && task.attempts < 2
        && !task.signal?.aborted;
      if (canRetry) {
        task.worker = null;
        task.generation = 0;
        queueMicrotask(() => this.dispatchTask(task));
      } else {
        this.finishTask(task, failure);
      }
    }
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const error = closedError();
    const worker = this.worker;
    this.worker = null;
    for (const task of [...this.pending.values()]) {
      try {
        task.worker?.postMessage({ type: 'cancel', id: task.id });
      } catch {}
      this.finishTask(task, error);
    }
    for (const operation of [...this.proxyOperations.values()]) this.cancelProxyOperation(operation, error);
    this.closePromise = terminateWithin(worker, this.closeTimeoutMs).then(() => undefined);
    return this.closePromise;
  }
}

module.exports = {
  FeedNetworkClient,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_BODY_BYTES,
  MAX_BODY_BYTES,
  DEFAULT_PROXY_CHUNK_BYTES
};
