const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');
const iconv = require('iconv-lite');
const { JSDOM } = require('jsdom');
const { stripHtml, readableTextFromHtml, contentBlocks, fetchReadableArticle, fetchText, parseReadableArticleSource, parseFeedUrl, parseFetchedFeedContent, discoverFeedCandidates, decodeTextBuffer, parseFoloShareUrl, resolveFeedInput, resolveFeedIcon, extractImages, normalizeAssetUrl, isIntentionallyBodylessEntry } = require('../../src/main/feed-service');
const { explicitFeedRootPolicy, derivedPublicPolicy } = require('../../src/main/network-policy');
const {
  RSSHUB_INSTANCES_DOCS_URL,
  RSSHUB_PUBLIC_INSTANCE_BASES,
  candidateUrlForBase,
  rssHubFallbackCandidates,
  validateRssHubFallbackCandidate,
  findRssHubFallback
} = require('../../src/main/rsshub-fallback');

function mockFetchResponse(body, options = {}) {
  return {
    ok: options.ok ?? true,
    status: options.status || 200,
    url: options.url || 'https://example.com/',
    headers: { get: () => options.contentType || 'text/html; charset=utf-8' },
    text: async () => body
  };
}

function mockNetworkResponse(body, options = {}) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''));
  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    url: options.url || 'https://example.com/',
    headers: { 'content-type': options.contentType || 'text/html; charset=utf-8', ...(options.headers || {}) },
    body: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
    network: options.network || {
      url: options.url || 'https://example.com/',
      addresses: [],
      hasPrivateAddress: false
    },
    parserAdmission: options.parserAdmission || null
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

function loadFeedServiceWithParser(parseFeedInWorker, acquireFeedParserAdmission = async () => null) {
  const modulePath = require.resolve('../../src/main/feed-service');
  delete require.cache[modulePath];
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === './feed-parser-pool' && parent?.filename === modulePath) {
      return { parseFeedInWorker, acquireFeedParserAdmission };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
  }
}

test('plain text feed entries preserve escaped characters, code-like text and translation slots without a DOM', async () => {
  const original = JSDOM.fragment;
  JSDOM.fragment = () => { throw new Error('plain text should not build a DOM'); };
  try {
    const parsed = await parseFetchedFeedContent({
      url: 'https://example.test/rss', contentType: 'application/rss+xml',
      text: '<rss version="2.0"><channel><title>Plain</title><item><title>日刊</title><description>Plain text only</description></item></channel></rss>'
    });
    assert.equal(parsed.entries[0].summary, 'Plain text only');
    assert.equal(parsed.entries[0].body[0].zh, 'Plain text only');
    assert.deepEqual(contentBlocks('  简报 &amp; a &lt; b\r\n\n\n More  ', '', [], { paragraphs: ['translation'] }), [
      { t: 'p', lead: true, zh: '简报 & a < b\n\nMore', en: 'translation' }
    ]);
    assert.equal(readableTextFromHtml('  A &amp; B&nbsp;C  '), 'A & B C');
    assert.equal(readableTextFromHtml('Hello　Ｗorld'), 'Hello　Ｗorld');
  } finally {
    JSDOM.fragment = original;
  }
});

