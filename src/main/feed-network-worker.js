const { parentPort, threadId } = require('node:worker_threads');
const { Readable } = require('node:stream');
const {
  fetchWithPolicy,
  readBufferBounded,
  discardResponseBody
} = require('./network-policy');

const activeRequests = new Map();
const proxyOperations = new Map();
let nextProxyOperationId = 1;

const RESPONSE_HEADER_NAMES = [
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
];

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function protocolError(message) {
  return Object.assign(new Error(message || 'Feed network worker protocol error'), {
    code: 'FEED_NETWORK_PROTOCOL_ERROR'
  });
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
  const error = new Error(value.message || 'Feed proxy request failed');
  error.name = value.name || 'Error';
  for (const key of ['code', 'status', 'retryAfterMs', 'location']) {
    if (value[key] !== undefined) error[key] = value[key];
  }
  return error;
}

function headerEntries(headers) {
  const entries = [];
  if (headers && typeof headers.get === 'function') {
    for (const name of RESPONSE_HEADER_NAMES) {
      const value = headers.get(name);
      if (value == null || value === '') continue;
      entries.push([name, String(value)]);
    }
  }
  return entries;
}

function headerBag(entries = []) {
  const normalized = new Map();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const name = String(entry[0]).toLowerCase();
    if (!name) continue;
    normalized.set(name, String(entry[1] ?? ''));
  }
  return {
    get(name) {
      return normalized.get(String(name).toLowerCase()) || '';
    },
    entries() {
      return normalized.entries();
    },
    [Symbol.iterator]() {
      return normalized.entries();
    }
  };
}

function serializeNetwork(network) {
  if (!network || typeof network !== 'object') return null;
  return {
    url: network.url?.toString?.() || String(network.url || ''),
    addresses: Array.isArray(network.addresses)
      ? network.addresses.map((record) => ({ address: String(record.address || ''), family: Number(record.family) || 0 }))
      : [],
    hasRestrictedAddress: !!network.hasRestrictedAddress,
    hasBenchmarkAddress: !!network.hasBenchmarkAddress,
    hasPrivateAddress: !!network.hasPrivateAddress,
    proxyDnsOnly: !!network.proxyDnsOnly,
    policy: network.policy && typeof network.policy === 'object' ? { ...network.policy } : null
  };
}

function post(message, transferList) {
  if (transferList?.length) parentPort.postMessage(message, transferList);
  else parentPort.postMessage(message);
}

function settleProxyOperation(operation, error, value) {
  if (!operation || operation.settled) return;
  operation.settled = true;
  proxyOperations.delete(operation.id);
  operation.request.proxyOperations.delete(operation.id);
  operation.request.controller.signal.removeEventListener('abort', operation.onAbort);
  if (error) operation.reject(error);
  else operation.resolve(value);
}

class BrokerBody {
  constructor(operation) {
    this.operation = operation;
    this.frame = null;
    this.waiter = null;
    this.previousSequence = null;
    this.started = false;
    this.closed = false;
    this.failure = null;
  }

  [Symbol.asyncIterator]() {
    return this;
  }

  receive(frame) {
    if (this.closed) return;
    if (this.frame || this.waiter) {
      if (this.waiter) {
        const waiter = this.waiter;
        this.waiter = null;
        waiter.resolve(frame);
        return;
      }
      this.fail(protocolError('Proxy broker sent more than one unacknowledged frame'));
      return;
    }
    this.frame = frame;
  }

  fail(error) {
    if (this.closed) return;
    this.failure = error instanceof Error ? error : new Error(String(error || 'Feed proxy body failed'));
    this.closed = true;
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter) waiter.reject(this.failure);
    settleProxyOperation(this.operation, this.failure);
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter) waiter.resolve({ type: 'proxy-end' });
    settleProxyOperation(this.operation, null);
  }

  async next() {
    if (this.failure) throw this.failure;
    if (this.previousSequence !== null) {
      post({
        type: 'proxy-ack',
        id: this.operation.request.id,
        operationId: this.operation.id,
        seq: this.previousSequence
      });
      this.previousSequence = null;
    }
    if (this.closed) return { done: true, value: undefined };
    if (!this.started) {
      this.started = true;
      post({
        type: 'proxy-pull',
        id: this.operation.request.id,
        operationId: this.operation.id
      });
    }
    const frame = this.frame || await new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
    this.frame = null;
    if (frame.type === 'proxy-end') {
      this.finish();
      return { done: true, value: undefined };
    }
    if (frame.type !== 'proxy-chunk' || frame.seq !== this.operation.nextSequence
        || !(frame.body instanceof ArrayBuffer)) {
      const error = protocolError('Invalid proxy body frame');
      this.destroy(error);
      throw error;
    }
    this.operation.nextSequence += 1;
    this.previousSequence = frame.seq;
    return { done: false, value: Buffer.from(frame.body) };
  }

  async return() {
    this.destroy(null, true);
    return { done: true, value: undefined };
  }

  destroy(error, consumed = false) {
    if (this.closed) return;
    this.closed = true;
    this.failure = error instanceof Error ? error : null;
    try {
      post({
        type: 'proxy-cancel',
        id: this.operation.request.id,
        operationId: this.operation.id,
        consumed
      });
    } catch {}
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter) {
      if (this.failure) waiter.reject(this.failure);
      else waiter.resolve({ type: 'proxy-end' });
    }
    settleProxyOperation(this.operation, this.failure);
  }

  cancel() {
    this.destroy(null, true);
    return Promise.resolve();
  }
}

