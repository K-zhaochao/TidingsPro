const test = require('node:test');
const assert = require('node:assert/strict');
const { registerMediaProtocol } = require('../../src/main/media-protocol');

function proxyUrl(entryId, source) {
  return `tidings-media://stream/${encodeURIComponent(entryId)}?url=${encodeURIComponent(source)}`;
}

test('deferred media-only audio and video stream URLs retain exact entry binding', async () => {
  const audio = 'https://cdn.example.com/episode.m4a';
  const video = 'https://cdn.example.com/clip.mp4';
  const direct = 'https://cdn.example.com/direct.m4a';
  const entries = [
    { id: 'audio-entry', feedId: 'feed-a', type: 'audio', link: 'https://example.com/audio', __tidingsDeferredPayload: true },
    { id: 'video-entry', feedId: 'feed-a', type: 'videos', link: 'https://example.com/video', __tidingsDeferredPayload: true },
    { id: 'direct-entry', feedId: 'feed-a', type: 'audio', link: 'https://example.com/direct',
      audioUrl: direct, __tidingsDeferredPayload: true }
  ];
  const complete = new Map([
    ['audio-entry', { ...entries[0], media: [{ type: 'audio/mp4', url: audio }] }],
    ['video-entry', { ...entries[1], media: [{ type: 'video/mp4', url: video }] }],
    ['direct-entry', { ...entries[2], media: [{ type: 'audio/mp4', url: direct }] }]
  ]);
  const hydrated = [];
  const fetched = [];
  const service = {
    data: { feeds: [{ id: 'feed-a', xmlUrl: 'https://example.com/feed.xml' }], entries },
    async entryPayload(id) {
      hydrated.push(id);
      return complete.get(id);
    }
  };
  let handler;
  registerMediaProtocol({ handle: (_scheme, callback) => { handler = callback; } }, service, {
    childPolicyForRoot: async () => ({ mode: 'derived-public' }),
    fetchWithPolicy: async (url) => {
      fetched.push(url);
      return new Response(new Uint8Array([1, 2]), {
        headers: { 'content-type': url === video ? 'video/mp4' : 'audio/mp4' }
      });
    }
  });

  for (const [id, source] of [['audio-entry', audio], ['video-entry', video]]) {
    const response = await handler(new Request(proxyUrl(id, source)));
    assert.equal(response.status, 200, `${id} media-only source should stream`);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2]);
  }
  assert.deepEqual(hydrated, ['audio-entry', 'video-entry']);
  assert.deepEqual(fetched, [audio, video]);

  const directResponse = await handler(new Request(proxyUrl('direct-entry', direct)));
  assert.equal(directResponse.status, 200);
  await directResponse.arrayBuffer();
  assert.deepEqual(hydrated, ['audio-entry', 'video-entry'], 'projected direct URL needs no hydration');

  assert.equal((await handler(new Request(proxyUrl('audio-entry', video)))).status, 403);
  assert.equal((await handler(new Request(proxyUrl('video-entry', 'https://cdn.example.com/forged.mp4')))).status, 403);
  assert.deepEqual(fetched, [audio, video, direct]);
});
