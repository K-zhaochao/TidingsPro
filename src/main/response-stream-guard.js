const { Readable } = require('node:stream');

const GUARDED_TO_WEB = Symbol('tidings.guardedReadableToWeb');
const guardedWebStreams = new WeakSet();
const deferredCancelWebStreams = new WeakSet();

const DEFAULT_MAX_TRACE_ENTRIES = 24;
const DEFAULT_DIAGNOSTIC_TRACE_LIMIT = 6;

function sanitizeToken(value, fallback = 'unknown', maxLength = 32) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength);
  return normalized || fallback;
}

function sanitizeTraceReason(value) {
  const raw = String(value || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]+/g, '')
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\b(authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^,;]+/gi, '$1=<redacted>')
    .replace(/\b(api[_ -]?key|access[_ -]?token|refresh[_ -]?token|session[_ -]?token|id[_ -]?token|token|secret|password|passwd|signature|sig)\s*[:=]\s*[^\s,;}&]+/gi, '$1=<redacted>')
    .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/\bBasic\s+\S+/gi, 'Basic <redacted>')
    .replace(/\s+/g, ' ')
    .trim();
  return raw.slice(0, 64);
}

function installReadableToWebGuard(ReadableClass = Readable) {
  if (!ReadableClass || typeof ReadableClass.toWeb !== 'function') return false;
  if (ReadableClass.toWeb[GUARDED_TO_WEB]) return true;
  const originalToWeb = ReadableClass.toWeb;
  const guardedToWeb = function guardedReadableToWeb(streamReadable, options) {
    const existingDataListeners = streamReadable && typeof streamReadable.listeners === 'function'
      ? new Set(streamReadable.listeners('data'))
      : null;
    const webStream = originalToWeb.call(this, streamReadable, options);
    if (webStream && typeof webStream === 'object') {
      guardedWebStreams.add(webStream);
    }
    if (streamReadable && typeof streamReadable.pause === 'function') {
      const adapterDataListeners = existingDataListeners
        ? streamReadable.listeners('data').filter((listener) => !existingDataListeners.has(listener))
        : [];
      let stopped = false;
      const stopAdapterDelivery = () => {
        if (stopped) return;
        stopped = true;
        try { streamReadable.removeListener?.('error', stopAdapterDelivery); } catch {}
        try { streamReadable.removeListener?.('close', stopAdapterDelivery); } catch {}
        try { streamReadable.pause(); } catch {}
        for (const listener of adapterDataListeners) {
          try { streamReadable.removeListener?.('data', listener); } catch {}
        }
      };
      if (typeof streamReadable.destroy === 'function') {
        const originalDestroy = streamReadable.destroy;
        try {
          streamReadable.destroy = function guardedDestroy(...args) {
            stopAdapterDelivery();
            return originalDestroy.apply(this, args);
          };
        } catch {}
      }
      try {
        if (typeof streamReadable.prependListener === 'function') {
          streamReadable.prependListener('error', stopAdapterDelivery);
          streamReadable.prependListener('close', stopAdapterDelivery);
        }
      } catch {}
    }
    return webStream;
  };
  guardedToWeb[GUARDED_TO_WEB] = true;
  guardedToWeb.originalToWeb = originalToWeb;
  ReadableClass.toWeb = guardedToWeb;
  return true;
}

function safeReadableToWeb(streamReadable, options) {
  installReadableToWebGuard(Readable);
  return Readable.toWeb(streamReadable, options);
}

function isGuardedWebStream(stream) {
  return !!stream && typeof stream === 'object' && guardedWebStreams.has(stream);
}

function markDeferredCancelWebStream(stream) {
  if (stream && typeof stream === 'object') deferredCancelWebStreams.add(stream);
  return stream;
}

function observeElectronFetchResponse(response) {
  const body = response?.body;
  if (body && typeof body.getReader === 'function' && !isGuardedWebStream(body)) {
    markDeferredCancelWebStream(body);
  }
  return response;
}

