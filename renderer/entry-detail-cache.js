(function expose(root, factory) {
  const EntryDetailCache = factory();
  if (typeof module === 'object' && module.exports) module.exports = EntryDetailCache;
  else root.TidingsEntryDetailCache = EntryDetailCache;
}(globalThis, () => {
  // Details are acyclic IPC records. Estimate their text and container sizes
  // without building a second giant string just to measure it.
  function estimateBytes(value, budget) {
    if (typeof value === 'string') return 16 + value.length * 2;
    if (!value || typeof value !== 'object') return 8;
    let bytes = 48;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      bytes += 16 + key.length * 2 + estimateBytes(value[key], budget - bytes);
      if (bytes >= budget) break;
    }
    return bytes;
  }

  // Only IPC-loaded article details participate. Briefs, error pages and
  // note source records supplied by the shell have a separate lifetime.
  return class EntryDetailCache {
    constructor(target, { maxEntries = 48, maxBytes = 16 * 1024 * 1024, pinned = () => false } = {}) {
      this.target = target;
      this.maxEntries = maxEntries;
      this.maxBytes = maxBytes;
      this.pinned = pinned;
      this.sizes = new Map();
      this.pending = new Map();
      this.bytes = 0;
    }

    touch(id) {
      const bytes = this.sizes.get(id);
      if (!bytes) return;
      this.sizes.delete(id);
      this.sizes.set(id, bytes);
      this.trim(id);
    }

    put(detail) {
      if (!detail?.id) return;
      const id = detail.id;
      Object.defineProperty(this.target, id, { value: detail, configurable: true, enumerable: true, writable: true });
      if (id.startsWith('brief:') || id.startsWith('problem:')) return;
      const bytes = estimateBytes(detail, this.maxBytes);
      this.bytes += bytes - (this.sizes.get(id) || 0);
      this.sizes.delete(id);
      this.sizes.set(id, bytes);
      this.trim(id);
    }

    trim(latest) {
      for (const [id, bytes] of this.sizes) {
        if (this.sizes.size <= this.maxEntries && this.bytes <= this.maxBytes) return;
        if (id === latest || this.pinned(id)) continue;
        this.bytes -= bytes;
        this.sizes.delete(id);
        delete this.target[id];
      }
    }

    load(id, fetch, { refresh = false } = {}) {
      const previous = this.pending.get(id);
      if (!refresh && previous) return previous.promise;
      if (!refresh && Object.hasOwn(this.target, id)) {
        this.touch(id);
        return Promise.resolve(this.target[id]);
      }
      // Switch existing waiters to the refresh immediately. Reading the cache
      // when an old request finishes would lose the refresh's error or result.
      const task = Promise.withResolvers();
      this.pending.set(id, task);
      previous?.resolve(task.promise);
      queueMicrotask(async () => {
        if (this.pending.get(id) !== task) return;
        try {
          const detail = await fetch(id);
          if (this.pending.get(id) !== task) return;
          this.put(detail);
          task.resolve(detail);
        } catch (error) {
          task.reject(error);
        } finally {
          if (this.pending.get(id) === task) this.pending.delete(id);
        }
      });
      return task.promise;
    }
  };
}));
