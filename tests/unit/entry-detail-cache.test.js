const test = require('node:test');
const assert = require('node:assert/strict');
const EntryDetailCache = require('../../renderer/entry-detail-cache');

test('eviction prefers unused entries, keeps the active detail, and never touches shell records', async () => {
  const target = { 'brief:1': {}, 'problem:1': {} };
  const pinned = new Set(['a']);
  const cache = new EntryDetailCache(target, { maxEntries: 3, pinned: (id) => pinned.has(id) });
  const fetch = async (id) => ({ id, body: [{ zh: 'Text' }] });
  for (const id of ['a', 'b', 'c', 'b', 'd']) await cache.load(id, fetch);
  assert.deepEqual(Object.keys(target), ['brief:1', 'problem:1', 'a', 'b', 'd']);
  pinned.clear();
  await cache.load('c', fetch);
  assert.deepEqual(Object.keys(target), ['brief:1', 'problem:1', 'b', 'd', 'c']);
  for (let i = 0; i < 500; i++) await cache.load(String(i), fetch);
  assert.equal(cache.sizes.size, 3);
  assert.equal(Object.keys(target).length, 5);
});

test('large translated bodies and comments count against the byte budget and can be reopened', async () => {
  const target = {};
  const cache = new EntryDetailCache(target, { maxBytes: 2048 });
  cache.put({ id: 'a', body: [{ zh: 'hello' }] });
  cache.put({ id: 'b', body: [] });
  target.a.body[0].en = '中'.repeat(4096);
  target.a.attachments = { comments: [{ text: 'text' }] };
  cache.put(target.a);
  assert.equal(target.b, undefined);
  assert.ok(target.a);
  cache.put({ id: 'c', body: [] });
  assert.equal(target.a, undefined);
  assert.ok(cache.bytes < cache.maxBytes);
  await cache.load('a', async (id) => ({ id, body: [{ zh: 'hello' }] }));
  assert.equal(target.a.body[0].zh, 'hello');
});

test('shared reads cannot overwrite or outlive a newer forced detail refresh', async () => {
  for (const finishRefreshFirst of [false, true]) {
    const target = {};
    const cache = new EntryDetailCache(target);
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const initial = cache.load('a', () => first.promise);
    const shared = cache.load('a', () => { throw new Error('duplicate fetch'); });
    assert.equal(initial, shared);
    const fresh = cache.load('a', () => second.promise, { refresh: true });
    const expected = { id: 'a', title: 'Updated' };
    if (finishRefreshFirst) {
      second.resolve(expected);
      await fresh;
      first.reject(new Error('stale'));
    } else {
      first.resolve({ id: 'a', title: 'Stale' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(target.a, undefined);
      second.resolve(expected);
    }
    assert.deepEqual(await Promise.all([initial, shared, fresh]), [expected, expected, expected]);
    assert.equal(target.a, expected);
    assert.equal(cache.pending.size, 0);
  }
});

test('a failed read can be retried and a replaced shell cannot retain a previous user’s article', async () => {
  const old = new EntryDetailCache({});
  const current = new EntryDetailCache({});
  await assert.rejects(old.load('a', () => { throw new Error('offline'); }), /offline/);
  assert.equal(old.pending.size, 0);
  const stale = old.load('a', async () => ({ id: 'a', title: 'previous' }));
  await current.load('a', async () => ({ id: 'a', title: 'current' }));
  await stale;
  assert.equal(current.target.a.title, 'current');
});
