const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const {
  canonicalFeedIdentity,
  feedIdentityIndex,
  normalizeFeedUrl
} = require('../../src/main/feed-identity');

test('normalizes feed URLs without changing meaningful path or query semantics', () => {
  assert.equal(
    normalizeFeedUrl('  HTTPS://Example.COM:443/Feed/Path/?Token=AbC&b=Two#section  '),
    'https://example.com/Feed/Path?Token=AbC&b=Two'
  );
  assert.equal(normalizeFeedUrl('http://Example.COM:80/'), 'http://example.com/');
  assert.equal(normalizeFeedUrl('http://Example.COM:8080/feed/'), 'http://example.com:8080/feed');
  assert.notEqual(
    canonicalFeedIdentity('http://example.com/feed'),
    canonicalFeedIdentity('https://example.com/feed')
  );
  assert.notEqual(
    canonicalFeedIdentity('https://example.com/Feed?A=1&b=2'),
    canonicalFeedIdentity('https://example.com/feed?b=2&A=1')
  );
});

test('deduplicates URL variants and preserves the first existing feed', () => {
  const first = { id: 'first', xmlUrl: 'https://Example.com:443/feed/#one' };
  const second = { id: 'second', xmlUrl: 'https://example.com/feed' };
  const index = feedIdentityIndex([first, second]);
  assert.equal(index.size, 1);
  assert.equal(index.get(canonicalFeedIdentity(' https://EXAMPLE.com/feed/#two ')), first);
  assert.equal(canonicalFeedIdentity(' INVALID-FEED '), 'invalid:INVALID-FEED');
});

test('keeps feed identity planning bounded at 10, 50, 200, and 2000 items', () => {
  for (const size of [10, 50, 200, 2000]) {
    const feeds = Array.from({ length: size }, (_, index) => ({
      id: `feed-${index}`,
      xmlUrl: `https://FEEDS.example.com:443/group/${index}/?Token=${index}#fragment`
    }));
    const startedAt = performance.now();
    const index = feedIdentityIndex(feeds);
    const elapsedMs = performance.now() - startedAt;
    assert.equal(index.size, size);
    assert.ok(elapsedMs < 100, `${size} feed identities took ${elapsedMs.toFixed(1)}ms`);
  }
});