function createProxyOperation(request, kind) {
  if (request.controller.signal.aborted) throw abortError();
  const id = nextProxyOperationId++;
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const operation = {
    id,
    kind,
    request,
    resolve,
    reject,
    promise,
    settled: false,
    body: null,
    nextSequence: 0,
    onAbort: null
  };
  operation.onAbort = () => {
    if (operation.body) operation.body.destroy(abortError());
    else settleProxyOperation(operation, abortError());
  };
  request.controller.signal.addEventListener('abort', operation.onAbort, { once: true });
  request.proxyOperations.add(id);
  proxyOperations.set(id, operation);
  return operation;
}

function proxyTransportFor(request) {
  return {
    resolveProxy(url) {
      const operation = createProxyOperation(request, 'resolve');
      post({ type: 'proxy-resolve', id: request.id, operationId: operation.id, url });
      return operation.promise;
    },
    fetch(url, options = {}) {
      const operation = createProxyOperation(request, 'fetch');
      post({
        type: 'proxy-fetch',
        id: request.id,
        operationId: operation.id,
        url,
        options: {
          method: options.method || 'GET',
          headers: options.headers || {},
          body: options.body,
          redirect: 'manual',
          credentials: 'omit',
          cache: 'no-store'
        },
        maxDecodedBytes: request.maxDecodedBytes,
        maxEncodedBytes: request.maxEncodedBytes
      });
      return operation.promise;
    }
  };
}

function requestBodyAdmission(request, metadata) {
  if (!request.acquireBodyAdmission) return Promise.resolve();
  if (request.controller.signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    request.admission = { resolve, reject, settled: false };
    post({ type: 'body-admission', id: request.id, metadata });
  });
}

async function runRequest(message) {
  const controller = new AbortController();
  const request = {
    id: message.id,
    controller,
    proxyOperations: new Set(),
    admission: null,
    acquireBodyAdmission: !!message.acquireBodyAdmission,
    maxDecodedBytes: message.maxDecodedBytes,
    maxEncodedBytes: message.maxEncodedBytes
  };
  activeRequests.set(request.id, request);
  let response = null;
  try {
    response = await fetchWithPolicy(message.url, {
      method: message.method,
      headers: message.headers,
      policy: message.policy,
      signal: controller.signal,
      systemProxyTransport: message.useSystemProxy ? proxyTransportFor(request) : undefined
    });
    const entries = headerEntries(response.headers);
    const metadata = {
      ok: response.ok === true,
      status: Number(response.status) || 0,
      url: response.url || message.url,
      headers: Object.fromEntries(entries),
      network: serializeNetwork(response.network),
      workerThreadId: threadId
    };
    post({ type: 'response-headers', id: request.id, metadata });

    const bodyless = message.method === 'HEAD'
      || [204, 205, 304].includes(metadata.status)
      || !metadata.ok;
    let body = new ArrayBuffer(0);
    if (bodyless) {
      discardResponseBody(response);
    } else {
      await requestBodyAdmission(request, {
        status: metadata.status,
        url: metadata.url,
        headers: metadata.headers,
        byteSize: request.maxDecodedBytes
      });
      const buffer = await readBufferBounded(response, request.maxDecodedBytes, {
        maxEncodedBytes: request.maxEncodedBytes
      });
      body = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    }
    post({ type: 'result', id: request.id, result: { ...metadata, body } }, [body]);
  } catch (error) {
    discardResponseBody(response);
    try {
      post({ type: 'error', id: request.id, error: serializeError(error) });
    } catch {
      process.exitCode = 1;
    }
  } finally {
    activeRequests.delete(request.id);
    if (request.admission && !request.admission.settled) {
      request.admission.settled = true;
      request.admission.reject(abortError());
    }
    for (const operationId of [...request.proxyOperations]) {
      const operation = proxyOperations.get(operationId);
      if (operation?.body) operation.body.destroy();
      else settleProxyOperation(operation, abortError());
    }
  }
}

function handleProxyMessage(message) {
  const operation = proxyOperations.get(message.operationId);
  if (!operation || operation.request.id !== message.id || operation.settled) return;
  if (message.type === 'proxy-resolve-result' && operation.kind === 'resolve') {
    settleProxyOperation(operation, null, String(message.rules || 'DIRECT'));
    return;
  }
  if (message.type === 'proxy-headers' && operation.kind === 'fetch' && !operation.body) {
    const body = new BrokerBody(operation);
    operation.body = body;
    operation.resolve({
      ok: message.metadata?.ok === true,
      status: Number(message.metadata?.status) || 0,
      url: message.metadata?.url || '',
      headers: headerBag(message.metadata?.headerEntries),
      body: Readable.from(body)
    });
    return;
  }
  if (message.type === 'proxy-chunk' && operation.kind === 'fetch' && operation.body) {
    operation.body.receive(message);
    return;
  }
  if (message.type === 'proxy-end' && operation.kind === 'fetch' && operation.body) {
    operation.body.receive(message);
    return;
  }
  if (message.type === 'proxy-error') {
    const error = deserializeError(message.error);
    if (operation.body) operation.body.fail(error);
    else settleProxyOperation(operation, error);
  }
}

parentPort.on('message', (message = {}) => {
  if (message.type === 'request') {
    if (activeRequests.has(message.id)) {
      post({ type: 'error', id: message.id, error: serializeError(protocolError('Duplicate feed network request id')) });
      return;
    }
    runRequest(message);
    return;
  }
  if (message.type === 'cancel') {
    activeRequests.get(message.id)?.controller.abort();
    return;
  }
  if (message.type === 'body-admission-granted' || message.type === 'body-admission-error') {
    const request = activeRequests.get(message.id);
    const admission = request?.admission;
    if (!admission || admission.settled) return;
    admission.settled = true;
    request.admission = null;
    if (message.type === 'body-admission-error') admission.reject(deserializeError(message.error));
    else admission.resolve();
    return;
  }
  handleProxyMessage(message);
});