test('nested text preserves block boundaries, inline spacing, line breaks and ignores hidden media', () => {
  const source = '<section><p>开<strong>头</strong><br>新行</p><div>左<span>中</span>右</div></section>'
    + '<style>.test{}</style><script>ignored</script><video>hidden</video><p>末尾</p>';
  assert.equal(readableTextFromHtml(source), '开头\n新行\n\n左中右\n\n末尾');
  const blocks = contentBlocks('<p>A <a href="https://example.test/">link</a><br>line 2</p>', '', []);
  assert.equal(blocks[0].zh, 'A link\nline 2');
  assert.match(blocks[0].html, /href="https:\/\/example.test\//);
});

test('strips unsafe HTML text for excerpts', () => {
  assert.equal(stripHtml('<p>Hello <b>Tidings</b></p><script>x()</script>'), 'Hello Tidings');
});

test('normalizes RSS scalar identity fields before building entry IDs', async () => {
  const { parseFetchedFeedContent } = require('../../src/main/feed-service');
  const { stableId } = require('../../src/main/store');
  const feedUrl = 'https://example.com/microsoft.xml';
  const firstLink = 'https://example.com/articles/one';
  const secondLink = 'https://example.com/articles/two';
  const stableLink = 'https://example.com/articles/stable';
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Microsoft</title>
    <item><title>Shared title</title><link>${firstLink}</link><guid isPermaLink="false"></guid></item>
    <item><title>Shared title</title><link>${secondLink}</link><guid isPermaLink="false" /></item>
    <item><title>Stable guid</title><link>${stableLink}</link><guid isPermaLink="false">microsoft-guid</guid></item>
    <item><title kind="empty"></title><link kind="empty"></link><guid>safe-fields</guid></item>
  </channel></rss>`;

  const parsed = await parseFetchedFeedContent({
    url: feedUrl,
    contentType: 'application/rss+xml',
    text: xml
  });

  assert.equal(parsed.entries.length, 4);
  assert.equal(parsed.entries[0].id, stableId(`${feedUrl}::${firstLink}:Shared title`));
  assert.equal(parsed.entries[1].id, stableId(`${feedUrl}::${secondLink}:Shared title`));
  assert.notEqual(parsed.entries[0].id, parsed.entries[1].id);
  assert.equal(parsed.entries[2].id, stableId(`${feedUrl}:microsoft-guid:${stableLink}:Stable guid`));
  assert.equal(parsed.entries[3].title, '(无标题)');
  assert.equal(parsed.entries[3].link, '');
  assert.equal(parsed.entries[3].id, stableId(`${feedUrl}:safe-fields::`));

  const atomUrl = 'https://example.com/atom.xml';
  const atomLink = 'https://example.com/articles/atom';
  const atom = await parseFetchedFeedContent({
    url: atomUrl,
    contentType: 'application/atom+xml',
    text: `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title>
      <entry><title>Atom title</title><link rel="alternate" href="${atomLink}"/>
        <id scheme="opaque">atom-id</id><updated>2026-01-01T00:00:00Z</updated></entry>
    </feed>`
  });
  assert.equal(atom.entries[0].id, stableId(`${atomUrl}:atom-id:${atomLink}:Atom title`));
});

test('classifies podcast enclosures as audio and preserves playback metadata', async () => {
  const { parseFetchedFeedContent } = require('../../src/main/feed-service');
  const audioUrl = 'https://cdn.example.com/episodes/one.m4a?token=public';
  const parsed = await parseFetchedFeedContent({
    url: 'https://example.com/podcast.xml',
    contentType: 'application/rss+xml',
    text: `<?xml version="1.0"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
      <title>Example Podcast</title><item><title>Episode one</title><guid>episode-one</guid>
      <link>https://example.com/episodes/one</link><itunes:duration>01:19:49</itunes:duration>
      <enclosure url="${audioUrl}" type="audio/mp4" length="77450292" /></item>
    </channel></rss>`
  });

  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].type, 'audio');
  assert.equal(parsed.entries[0].audioUrl, audioUrl);
  assert.equal(parsed.entries[0].audioMime, 'audio/mp4');
  assert.equal(parsed.entries[0].audioBytes, 77450292);
  assert.equal(parsed.entries[0].duration, '01:19:49');
  assert.deepEqual(parsed.entries[0].media[0], {
    role: 'audio',
    url: audioUrl,
    type: 'audio/mp4',
    length: 77450292,
    duration: '01:19:49'
  });
});

test('classifies JSON Feed audio attachments and keeps numeric duration', async () => {
  const { parseFetchedFeedContent } = require('../../src/main/feed-service');
  const parsed = await parseFetchedFeedContent({
    url: 'https://example.com/feed.json',
    contentType: 'application/feed+json',
    text: JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'JSON Podcast',
      items: [{
        id: 'episode-json',
        title: 'JSON episode',
        url: 'https://example.com/episodes/json',
        attachments: [{
          url: 'https://cdn.example.com/episodes/json.mp3',
          mime_type: 'audio/mpeg',
          size_in_bytes: 12345,
          duration_in_seconds: 95
        }]
      }]
    })
  });

  assert.equal(parsed.entries[0].type, 'audio');
  assert.equal(parsed.entries[0].audioUrl, 'https://cdn.example.com/episodes/json.mp3');
  assert.equal(parsed.entries[0].audioBytes, 12345);
  assert.equal(parsed.entries[0].duration, '95');
});

test('classifies Atom enclosure links as audio attachments', async () => {
  const audioUrl = 'https://example.com/episodes/atom.m4a';
  const parsed = await parseFetchedFeedContent({
    url: 'https://example.com/podcast.atom',
    contentType: 'application/atom+xml',
    text: `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Podcast</title>
      <link rel="alternate" href="https://example.com/podcast"/>
      <entry><id>atom-episode</id><title>Atom episode</title><updated>2026-08-30T00:00:00Z</updated>
        <link rel="alternate" href="https://example.com/episodes/atom"/>
        <link rel="enclosure" href="/episodes/atom.m4a" type="audio/mp4" length="45678"/>
      </entry></feed>`
  });

  assert.equal(parsed.entries[0].type, 'audio');
  assert.equal(parsed.entries[0].audioUrl, audioUrl);
  assert.equal(parsed.entries[0].audioMime, 'audio/mp4');
  assert.equal(parsed.entries[0].audioBytes, 45678);
});

test('uses Media RSS medium when MIME and file extension are unavailable', async () => {
  const videoUrl = 'https://cdn.example.com/assets/opaque-video';
  const parsed = await parseFetchedFeedContent({
    url: 'https://example.com/video.xml',
    contentType: 'application/rss+xml',
    text: `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
      <title>Media RSS Video</title><link>https://example.com/video</link><item><title>Episode</title><guid>video-1</guid>
      <media:group><media:content url="${videoUrl}" medium="video" fileSize="123" duration="45"/></media:group></item>
    </channel></rss>`
  });

  assert.equal(parsed.entries[0].type, 'videos');
  assert.equal(parsed.entries[0].videoUrl, videoUrl);
  assert.equal(parsed.entries[0].media[0].type, 'video');
});

test('checks every JSON Feed attachment instead of only the first one', async () => {
  const audioUrl = 'https://cdn.example.com/episodes/multi.mp3';
  const parsed = await parseFetchedFeedContent({
    url: 'https://example.com/feed.json',
    contentType: 'application/feed+json',
    text: JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'JSON Podcast',
      items: [{
        id: 'multi-attachment',
        content_text: 'Episode notes',
        attachments: [
          { url: 'https://cdn.example.com/episodes/cover.jpg', mime_type: 'image/jpeg' },
          { url: audioUrl, mime_type: 'audio/mpeg', size_in_bytes: 9876, duration_in_seconds: 61 }
        ]
      }]
    })
  });

  assert.equal(parsed.entries[0].type, 'audio');
  assert.equal(parsed.entries[0].audioUrl, audioUrl);
  assert.equal(parsed.entries[0].audioBytes, 9876);
  assert.equal(parsed.entries[0].duration, '61');
  assert.equal(parsed.entries[0].media.length, 2);
});

test('exposes an explicit Podcasting 2.0 medium as a feed classification hint', async () => {
  const parsed = await parseFetchedFeedContent({
    url: 'https://example.com/audiobook.xml',
    contentType: 'application/rss+xml',
    text: `<?xml version="1.0"?><rss version="2.0" xmlns:pc="https://podcastindex.org/namespace/1.0"><channel>
      <title>Audiobook</title><link>https://example.com/book</link><pc:medium>audiobook</pc:medium>
      <item><title>Chapter one</title><guid>chapter-1</guid></item>
    </channel></rss>`
  });

  assert.equal(parsed.declaredType, 'audio');
});

test('waits for beforeParse after each fetched response, including feed discovery', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/page') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<html><head><link rel="alternate" type="application/rss+xml" href="/rss.xml"></head></html>');
      return;
    }
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>'
      + '<item><title>One</title><link>http://example.test/one</link><guid>one</guid></item>'
      + '</channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const calls = [];
    const parsed = await parseFeedUrl(`http://127.0.0.1:${server.address().port}/page`, {
      fetchIcon: false,
      beforeParse: async () => {
        calls.push(calls.length + 1);
        await Promise.resolve();
      }
    });

    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.discoveredFromHtml, true);
    assert.deepEqual(calls, [1, 2]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('uses the same network client for the root page and its discovered Feed', async () => {
  const requests = [];
  let admissionReleases = 0;
  const networkClient = {
    async fetchBounded(options) {
      assert.equal(this, networkClient);
      requests.push(options);
      const isPage = options.url.endsWith('/page');
      return mockNetworkResponse(isPage ? '<html>discovery</html>' : '<rss/>', {
        url: options.url,
        contentType: isPage ? 'text/html; charset=utf-8' : 'application/rss+xml; charset=utf-8',
        parserAdmission: await options.acquireBodyAdmission()
      });
    }
  };
  let parses = 0;
  const { parseFeedUrl: parseWithMockParser } = loadFeedServiceWithParser(
    async (payload) => {
      parses += 1;
      if (parses === 1) {
        throw Object.assign(new Error('not a feed'), { feedCandidates: ['https://example.com/feed.xml'] });
      }
      return {
        title: 'Discovered through client',
        feedUrl: payload.fetched.url,
        htmlUrl: '',
        iconFeed: {},
        declaredIconUrl: '',
        fallbackIconUrl: '',
        entries: [],
        captionTargets: []
      };
    },
    async () => ({ release: () => { admissionReleases += 1; } })
  );

  const parsed = await parseWithMockParser('https://example.com/page', {
    networkClient,
    fetchIcon: false,
    requestHeaders: { 'if-none-match': '"homepage"' }
  });

  assert.equal(parsed.discoveredFromHtml, true);
  assert.deepEqual(requests.map(({ url }) => url), [
    'https://example.com/page',
    'https://example.com/feed.xml'
  ]);
  assert.equal(requests[0].headers['if-none-match'], '"homepage"');
  assert.equal(requests[1].headers['if-none-match'], undefined);
  assert.equal(requests[0].policy.mode, 'explicit-feed-root');
  assert.equal(requests[1].policy.mode, 'derived-public');
  assert.equal(requests.every(({ acquireBodyAdmission }) => typeof acquireBodyAdmission === 'function'), true);
  assert.equal(admissionReleases, 2);
});

test('passes parser concurrency through waitable admission and keeps response bodies transferable', async () => {
  const calls = [];
  let rejectedAdmission = false;
  const { parseFeedUrl: parseWithMockParser } = loadFeedServiceWithParser(async (payload, options) => {
    calls.push({ payload, options });
    if (!rejectedAdmission) {
      rejectedAdmission = true;
      throw Object.assign(new Error('Feed parser admission queue is full'), { code: 'FEED_PARSER_ADMISSION_FULL' });
    }
    return {
      title: 'Parser limits',
      feedUrl: payload.fetched.url,
      htmlUrl: '',
      iconFeed: {},
      declaredIconUrl: '',
      fallbackIconUrl: '',
      entries: [],
      captionTargets: []
    };
  });
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>F</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/rss.xml`;
    await parseWithMockParser(url, { fetchIcon: false, maxConcurrency: 1 });
    await parseWithMockParser(url, { fetchIcon: false, maxConcurrency: 2 });

    assert.deepEqual(calls.map((call) => call.options.maxConcurrency), [1, 1, 2]);
    assert.deepEqual(calls.map((call) => call.options.waitForCapacity), [true, true, true]);
    for (const call of calls) {
      assert.ok(call.payload.fetched.body instanceof ArrayBuffer);
      assert.deepEqual(call.options.transferList, [call.payload.fetched.body]);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('acquires parser byte admission after response headers but before reading the body', async () => {
  const admissionGate = deferred();
  const admissionCalls = [];
  const originalFetch = global.fetch;
  let requests = 0;
  let bodyReads = 0;
  let released = 0;
  const admission = { release: () => { released += 1; } };
  const { parseFeedUrl: parseWithAdmission } = loadFeedServiceWithParser(
    async (payload, options) => ({
      title: 'Admitted',
      feedUrl: payload.fetched.url,
      htmlUrl: '',
      iconFeed: {},
      declaredIconUrl: '',
      fallbackIconUrl: '',
      entries: [],
      captionTargets: []
    }),
    (options) => {
      admissionCalls.push(options);
      return admissionGate.promise;
    }
  );
  global.fetch = async (url) => {
    requests += 1;
    return {
      ok: true,
      status: 200,
      url: String(url),
      headers: {
        get(name) {
          return String(name).toLowerCase() === 'content-type'
            ? 'application/rss+xml; charset=utf-8'
            : '';
        }
      },
      body: {
        async *[Symbol.asyncIterator]() {
          bodyReads += 1;
          yield Buffer.from('<?xml version="1.0"?><rss version="2.0"><channel><title>F</title></channel></rss>');
        }
      }
    };
  };
  try {
    const pending = parseWithAdmission('https://example.com/rss.xml', {
      fetchIcon: false,
      maxConcurrency: 1
    });
    await nextTurn();
    assert.equal(requests, 1);
    assert.equal(bodyReads, 0);
    assert.equal(admissionCalls.length, 1);
    assert.equal(admissionCalls[0].byteSize, 32 * 1024 * 1024);
    assert.equal(admissionCalls[0].maxConcurrency, 1);

    admissionGate.resolve(admission);
    const parsed = await pending;
    assert.equal(parsed.title, 'Admitted');
    assert.equal(bodyReads, 1);
    assert.equal(released, 1);
  } finally {
    admissionGate.resolve(admission);
    global.fetch = originalFetch;
  }
});

test('keeps parser concurrency and waitable admission across HTML feed discovery', async () => {
  const calls = [];
  const { parseFeedUrl: parseWithMockParser } = loadFeedServiceWithParser(async (payload, options) => {
    calls.push({ payload, options });
    if (calls.length === 1) {
      throw Object.assign(new Error('not a feed'), {
        feedCandidates: [`${new URL(payload.fetched.url).origin}/feed.xml`]
      });
    }
    return {
      title: 'Discovered',
      feedUrl: payload.fetched.url,
      htmlUrl: '',
      iconFeed: {},
      declaredIconUrl: '',
      fallbackIconUrl: '',
      entries: [],
      captionTargets: []
    };
  });
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', req.url === '/page' ? 'text/html; charset=utf-8' : 'application/rss+xml; charset=utf-8');
    res.end(req.url === '/page'
      ? '<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>'
      : '<?xml version="1.0"?><rss version="2.0"><channel><title>F</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const port = server.address().port;
    calls.length = 0;
    const result = await parseWithMockParser(`http://127.0.0.1:${port}/page`, {
      fetchIcon: false,
      maxConcurrency: 1
    });

    assert.equal(result.discoveredFromHtml, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((call) => call.options.maxConcurrency), [1, 1]);
    assert.deepEqual(calls.map((call) => call.options.waitForCapacity), [true, true]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('does not reuse homepage validators for an autodiscovered feed URL', async () => {
  const requested = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    requested.push({ url: String(url), headers: { ...options.headers } });
    if (String(url).endsWith('/page')) {
      return mockFetchResponse(
        '<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>',
        { url: String(url), contentType: 'text/html; charset=utf-8' }
      );
    }
    return mockFetchResponse(
      '<?xml version="1.0"?><rss version="2.0"><channel><title>F</title></channel></rss>',
      { url: String(url), contentType: 'application/rss+xml; charset=utf-8' }
    );
  };
  try {
    await parseFeedUrl('https://example.com/page', {
      fetchIcon: false,
      requestHeaders: { 'if-none-match': '"homepage"', 'if-modified-since': 'Sun, 23 Aug 2026 08:00:00 GMT' }
    });
    assert.equal(requested[0].headers['if-none-match'], '"homepage"');
    assert.equal(requested[1].headers['if-none-match'], undefined);
    assert.equal(requested[1].headers['if-modified-since'], undefined);
  } finally {
    global.fetch = originalFetch;
  }
});

test('stops retrying parser admission when the feed timeout expires', async () => {
  let calls = 0;
  const { parseFeedUrl: parseWithSaturatedParser } = loadFeedServiceWithParser(async () => {
    calls += 1;
    throw Object.assign(new Error('Feed parser admission queue is full'), { code: 'FEED_PARSER_ADMISSION_FULL' });
  });
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>F</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    await assert.rejects(
      parseWithSaturatedParser(`http://127.0.0.1:${server.address().port}/rss.xml`, {
        fetchIcon: false,
        timeoutMs: 25
      }),
      (error) => error?.name === 'AbortError'
    );
    assert.ok(calls >= 1);
    assert.ok(calls < 10);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('stops retrying parser admission immediately when the caller aborts', async () => {
  let calls = 0;
  const { parseFeedUrl: parseWithSaturatedParser } = loadFeedServiceWithParser(async () => {
    calls += 1;
    throw Object.assign(new Error('Feed parser admission queue is full'), { code: 'FEED_PARSER_ADMISSION_FULL' });
  });
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>F</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const controller = new AbortController();
  try {
    const pending = parseWithSaturatedParser(`http://127.0.0.1:${server.address().port}/rss.xml`, {
      fetchIcon: false,
      timeoutMs: 1000,
      signal: controller.signal
    });
    while (!calls) await new Promise((resolve) => setImmediate(resolve));
    controller.abort();

    await assert.rejects(pending, (error) => error?.name === 'AbortError');
    assert.equal(calls, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('aborts in-flight icon work when the parseFeedUrl caller aborts', async () => {
  const originalFetch = global.fetch;
  const iconStarted = deferred();
  let iconSignal;
  global.fetch = async (url, options = {}) => {
    if (String(url).endsWith('/rss.xml')) {
      return mockFetchResponse(
        '<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>'
          + '<link>https://example.com/</link><image><url>https://example.com/icon.png</url></image></channel></rss>',
        { url: String(url), contentType: 'application/rss+xml; charset=utf-8' }
      );
    }
    iconSignal = options.signal;
    iconStarted.resolve();
    return new Promise((_resolve, reject) => {
      const abort = () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (options.signal?.aborted) abort();
      else options.signal?.addEventListener('abort', abort, { once: true });
    });
  };
  const controller = new AbortController();
  try {
    const pending = parseFeedUrl('https://example.com/rss.xml', {
      signal: controller.signal,
      timeoutMs: 1000
    });
    await iconStarted.promise;
    const abortAt = Date.now();
    controller.abort();
    await assert.rejects(pending, (error) => error?.name === 'AbortError');
    assert.ok(Date.now() - abortAt < 500, 'icon request outlived the caller abort');
    assert.equal(iconSignal.aborted, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('shares the parseFeedUrl deadline with caption fetches', async () => {
  const originalFetch = global.fetch;
  let captionSignal;
  const { parseFeedUrl: parseWithCaptionTarget } = loadFeedServiceWithParser(async (payload) => ({
    title: 'Video feed',
    feedUrl: payload.fetched.url,
    htmlUrl: '',
    iconFeed: {},
    declaredIconUrl: '',
    fallbackIconUrl: '',
    entries: [{ subtitles: [], subtitleStatus: 'missing' }],
    captionTargets: [{ entryIndex: 0, videoId: 'video-id' }]
  }));
  global.fetch = async (url, options = {}) => {
    if (String(url).endsWith('/rss.xml')) {
      return mockFetchResponse('<rss/>', { url: String(url), contentType: 'application/rss+xml; charset=utf-8' });
    }
    captionSignal = options.signal;
    return new Promise((_resolve, reject) => {
      const abort = () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (options.signal?.aborted) abort();
      else options.signal?.addEventListener('abort', abort, { once: true });
    });
  };
  try {
    const startedAt = Date.now();
    await assert.rejects(
      parseWithCaptionTarget('https://example.com/rss.xml', {
        fetchIcon: false,
        fetchSubtitles: true,
        timeoutMs: 30
      }),
      (error) => error?.name === 'AbortError'
    );
    assert.ok(Date.now() - startedAt < 500, 'caption request outlived the shared feed deadline');
    assert.equal(captionSignal.aborted, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('propagates networkClient to caption and icon requests', async () => {
  const icon = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64'
  );
  const requests = [];
  const networkClient = {
    async fetchBounded(options) {
      requests.push(options);
      if (options.url === 'https://example.com/feed.xml') {
        return mockNetworkResponse('<rss/>', {
          url: options.url,
          contentType: 'application/rss+xml; charset=utf-8'
        });
      }
      if (options.url === 'https://example.com/icon.png') {
        return mockNetworkResponse(icon, { url: options.url, contentType: 'image/png' });
      }
      if (options.url.includes('type=list')) {
        return mockNetworkResponse('<transcript_list><track lang_code="en" name="English"/></transcript_list>', {
          url: options.url,
          contentType: 'text/xml'
        });
      }
      if (options.url.startsWith('https://video.google.com/timedtext?')) {
        return mockNetworkResponse('WEBVTT\n\n00:00.000 --> 00:01.000\nHello', {
          url: options.url,
          contentType: 'text/vtt'
        });
      }
      return mockNetworkResponse('', { ok: false, status: 404, url: options.url });
    }
  };
  const { parseFeedUrl: parseWithCaptionTarget } = loadFeedServiceWithParser(async (payload) => ({
    title: 'Video feed',
    feedUrl: payload.fetched.url,
    htmlUrl: '',
    iconFeed: { icon: 'https://example.com/icon.png' },
    declaredIconUrl: 'https://example.com/icon.png',
    fallbackIconUrl: '',
    entries: [{ subtitles: [], subtitleStatus: 'missing' }],
    captionTargets: [{ entryIndex: 0, videoId: 'video-id' }]
  }));

  const parsed = await parseWithCaptionTarget('https://example.com/feed.xml', {
    networkClient,
    fetchIcon: true,
    fetchSubtitles: true
  });

  assert.match(parsed.iconUrl, /^data:image\/png;base64,/);
  assert.equal(parsed.entries[0].subtitleStatus, 'available');
  assert.equal(parsed.entries[0].subtitles[0].text, 'WEBVTT\n\n00:00.000 --> 00:01.000\nHello');
  assert.equal(requests.some(({ url }) => url === 'https://example.com/icon.png'), true);
  assert.equal(requests.filter(({ url }) => url.startsWith('https://video.google.com/timedtext?')).length, 2);
  assert.equal(requests.every(({ policy }) => policy.mode === 'derived-public'), false);
  assert.equal(requests.filter(({ url }) => url.includes('video.google.com')).every(({ policy }) => policy.mode === 'derived-public'), true);
});

test('does not start another icon stage after the shared feed deadline expires', async () => {
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (url) => {
    requests.push(String(url));
    if (String(url).endsWith('/rss.xml')) {
      return mockFetchResponse(
        '<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>'
          + '<link>https://example.com/site</link><image><url>https://example.com/icon.png</url></image></channel></rss>',
        { url: String(url), contentType: 'application/rss+xml; charset=utf-8' }
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    return mockFetchResponse('not an image', {
      url: String(url),
      contentType: 'text/plain'
    });
  };
  try {
    await assert.rejects(
      parseFeedUrl('https://example.com/rss.xml', { timeoutMs: 15 }),
      (error) => error?.name === 'AbortError'
    );
    assert.equal(requests.some((url) => url === 'https://example.com/site'), false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('extracts only the linked Linux.do post instead of the whole crawler page', () => {
  const article = parseReadableArticleSource({
    url: 'https://linux.do/t/topic/2740389',
    requestedUrl: 'https://linux.do/t/topic/2740389#post_5',
    text: `<!doctype html><html><head><title>目标主题 - 第 133 页 - 搞七捻三 - LINUX DO</title></head><body>
      <div id="post_1" class="topic-body crawler-post">
        <div class="crawler-post-meta"><span class="creator"><a href="/u/op"><span>op</span></a></span></div>
        <div class="post" itemprop="text"><p>不应混入的主帖正文和其他楼层内容。</p></div>
      </div>
      <div id="post_5" class="topic-body crawler-post">
        <div class="crawler-post-meta"><span class="creator"><a href="/u/replier"><span>replier</span></a></span></div>
        <div class="post" itemprop="text"><p>只保留用户点开的第五楼正文。</p></div>
      </div>
      <div id="related-topics"><h3>相关话题</h3><p>也不应进入正文。</p></div>
    </body></html>`
  });

  assert.equal(article.title, '目标主题');
  assert.equal(article.byline, 'replier');
  assert.equal(article.text, '只保留用户点开的第五楼正文。');
  assert.equal(article.body.length, 1);
  assert.doesNotMatch(article.contentHtml, /主帖|相关话题/);
});

test('keeps Discourse emoji inline and excludes it from article media images', () => {
  const html = '<p>感谢佬 <img src="https://cdn.example/emoji/smile.png" class="emoji" alt=":smile:" width="20" height="20"> 马上去试试</p>';
  const blocks = contentBlocks(html, '感谢佬 马上去试试', extractImages(html, {}));

  assert.equal(extractImages(html, {}).length, 0);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].t, 'p');
  assert.match(blocks[0].html, /class="emoji"/);
  assert.doesNotMatch(JSON.stringify(blocks), /"t":"img"/);
});

test('detects text encoding from BOM, HTTP charset, XML declaration, then UTF-8 fallback', () => {
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<?xml version="1.0"?><title>中文</title>')]);
  assert.deepEqual(decodeTextBuffer(utf8Bom, 'text/xml; charset=gb2312'), {
    charset: 'utf-8',
    text: '<?xml version="1.0"?><title>中文</title>'
  });

  const windowsXml = iconv.encode('<?xml version="1.0" encoding="UTF-8"?><title>café</title>', 'windows-1252');
  assert.equal(decodeTextBuffer(windowsXml, 'text/xml; charset="windows-1252"').text.includes('café'), true);

  const gbXml = iconv.encode('<?xml version="1.0" encoding="GB2312"?><title>金融投资</title>', 'gb2312');
  const declared = decodeTextBuffer(gbXml, 'text/xml; charset=not-a-real-encoding');
  assert.equal(declared.charset, 'gb2312');
  assert.equal(declared.text.includes('金融投资'), true);

  const utf16Xml = iconv.encode('<?xml version="1.0" encoding="UTF-16"?><title>日本語</title>', 'utf-16le');
  const utf16 = decodeTextBuffer(utf16Xml, 'application/xml');
  assert.equal(utf16.charset, 'utf-16le');
  assert.equal(utf16.text.includes('日本語'), true);

  assert.deepEqual(decodeTextBuffer(Buffer.from('plain UTF-8 中文'), 'text/plain'), {
    charset: 'utf-8',
    text: 'plain UTF-8 中文'
  });
});

test('parses a GB2312 RSS Feed from its XML declaration', async () => {
  const xml = `<?xml version="1.0" encoding="GB2312"?><rss version="2.0"><channel>
    <title>金融投资</title><link>http://example.com/finance/</link>
    <item><title>快捷支付发力</title><link>http://example.com/article</link><description>经济观察网记者报道</description></item>
  </channel></rss>`;
  const server = http.createServer((_req, res) => {
    const body = iconv.encode(xml, 'gb2312');
    res.writeHead(200, { 'content-type': 'text/xml', 'content-length': body.length });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const parsed = await parseFeedUrl(`http://127.0.0.1:${server.address().port}/finance/rss.xml`, { fetchIcon: false });
    assert.equal(parsed.title, '金融投资');
    assert.equal(parsed.entries[0].title, '快捷支付发力');
    assert.equal(parsed.entries[0].text, '经济观察网记者报道');
    assert.doesNotMatch(JSON.stringify(parsed), /\uFFFD/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('discovers bounded safe RSS, Atom and JSON Feed links from HTML', () => {
  const html = `<!doctype html><html><head>
    <link HREF='/rss.xml?x=1&amp;y=2' TYPE='Application/RSS+XML; charset=utf-8' REL='stylesheet ALTERNATE'>
    <link rel="alternate" type="application/atom+xml" href="atom.xml">
    <link rel="alternate" type="application/feed+json" href="https://feeds.example/feed.json#top">
    <link rel="alternate" type="application/json" href="https://feeds.example/fourth.json">
  </head></html>`;
  assert.deepEqual(discoverFeedCandidates(html, 'https://example.com/blog/page'), [
    'https://example.com/rss.xml?x=1&y=2',
    'https://example.com/blog/atom.xml',
    'https://feeds.example/feed.json'
  ]);
});

test('rejects unsafe discovered Feed URLs and credential-bearing candidates', () => {
  const html = `<head>
    <link rel="alternate" type="application/rss+xml" href="javascript:alert(1)">
    <link rel="alternate" type="application/atom+xml" href="file:///tmp/feed.xml">
    <link rel="alternate" type="application/json" href="https://user:pass@example.com/feed.json">
    <link rel="alternate" type="application/rss+xml" href="/safe.xml">
  </head>`;
  assert.deepEqual(discoverFeedCandidates(html, 'https://example.com/'), ['https://example.com/safe.xml']);
});

test('discovers a relative Feed from the final redirected page URL and tries candidates in order', async () => {
  let port = 0;
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/start') {
      res.statusCode = 302;
      res.setHeader('location', '/blog/page');
      res.end();
      return;
    }
    if (req.url === '/blog/page') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<head>
        <link rel="alternate" type="application/rss+xml" href="bad.xml">
        <link rel="alternate" type="application/atom+xml" href="feed.xml">
      </head>`);
      return;
    }
    if (req.url === '/blog/feed.xml') {
      res.setHeader('content-type', 'application/atom+xml');
      res.end(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Discovered</title>
        <entry><title>Found entry</title><id>found</id><link href="http://127.0.0.1:${port}/article"/></entry></feed>`);
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end('<html>not a feed</html>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const parsed = await parseFeedUrl(`http://127.0.0.1:${port}/start`, { fetchIcon: false });
    assert.equal(parsed.feedUrl, `http://127.0.0.1:${port}/blog/feed.xml`);
    assert.equal(parsed.title, 'Discovered');
    assert.equal(parsed.entries[0].title, 'Found entry');
    assert.deepEqual(requests, ['/start', '/blog/page', '/blog/bad.xml', '/blog/feed.xml']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('never requests discovered Feed candidates beyond the first three', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/page') {
      res.end(`<head>${[1, 2, 3, 4].map((index) => `<link rel="alternate" type="application/rss+xml" href="/candidate-${index}.xml">`).join('')}</head>`);
      return;
    }
    res.end('<html>not a feed</html>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    await assert.rejects(() => parseFeedUrl(`http://127.0.0.1:${server.address().port}/page`, { fetchIcon: false }), /响应不是可解析/);
    assert.deepEqual(requests, ['/page', '/candidate-1.xml', '/candidate-2.xml', '/candidate-3.xml']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('shares one timeout budget across the homepage and discovered candidates', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/page') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<head>
        <link rel="alternate" type="application/rss+xml" href="/slow.xml">
        <link rel="alternate" type="application/rss+xml" href="/never.xml">
      </head>`);
      return;
    }
    setTimeout(() => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<html>too late</html>');
    }, 80);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    await assert.rejects(() => parseFeedUrl(`http://127.0.0.1:${server.address().port}/page`, {
      fetchIcon: false,
      timeoutMs: 30
    }));
    assert.deepEqual(requests, ['/page', '/slow.xml']);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('does not grant a discovered Feed candidate access to another private host', async () => {
  const requests = [];
  let port = 0;
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<head><link rel="alternate" type="application/rss+xml" href="http://127.0.0.2:${port}/private.xml"></head>`);
  });
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  port = server.address().port;
  try {
    await assert.rejects(() => parseFeedUrl(`http://127.0.0.1:${port}/page`, { fetchIcon: false }), /响应不是可解析/);
    assert.deepEqual(requests, ['/page']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('does not treat malformed non-HTML Feed markup as an autodiscovery page', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('content-type', 'application/rss+xml');
    res.end('<?xml version="1.0"?><rss><link rel="alternate" type="application/rss+xml" href="/other.xml">');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    await assert.rejects(() => parseFeedUrl(`http://127.0.0.1:${server.address().port}/broken.xml`, { fetchIcon: false }));
    assert.deepEqual(requests, ['/broken.xml']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('parses a JSON Feed discovered from an HTML page', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/page') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<head><link rel="alternate" type="application/feed+json" href="/feed.json"></head>');
      return;
    }
    res.setHeader('content-type', 'application/feed+json');
    res.end(JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Discovered JSON Feed',
      items: [{ id: 'json-item', title: 'JSON item', url: '/json-item' }]
    }));
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const parsed = await parseFeedUrl(`http://127.0.0.1:${server.address().port}/page`, { fetchIcon: false });
    assert.equal(parsed.discoveredFromHtml, true);
    assert.equal(parsed.title, 'Discovered JSON Feed');
    assert.equal(parsed.entries[0].title, 'JSON item');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('blocks a discovered Feed redirect to a different private host', async () => {
  const requests = [];
  let port = 0;
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/page') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<head><link rel="alternate" type="application/rss+xml" href="/redirect.xml"></head>');
      return;
    }
    res.statusCode = 302;
    res.setHeader('location', `http://127.0.0.2:${port}/private.xml`);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  port = server.address().port;
  try {
    await assert.rejects(() => parseFeedUrl(`http://127.0.0.1:${port}/page`, { fetchIcon: false }), /响应不是可解析/);
    assert.deepEqual(requests, ['/page', '/redirect.xml']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('builds and strictly validates RSSHub public instance candidates', () => {
  const source = 'https://rsshub.app/weibo/search/hot?keyword=AI%20agent&mode=1#ignored';
  assert.equal(
    candidateUrlForBase(source, 'https://rss.littlebaby.life/rsshub'),
    'https://rss.littlebaby.life/rsshub/weibo/search/hot?keyword=AI%20agent&mode=1'
  );
  const candidates = rssHubFallbackCandidates(source);
  assert.equal(candidates.length, RSSHUB_PUBLIC_INSTANCE_BASES.length);
  assert.equal(validateRssHubFallbackCandidate(source, candidates[0]), candidates[0]);
  assert.equal(validateRssHubFallbackCandidate(source, `${candidates[0]}&extra=1`), null);
  assert.equal(validateRssHubFallbackCandidate(source, 'https://user@rsshub.rssforever.com/weibo/search/hot?keyword=AI%20agent&mode=1'), null);
  assert.deepEqual(rssHubFallbackCandidates('https://user@rsshub.app/weibo/search/hot'), []);
  assert.deepEqual(rssHubFallbackCandidates('http://rsshub.app/weibo/search/hot'), []);
});

test('does not probe public RSSHub instances with credential parameters', async () => {
  const base = 'https://mirror.example';
  let attempts = 0;
  for (const key of ['key', 'access_key', 'apiKey', '%74oken', 'cookie', 'SIGNATURE']) {
    const source = `https://rsshub.app/feed?q=1&${key}=fixture`;
    const candidate = source.replace('https://rsshub.app', base);
    const result = await findRssHubFallback(source, async () => { attempts++; }, { bases: [base] });
    assert.equal(attempts, 0);
    assert.equal(result, null);
    assert.equal(candidateUrlForBase(new URL(source), base), '');
    assert.equal(validateRssHubFallbackCandidate(source, candidate, [base]), null);
  }
});

test('finds the first parseable RSSHub public instance with bounded derived-public probes', async () => {
  const attempts = [];
  const source = 'https://rsshub.app/weibo/search/hot?q=1';
  const expected = rssHubFallbackCandidates(source)[1];
  const fallback = await findRssHubFallback(source, async (url, options) => {
    attempts.push({ url, options });
    if (url === expected) return { title: 'available' };
    throw new Error('unavailable');
  }, {
    concurrency: 1,
    timeoutMs: 1000,
    networkPolicy: { mode: 'derived-public' }
  });

  assert.equal(fallback.status, 'available');
  assert.equal(fallback.candidateUrl, expected);
  assert.equal(fallback.candidateHost, new URL(expected).host);
  assert.equal(fallback.docsUrl, RSSHUB_INSTANCES_DOCS_URL);
  assert.equal(attempts.length, 2);
  assert.equal(attempts.every(({ options }) => options.fetchIcon === false && options.limit === 25), true);
  assert.equal(attempts.every(({ options }) => options.networkPolicy.mode === 'derived-public'), true);
});

test('reports unavailable when every RSSHub public instance probe fails', async () => {
  let active = 0;
  let maximumActive = 0;
  const fallback = await findRssHubFallback('https://rsshub.app/weibo/search/hot', async () => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active -= 1;
    throw new Error('unavailable');
  }, { concurrency: 3, timeoutMs: 1000 });

  assert.equal(fallback.status, 'unavailable');
  assert.equal(fallback.checked, RSSHUB_PUBLIC_INSTANCE_BASES.length);
  assert.equal(maximumActive <= 3, true);
});

test('combines an external abort signal with the feed fetch timeout', async () => {
  const controller = new AbortController();
  const pending = fetchText('https://example.com/feed.xml', {
    timeoutMs: 5000,
    signal: controller.signal,
    fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
      const rejectAborted = () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (options.signal.aborted) rejectAborted();
      else options.signal.addEventListener('abort', rejectAborted, { once: true });
    })
  });
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
});

test('prefers fetchImpl over networkClient in fetchText', async () => {
  let networkCalls = 0;
  let fetchCalls = 0;
  const result = await fetchText('https://example.com/feed.xml', {
    networkClient: {
      async fetchBounded() {
        networkCalls += 1;
        throw new Error('networkClient should not be called');
      }
    },
    fetchImpl: async (url) => {
      fetchCalls += 1;
      return mockFetchResponse('<rss/>', {
        url: String(url),
        contentType: 'application/rss+xml; charset=utf-8'
      });
    }
  });

  assert.equal(result.text, '<rss/>');
  assert.equal(fetchCalls, 1);
  assert.equal(networkCalls, 0);
});

test('reports absent validators explicitly on a fresh 200 feed response', async () => {
  const result = await fetchText('https://example.com/feed.xml', {
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      url,
      headers: {
        get(name) {
          return String(name).toLowerCase() === 'content-type'
            ? 'application/rss+xml; charset=utf-8'
            : '';
        }
      },
      body: null,
      text: async () => '<rss version="2.0"><channel><title>Fresh</title></channel></rss>'
    })
  });

  assert.equal(result.status, 200);
  assert.equal(result.etag, '');
  assert.equal(result.lastModified, '');
});

test('returns the final canonical URL for a redirected 304 response', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async (url) => {
    calls += 1;
    if (calls === 1) {
      return new Response(null, { status: 301, headers: { location: '/canonical.xml' } });
    }
    return new Response(null, { status: 304, headers: { etag: '"canonical"' } });
  };
  try {
    const result = await parseFeedUrl('https://example.com/old.xml', {
      fetchIcon: false,
      requestHeaders: { 'if-none-match': '"old"' }
    });
    assert.equal(result.notModified, true);
    assert.equal(result.canonicalFeedUrl, 'https://example.com/canonical.xml');
  } finally {
    global.fetch = originalFetch;
  }
});

test('rejects a single highly expansive feed entry instead of truncating it', async () => {
  const { parseFetchedFeedContent } = require('../../src/main/feed-service');
  const huge = 'x'.repeat(9 * 1024 * 1024);
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title><item><title>Huge</title><guid>huge</guid><description><![CDATA[${huge}]]></description></item></channel></rss>`;
  await assert.rejects(
    parseFetchedFeedContent({ url: 'https://example.com/feed.xml', contentType: 'application/rss+xml', text: xml }),
    (error) => error.code === 'FEED_PARSER_ENTRY_TOO_LARGE'
  );
});

test('rejects excessive total parser output instead of returning a partial feed', async () => {
  const { parseFetchedFeedContent } = require('../../src/main/feed-service');
  const content = 'y'.repeat(800 * 1024);
  const items = Array.from({ length: 30 }, (_, index) => (
    `<item><title>Item ${index}</title><guid>${index}</guid><description><![CDATA[${content}]]></description></item>`
  )).join('');
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>${items}</channel></rss>`;
  await assert.rejects(
    parseFetchedFeedContent({ url: 'https://example.com/feed.xml', contentType: 'application/rss+xml', text: xml }),
    (error) => error.code === 'FEED_PARSER_OUTPUT_TOO_LARGE'
  );
});

test('does not let a derived-public RSSHub candidate use explicit-root private access', async () => {
  await assert.rejects(
    parseFeedUrl('http://127.0.0.1:1/rsshub/weibo/search/hot', {
      fetchIcon: false,
      timeoutMs: 100,
      networkPolicy: derivedPublicPolicy()
    }),
    (error) => error.code === 'NETWORK_POLICY_DENIED'
  );
});

test('builds paragraph and image content blocks', () => {
  const blocks = contentBlocks('<p>第一段</p><p>第二段</p>', '', ['https://example.com/a.png']);
  assert.equal(blocks[0].zh, '第一段');
  assert.equal(blocks[1].zh, '第二段');
  assert.equal(blocks[2].t, 'img');
});

test('drops unsupported Wechat2RSS desktop launch links without removing normal article links', () => {
  const articleUrl = 'https://mp.weixin.qq.com/s?__biz=example&mid=1&idx=1&sn=abc';
  const proxyUrl = `https://rss.example.com/link-proxy?k=12345678&r=1&u=${encodeURIComponent(articleUrl)}`;
  const blocks = contentBlocks(`
    <p><a href="${proxyUrl}">跳转微信打开</a></p>
    <p><a href="${articleUrl}">查看原文</a></p>
    <p><a href="https://example.com/link-proxy?u=${encodeURIComponent('https://example.com/article')}">跳转微信打开</a></p>
  `, '', []);

  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].zh, '查看原文');
  assert.match(blocks[0].html, /mp\.weixin\.qq\.com/);
  assert.equal(blocks[1].zh, '跳转微信打开');
  assert.match(blocks[1].html, /u=https%3A%2F%2Fexample\.com%2Farticle/);
});

test('preserves article text and image order from HTML', () => {
  const blocks = contentBlocks(`
    <p>开头正文</p>
    <figure><img src="https://example.com/a.png"></figure>
    <p>图片之后的关键结论</p>
  `, '', []);
  assert.equal(blocks[0].zh, '开头正文');
  assert.equal(blocks[1].t, 'img');
  assert.equal(blocks[2].zh, '图片之后的关键结论');
});

test('marks publisher light and dark image variants for theme-aware rendering', () => {
  const blocks = contentBlocks(`
    <a href="https://example.com/preferred">
      <img class="google-preferred-source-badge-dark" src="https://example.com/dark.png">
      <img class="google-preferred-source-badge-light" src="https://example.com/light.png">
    </a>
  `, '', []);
  assert.deepEqual(blocks.filter((block) => block.t === 'img'), [
    { t: 'img', src: 'https://example.com/dark.png', theme: 'dark' },
    { t: 'img', src: 'https://example.com/light.png', theme: 'light' }
  ]);
});

test('preserves standard and publisher-specific image dimensions for adaptive reader layout', () => {
  const blocks = contentBlocks(`
    <p>长图之前</p>
    <img src="https://img.ithome.com/tall.png" w="790" h="1063">
    <img src="https://example.com/wide.png" width="1440" height="900">
  `, '', []);
  assert.deepEqual(blocks.filter((block) => block.t === 'img'), [
    { t: 'img', src: 'https://img.ithome.com/tall.png', width: 790, height: 1063 },
    { t: 'img', src: 'https://example.com/wide.png', width: 1440, height: 900 }
  ]);
});

test('drops escaped malformed image placeholders from article body', () => {
  const blocks = contentBlocks(`
    <p>&lt; img id="wx_img" src="https://www.qbitai.com/wp-content/uploads/imgs/qbitai-logo-1.png" width="400" height="400"&gt;</p>
    <p>2026-07-03 13:24:06 来源：量子位</p>
    <div><p><img src="https://i.qbitai.com/wp-content/uploads/2026/07/cover.jpeg"></p></div>
    <p>真正正文</p>
  `, '', []);
  assert.equal(blocks.some((block) => /wx_img|qbitai-logo/.test(block.zh || block.html || block.src || '')), false);
  assert.equal(blocks[0].zh, '2026-07-03 13:24:06 来源：量子位');
  assert.equal(blocks[1].t, 'img');
  assert.equal(blocks[1].src, 'https://i.qbitai.com/wp-content/uploads/2026/07/cover.jpeg');
  assert.equal(blocks[2].zh, '真正正文');
});

test('normalizes HTML entities in extracted image URLs', () => {
  const images = extractImages(`
    <p><img src="https://proxy.example/img?k=body&amp;amp;u=https%3A%2F%2Fimg.example%2Fbody.jpg"></p>
  `, {
    mediaThumbnail: [{ $: { url: 'https://proxy.example/img?k=thumb&amp;u=https%3A%2F%2Fimg.example%2Fthumb.jpg' } }]
  });
  assert.equal(images[0], 'https://proxy.example/img?k=thumb&u=https%3A%2F%2Fimg.example%2Fthumb.jpg');
  assert.equal(images[1], 'https://proxy.example/img?k=body&u=https%3A%2F%2Fimg.example%2Fbody.jpg');
});

test('extracts absolute modern lazy and responsive image candidates', () => {
  const images = extractImages(`
    <picture>
      <source srcset="/media/cover-640.avif 640w, /media/cover-1280.avif 1280w">
      <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="
        data-src="../../media/cover.jpg" data-srcset="../../media/cover@2x.jpg 2x">
    </picture>
  `, {}, 'https://news.example/posts/agent/');
  assert.deepEqual(images, [
    'https://news.example/media/cover.jpg'
  ]);
});

test('preserves commas inside Substack responsive image URLs and repairs 1.1.2 persisted URLs', () => {
  const encodedSource = 'https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fexample_1456x816.png';
  const small = `https://substackcdn.com/image/fetch/$s_!small!,w_720,c_limit,f_auto,q_auto:good,fl_progressive:steep/${encodedSource}`;
  const large = `https://substackcdn.com/image/fetch/$s_!large!,w_1456,c_limit,f_auto,q_auto:good,fl_progressive:steep/${encodedSource}`;
  const images = extractImages(`<img src="https://www.latent.space/img/fallback.png" srcset="${small} 720w, ${large} 1456w">`, {}, 'https://www.latent.space/p/example');
  assert.equal(images[0], large);
  assert.equal(new URL(images[0]).hostname, 'substackcdn.com');
  assert.doesNotMatch(images.join('\n'), /latent\.space\/p\/fl_progressive/);

  const persisted = `https://www.latent.space/p/fl_progressive:steep/${encodedSource}`;
  assert.equal(
    normalizeAssetUrl(persisted),
    'https://substack-post-media.s3.amazonaws.com/public/images/example_1456x816.png'
  );
});

test('normalizes relative lazy feed images before persisting body blocks', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => mockFetchResponse(`<?xml version="1.0"?>
    <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Lazy Images</title>
      <link>https://news.example/</link>
      <item><guid>lazy-image</guid><title>Lazy image</title><link>https://news.example/posts/agent/</link>
        <content:encoded><![CDATA[
          <p>正文</p><picture><source srcset="/img/agent.avif 1x, /img/agent@2x.avif 2x"><img data-src="../../img/agent.jpg"></picture>
        ]]></content:encoded>
      </item>
      <item><guid>responsive-image</guid><title>Responsive image</title><link>https://news.example/posts/responsive/</link>
        <content:encoded><![CDATA[
          <picture><source srcset="/img/responsive.avif 1x, /img/responsive@2x.avif 2x"><img src="../../img/fallback.jpg"></picture>
        ]]></content:encoded>
      </item>
    </channel></rss>`, { contentType: 'application/rss+xml; charset=utf-8' });
  try {
    const parsed = await parseFeedUrl('https://news.example/feed.xml', { fetchIcon: false });
    const entry = parsed.entries[0];
    assert.equal(entry.imageUrl, 'https://news.example/img/agent.jpg');
    assert.equal(entry.body.find((block) => block.t === 'img')?.src, 'https://news.example/img/agent.jpg');
    assert.match(entry.contentHtml, /src="https:\/\/news\.example\/img\/agent\.jpg"/);
    const responsive = parsed.entries[1];
    assert.equal(responsive.body.find((block) => block.t === 'img')?.src, 'https://news.example/img/responsive@2x.avif');
    assert.match(responsive.contentHtml, /src="https:\/\/news\.example\/img\/responsive@2x\.avif"/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('models title-only search and trending entries as intentionally bodyless', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => mockFetchResponse(`<?xml version="1.0"?>
    <rss version="2.0"><channel><title>微博热搜榜</title><link>https://s.weibo.com/top/summary</link>
      <item><guid>hot-search-1</guid><title>前男友杀害女医学生二审维持死刑</title>
        <link>https://m.weibo.cn/search?containerid=100103type%3D1%26q%3Dhot</link>
        <description>前男友杀害女医学生二审维持死刑</description>
      </item>
    </channel></rss>`, { contentType: 'application/rss+xml; charset=utf-8' });
  try {
    const parsed = await parseFeedUrl('https://rsshub.example/weibo/search/hot', { fetchIcon: false });
    const entry = parsed.entries[0];
    assert.equal(entry.bodyExpected, false);
    assert.equal(isIntentionallyBodylessEntry(entry), true);
    assert.equal(isIntentionallyBodylessEntry({
      ...entry,
      sourceTitle: '普通文章',
      link: 'https://example.com/posts/title-only',
      bodyExpected: undefined
    }), false);
    assert.equal(isIntentionallyBodylessEntry({
      ...entry,
      text: '正文内容与标题不同',
      body: [{ t: 'p', zh: '正文内容与标题不同' }],
      bodyExpected: undefined
    }), false);
    assert.equal(isIntentionallyBodylessEntry({
      ...entry,
      type: 'x',
      sourceTitle: 'Twitter Trending Searches',
      link: 'https://x.com/search?q=ai',
      bodyExpected: undefined
    }), true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('classifies 2000 historical title-only search entries without DOM parsing', () => {
  const startedAt = performance.now();
  for (let index = 0; index < 2000; index += 1) {
    const title = `热搜条目 ${index}`;
    assert.equal(isIntentionallyBodylessEntry({
      id: `hot-${index}`,
      title,
      sourceTitle: '微博热搜榜',
      type: 'articles',
      link: `https://m.weibo.cn/search?q=${index}`,
      summary: title,
      text: title,
      contentHtml: `<p>${title}</p>`,
      body: [{ t: 'p', zh: title }]
    }), true);
  }
  assert.ok(performance.now() - startedAt < 500);
});

test('persists complete Substack CDN URLs when srcset candidates contain commas', async () => {
  const originalFetch = global.fetch;
  const encodedSource = 'https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Farticle.png';
  const small = `https://substackcdn.com/image/fetch/$s_!small!,w_720,c_limit,f_auto,q_auto:good,fl_progressive:steep/${encodedSource}`;
  const large = `https://substackcdn.com/image/fetch/$s_!large!,w_1456,c_limit,f_auto,q_auto:good,fl_progressive:steep/${encodedSource}`;
  global.fetch = async () => mockFetchResponse(`<?xml version="1.0"?>
    <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Substack Images</title>
      <link>https://www.latent.space/</link>
      <item><guid>substack-image</guid><title>Substack image</title><link>https://www.latent.space/p/example</link>
        <content:encoded><![CDATA[
          <p>正文</p><img src="https://www.latent.space/img/fallback.png" srcset="${small} 720w, ${large} 1456w">
        ]]></content:encoded>
      </item>
    </channel></rss>`, { contentType: 'application/rss+xml; charset=utf-8' });
  try {
    const parsed = await parseFeedUrl('https://www.latent.space/feed', { fetchIcon: false });
    const entry = parsed.entries[0];
    assert.equal(entry.body.find((block) => block.t === 'img')?.src, large);
    assert.equal(entry.imageUrl, large);
    assert.match(entry.contentHtml, new RegExp(large.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(JSON.stringify(entry), /latent\.space\/p\/fl_progressive/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('preserves JSON Feed modified time for timeline sorting', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => mockFetchResponse(JSON.stringify({
    title: 'JSON Feed',
    home_page_url: 'https://example.com',
    items: [{
      id: 'json-1',
      title: 'Updated item',
      url: 'https://example.com/updated',
      date_published: '2026-07-01T08:00:00.000Z',
      date_modified: '2026-07-05T08:00:00.000Z',
      content_text: 'Body'
    }]
  }), { contentType: 'application/feed+json; charset=utf-8' });
  try {
    const parsed = await parseFeedUrl('https://example.com/feed.json');
    assert.equal(parsed.entries[0].publishedAt, '2026-07-01T08:00:00.000Z');
    assert.equal(parsed.entries[0].updatedAt, '2026-07-05T08:00:00.000Z');
  } finally {
    global.fetch = originalFetch;
  }
});

test('marks generated timestamps so later refreshes can preserve the first observed time', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => mockFetchResponse(`<?xml version="1.0"?>
    <rss version="2.0"><channel><title>No Date</title>
      <item><guid>no-date-1</guid><title>Undated item</title><link>https://example.com/undated</link></item>
    </channel></rss>`, { contentType: 'application/rss+xml; charset=utf-8' });
  try {
    const parsed = await parseFeedUrl('https://example.com/no-date.xml');
    const entry = parsed.entries[0];
    assert.equal(entry.publishedAtInferred, true);
    assert.equal(entry.updatedAtInferred, true);
    assert.equal(Number.isNaN(Date.parse(entry.publishedAt)), false);
    assert.equal(entry.updatedAt, entry.publishedAt);
  } finally {
    global.fetch = originalFetch;
  }
});

test('decodes fully escaped feed HTML without exposing literal block tags', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => mockFetchResponse(`<?xml version="1.0"?>
    <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Escaped Paper Feed</title>
      <item><guid>escaped-paper</guid><title>Escaped paper</title><link>https://example.com/paper</link>
        <content:encoded><![CDATA[Authors &lt;br/&gt;&lt;p&gt;A detailed abstract with a supported conclusion.&lt;/p&gt;&lt;br/&gt;Journal 2026.]]></content:encoded>
      </item>
    </channel></rss>`, { contentType: 'application/rss+xml; charset=utf-8' });
  try {
    const parsed = await parseFeedUrl('https://example.com/escaped.xml');
    const entry = parsed.entries[0];
    assert.equal(entry.feedContentWasEscaped, true);
    assert.match(entry.contentHtml, /<p>A detailed abstract/);
    assert.doesNotMatch(entry.contentHtml, /&lt;\/?(?:p|br)/i);
    assert.doesNotMatch(entry.summary, /<\/?(?:p|br)\b/i);
    assert.doesNotMatch(entry.body.map((block) => block.zh || '').join('\n'), /<\/?(?:p|br)\b/i);
    assert.match(entry.body.map((block) => block.zh || '').join('\n'), /Authors[\s\S]*detailed abstract[\s\S]*Journal 2026/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('does not decode escaped block-tag examples inside already structured HTML', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => mockFetchResponse(`<?xml version="1.0"?>
    <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>HTML Tutorial</title>
      <item><guid>html-tutorial</guid><title>HTML tutorial</title><link>https://example.com/tutorial</link>
        <content:encoded><![CDATA[<p>Use <code>&lt;p&gt;hello&lt;/p&gt;</code> for a paragraph.</p>]]></content:encoded>
      </item>
    </channel></rss>`, { contentType: 'application/rss+xml; charset=utf-8' });
  try {
    const parsed = await parseFeedUrl('https://example.com/tutorial.xml');
    const entry = parsed.entries[0];
    assert.equal(entry.feedContentWasEscaped, false);
    assert.match(entry.contentHtml, /<code>&lt;p&gt;hello&lt;\/p&gt;<\/code>/);
    assert.match(entry.body[0].zh, /Use <p>hello<\/p> for a paragraph/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('preserves lists and inline emphasis in content blocks', () => {
  const blocks = contentBlocks(`
    <p>Meta 提到一个由编码智能体驱动的 <strong>Auto Research</strong> 工作流。</p>
    <h2>推理系统：DSpark、vLLM 与解码机制</h2>
    <ul>
      <li><strong>DeepSeek 的 DSpark</strong> 是本次最值得关注的推理话题。</li>
      <li>更广泛来看，<a href="javascript:alert(1)">多条推文</a> 帮助大家理解推理瓶颈。</li>
    </ul>
  `, '', []);
  assert.equal(blocks[0].t, 'p');
  assert.match(blocks[0].html, /<strong>Auto Research<\/strong>/);
  assert.equal(blocks[1].t, 'h2');
  assert.equal(blocks[2].t, 'list');
  assert.match(blocks[2].html, /<ul>/);
  assert.match(blocks[2].html, /<strong>DeepSeek 的 DSpark<\/strong>/);
  assert.doesNotMatch(blocks[2].html, /javascript:/);
  assert.match(blocks[2].zh, /DeepSeek 的 DSpark/);
});

test('preserves article heading levels for the full section navigator', () => {
  const blocks = contentBlocks('<h2>一级章节</h2><p>正文</p><h3>二级章节</h3><h4>三级章节</h4>', '', []);
  assert.deepEqual(blocks.filter((block) => /^h[1-6]$/.test(block.t)).map((block) => block.t), ['h2', 'h3', 'h4']);
});

test('promotes HTML code-only blocks to pre blocks', () => {
  const blocks = contentBlocks(`
    <p>介绍文字</p>
    <p><code>fn&nbsp;main()&nbsp;{<br />&nbsp;&nbsp;&nbsp;&nbsp;println!(&quot;hello&quot;);<br />}<br /></code></p>
    <pre><code>{"ok": true}</code></pre>
  `, '', []);
  assert.equal(blocks[0].t, 'p');
  assert.equal(blocks[1].t, 'pre');
  assert.match(blocks[1].zh, /fn main\(\)/);
  assert.match(blocks[1].zh, /println!\("hello"\)/);
  assert.equal(blocks[2].t, 'pre');
  assert.match(blocks[2].zh, /"ok": true/);
});

test('treats prose wrapped in pre as rich text and preserves its source link', () => {
  const blocks = contentBlocks(`
    <pre>高盛集团称，作为外汇市场中最常用的策略之一，套利交易当前享有二十多年来最佳环境。高盛表示，目前青睐在未来数月以日元、瑞郎或欧元作为融资货币开展此类交易。该行策略师在报告中写道，现在几乎比二十年以来的任何其他时候都更有意义。（财联社）<a href="https://www.cls.cn/detail/2422809">原文链接</a></pre>
  `, '', []);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].t, 'p');
  assert.match(blocks[0].html, /<a href="https:\/\/www\.cls\.cn\/detail\/2422809"/);
  assert.match(blocks[0].html, />原文链接<\/a>/);
});

test('preserves safe presentation styles while stripping unsafe CSS', () => {
  const blocks = contentBlocks(`
    <section style="text-align:center;background-color:#f7f7f7;padding:12px;border-left:3px solid #ff5c00;position:fixed;background-image:url(https://evil.test/x.png)">
      <p><span style="color:#ff5c00;font-weight:700">重点高亮</span> 可以保留安全样式。</p>
    </section>
    <table style="width:100%;position:absolute"><tr><th>模型</th><td style="background-color:rgb(255, 241, 234)">Agnes</td></tr></table>
  `, '', []);
  assert.equal(blocks[0].t, 'html');
  assert.match(blocks[0].html, /text-align:center/);
  assert.match(blocks[0].html, /background-color:#f7f7f7/);
  assert.match(blocks[0].html, /border-left:3px solid #ff5c00/);
  assert.match(blocks[0].html, /color:#ff5c00/);
  assert.doesNotMatch(blocks[0].html, /position|background-image|evil/);
  assert.equal(blocks[1].t, 'table');
  assert.match(blocks[1].html, /<table/);
  assert.match(blocks[1].html, /background-color:rgb\(255, 241, 234\)/);
  assert.doesNotMatch(blocks[1].html, /position/);
});

test('preserves forum line breaks from br-heavy HTML', () => {
  const blocks = contentBlocks(`
    各位 V 友，<br><br>
    功能很简单：<br>
    输入名字，AI 生成几种手写风格的签名<br>
    也可以自己用鼠标/触摸板/触屏手写签名<br><br>
    技术上就是常规的 Next.js + Prisma + Stripe
  `, '', []);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0].zh, /各位 V 友，\n\n功能很简单：\n输入名字/);
  assert.match(blocks[0].zh, /手写签名\n\n技术上就是常规/);
});

test('extracts full article content from HTML pages', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head><title>Full text</title></head><body>
      <article>
        <h1>完整文章标题</h1>
        <p>这是第一段完整正文，用于验证 Readability 可以提取正文而不是只保留 RSS 摘要。</p>
        <p>这是第二段完整正文，内容长度需要足够长，避免被误判为过短。</p>
        <figure><img src="/middle.png"></figure>
        <p>这是第三段完整正文，继续补充更多信息，让全文抓取测试可以稳定通过。</p>
        <p>这是第四段完整正文，确保生成的内容块不是半截文章。</p>
      </article>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/post`;
    const article = await fetchReadableArticle(url, { networkPolicy: explicitFeedRootPolicy(url) });
    assert.match(article.text, /第四段完整正文/);
    assert.ok(article.body.length >= 4);
    const imageIndex = article.body.findIndex((block) => block.t === 'img');
    const tailIndex = article.body.findIndex((block) => /第四段完整正文/.test(block.zh || ''));
    assert.ok(imageIndex > 0);
    assert.ok(tailIndex > imageIndex);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('closes the source article DOM after successful and failed extraction', () => {
  const url = 'https://example.com/close-article-dom';
  const windowDescriptor = Object.getOwnPropertyDescriptor(JSDOM.prototype, 'window');
  const observed = new WeakSet();
  let closed = 0;
  Object.defineProperty(JSDOM.prototype, 'window', {
    ...windowDescriptor,
    get() {
      const window = windowDescriptor.get.call(this);
      if (window.location.href === url && !observed.has(window)) {
        observed.add(window);
        const close = window.close.bind(window);
        window.close = () => { closed += 1; close(); };
      }
      return window;
    }
  });
  try {
    const article = parseReadableArticleSource({
      url,
      text: `<article><h1>Full article</h1><p>${'Long article text. '.repeat(15)}</p></article>`
    });
    assert.match(article.text, /Long article text/);
    assert.equal(closed, 1);
    assert.throws(() => parseReadableArticleSource({ url, text: '<article><p>short</p></article>' }), /全文提取结果过短/);
    assert.equal(closed, 2);
  } finally {
    Object.defineProperty(JSDOM.prototype, 'window', windowDescriptor);
  }
});

test('preserves paper PDF, publication and source actions outside readable article content', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head>
      <title>Paper details</title>
      <meta name="citation_pdf_url" content="/paper.pdf">
    </head><body>
      <article>
        <h1>论文标题</h1>
        <p>这是一段足够长的论文摘要，用来确保正文提取器能够稳定识别文章内容并保留摘要中的关键结论。</p>
        <p>第二段继续说明研究方法、实验结果和适用边界，避免测试页面因为内容过短而无法完成全文提取。</p>
      </article>
      <div data-testid="links"><a href="https://arxiv.org/abs/2512.05254">View publication</a></div>
      <aside><a href="/related-story">Read more</a></aside>
      <script type="text/html">
        <a href="/paper.pdf">PDF下载</a>
        <a href="{{basePath}}/cn/article/pdf/preview/{{article.doi}}.pdf">PDF下载</a>
      </script>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/paper`;
    const article = await fetchReadableArticle(url, { networkPolicy: explicitFeedRootPolicy(url) });
    const actions = article.body.at(-1);
    assert.equal(actions.t, 'actions');
    assert.deepEqual(actions.items.map((item) => item.role), ['pdf', 'publication', 'source']);
    assert.equal(actions.items[0].url, `${url.replace(/\/paper$/, '')}/paper.pdf`);
    assert.equal(actions.items[1].url, 'https://arxiv.org/abs/2512.05254');
    assert.equal(actions.items[2].url, url);
    assert.equal(actions.items.some((item) => /related-story|%7B%7B/i.test(item.url)), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('keeps every article block and appends high-value action links at the end', () => {
  const paragraphs = Array.from({ length: 130 }, (_, index) => `<p>正文段落 ${index + 1}</p>`).join('');
  const blocks = contentBlocks(paragraphs, '', [], null, [{ role: 'pdf', url: 'https://example.com/paper.pdf' }]);
  assert.equal(blocks.length, 131);
  assert.match(blocks[129].zh, /正文段落 130/);
  assert.equal(blocks.at(-1).t, 'actions');
  assert.equal(blocks.at(-1).items[0].url, 'https://example.com/paper.pdf');
});

test('keeps article bodies longer than 120 blocks when there are no action links', () => {
  const paragraphs = Array.from({ length: 130 }, (_, index) => `<p>长文正文 ${index + 1}</p>`).join('');
  const blocks = contentBlocks(paragraphs, '', []);
  assert.equal(blocks.length, 130);
  assert.match(blocks.at(-1).zh, /长文正文 130/);
});

test('extracts V2EX topic body without navigation or footer text', async () => {
  const topicJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'DiscussionForumPosting',
    headline: 'claude 也会说脏话吗',
    text: '我每天要骂他们几百次 sb ，是不是被我带坏了',
    image: 'https://i.imgur.com/vRDAPci.png',
    author: { '@type': 'Person', name: 'reitao' },
    url: 'https://www.v2ex.com/t/1224463'
  };
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head>
      <title>claude 也会说脏话吗 - V2EX</title>
      <meta property="og:site_name" content="V2EX">
      <script type="application/ld+json">${JSON.stringify(topicJsonLd)}</script>
    </head><body>
      <div id="Top"><a>Home</a><a>Sign In</a><a>Advertise</a></div>
      <div id="Rightbar"><img src="https://example.com/large-ad.png"><a>API</a></div>
      <div id="Main">
        <div class="box">
          <div class="header"><h1>claude 也会说脏话吗</h1></div>
          <div class="cell">
            <div class="topic_content"><div class="markdown_body"><p>我每天要骂他们几百次 sb ，是不是被我带坏了
              <img alt="" class="embedded_image" src="https://i.imgur.com/vRDAPci.png"></p></div></div>
          </div>
        </div>
        <div class="box">
          <div class="cell"><div class="reply_content">你不说，他应该也不会说 <img src="https://i.imgur.com/agAJ0Rd.png"></div></div>
        </div>
      </div>
      <footer>About · Help · Advertise · Blog · API · FAQ · Solana · Select Language</footer>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/t/1224463`;
    const article = await fetchReadableArticle(url, { networkPolicy: explicitFeedRootPolicy(url) });
    const bodyText = article.body.map((block) => block.zh || block.src || '').join('\n');
    assert.equal(article.title, 'claude 也会说脏话吗');
    assert.equal(article.text, '我每天要骂他们几百次 sb ，是不是被我带坏了');
    assert.equal(article.images.includes('https://i.imgur.com/vRDAPci.png'), true);
    assert.equal(article.images.includes('https://i.imgur.com/agAJ0Rd.png'), false);
    assert.doesNotMatch(`${article.text}\n${bodyText}\n${article.contentHtml}`, /\b(?:About|Help|Advertise|API|FAQ|Solana)\b/);
    assert.doesNotMatch(article.contentHtml, /large-ad\.png|agAJ0Rd\.png/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('extracts V2EX br-formatted topic body with original line breaks', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head>
      <title>签名工具分享 - V2EX</title>
      <meta property="og:site_name" content="V2EX">
    </head><body>
      <div id="Main">
        <div class="topic_content">最近做了个小工具 aisignature.io<br /><br />功能很简单：<br />输入名字，AI 生成几种手写风格的签名<br />也可以自己用鼠标/触摸板/触屏手写签名<br /><br />技术上就是常规的 Next.js + Prisma + Stripe</div>
      </div>
      <footer>About · Help · API</footer>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/t/1224519`;
    const article = await fetchReadableArticle(url, { networkPolicy: explicitFeedRootPolicy(url) });
    assert.match(article.text, /最近做了个小工具 aisignature\.io\n\n功能很简单：\n输入名字/);
    assert.match(article.body[0].zh, /触屏手写签名\n\n技术上就是常规/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('does not classify youtube-dl articles as playable videos', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Tech Feed</title>
        <item>
          <title>youtube-dl architecture notes</title>
          <link>https://example.com/projects/youtube-dl-notes</link>
          <description>普通技术文章，不是视频播放页。</description>
          <guid>article-1</guid>
        </item>
        <item>
          <title>Actual YouTube video</title>
          <link>https://www.youtube.com/watch?v=a2i9h2ip-nY</link>
          <description>真实 YouTube 视频。</description>
          <guid>video-1</guid>
        </item>
        <item>
          <title>Bilibili video</title>
          <link>https://www.bilibili.com/video/BV1xx411c7mD</link>
          <description>B 站视频。</description>
          <guid>video-2</guid>
        </item>
      </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const parsed = await parseFeedUrl(`http://127.0.0.1:${server.address().port}/rss.xml`);
    assert.equal(parsed.entries[0].type, 'articles');
    assert.equal(parsed.entries[1].type, 'videos');
    assert.match(parsed.entries[1].embedUrl, /youtube-nocookie\.com\/embed\//);
    assert.equal(parsed.entries[2].type, 'videos');
    assert.match(parsed.entries[2].embedUrl, /player\.bilibili\.com\/player\.html\?bvid=/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('keeps AWS-style image articles out of videos and uses real video media URLs', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Mixed Blog</title>
        <item>
          <title>Building a serverless A2A gateway for agent discovery, routing, and access control</title>
          <link>https://aws.amazon.com/cn/blogs/machine-learning/building-a-serverless-a2a-gateway-for-agent-discovery-routing-and-access-control/</link>
          <description><![CDATA[
            <p>Long technical article about agent discovery and routing with architecture diagrams, but no video player.</p>
            <img src="https://example.com/ml-20635-1.png">
            <p>${'architecture '.repeat(80)}</p>
          ]]></description>
          <guid>aws-article</guid>
        </item>
        <item>
          <title>Launch walkthrough</title>
          <link>https://example.com/blog/launch-walkthrough</link>
          <enclosure url="https://cdn.example.com/videos/launch.mp4" type="video/mp4" length="10" />
          <guid>video-enclosure</guid>
        </item>
        <item>
          <title>Media content walkthrough</title>
          <link>https://example.com/blog/media-walkthrough</link>
          <media:content url="https://cdn.example.com/videos/media.webm" type="video/webm" />
          <guid>video-media</guid>
        </item>
      </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const parsed = await parseFeedUrl(`http://127.0.0.1:${server.address().port}/rss.xml`);
    assert.equal(parsed.entries[0].type, 'articles');
    assert.equal(parsed.entries[0].videoUrl, '');
    assert.equal(parsed.entries[1].type, 'videos');
    assert.equal(parsed.entries[1].videoUrl, 'https://cdn.example.com/videos/launch.mp4');
    assert.equal(parsed.entries[2].type, 'videos');
    assert.equal(parsed.entries[2].videoUrl, 'https://cdn.example.com/videos/media.webm');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('fetches and caches subscription icons as small data URLs', async () => {
  const icon = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64'
  );
  let port = 0;
  const iconUserAgent = 'Mozilla/5.0 Tidings/1.1.16 Electron/43.1.0';
  const server = http.createServer((req, res) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (req.url === '/favicon.ico') {
      if (req.headers['user-agent'] !== iconUserAgent) {
        res.statusCode = 403;
        res.end('browser user agent required');
        return;
      }
      res.setHeader('content-type', 'image/png');
      res.end(icon);
      return;
    }
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Icon Feed</title><link>${baseUrl}/site</link>
        <item><title>Icon item</title><link>${baseUrl}/post</link><guid>icon-item</guid></item>
      </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const parsed = await parseFeedUrl(`http://127.0.0.1:${port}/rss.xml`, {
      fetchIcon: true,
      imageUserAgent: iconUserAgent
    });
    assert.match(parsed.iconUrl, /^data:image\/png;base64,/);
    assert.equal(parsed.iconSourceUrl, `http://127.0.0.1:${port}/favicon.ico`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('returns the first-priority valid icon without waiting for slower fallback candidates', async () => {
  const icon = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64'
  );
  let port = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/declared.png') {
      res.setHeader('content-type', 'image/png');
      res.end(icon);
      return;
    }
    setTimeout(() => {
      if (res.destroyed) return;
      res.statusCode = 404;
      res.end();
    }, 900);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const startedAt = Date.now();
    const result = await resolveFeedIcon({
      feed: { icon: `http://127.0.0.1:${port}/declared.png` },
      feedUrl: `http://127.0.0.1:${port}/feed.xml`,
      htmlUrl: `http://127.0.0.1:${port}/site`,
      timeoutMs: 1000,
      discoverHtml: false,
      networkPolicy: explicitFeedRootPolicy(`http://127.0.0.1:${port}/feed.xml`)
    });

    assert.match(result.iconUrl, /^data:image\/png;base64,/);
    assert.equal(result.iconSourceUrl, `http://127.0.0.1:${port}/declared.png`);
    assert.ok(Date.now() - startedAt < 700, 'valid declared icon waited for a slower fallback');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('does not fetch the feed document again to discover HTML icons', async () => {
  const requests = [];
  let port = 0;
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const feedUrl = `http://127.0.0.1:${port}/feed.xml`;
  try {
    const result = await resolveFeedIcon({
      feedUrl,
      htmlUrl: `${feedUrl}#channel`,
      timeoutMs: 500,
      networkPolicy: explicitFeedRootPolicy(feedUrl)
    });

    assert.equal(result.iconUrl, '');
    assert.equal(requests.filter((url) => url === '/feed.xml').length, 0);
    assert.deepEqual(requests, ['/favicon.ico']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('rejects HTML returned from an icon-shaped URL', async () => {
  let port = 0;
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html><body>Not an icon</body></html>');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const result = await resolveFeedIcon({
      feed: { icon: `http://127.0.0.1:${port}/fake.ico` },
      feedUrl: `http://127.0.0.1:${port}/feed.xml`,
      htmlUrl: `http://127.0.0.1:${port}/site`,
      timeoutMs: 500,
      discoverHtml: false,
      networkPolicy: explicitFeedRootPolicy(`http://127.0.0.1:${port}/feed.xml`)
    });

    assert.equal(result.iconUrl, '');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('returns a declared feed icon candidate without fetching it during article refresh', async () => {
  const requests = [];
  let port = 0;
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    const baseUrl = `http://127.0.0.1:${port}`;
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Declared Icon Feed</title><link>${baseUrl}/site</link>
        <image><url>${baseUrl}/declared-icon.png</url><title>Declared Icon Feed</title><link>${baseUrl}/site</link></image>
        <item><title>Icon item</title><link>${baseUrl}/post</link><guid>declared-icon-item</guid></item>
      </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  try {
    const parsed = await parseFeedUrl(`http://127.0.0.1:${port}/rss.xml`, { fetchIcon: false });
    assert.equal(parsed.iconSourceUrl, `http://127.0.0.1:${port}/declared-icon.png`);
    assert.deepEqual(requests, ['/rss.xml']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('does not classify QuickTime MOV attachments as playable video cards', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/rss+xml; charset=utf-8');
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Joel on Software</title>
        <item>
          <title>Kinda a big announcement</title>
          <link>https://www.joelonsoftware.com/2021/06/02/kinda-a-big-announcement/</link>
          <description><![CDATA[
            <p>This post has a historical QuickTime attachment but no usable in-page video player.</p>
            <img src="https://example.com/announcement.jpg">
            <p>${'ordinary long-form blog article '.repeat(40)}</p>
          ]]></description>
          <enclosure url="https://www.joelonsoftware.com/wp-content/uploads/2021/06/announcement.mov" type="video/quicktime" length="123" />
          <guid>joel-mov</guid>
        </item>
      </channel></rss>`);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const parsed = await parseFeedUrl(`http://127.0.0.1:${server.address().port}/rss.xml`);
    assert.equal(parsed.entries[0].type, 'articles');
    assert.equal(parsed.entries[0].videoUrl, '');
    assert.equal(parsed.entries[0].embedUrl, '');
    assert.equal(parsed.entries[0].media[0].type, 'video/quicktime');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('parses Folo shared Twitter feeds through the public feed API', async () => {
  const originalFetch = global.fetch;
  let beforeParseCalls = 0;
  global.fetch = async (url) => {
    assert.match(String(url), /api\.folo\.is\/feeds\?id=90000000000000000/);
    return {
      ok: true,
      url: String(url),
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({
        code: 0,
        data: {
          feed: {
            id: '90000000000000000',
            url: 'rsshub://twitter/user/op7418',
            title: 'Twitter @歸藏(guizang.ai)',
            siteUrl: 'https://x.com/op7418',
            image: 'https://example.com/avatar.jpg'
          },
          entries: [{
            id: 'tweet-1',
            title: '一条 Twitter 动态',
            url: 'https://x.com/op7418/status/1',
            content: '一条 Twitter 动态<br><img src="https://pbs.twimg.com/media/a.jpg?format=jpg&amp;name=orig">',
            description: '一条 Twitter 动态',
            author: '歸藏(guizang.ai)',
            publishedAt: '2026-06-30T08:32:18.550Z',
            media: [{ url: 'https://pbs.twimg.com/media/a.jpg?format=jpg&name=orig', type: 'photo', width: 1000, height: 800 }]
          }]
        }
      })
    };
  };
  try {
    const parsed = await parseFeedUrl('https://app.folo.is/share/feeds/90000000000000000?view=1', {
      beforeParse: async () => { beforeParseCalls += 1; }
    });
    assert.equal(parsed.title, 'Twitter @歸藏(guizang.ai)');
    assert.equal(parsed.htmlUrl, 'https://x.com/op7418');
    assert.equal(parsed.entries[0].type, 'x');
    assert.equal(parsed.entries[0].link, 'https://x.com/op7418/status/1');
    assert.match(parsed.entries[0].imageUrl, /pbs\.twimg\.com/);
    assert.equal(parsed.entries[0].body.some((block) => block.t === 'img'), true);
    assert.equal(beforeParseCalls, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('dispatches raw Folo JSON to the bounded parser worker with caller controls intact', async () => {
  const calls = [];
  const beforeResultChunk = () => {};
  const onResultRecordDecoded = () => {};
  const admission = { release() {} };
  const service = loadFeedServiceWithParser(async (payload, options) => {
    calls.push({ payload, options });
    return {
      title: 'Worker parsed Folo',
      htmlUrl: 'https://example.com/site',
      fallbackIconUrl: 'https://example.com/icon.png',
      entries: [{ id: 'worker-entry', type: 'x' }]
    };
  }, async () => admission);
  const networkClient = {
    async fetchBounded(options) {
      return mockNetworkResponse(JSON.stringify({
        code: 0,
        data: { feed: { title: 'Main must not parse this' }, entries: [] }
      }), { url: options.url, contentType: 'application/json', parserAdmission: admission });
    }
  };
  const controller = new AbortController();

  const parsed = await service.parseFeedUrl('https://app.folo.is/share/feeds/90000000000000000?view=1', {
    networkClient,
    fetchIcon: false,
    signal: controller.signal,
    maxConcurrency: 2,
    beforeResultChunk,
    onResultRecordDecoded
  });

  assert.equal(parsed.title, 'Worker parsed Folo');
  assert.deepEqual(parsed.entries, [{ id: 'worker-entry', type: 'x' }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.options.kind, 'folo');
  assert.deepEqual(calls[0].payload.options.share, { id: '90000000000000000', view: '1' });
  assert.ok(calls[0].payload.fetched.body instanceof ArrayBuffer);
  assert.deepEqual(calls[0].options.transferList, [calls[0].payload.fetched.body]);
  assert.notEqual(calls[0].options.signal, controller.signal);
  assert.equal(calls[0].options.signal.aborted, false);
  assert.equal(calls[0].options.maxConcurrency, 2);
  assert.equal(calls[0].options.beforeResultChunk, beforeResultChunk);
  assert.equal(calls[0].options.onResultRecordDecoded, onResultRecordDecoded);
  assert.equal(calls[0].options.admission, admission);
});

test('parses a large Folo article body in the worker without truncating its content blocks', async () => {
  const originalFetch = global.fetch;
  const paragraphs = Array.from({ length: 320 }, (_, index) => `<p>Folo overlap paragraph ${index} ${'正文'.repeat(192)}</p>`);
  const rawHtml = paragraphs.join('');
  global.fetch = async (url) => mockFetchResponse(JSON.stringify({
    code: 0,
    data: {
      feed: {
        id: 'large-folo',
        title: 'Large Folo fixture',
        siteUrl: 'https://example.com/large-folo'
      },
      entries: [{
        id: 'large-entry',
        title: 'Large Folo article',
        url: 'https://example.com/large-folo/article',
        content: rawHtml,
        publishedAt: '2026-08-26T00:00:00.000Z'
      }]
    }
  }), { url: String(url), contentType: 'application/json' });
  try {
    const parsed = await parseFeedUrl('https://app.folo.is/share/feeds/90000000000000000?view=1', {
      fetchIcon: false,
      timeoutMs: 15_000
    });

    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0].body.length, paragraphs.length);
    assert.match(parsed.entries[0].text, /Folo overlap paragraph 319/);
    assert.match(parsed.entries[0].contentHtml, /Folo overlap paragraph 319/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('uses networkClient for the Folo API request', async () => {
  const requests = [];
  const networkClient = {
    async fetchBounded(options) {
      requests.push(options);
      return mockNetworkResponse(JSON.stringify({
        code: 0,
        data: {
          feed: {
            id: '90000000000000000',
            title: 'Folo through client',
            siteUrl: 'https://example.com/'
          },
          entries: []
        }
      }), { url: options.url, contentType: 'application/json' });
    }
  };

  const parsed = await parseFeedUrl('https://app.folo.is/share/feeds/90000000000000000?view=1', {
    networkClient,
    fetchIcon: false
  });

  assert.equal(parsed.title, 'Folo through client');
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^https:\/\/api\.folo\.is\/feeds\?/);
  assert.equal(requests[0].policy.mode, 'derived-public');
});

test('retries Folo HTTP 422 without entriesLimit and preserves worker validation errors', async () => {
  const requests = [];
  const networkClient = {
    async fetchBounded(options) {
      requests.push(options.url);
      if (requests.length === 1) throw Object.assign(new Error('HTTP 422'), { code: 'HTTP_422', status: 422 });
      return mockNetworkResponse(JSON.stringify({ code: 7, message: 'Folo fixture rejected' }), {
        url: options.url,
        contentType: 'application/json'
      });
    }
  };

  await assert.rejects(
    parseFeedUrl('https://app.folo.is/share/feeds/90000000000000000?view=1', {
      networkClient,
      fetchIcon: false
    }),
    (error) => error?.message === 'Folo fixture rejected'
  );
  assert.equal(requests.length, 2);
  assert.match(requests[0], /entriesLimit=/);
  assert.doesNotMatch(requests[1], /entriesLimit=/);
});

test('preserves Folo feed error messages from the parser worker', async () => {
  const networkClient = {
    async fetchBounded(options) {
      return mockNetworkResponse(JSON.stringify({
        code: 0,
        data: {
          feed: { title: 'Broken Folo', errorMessage: 'upstream disabled' },
          entries: []
        }
      }), { url: options.url, contentType: 'application/json' });
    }
  };

  await assert.rejects(
    parseFeedUrl('https://app.folo.is/share/feeds/90000000000000000?view=1', {
      networkClient,
      fetchIcon: false
    }),
    (error) => error?.message === 'Folo 分享源当前异常: upstream disabled'
  );
});

test('aborts an in-flight Folo API request with the parseFeedUrl signal', async () => {
  const originalFetch = global.fetch;
  const requestStarted = deferred();
  let requestSignal;
  global.fetch = async (_url, options = {}) => {
    requestSignal = options.signal;
    requestStarted.resolve();
    return new Promise((_resolve, reject) => {
      const abort = () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (options.signal?.aborted) abort();
      else options.signal?.addEventListener('abort', abort, { once: true });
    });
  };
  const controller = new AbortController();
  try {
    const pending = parseFeedUrl('https://app.folo.is/share/feeds/90000000000000000?view=1', {
      fetchIcon: false,
      signal: controller.signal,
      timeoutMs: 1000
    });
    await requestStarted.promise;
    const abortAt = Date.now();
    controller.abort();
    await assert.rejects(pending, (error) => error?.name === 'AbortError');
    assert.ok(Date.now() - abortAt < 500, 'Folo API request outlived the caller abort');
    assert.equal(requestSignal.aborted, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('does not restart the timeout budget for a Folo API retry', async () => {
  const originalFetch = global.fetch;
  const attempts = [];
  global.fetch = async (_url, options = {}) => {
    attempts.push(options.signal);
    return new Promise((_resolve, reject) => {
      const timer = attempts.length === 1
        ? setTimeout(() => reject(new Error('temporary failure')), 80)
        : setTimeout(() => {
          const error = new Error(options.signal?.aborted ? 'aborted' : 'second attempt received a fresh timeout');
          if (options.signal?.aborted) error.name = 'AbortError';
          reject(error);
        }, 150);
      timer.unref?.();
    });
  };
  try {
    await assert.rejects(
      parseFeedUrl('https://app.folo.is/share/feeds/90000000000000000?view=1', {
        fetchIcon: false,
        timeoutMs: 200
      }),
      (error) => error?.name === 'AbortError'
    );
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].aborted, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('preserves the final ordinary network error after both Folo API attempts fail', async () => {
  const originalFetch = global.fetch;
  let attempts = 0;
  global.fetch = async () => {
    attempts += 1;
    throw new Error(`ordinary failure ${attempts}`);
  };
  try {
    await assert.rejects(
      parseFeedUrl('https://app.folo.is/share/feeds/90000000000000000?view=1', {
        fetchIcon: false,
        timeoutMs: 1000
      }),
      (error) => error?.name === 'Error' && error?.message === 'ordinary failure 2'
    );
    assert.equal(attempts, 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test('aborts Folo icon resolution with the same parseFeedUrl signal', async () => {
  const originalFetch = global.fetch;
  const iconStarted = deferred();
  let iconSignal;
  global.fetch = async (url, options = {}) => {
    if (String(url).startsWith('https://api.folo.is/feeds')) {
      return mockFetchResponse(JSON.stringify({
        code: 0,
        data: {
          feed: {
            id: '90000000000000000',
            title: 'Folo icon',
            siteUrl: 'https://example.com/site',
            image: 'https://example.com/icon.png'
          },
          entries: []
        }
      }), { url: String(url), contentType: 'application/json' });
    }
    iconSignal = options.signal;
    iconStarted.resolve();
    return new Promise((_resolve, reject) => {
      const abort = () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (options.signal?.aborted) abort();
      else options.signal?.addEventListener('abort', abort, { once: true });
    });
  };
  const controller = new AbortController();
  try {
    const pending = parseFeedUrl('https://app.folo.is/share/feeds/90000000000000000?view=1', {
      fetchIcon: true,
      signal: controller.signal,
      timeoutMs: 1000
    });
    await iconStarted.promise;
    controller.abort();
    await assert.rejects(pending, (error) => error?.name === 'AbortError');
    assert.equal(iconSignal.aborted, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('parses Folo shared picture feeds as image-only entries', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    assert.match(String(url), /api\.folo\.is\/feeds\?id=90000000000000001/);
    return {
      ok: true,
      url: String(url),
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({
        code: 0,
        data: {
          feed: {
            id: '90000000000000001',
            url: 'https://www.magnumphotos.com/feed/',
            title: 'Magnum Photos',
            siteUrl: 'https://www.magnumphotos.com/'
          },
          entries: [{
            id: 'photo-1',
            title: 'The Demon Festival',
            url: 'https://example.com/photo/the-demon-festival',
            content: '<figure><img src="https://example.com/photo.jpg"></figure>',
            description: 'A photo story',
            publishedAt: '2026-06-30T08:32:18.550Z',
            media: [{ url: 'https://example.com/photo.jpg', type: 'photo', width: 1600, height: 1000 }]
          }]
        }
      })
    };
  };
  try {
    const parsed = await parseFeedUrl('https://app.folo.is/share/feeds/90000000000000001?view=2');
    assert.equal(parsed.title, 'Magnum Photos');
    assert.equal(parsed.entries[0].type, 'pictures');
    assert.equal(parsed.entries[0].imageUrl, 'https://example.com/photo.jpg');
    assert.equal(parsed.entries[0].body.some((block) => block.t === 'img'), true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('extracts feed id and view from Folo share URLs', () => {
  assert.deepEqual(parseFoloShareUrl('https://app.folo.is/share/feeds/90000000000000000?view=1'), {
    id: '90000000000000000',
    view: '1'
  });
  assert.equal(parseFoloShareUrl('https://example.com/share/feeds/90000000000000000?view=1'), null);
});

test('resolves YouTube channel home pages to official channel feeds', async () => {
  const resolved = await resolveFeedInput({
    xmlUrl: 'https://www.youtube.com/channel/UC0000000000000000000001',
    title: 'SampleChannel'
  });
  assert.equal(resolved.xmlUrl, 'https://www.youtube.com/feeds/videos.xml?channel_id=UC0000000000000000000001');
  assert.equal(resolved.htmlUrl, 'https://www.youtube.com/channel/UC0000000000000000000001');
  assert.equal(resolved.type, 'videos');
});

test('resolves Bilibili creator pages to RSSHub video feeds', async () => {
  const resolved = await resolveFeedInput({
    xmlUrl: 'https://space.bilibili.com/123456789',
    title: 'Bilibili UP 主'
  });
  assert.equal(resolved.xmlUrl, 'https://rsshub.rssforever.com/bilibili/user/video/123456789');
  assert.equal(resolved.htmlUrl, 'https://space.bilibili.com/123456789');
  assert.equal(resolved.type, 'videos');
});

test('resolves common author home URLs to subscription feeds', async () => {
  const wechatHome = await resolveFeedInput({
    xmlUrl: 'https://mp.weixin.qq.com/mp/homepage?__biz=MzAwMDAwMDAwMA==&hid=16'
  });
  assert.equal(wechatHome.xmlUrl, 'https://rsshub.rssforever.com/wechat/mp/homepage/MzAwMDAwMDAwMA==/16');
  assert.equal(wechatHome.type, 'articles');

  const wechatAlbum = await resolveFeedInput({
    xmlUrl: 'https://mp.weixin.qq.com/mp/appmsgalbum?__biz=MzAwMDAwMDAwMA==&album_id=9000000000000000003'
  });
  assert.equal(wechatAlbum.xmlUrl, 'https://rsshub.rssforever.com/wechat/mp/msgalbum/MzAwMDAwMDAwMA==/9000000000000000003');

  const xhs = await resolveFeedInput({
    xmlUrl: 'https://www.xiaohongshu.com/user/profile/abcdef000000000000000004'
  });
  assert.equal(xhs.xmlUrl, 'https://rsshub.rssforever.com/xiaohongshu/user/abcdef000000000000000004/notes');
  assert.equal(xhs.type, 'pictures');

  const twitter = await resolveFeedInput({
    xmlUrl: 'https://x.com/DemoReader'
  });
  assert.equal(twitter.xmlUrl, 'https://rsshub.rssforever.com/twitter/user/DemoReader/forceWebApi=1');
  assert.equal(twitter.type, 'x');

  const zhihuPeople = await resolveFeedInput({
    xmlUrl: 'https://www.zhihu.com/people/demoreader'
  });
  assert.equal(zhihuPeople.xmlUrl, 'https://rsshub.rssforever.com/zhihu/people/activities/demoreader');
  assert.equal(zhihuPeople.type, 'articles');

  const zhihuAnswers = await resolveFeedInput({
    xmlUrl: 'https://www.zhihu.com/people/demoreader/answers'
  });
  assert.equal(zhihuAnswers.xmlUrl, 'https://rsshub.rssforever.com/zhihu/people/answers/demoreader');

  const zhihuPosts = await resolveFeedInput({
    xmlUrl: 'https://www.zhihu.com/people/demoreader/posts'
  });
  assert.equal(zhihuPosts.xmlUrl, 'https://rsshub.rssforever.com/zhihu/posts/people/demoreader');

  const zhihuPins = await resolveFeedInput({
    xmlUrl: 'https://www.zhihu.com/people/demoreader/pins'
  });
  assert.equal(zhihuPins.xmlUrl, 'https://rsshub.rssforever.com/zhihu/people/pins/demoreader');

  const zhihuOrg = await resolveFeedInput({
    xmlUrl: 'https://www.zhihu.com/org/google'
  });
  assert.equal(zhihuOrg.xmlUrl, 'https://rsshub.rssforever.com/zhihu/posts/org/google');

  const zhihuQuestion = await resolveFeedInput({
    xmlUrl: 'https://www.zhihu.com/question/59895982'
  });
  assert.equal(zhihuQuestion.xmlUrl, 'https://rsshub.rssforever.com/zhihu/question/59895982');

  const zhihuCollection = await resolveFeedInput({
    xmlUrl: 'https://www.zhihu.com/collection/26444956'
  });
  assert.equal(zhihuCollection.xmlUrl, 'https://rsshub.rssforever.com/zhihu/collection/26444956');

  const zhihuTopic = await resolveFeedInput({
    xmlUrl: 'https://www.zhihu.com/topic/19828946'
  });
  assert.equal(zhihuTopic.xmlUrl, 'https://rsshub.rssforever.com/zhihu/topic/19828946');

  const zhihuZhuanlan = await resolveFeedInput({
    xmlUrl: 'https://zhuanlan.zhihu.com/googledevelopers'
  });
  assert.equal(zhihuZhuanlan.xmlUrl, 'https://rsshub.rssforever.com/zhihu/zhuanlan/googledevelopers');
});

test('resolves video and content detail pages to author feeds', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const target = String(url);
    if (target.includes('youtube.com/watch')) {
      return mockFetchResponse('{"ownerProfileUrl":"/@samplechannel","channelId":"UC0000000000000000000001"}', { url: target });
    }
    if (target.includes('api.bilibili.com/x/web-interface/view')) {
      return mockFetchResponse(JSON.stringify({ code: 0, data: { owner: { mid: 123456789 } } }), {
        url: target,
        contentType: 'application/json'
      });
    }
    if (target.includes('xiaohongshu.com/explore')) {
      return mockFetchResponse('<a href="/user/profile/abcdef000000000000000004">作者</a>', { url: target });
    }
    if (target.includes('mp.weixin.qq.com/s/')) {
      return mockFetchResponse('<a href="https://mp.weixin.qq.com/mp/appmsgalbum?__biz=MzAwMDAwMDAwMA==&amp;action=getalbum&amp;album_id=9000000000000000003">话题</a>', { url: target });
    }
    if (target.includes('zhuanlan.zhihu.com/p/')) {
      return mockFetchResponse('<a href="https://www.zhihu.com/people/demoreader">作者</a>', { url: target });
    }
    if (target.includes('zhihu.com/answer/')) {
      return mockFetchResponse('{"urlToken":"demoreader"}', { url: target });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  try {
    const youtube = await resolveFeedInput({ xmlUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
    assert.equal(youtube.xmlUrl, 'https://www.youtube.com/feeds/videos.xml?channel_id=UC0000000000000000000001');
    assert.equal(youtube.htmlUrl, 'https://www.youtube.com/@samplechannel');

    const bilibili = await resolveFeedInput({ xmlUrl: 'https://www.bilibili.com/video/BV1xx411c7mD' });
    assert.equal(bilibili.xmlUrl, 'https://rsshub.rssforever.com/bilibili/user/video/123456789');
    assert.equal(bilibili.htmlUrl, 'https://space.bilibili.com/123456789');

    const xhs = await resolveFeedInput({ xmlUrl: 'https://www.xiaohongshu.com/explore/abcdef000000000000000005' });
    assert.equal(xhs.xmlUrl, 'https://rsshub.rssforever.com/xiaohongshu/user/abcdef000000000000000004/notes');

    const wechat = await resolveFeedInput({ xmlUrl: 'https://mp.weixin.qq.com/s/example' });
    assert.equal(wechat.xmlUrl, 'https://rsshub.rssforever.com/wechat/mp/msgalbum/MzAwMDAwMDAwMA==/9000000000000000003');

    const zhihuArticle = await resolveFeedInput({ xmlUrl: 'https://zhuanlan.zhihu.com/p/123456' });
    assert.equal(zhihuArticle.xmlUrl, 'https://rsshub.rssforever.com/zhihu/people/activities/demoreader');
    assert.equal(zhihuArticle.htmlUrl, 'https://www.zhihu.com/people/demoreader');

    const zhihuAnswer = await resolveFeedInput({ xmlUrl: 'https://www.zhihu.com/answer/123456' });
    assert.equal(zhihuAnswer.xmlUrl, 'https://rsshub.rssforever.com/zhihu/people/activities/demoreader');
  } finally {
    global.fetch = originalFetch;
  }
});

test('passes complete fetch options through platform detail resolvers and prefers fetchImpl', async (t) => {
  const originalFetch = global.fetch;
  global.fetch = async () => assert.fail('platform detail resolution bypassed its injected fetch dependency');
  t.after(() => { global.fetch = originalFetch; });
  const cases = [
    {
      name: 'YouTube',
      input: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      body: '{"ownerProfileUrl":"/@samplechannel","channelId":"UC0000000000000000000001"}',
      expected: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC0000000000000000000001'
    },
    {
      name: 'Bilibili',
      input: 'https://www.bilibili.com/video/BV1xx411c7mD',
      body: JSON.stringify({ data: { owner: { mid: 123456789 } } }),
      contentType: 'application/json; charset=utf-8',
      expected: 'https://rsshub.rssforever.com/bilibili/user/video/123456789'
    },
    {
      name: 'WeChat',
      input: 'https://mp.weixin.qq.com/s/example',
      body: '<a href="https://mp.weixin.qq.com/mp/appmsgalbum?__biz=MzAwMDAwMDAwMA==&amp;album_id=9000000000000000003">话题</a>',
      expected: 'https://rsshub.rssforever.com/wechat/mp/msgalbum/MzAwMDAwMDAwMA==/9000000000000000003'
    },
    {
      name: 'Xiaohongshu',
      input: 'https://www.xiaohongshu.com/explore/abcdef000000000000000005',
      body: '<a href="/user/profile/abcdef000000000000000004">作者</a>',
      expected: 'https://rsshub.rssforever.com/xiaohongshu/user/abcdef000000000000000004/notes'
    },
    {
      name: 'Zhihu',
      input: 'https://zhuanlan.zhihu.com/p/123456',
      body: '<a href="https://www.zhihu.com/people/demoreader">作者</a>',
      expected: 'https://rsshub.rssforever.com/zhihu/people/activities/demoreader'
    }
  ];

  for (const item of cases) {
    await t.test(`${item.name} uses networkClient`, async () => {
      const requests = [];
      const controller = new AbortController();
      const resolved = await resolveFeedInput({ xmlUrl: item.input }, {
        timeoutMs: 4321,
        signal: controller.signal,
        networkClient: {
          async fetchBounded(request) {
            requests.push(request);
            return mockNetworkResponse(item.body, {
              url: request.url,
              contentType: item.contentType
            });
          }
        }
      });

      assert.equal(resolved.xmlUrl, item.expected);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].timeoutMs, 4321);
      assert.equal(requests[0].signal instanceof AbortSignal, true);
    });

    await t.test(`${item.name} prefers fetchImpl`, async () => {
      let fetchCalls = 0;
      const resolved = await resolveFeedInput({ xmlUrl: item.input }, {
        timeoutMs: 4321,
        networkClient: {
          async fetchBounded() {
            assert.fail('networkClient must not run when fetchImpl is provided');
          }
        },
        fetchImpl: async (url) => {
          fetchCalls += 1;
          return mockFetchResponse(item.body, {
            url: String(url),
            contentType: item.contentType
          });
        }
      });

      assert.equal(resolved.xmlUrl, item.expected);
      assert.equal(fetchCalls, 1);
    });
  }
});

test('rejects WeChat pages without public subscription route data', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => mockFetchResponse('<html><article>普通公众号文章</article></html>', { url: String(url) });
  try {
    await assert.rejects(
      () => resolveFeedInput({ xmlUrl: 'https://mp.weixin.qq.com/s/no-route' }),
      /未包含可订阅/
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('rejects Zhihu content pages without visible author data', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => mockFetchResponse('<html><article>知乎文章</article></html>', { url: String(url) });
  try {
    await assert.rejects(
      () => resolveFeedInput({ xmlUrl: 'https://zhuanlan.zhihu.com/p/no-author' }),
      /无法从知乎内容页识别作者主页/
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('large token-authenticated RSS keeps all entries within bounded parser budgets', async () => {
  const content = 'Readable text. '.repeat(65000);
  const items = Array.from({ length: 14 }, (_, index) => `<item><guid>large-${index}</guid><title>Large ${index}</title><description><![CDATA[<p>${content}</p>]]></description></item>`).join('');
  const xml = `<rss version="2.0"><channel><title>Large private feed</title>${items}</channel></rss>`;
  assert.ok(Buffer.byteLength(xml) > 10 * 1024 * 1024);
  const url = 'https://example.com/private.xml?access_token=test-only';
  const result = await parseFeedUrl(url, {
    fetchIcon: false,
    fetchImpl: async (requested, options) => {
      assert.equal(String(requested), url);
      assert.equal(options.headers['accept-encoding'], 'gzip, deflate, br');
      return new Response(xml, { headers: { 'content-type': 'application/rss+xml' } });
    }
  });
  assert.equal(result.entries.length, 14);
  assert.ok(Buffer.byteLength(JSON.stringify(result.entries[0])) > 2 * 1024 * 1024);
  assert.equal(result.entries.at(-1).title, 'Large 13');
});

test('treats picture format alternatives as one image without appending duplicates', () => {
  const picture = (name, ext) => `<picture><source type="image/webp" srcset="https://img.example/${name}-800.webp 800w, https://img.example/${name}-1600.webp 1600w"><source type="image/${ext}" srcset="https://img.example/${name}-1600.${ext} 1600w"><img src="https://img.example/${name}-800.${ext}" width="1600" height="900"></picture>`;
  const html = `<html><body><article><h1>Fragments</h1><p>${'Evidence paragraph. '.repeat(30)}</p>${picture('canis', 'png')}<p>${'Second paragraph. '.repeat(30)}</p>${picture('calendar', 'jpeg')}<p>The end.</p></article></body></html>`;
  const result = parseReadableArticleSource({ url: 'https://example.com/article', text: html });
  assert.deepEqual(result.images, ['https://img.example/canis-1600.webp', 'https://img.example/calendar-1600.webp']);
  assert.deepEqual(result.body.filter((block) => block.t === 'img').map((block) => block.src), result.images);
  assert.equal(result.body.at(-1).zh, 'The end.');
  const { parseArticleExtractorTask } = require('../../src/main/article-extractor-worker');
  const cached = parseArticleExtractorTask({ type: 'rebuild-cached-blocks', source: { contentHtml: result.contentHtml, text: result.text } });
  assert.deepEqual(cached.body.filter((block) => block.t === 'img').map((block) => block.src), result.images);
});
