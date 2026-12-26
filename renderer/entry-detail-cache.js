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
      if (!refresh && this.pending.has(id)) return this.pending.get(id);
      if (!refresh && Object.hasOwn(this.target, id)) {
        this.touch(id);
        return Promise.resolve(this.target[id]);
      }
      // A forced refresh can overtake the first read during extraction.
      // All waiters follow the newer result, including a late failure.
      const newer = () => this.pending.get(id) || this.target[id] || null;
      const task = Promise.resolve().then(() => fetch(id)).then((detail) => {
        if (this.pending.get(id) !== task) return newer();
        this.put(detail);
        return detail;
      }, (error) => {
        if (this.pending.get(id) !== task) return newer();
        throw error;
      }).finally(() => {
        if (this.pending.get(id) === task) this.pending.delete(id);
      });
      this.pending.set(id, task);
      return task;
    }
  };
}));