function cancelWebReaderSafely(reader, reason, stream = null) {
  if (!reader || typeof reader.cancel !== 'function') return Promise.resolve();
  if (stream && deferredCancelWebStreams.has(stream)) {
    return new Promise((resolve) => {
      setImmediate(() => {
        try {
          Promise.resolve(reader.cancel(reason)).then(() => resolve(), () => resolve());
        } catch {
          resolve();
        }
      });
    });
  }
  try {
    return Promise.resolve(reader.cancel(reason)).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

function cancelWebStreamSafely(stream, reason, { swallowErrors = true } = {}) {
  if (!stream || typeof stream.cancel !== 'function') return Promise.resolve();
  const invoke = () => Promise.resolve().then(() => stream.cancel(reason));
  const pending = deferredCancelWebStreams.has(stream)
    ? new Promise((resolve, reject) => {
      setImmediate(() => {
        invoke().then(resolve, reject);
      });
    })
    : invoke();
  return swallowErrors ? pending.catch(() => {}) : pending;
}

class ResponseStreamTracker {
  constructor(options = {}) {
    this.maxEntries = Math.max(4, Number(options.maxEntries) || DEFAULT_MAX_TRACE_ENTRIES);
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.nextId = 1;
    this.entries = [];
  }

  begin({ kind = 'stream', transport = 'unknown' } = {}) {
    const startedAt = this.now();
    const record = {
      id: this.nextId++,
      kind: sanitizeToken(kind, 'stream'),
      transport: sanitizeToken(transport, 'unknown'),
      state: 'active',
      bytes: 0,
      firstChunkBytes: null,
      reason: '',
      startedAt,
      updatedAt: startedAt
    };
    this.entries.push(record);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    const now = this.now;
    return {
      id: record.id,
      recordChunk(byteLength) {
        const size = Math.max(0, Number(byteLength) || 0);
        if (record.firstChunkBytes === null && size > 0) record.firstChunkBytes = size;
        record.bytes += size;
        record.updatedAt = now();
      },
      finish({ state = 'completed', reason = '' } = {}) {
        const normalizedState = sanitizeToken(state, 'completed');
        const normalizedReason = sanitizeTraceReason(reason);
        if (record.state === 'active') {
          record.state = normalizedState;
          if (normalizedReason) record.reason = normalizedReason;
          record.updatedAt = now();
        } else if (!record.reason && normalizedReason) {
          record.reason = normalizedReason;
          record.updatedAt = now();
        }
      }
    };
  }

  snapshot({ limit = DEFAULT_DIAGNOSTIC_TRACE_LIMIT, now = this.now() } = {}) {
    const capped = Math.max(1, Math.min(this.maxEntries, Number(limit) || DEFAULT_DIAGNOSTIC_TRACE_LIMIT));
    return this.entries.slice(-capped).map((entry) => {
      const durationMs = Math.max(0, Math.round(entry.updatedAt - entry.startedAt));
      const agoMs = Math.max(0, Math.round(now - entry.updatedAt));
      return {
        id: entry.id,
        kind: entry.kind,
        transport: entry.transport,
        state: entry.state,
        bytes: entry.bytes,
        firstChunkBytes: entry.firstChunkBytes ?? 0,
        durationMs,
        agoMs,
        reason: entry.reason
      };
    });
  }

  formatRecent(options = {}) {
    return this.snapshot(options).map((entry) => {
      const base = `#${entry.id} kind=${entry.kind} transport=${entry.transport} state=${entry.state}`
        + ` bytes=${entry.bytes} first=${entry.firstChunkBytes}`
        + ` dur=${entry.durationMs}ms ago=${entry.agoMs}ms`;
      return entry.reason ? `${base} reason=${entry.reason}` : base;
    });
  }

  clear() {
    this.entries.length = 0;
  }
}

const responseStreamTracker = new ResponseStreamTracker();

installReadableToWebGuard(Readable);

module.exports = {
  DEFAULT_DIAGNOSTIC_TRACE_LIMIT,
  DEFAULT_MAX_TRACE_ENTRIES,
  ResponseStreamTracker,
  responseStreamTracker,
  installReadableToWebGuard,
  safeReadableToWeb,
  isGuardedWebStream,
  markDeferredCancelWebStream,
  observeElectronFetchResponse,
  cancelWebReaderSafely,
  cancelWebStreamSafely,
  sanitizeTraceReason
};
