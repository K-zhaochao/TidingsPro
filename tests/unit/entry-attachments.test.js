const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FORUM_COMMENT_ATTACHMENT_KEY,
  registerEntryAttachmentProvider,
  listEntryAttachmentProviders,
  isEntryAttachmentFresh,
  enrichEntryAttachments
} = require('../../src/main/entry-attachments');

test('registers and removes entry attachment providers dynamically', async () => {
  const provider = {
    id: 'test-extra',
    key: 'testExtra',
    version: 1,
    freshStatuses: ['ok'],
    match: (entry) => entry.link === 'https://example.com/plugin-target',
    fetch: async () => ({
      status: 'ok',
      version: 1,
      payload: 'attached'
    })
  };
  const unregister = registerEntryAttachmentProvider(provider);
  try {
    assert.equal(listEntryAttachmentProviders().includes(provider), true);
    const patch = await enrichEntryAttachments({
      id: 'entry-1',
      link: 'https://example.com/plugin-target',
      attachments: {}
    });
    assert.equal(patch.attachments.testExtra.payload, 'attached');
  } finally {
    unregister();
  }
  assert.equal(listEntryAttachmentProviders().includes(provider), false);
});

test('preserves cached forum comments when a refresh fails', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => {
    const error = new Error('network down');
    error.code = 'ECONNRESET';
    throw error;
  };
  try {
    const patch = await enrichEntryAttachments({
      id: 'forum-entry',
      type: 'x',
      link: 'https://www.v2ex.com/t/1224519',
      attachments: {
        forumComments: {
          type: 'forum-comments',
          status: 'ok',
          version: 1,
          comments: [{ floor: 1, author: 'alice', text: 'cached' }]
        }
      }
    }, { force: true, key: FORUM_COMMENT_ATTACHMENT_KEY, timeoutMs: 10 });

    assert.equal(patch.attachments.forumComments.status, 'failed');
    assert.equal(patch.attachments.forumComments.errorCode, 'ECONNRESET');
    assert.equal(patch.attachments.forumComments.comments[0].text, 'cached');
  } finally {
    global.fetch = originalFetch;
  }
});

test('cools down automatic forum retries after a recent failure while force remains available', async () => {
  const entry = {
    id: 'forum-rate-limited',
    type: 'x',
    link: 'https://linux.do/t/topic/2582599?page=133#post_2730',
    attachments: {
      forumComments: {
        type: 'forum-comments',
        status: 'failed',
        version: 2,
        fetchedAt: new Date().toISOString(),
        errorCode: 'HTTP_429',
        comments: []
      }
    }
  };

  assert.equal(isEntryAttachmentFresh(entry, { key: FORUM_COMMENT_ATTACHMENT_KEY }), true);
  assert.deepEqual(await enrichEntryAttachments(entry, { key: FORUM_COMMENT_ATTACHMENT_KEY }), {});
});

test('persists the Linux.do topic RSS fallback as a successful attachment', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).endsWith('.json')) {
      return new Response('<html>Cloudflare challenge</html>', {
        status: 429,
        headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }
      });
    }
    return new Response(`<?xml version="1.0"?><rss version="2.0"><channel><title>Topic</title>
      <item><title>Topic</title><link>https://linux.do/t/topic/99/3</link><guid>3</guid><description><![CDATA[<p>降级取得的第三楼</p>]]></description></item>
      <item><title>Topic</title><link>https://linux.do/t/topic/99/2</link><guid>2</guid><description><![CDATA[<p>当前第二楼</p>]]></description></item>
    </channel></rss>`, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
  };
  try {
    const patch = await enrichEntryAttachments({
      id: 'linuxdo-fallback',
      type: 'x',
      link: 'https://linux.do/t/topic/99#post_2',
      attachments: {}
    }, { key: FORUM_COMMENT_ATTACHMENT_KEY });
    assert.equal(patch.attachments.forumComments.status, 'ok');
    assert.equal(patch.attachments.forumComments.fallback, 'topic-rss');
    assert.deepEqual(patch.attachments.forumComments.comments.map((comment) => comment.floor), [3]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('contains non-Error provider failures and broken failure builders', async () => {
  const provider = {
    id: 'broken-failure-provider',
    version: 2,
    freshStatuses: ['ok'],
    match: (entry) => entry.id === 'broken-failure-entry',
    fetch: async () => { throw null; },
    failedAttachment: () => { throw new Error('failure builder also crashed'); }
  };
  const unregister = registerEntryAttachmentProvider(provider);
  try {
    const patch = await enrichEntryAttachments({ id: 'broken-failure-entry', attachments: {} });
    assert.deepEqual(patch.attachments['broken-failure-provider'], {
      status: 'failed',
      version: 2,
      fetchedAt: patch.attachments['broken-failure-provider'].fetchedAt,
      error: 'Unknown error',
      errorCode: 'OPERATION_FAILED'
    });
  } finally {
    unregister();
  }
});

test('treats providers without freshStatuses as refreshable instead of throwing', async () => {
  const provider = {
    id: 'refreshable-provider',
    match: (entry) => entry.id === 'refreshable-entry',
    fetch: async () => ({ status: 'ok', payload: 'new' })
  };
  const unregister = registerEntryAttachmentProvider(provider);
  try {
    const patch = await enrichEntryAttachments({
      id: 'refreshable-entry',
      attachments: { 'refreshable-provider': { status: 'ok', payload: 'old' } }
    });
    assert.equal(patch.attachments['refreshable-provider'].payload, 'new');
  } finally {
    unregister();
  }
});

test('reports provider preflight failures without letting them escape the entry boundary', async () => {
  const provider = {
    id: 'preflight-provider',
    version: 1,
    match: (entry) => entry.id === 'preflight-entry',
    fetch: async () => assert.fail('provider fetch must not run after a failed preflight')
  };
  const failures = [];
  const unregister = registerEntryAttachmentProvider(provider);
  try {
    const stalled = new Error('The operation was aborted');
    stalled.name = 'AbortError';
    stalled.code = 'ABORT_ERR';
    const patch = await enrichEntryAttachments({ id: 'preflight-entry', attachments: {} }, {
      networkPolicyPromise: Promise.reject(stalled),
      onProviderError: (key, error) => failures.push({ key, error })
    });
    assert.equal(patch.attachments['preflight-provider'].status, 'failed');
    assert.equal(patch.attachments['preflight-provider'].errorCode, 'ABORT_ERR');
    assert.equal(failures.length, 1);
    assert.equal(failures[0].key, 'preflight-provider');
    assert.equal(failures[0].error, stalled);
  } finally {
    unregister();
  }
});
