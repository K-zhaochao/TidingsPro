const test = require('node:test');
const assert = require('node:assert/strict');
const { createHistory, episodeKey } = require('../../src/shared/playback-history');

test('playback persists only a bounded number of episode digests, durations, positions and the speed', async () => {
  let data = '';
  const getStorage = () => ({ getItem: () => data, setItem: (_, saved) => { data = saved; } });
  const history = createHistory(getStorage);
  history.setRate(1.5);
  const url = 'https://example.test/voice.mp3?token=private-string';
  const first = await episodeKey('first-id', url);
  assert.match(first, /^[a-f0-9]{64}$/);
  history.save(first, 17.5, 120);
  assert.doesNotMatch(data, /example|first-id|private-string/);
  assert.equal(createHistory(getStorage).position(first, 120), 17);
  assert.equal(createHistory(getStorage).rate, 1.5);
  assert.equal(history.position(await episodeKey('first-id', url + '2'), 120), 0);
  assert.equal(history.position(first, 75), 0);
  for (let i = 0; i < 100; i++) history.save(await episodeKey(i, url), 30, 120);
  assert.equal(JSON.parse(data).entries.length, 100);
  assert.equal(history.position(first, 120), 0);
});

test('completed episodes and short clips reset, and malformed or disabled storage never blocks playback', () => {
  for (const getStorage of [
    () => { throw new Error('disabled'); },
    () => ({ getItem: () => '{invalid', setItem: () => { throw new Error('full'); } })
  ]) {
    const history = createHistory(getStorage);
    const key = 'a'.repeat(64);
    history.setRate(99);
    assert.equal(history.rate, 1);
    history.save(key, 30, 60);
    assert.equal(history.position(key), 30);
    history.save(key, 59, 60);
    assert.equal(history.position(key), 0);
    for (const [time, duration] of [[15, 24], [4, Infinity], [NaN, 120], [0, 200]]) {
      history.save(key, time, duration);
      assert.equal(history.position(key), 0);
    }
  }
});
