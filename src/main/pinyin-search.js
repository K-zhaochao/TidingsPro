const { Worker } = require('node:worker_threads');
const path = require('node:path');
const HAN = /\p{Script=Han}/u;
const BATCH_SIZE = 384;
const MAX_LENGTH = 512;

// The timeline and its row objects change after marking an item as read.
// Cache only title translations, without entry IDs, account IDs or IPC rows.
class PinyinCache {
  #entries = new Map();
  #characters = 0;

  get(title) {
    return this.#entries.get(title);
  }

  set(title, key) {
    if (this.#entries.has(title)) return;
    this.#entries.set(title, key);
    this.#characters += title.length + key.length;
    while (this.#entries.size > 32000 || this.#characters > 4000000) {
      const oldest = this.#entries.keys().next().value;
      this.#characters -= oldest.length + this.#entries.get(oldest).length;
      this.#entries.delete(oldest);
    }
  }
}

// Keep single-letter searches literal. Accept initials, spaced syllables,
// tone marks and the common keyboard spelling "lv" for "lü".
function pinyinQuery(value) {
  if (!value || value.length > 128) return '';
  const key = value.normalize('NFD').toLowerCase()
    .replace(/u\u0308/g, 'v').replace(/[\u0300-\u030c\s'’-]/g, '');
  return /^[a-z0-9]{2,}$/.test(key) && /[a-z]/.test(key) ? key : '';
}

// Only the active search scope owns an index. Avoid loading the dictionary
// at startup and never send URLs, bodies or the user's query to the worker.
function preparePinyin(index, cache) {
  if (index.pinyin) return index.pinyin;
  if (index.hasHan === undefined) index.hasHan = index.titles.some((title) => HAN.test(title));
  if (!index.hasHan) return null;
  const aliases = new Array(index.titles.length).fill('');
  const missing = [];
  for (let i = 0; i < index.titles.length; i += 1) {
    const title = index.titles[i].slice(0, MAX_LENGTH);
    if (!HAN.test(title)) continue;
    const hit = cache?.get(title);
    if (hit === undefined) missing.push(i);
    else aliases[i] = hit;
  }
  if (!missing.length) {
    index.pinyin = Promise.resolve(aliases);
    return index.pinyin;
  }
  index.pinyinPending = missing.length >= BATCH_SIZE;
  const pending = new Promise((resolve) => {
    let worker;
    let closed = false;
    let next = 0;
    const finish = (value) => {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      index.pinyinPending = false;
      index.cancelPinyin = null;
      worker?.terminate().catch(() => {});
      resolve(value);
    };
    const timeout = setTimeout(() => finish(null), 30000);
    index.cancelPinyin = () => finish(null);
    const send = () => {
      if (next >= missing.length) return finish(aliases);
      const start = next;
      next = Math.min(start + BATCH_SIZE, missing.length);
      timeout.refresh();
      worker.postMessage({ start, titles: missing.slice(start, next).map((i) => index.titles[i].slice(0, MAX_LENGTH)) });
    };
    try {
      worker = new Worker(path.join(__dirname, 'pinyin-worker.js'));
      worker.on('message', ({ start, keys }) => {
        if (closed) return;
        for (let i = 0; i < keys.length; i += 1) {
          const position = missing[start + i];
          aliases[position] = keys[i];
          cache?.set(index.titles[position].slice(0, MAX_LENGTH), keys[i]);
        }
        send();
      });
      worker.once('error', () => finish(null));
      worker.once('exit', () => finish(null));
      send();
    } catch {
      finish(null);
    }
  });
  index.pinyin = pending;
  return pending;
}

module.exports = { PinyinCache, pinyinQuery, preparePinyin };
