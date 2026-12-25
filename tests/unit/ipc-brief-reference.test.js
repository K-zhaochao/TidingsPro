const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveBriefReference, safeIpcError } = require('../../src/main/ipc');

function serviceFixture(overrides = {}) {
  const entry = {
    id: 'entry-1',
    title: 'Verified source',
    link: 'https://example.com/article'
  };
  const brief = {
    id: 'brief:articles:1',
    markdown: 'A verified claim [1].',
    references: [{ ref: 1, id: entry.id, link: entry.link, title: entry.title, source: 'Example' }]
  };
  return {
    data: {
      entries: overrides.entries || [entry],
      briefs: overrides.briefs || [brief]
    }
  };
}

test('resolves the current internal entry bound to a saved brief reference', () => {
  const target = resolveBriefReference(serviceFixture(), 'brief:articles:1', 1);
  assert.equal(target.reference.id, 'entry-1');
  assert.equal(target.entry.id, 'entry-1');
});

test('rejects unknown briefs, references, and removed entries', () => {
  assert.throws(
    () => resolveBriefReference(serviceFixture(), 'brief:missing', 1),
    { code: 'BRIEF_REFERENCE_NOT_FOUND' }
  );
  assert.throws(
    () => resolveBriefReference(serviceFixture(), 'brief:articles:1', 99),
    { code: 'BRIEF_REFERENCE_NOT_FOUND' }
  );
  assert.throws(
    () => resolveBriefReference(serviceFixture({ entries: [] }), 'brief:articles:1', 1),
    { code: 'BRIEF_REFERENCE_NOT_FOUND' }
  );
});

test('rejects a saved reference that is not cited by the current brief', () => {
  const service = serviceFixture({
    briefs: [{
      id: 'brief:articles:1',
      markdown: 'No citation in this radar.',
      references: [{ ref: 1, id: 'entry-1', link: 'https://example.com/article' }]
    }]
  });
  assert.throws(
    () => resolveBriefReference(service, 'brief:articles:1', 1),
    { code: 'BRIEF_REFERENCE_NOT_FOUND' }
  );
});

test('keeps internal navigation stable when the stored entry URL changes', () => {
  const service = serviceFixture({
    entries: [{ id: 'entry-1', link: 'https://example.com/current' }]
  });
  const target = resolveBriefReference(service, 'brief:articles:1', 1);
  assert.equal(target.entry.id, 'entry-1');
  assert.equal(target.entry.link, 'https://example.com/current');
});

test('does not need a web URL when the cited entry still exists internally', () => {
  const cases = ['file:///tmp/private', 'https://user:secret@example.com/article'];
  for (const link of cases) {
    const service = serviceFixture({
      entries: [{ id: 'entry-1', link }],
      briefs: [{
        id: 'brief:articles:1',
        markdown: 'A verified claim [1].',
        references: [{ ref: 1, id: 'entry-1', link }]
      }]
    });
    const target = resolveBriefReference(service, 'brief:articles:1', 1);
    assert.equal(target.entry.id, 'entry-1');
  }
});

test('returns only a bounded sanitized diagnostic for IPC failures', () => {
  const error = new Error('connect EHOSTUNREACH https://user:password@example.com/feed?token=secret');
  error.code = 'EHOSTUNREACH';
  error.stack = `${error.message}\nAuthorization: Bearer bearer-secret\n    at lookup (/home/reader/app/network-policy.js:210:14)`;
  const result = safeIpcError(error, { phase: 'ipc:refreshFeed', appVersion: '1.1.4' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EHOSTUNREACH');
  assert.match(result.diagnostic, /EHOSTUNREACH/);
  assert.doesNotMatch(result.diagnostic, /password|secret|bearer-secret|\/home\/reader/);
});

test('sanitizes provider details before exposing the friendly IPC error', () => {
  const error = new Error('provider rejected the request');
  error.code = 'AI_PROVIDER_HTTP_ERROR';
  error.details = 'https://provider.example/v1?api_key=secret Authorization: Bearer bearer-secret';
  const result = safeIpcError(error, { phase: 'ipc:testAi', appVersion: '1.1.4' });
  assert.match(result.error, /AI_PROVIDER_HTTP_ERROR/);
  assert.doesNotMatch(result.error, /secret|Bearer|api_key/);
});
