const test = require('node:test');
const assert = require('node:assert/strict');
const ai = require('../../src/main/ai-service');
const { EntryTranslation } = require('../../src/main/entry-translation');

function makeService(t, body, respond = (text) => 'Translated ' + text) {
  const entry = { id: 'id', translations: {}, body: body.map((zh) => ({ t: 'p', zh })) };
  const settings = { ai: { endpoint: 'https://example.test/v1', model: 'test', apiKey: 'test', tokenUsed: 0 } };
  const requests = [];
  const writes = [];
  const service = {
    data: { settings },
    shutdownController: new AbortController(),
    entryPayload: async () => structuredClone(entry),
    store: {
      updateEntry(_id, patch) { writes.push(patch); Object.assign(entry, patch); },
      updateSettings(patch) { Object.assign(settings.ai, patch.ai); }
    }
  };
  ai.configureProviderFetch(async (_url, request) => {
    const input = JSON.parse(request.body).messages[1].content;
    requests.push(input);
    const reply = await respond(input);
    if (typeof reply === 'number') {
      return { ok: false, status: reply, json: async () => ({ error: { message: 'private details' } }) };
    }
    return { ok: true, json: async () => ({
      choices: [{ message: { content: reply } }], usage: { total_tokens: 3 }
    }) };
  });
  t.after(() => ai.configureProviderFetch(null));
  return { entry, settings, requests, writes, service, translator: new EntryTranslation(service) };
}

test('translation preserves the end of long paragraphs and never splits an emoji', async (t) => {
  const content = 'a'.repeat(3999) + '🌞' + '文'.repeat(2099) + '。' + 'b'.repeat(2001) + ' End';
  const { requests, translator } = makeService(t, [content, content], (text) => text);
  const result = await translator.run('id', 'English');
  assert.equal(requests.length, 3);
  assert.ok(requests.every((text) => text.length <= 4000 && text.isWellFormed()));
  assert.ok(requests[1].endsWith('。'));
  assert.deepEqual(result.paragraphs, [content, content]);
  assert.equal(result.done, 2);
});

test('two simultaneous readers share translation, deltas are small and disk writes are batched', async (t) => {
  const { translator, requests, writes, settings } = makeService(t, Array.from({ length: 100 }, (_, i) => String(i % 50)));
  const events = [[], []];
  const [a, b] = await Promise.all(events.map((list) => translator.run('id', 'English', {
    onProgress: (event) => list.push(event)
  })));
  assert.deepEqual(a, b);
  assert.equal(a.done, 100);
  assert.equal(a.status, 'done');
  assert.equal(requests.length, 50);
  assert.equal(settings.ai.tokenUsed, 150);
  assert.ok(writes.length > 1 && writes.length <= 8);
  assert.deepEqual(events[0], events[1]);
  assert.equal(events[0].filter((e) => e.phase === 'item' && !e.translation && !e.paragraphs).length, 100);
  assert.deepEqual(writes[0].translations.English.paragraphs.filter(Boolean).length, 1);
  assert.equal(translator.running('id', 'English'), false);
});

test('a partial provider failure retains completed text and retries only untranslated items', async (t) => {
  let fail = true;
  const { translator, requests, settings } = makeService(t, ['one', 'two', 'three'], (text) =>
    text === 'two' && fail ? 500 : text.toUpperCase());
  const partial = await translator.run('id', 'English');
  assert.equal(partial.status, 'partial');
  assert.equal(partial.failed, 1);
  assert.equal(partial.paragraphs[2], 'THREE');
  assert.doesNotMatch(JSON.stringify(partial), /private details/);
  fail = false;
  const complete = await translator.run('id', 'English');
  assert.equal(complete.status, 'done');
  assert.deepEqual(complete.paragraphs, ['ONE', 'TWO', 'THREE']);
  assert.deepEqual(requests, ['one', 'two', 'three', 'two']);
  assert.equal(settings.ai.tokenUsed, 9);
});

test('quota exhaustion, rejection and interrupted translation stop new requests without discarding results', async (t) => {
  const words = ['first', 'second', 'third', 'fourth'];
  const { translator, requests, settings, service, entry } = makeService(t, words, (text) => text === 'third' ? 429 : text);
  settings.ai.tokenLimit = 3;
  const limited = await translator.run('id', 'English', { concurrency: 1 });
  assert.equal(limited.failed, 3);
  assert.deepEqual(requests, ['first']);
  settings.ai.tokenLimit = 0;
  const rejected = await translator.run('id', 'English', { concurrency: 1 });
  assert.equal(rejected.failed, 2);
  assert.deepEqual(requests, ['first', 'second', 'third']);
  await assert.rejects(translator.run('id', 'French', {
    concurrency: 1,
    onProgress: (event) => { if (event.done === 1) service.shutdownController.abort(); }
  }), { name: 'AbortError' });
  assert.deepEqual(requests, ['first', 'second', 'third', 'first']);
  assert.equal(entry.translations.French.paragraphs[0], 'first');
  assert.equal(entry.translations.French.status, 'partial');
  assert.equal(entry.translations.English.paragraphs[1], 'second');
});
