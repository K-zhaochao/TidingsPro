const test = require('node:test');
const assert = require('node:assert/strict');
const { detectForumSource, linuxDoJsonUrl, linuxDoRssUrl, parseForumComments, parseForumThreadComments, fetchForumThreadComments, enrichForumReferences } = require('../../src/main/forum-comments');

function networkResponse(body, options = {}) {
  const buffer = Buffer.from(String(body || ''));
  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    url: options.url || 'https://linux.do/',
    headers: { 'content-type': options.contentType || 'text/html; charset=utf-8' },
    body: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
  };
}

function linuxDoTopicRss() {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>主题</title><link>https://linux.do/t/topic/1</link>
      <item><title>主题</title><link>https://linux.do/t/topic/1/3</link><guid>3</guid><dc:creator xmlns:dc="http://purl.org/dc/elements/1.1/">carol</dc:creator><pubDate>Thu, 13 Aug 2026 08:02:00 GMT</pubDate><description><![CDATA[<p>第三楼</p><p><a href="https://linux.do/t/topic/1/3">阅读完整话题</a></p>]]></description></item>
      <item><title>主题</title><link>https://linux.do/t/topic/1/2</link><guid>2</guid><dc:creator xmlns:dc="http://purl.org/dc/elements/1.1/">bob</dc:creator><pubDate>Thu, 13 Aug 2026 08:01:00 GMT</pubDate><description><![CDATA[<p>当前第二楼</p><p><a href="https://linux.do/t/topic/1/2">阅读完整话题</a></p>]]></description></item>
      <item><title>主题</title><link>https://linux.do/t/topic/1/1</link><guid>1</guid><dc:creator xmlns:dc="http://purl.org/dc/elements/1.1/">op</dc:creator><pubDate>Thu, 13 Aug 2026 08:00:00 GMT</pubDate><description><![CDATA[<p>主帖</p>]]></description></item>
    </channel></rss>`;
}

test('detects supported forum sources from item links', () => {
  assert.equal(detectForumSource('https://news.ycombinator.com/item?id=123'), 'hackernews');
  assert.equal(detectForumSource('https://www.v2ex.com/t/123'), 'v2ex');
  assert.equal(detectForumSource('https://linux.do/t/topic/123'), 'linuxdo');
  assert.equal(detectForumSource('https://lobste.rs/s/abc/story'), 'lobsters');
  assert.equal(detectForumSource('https://example.com/post'), '');
});

test('parses representative forum comment pages', () => {
  const hn = parseForumComments('hackernews', `
    <html><body>
      <span class="subtext">42 points by test 1 hour ago | 17 comments</span>
      <div class="commtext">First useful comment</div>
      <div class="commtext">Second useful comment</div>
    </body></html>
  `);
  assert.equal(hn.points, 42);
  assert.equal(hn.comments, 17);
  assert.deepEqual(hn.topComments, ['First useful comment', 'Second useful comment']);

  const v2ex = parseForumComments('v2ex', `
    <html><body>
      <div>共 9 条回复</div>
      <div class="reply_content">V2EX reply A</div>
      <div class="reply_content">V2EX reply B</div>
    </body></html>
  `);
  assert.equal(v2ex.comments, 9);
  assert.deepEqual(v2ex.topComments, ['V2EX reply A', 'V2EX reply B']);

  const lobsters = parseForumComments('lobsters', `
    <html><body>
      <div>15 points | 4 comments</div>
      <div class="comment_text">Lobsters comment</div>
    </body></html>
  `);
  assert.equal(lobsters.points, 15);
  assert.equal(lobsters.comments, 4);
  assert.deepEqual(lobsters.topComments, ['Lobsters comment']);
});

test('parses V2EX and Linux.do thread replies in speech order', () => {
  const v2ex = parseForumThreadComments('v2ex', `
    <html><body>
      <div class="cell" id="r_2">
        <table><tr><td>
          <strong><a href="/member/bob">bob</a></strong>
          <span class="ago">2 分钟前</span>
          <span class="no">2</span>
          <div class="reply_content">第二条<br>仍然保留换行</div>
        </td></tr></table>
      </div>
      <div class="cell" id="r_1">
        <strong><a href="/member/alice">alice</a></strong>
        <span class="ago">1 分钟前</span>
        <span class="no">1</span>
        <div class="reply_content">第一条回复<img src="../assets/reply.png?x=1&amp;y=2"></div>
      </div>
    </body></html>
  `, { baseUrl: 'https://www.v2ex.com/t/123' });
  assert.deepEqual(v2ex.map((comment) => comment.author), ['alice', 'bob']);
  assert.equal(v2ex[1].floor, 2);
  assert.match(v2ex[1].body[0].zh, /第二条\n仍然保留换行/);
  assert.equal(
    v2ex[0].body.find((block) => block.t === 'img').src,
    'https://www.v2ex.com/assets/reply.png?x=1&y=2'
  );

  const linuxdo = parseForumThreadComments('linuxdo', JSON.stringify({
    post_stream: {
      posts: [
        { id: 10, post_number: 1, username: 'op', created_at: '2026-07-02T08:00:00.000Z', cooked: '<p>主帖</p>' },
        { id: 11, post_number: 3, username: 'carol', created_at: '2026-07-02T08:02:00.000Z', cooked: '<p>第三楼</p>' },
        { id: 12, post_number: 2, username: 'bob', created_at: '2026-07-02T08:01:00.000Z', cooked: '<p>第二楼<br>补充</p>' }
      ]
    }
  }), { baseUrl: 'https://linux.do/t/topic/1.json' });
  assert.deepEqual(linuxdo.map((comment) => comment.author), ['bob', 'carol']);
  assert.equal(linuxdo[0].floor, 2);
  assert.match(linuxdo[0].body[0].zh, /第二楼\n补充/);
});

test('preserves the Discourse page when building the Linux.do JSON URL', () => {
  assert.equal(
    linuxDoJsonUrl('https://linux.do/t/topic/2582599?page=133#post_2730'),
    'https://linux.do/t/topic/2582599.json?page=133'
  );
  assert.equal(
    linuxDoRssUrl('https://linux.do/t/topic/2582599?page=133#post_2730'),
    'https://linux.do/t/-/2582599.rss'
  );
});

test('falls back from a Linux.do JSON 429 to topic RSS and keeps only later replies', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('.json')) {
      return new Response('<html><title>Just a moment...</title></html>', {
        status: 429,
        headers: { 'content-type': 'text/html; charset=UTF-8', 'cf-mitigated': 'challenge' }
      });
    }
    return new Response(linuxDoTopicRss(), {
      status: 200,
      headers: { 'content-type': 'application/rss+xml; charset=utf-8' }
    });
  };
  try {
    const result = await fetchForumThreadComments('https://linux.do/t/topic/1#post_2');
    assert.deepEqual(calls, [
      'https://linux.do/t/topic/1.json',
      'https://linux.do/t/-/1.rss'
    ]);
    assert.equal(result.status, 'ok');
    assert.equal(result.fallback, 'topic-rss');
    assert.deepEqual(result.comments.map((comment) => comment.floor), [3]);
    assert.equal(result.comments[0].author, 'carol');
    assert.equal(result.comments[0].text, '第三楼');
    assert.equal(result.comments[0].body.some((block) => block.zh === '阅读完整话题'), false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('deduplicates concurrent Linux.do thread requests before parsing the selected floor', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  global.fetch = async () => {
    calls += 1;
    await pending;
    return new Response(JSON.stringify({
      post_stream: { posts: [
        { id: 1, post_number: 1, username: 'op', cooked: '<p>主帖</p>' },
        { id: 2, post_number: 2, username: 'bob', cooked: '<p>第二楼</p>' },
        { id: 3, post_number: 3, username: 'carol', cooked: '<p>第三楼</p>' }
      ] }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const first = fetchForumThreadComments('https://linux.do/t/topic/1#post_1');
    const second = fetchForumThreadComments('https://linux.do/t/topic/1#post_2');
    release();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.deepEqual(firstResult.comments.map((comment) => comment.floor), [2, 3]);
    assert.deepEqual(secondResult.comments.map((comment) => comment.floor), [3]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('keeps the original Linux.do 429 when the topic RSS fallback also fails', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    return new Response('unavailable', {
      status: String(url).endsWith('.json') ? 429 : 503,
      headers: { 'content-type': 'text/plain' }
    });
  };
  try {
    await assert.rejects(
      () => fetchForumThreadComments('https://linux.do/t/topic/9#post_4'),
      (error) => error.code === 'HTTP_429'
    );
    assert.deepEqual(calls, [
      'https://linux.do/t/topic/9.json',
      'https://linux.do/t/-/9.rss'
    ]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('routes Linux.do JSON and topic RSS fallback through the shared network client', async () => {
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async () => assert.fail('global fetch must not bypass the shared network client');
  const networkClient = {
    async fetchBounded(options) {
      assert.equal(this, networkClient);
      requests.push(options);
      if (options.url.endsWith('.json')) {
        return networkResponse('rate limited', {
          ok: false,
          status: 429,
          url: options.url,
          contentType: 'text/plain'
        });
      }
      return networkResponse(linuxDoTopicRss(), {
        url: options.url,
        contentType: 'application/rss+xml; charset=utf-8'
      });
    }
  };
  try {
    const result = await fetchForumThreadComments('https://linux.do/t/topic/1#post_2', {
      networkClient,
      timeoutMs: 5000
    });
    assert.deepEqual(requests.map(({ url }) => url), [
      'https://linux.do/t/topic/1.json',
      'https://linux.do/t/-/1.rss'
    ]);
    assert.equal(requests.every(({ signal }) => signal instanceof AbortSignal), true);
    assert.equal(requests.every(({ timeoutMs }) => timeoutMs > 0 && timeoutMs <= 5000), true);
    assert.equal(result.fallback, 'topic-rss');
    assert.deepEqual(result.comments.map((comment) => comment.floor), [3]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('prefers an injected fetch implementation over the network client for Linux.do comments', async () => {
  const fetchCalls = [];
  let networkCalls = 0;
  const result = await fetchForumThreadComments('https://linux.do/t/topic/2', {
    networkClient: {
      async fetchBounded() {
        networkCalls += 1;
        throw new Error('network client must not run when fetchImpl is provided');
      }
    },
    fetchImpl: async (url) => {
      fetchCalls.push(String(url));
      if (String(url).endsWith('.json')) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'content-type': 'text/plain' }
        });
      }
      return new Response(linuxDoTopicRss(), {
        status: 200,
        headers: { 'content-type': 'application/rss+xml; charset=utf-8' }
      });
    }
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.fallback, 'topic-rss');
  assert.deepEqual(fetchCalls, [
    'https://linux.do/t/topic/2.json',
    'https://linux.do/t/-/2.rss'
  ]);
  assert.equal(networkCalls, 0);
});

test('propagates network and abort options through forum reference enrichment', async () => {
  const controller = new AbortController();
  let receivedSignal = null;
  const networkClient = {
    fetchBounded(options) {
      receivedSignal = options.signal;
      return new Promise((_resolve, reject) => {
        const rejectAborted = () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        };
        if (options.signal.aborted) rejectAborted();
        else options.signal.addEventListener('abort', rejectAborted, { once: true });
      });
    }
  };
  const references = [{ type: 'x', ref: '[1]', link: 'https://linux.do/t/topic/3' }];
  const pending = enrichForumReferences(references, {
    networkClient,
    signal: controller.signal,
    timeoutMs: 5000
  });
  controller.abort();
  const result = await pending;
  assert.equal(receivedSignal?.aborted, true);
  assert.equal(result.attempted, 1);
  assert.equal(result.failures.length, 1);
  assert.equal(references[0].commentEnrichment.error, 'aborted');
});

test('forum previews ignore page metadata and bound unique excerpts after truncation', () => {
  const long = 'A'.repeat(500);
  const html = `<title>999 回复</title><script>888 回复</script><body>3 回复
    <div class="reply_content">${long} one</div><div class="reply_content">${long} two</div>
    <div class="reply_content">Last</div></body>`;
  const preview = parseForumComments('v2ex', html, { maxComments: 2 });
  assert.equal(preview.comments, 3);
  assert.deepEqual(preview.topComments, [long, 'Last']);
});
