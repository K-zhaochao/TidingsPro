(function exposePlaybackHistory(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TIDINGS_PLAYBACK = api;
}(globalThis, () => {
  const STORAGE_KEY = 'tidings.playback.v1';
  const RATES = Object.freeze([0.75, 1, 1.25, 1.5, 1.75, 2]);
  const LIMIT = 100;

  // Do not put episode names, account/entry IDs or signed URLs in storage.
  async function episodeKey(id, url) {
    try {
      const bytes = new TextEncoder().encode(JSON.stringify([id, url]));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('');
    } catch { return ''; }
  }

  function canResume(time, duration) {
    return Number.isFinite(duration) && duration >= 30 && Number.isFinite(time)
      && time >= 3 && time < duration - Math.min(15, duration * 0.05);
  }

  function createHistory(getStorage = () => globalThis.localStorage) {
    let rate = 1;
    const entries = new Map();
    try {
      const saved = JSON.parse(getStorage().getItem(STORAGE_KEY) || '{}');
      if (RATES.includes(saved?.rate)) rate = saved.rate;
      if (Array.isArray(saved?.entries)) {
        for (const item of saved.entries.slice(-LIMIT)) {
          if (typeof item?.key !== 'string' || !/^[a-f0-9]{64}$/.test(item.key)) continue;
          if (canResume(item.time, item.duration)) {
            entries.set(item.key, { key: item.key, time: item.time, duration: item.duration });
          }
        }
      }
    } catch { /* Storage may be disabled or contain an incomplete record. */ }
    function persist() {
      try {
        getStorage().setItem(STORAGE_KEY, JSON.stringify({ rate, entries: [...entries.values()] }));
      } catch { /* Retain the in-memory session when storage is unavailable. */ }
    }
    return {
      get rate() { return rate; },
      setRate(value) {
        if (value === rate || !RATES.includes(value)) return;
        rate = value;
        persist();
      },
      position(key, duration) {
        const item = entries.get(key);
        if (!item) return 0;
        if (!duration) return item.time;
        if (Math.abs(item.duration - duration) > Math.max(2, duration * 0.01)) return 0;
        return canResume(item.time, duration) ? item.time : 0;
      },
      save(key, currentTime, duration) {
        if (!key || !/^[a-f0-9]{64}$/.test(key)) return;
        const time = Math.floor(currentTime);
        if (!canResume(time, duration)) {
          if (entries.delete(key)) persist();
          return;
        }
        if (entries.get(key)?.time === time && entries.get(key).duration === duration) return;
        entries.delete(key);
        entries.set(key, { key, time, duration });
        if (entries.size > LIMIT) entries.delete(entries.keys().next().value);
        persist();
      }
    };
  }

  return { createHistory, episodeKey, RATES };
}));
