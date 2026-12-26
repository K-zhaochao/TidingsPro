const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { deserialize } = require('node:v8');
const { EntryStateDb } = require('../../src/main/entry-state-db');
const { dedupeTimelineEntries } = require('../../src/main/app-service');
const {
  canonicalEntryKey,
  dedupeTimelineEntries: dedupeSharedTimelineEntries,
  entryQueryFingerprint,
  entryCacheBytes,
  entryRichnessScore
} = require('../../src/main/entry-query-shared');

function queryWorker() {
  return require('../../src/main/entry-query-worker').EntryQueryWorker;
}

function entry(id, publishedAt, extra = {}) {
  return {
    id,
    feedId: 'feed-a',
    accountId: '',
    type: 'articles',
    title: id,
    link: `https://example.com/${id}`,
    publishedAt,
    updatedAt: publishedAt,
    read: false,
    starred: false,
    body: [],
    ...extra
  };
}

function seed(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-entry-query-'));
  const db = new EntryStateDb(dir);
  db.replaceEntries(entries);
  db.db.close();
  return dir;
}

async function withWorker(entries, run) {
  const dir = seed(entries);
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir);
  try {
    await run(worker, dir);
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('starts storage workers with bounded heaps', async () => {
  const created = [];
  class ResourceWorker extends EventEmitter {
    constructor(filename, options) {
      super();
      this.threadId = created.length + 1;
      this.options = { filename, options };
      created.push(this);
    }

    postMessage(message) {
      if (message.type === 'queryEntries') {
        setImmediate(() => this.emit('message', {
          id: message.id, ok: true, result: { items: [], nextCursor: null, total: 0 }
        }));
      } else if (message.type === 'flush' || message.type === 'close') {
        setImmediate(() => this.emit('message', { id: message.id, ok: true, result: null }));
      }
    }

    terminate() { return Promise.resolve(0); }
    unref() {}
  }
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker('/tmp', {
    workerFactory: (filename, options) => new ResourceWorker(filename, options)
  });
  try {
    await worker.flush();
    await worker.queryEntries({ view: 'all', limit: 1 });
    assert.equal(created.length, 2);
    for (const instance of created) {
      assert.deepEqual(instance.options.options.resourceLimits, {
        maxYoungGenerationSizeMb: 16,
        stackSizeMb: 4
      });
    }
  } finally {
    await worker.close();
  }
});

test('reports and resets completed worker storage calls and upsert volume', async () => {
  await withWorker([], async (worker) => {
    assert.deepEqual(await worker.resetDiagnostics(), {
      threadId: 0,
      workerStartCount: 0,
      callCount: 0,
      completedCallCount: 0,
      successfulCallCount: 0,
      canceledCallCount: 0,
      failedCallCount: 0,
      attemptCount: 0,
      calls: { loadEntries: 0, applyEntryCommands: 0, queryEntries: 0, queryShellAggregate: 0, flush: 0, close: 0 },
      completedCalls: { loadEntries: 0, applyEntryCommands: 0, queryEntries: 0, queryShellAggregate: 0, flush: 0, close: 0 },
      successfulCalls: { loadEntries: 0, applyEntryCommands: 0, queryEntries: 0, queryShellAggregate: 0, flush: 0, close: 0 },
      canceledCalls: { loadEntries: 0, applyEntryCommands: 0, queryEntries: 0, queryShellAggregate: 0, flush: 0, close: 0 },
      attempts: { loadEntries: 0, applyEntryCommands: 0, queryEntries: 0, queryShellAggregate: 0, flush: 0, close: 0 },
      upsertCallCount: 0,
      upsertEntryCount: 0
    });

    await worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[
        entry('diagnostic-a', '2026-08-24T10:00:00.000Z'),
        entry('diagnostic-b', '2026-08-24T10:01:00.000Z')
      ]]
    }]);
    await worker.flush();
    const result = await worker.queryEntries({ view: 'all', limit: 10 });
    assert.equal(result.total, 2);

    const diagnostics = worker.readDiagnostics();
    assert.equal(diagnostics.threadId > 0, true);
    assert.equal(diagnostics.workerStartCount, 2);
    assert.equal(diagnostics.callCount, 3);
    assert.equal(diagnostics.completedCallCount, 3);
    assert.equal(diagnostics.successfulCallCount, 3);
    assert.equal(diagnostics.failedCallCount, 0);
    assert.equal(diagnostics.attemptCount, 3);
    assert.deepEqual(diagnostics.calls, {
      loadEntries: 0, applyEntryCommands: 1, queryEntries: 1, queryShellAggregate: 0, flush: 1, close: 0
    });
    assert.deepEqual(diagnostics.completedCalls, diagnostics.calls);
    assert.deepEqual(diagnostics.successfulCalls, diagnostics.calls);
    assert.deepEqual(diagnostics.attempts, diagnostics.calls);
    assert.equal(diagnostics.upsertCallCount, 1);
    assert.equal(diagnostics.upsertEntryCount, 2);

    const reset = await worker.resetDiagnostics();
    assert.equal(reset.threadId, diagnostics.threadId);
    assert.equal(reset.workerStartCount, 0);
    assert.equal(reset.callCount, 0);
    assert.equal(reset.completedCallCount, 0);
    assert.equal(reset.upsertEntryCount, 0);
  });
});

test('counts saved canonical entries once globally and independently for each account', async () => {
  const shared = { title: 'Shared', link: 'https://example.com/shared', starred: true };
  const date = '2026-08-24T10:00:00Z';
  await withWorker([
    entry('local-one', date, { ...shared, feedId: 'local' }),
    entry('local-two', date, { ...shared, feedId: 'duplicate' }),
    entry('remote', date, { ...shared, accountId: 'r', feedId: 'remote' }),
    entry('remote-two', date, { feedId: 'remote', accountId: 'r', starred: true }),
    entry('different-title', date, { ...shared, title: 'Other', feedId: 'local' })
  ], async (worker) => {
    const aggregate = await worker.queryShellAggregate();
    assert.deepEqual(aggregate.favoriteCounts, { total: 3, byAccount: { '': 2, r: 2 } });
  });
});

test('computes shell and dock aggregates in the read-only worker without parsing payloads', async () => {
  const shared = {
    title: 'Shared',
    link: 'https://example.com/shared?utm_source=one',
    publishedAt: '2026-08-24T10:00:00.000Z',
    contentHtml: '<p>cached</p>'
  };
  await withWorker([
    entry('local-copy', shared.publishedAt, { ...shared, feedId: 'feed-a', read: true, type: 'articles' }),
    entry('remote-copy', shared.publishedAt, { ...shared, link: 'https://example.com/shared', feedId: 'feed-b', read: false, type: 'articles' }),
    entry('picture', '2026-08-24T11:00:00.000Z', { feedId: 'feed-b', type: 'pictures', read: false, contentHtml: 'image cache' }),
    entry('audio', '2026-08-24T12:00:00.000Z', { feedId: 'feed-c', type: 'audio', read: false, duration: '42:10' })
  ], async (worker) => {
    const aggregate = await worker.queryShellAggregate({ smokeReportBytes: 17 });
    assert.deepEqual(aggregate.views, {
      all: { total: 3, unread: 3 },
      articles: { total: 1, unread: 1 },
      x: { total: 0, unread: 0 },
      pictures: { total: 1, unread: 1 },
      videos: { total: 0, unread: 0 },
      audio: { total: 1, unread: 1 }
    });
    assert.equal(aggregate.dockUnread, 3);
    assert.deepEqual(aggregate.feeds['feed-a'].views.articles, { total: 1, unread: 0 });
    assert.deepEqual(aggregate.feeds['feed-b'].views.articles, { total: 1, unread: 1 });
    assert.deepEqual(aggregate.feeds['feed-b'].views.pictures, { total: 1, unread: 1 });
    assert.deepEqual(aggregate.feeds['feed-c'].views.audio, { total: 1, unread: 1 });
    assert.equal(aggregate.feeds['feed-b'].latestMs, Date.parse('2026-08-24T11:00:00.000Z'));
    assert.equal(aggregate.cacheBytes > 17, true);
  });
});

test('queries audio entries with playback duration from the read-only worker', async () => {
  await withWorker([
    entry('article', '2026-08-24T10:00:00.000Z'),
    entry('episode', '2026-08-24T11:00:00.000Z', {
      type: 'audio',
      duration: '01:19:49',
      audioUrl: 'https://cdn.example.com/episode.m4a'
    })
  ], async (worker) => {
    const result = await worker.queryEntries({ view: 'audio', limit: 10 });
    assert.equal(result.total, 1);
    assert.deepEqual(result.items.map((item) => item.id), ['episode']);
    assert.equal(result.items[0].duration, '01:19:49');
  });
});

test('reset diagnostics is a barrier after active and queued jobs', async () => {
  await withWorker([], async (worker) => {
    const active = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('before-reset-active', '2026-08-24T10:00:00.000Z')]]
    }], { testDelayMs: 75 });
    const queued = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('before-reset-queued', '2026-08-24T10:01:00.000Z')]]
    }]);
    const reset = worker.resetDiagnostics();

    await Promise.all([active, queued, reset]);
    const afterReset = worker.readDiagnostics();
    assert.equal(afterReset.callCount, 0);
    assert.equal(afterReset.completedCallCount, 0);
    assert.equal(afterReset.successfulCallCount, 0);
    assert.equal(afterReset.attemptCount, 0);
    assert.equal(afterReset.upsertCallCount, 0);
    assert.equal(afterReset.upsertEntryCount, 0);

    await worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('after-reset', '2026-08-24T10:02:00.000Z')]]
    }]);
    const currentWindow = worker.readDiagnostics();
    assert.equal(currentWindow.callCount, 1);
    assert.equal(currentWindow.completedCallCount, 1);
    assert.equal(currentWindow.successfulCallCount, 1);
    assert.equal(currentWindow.attemptCount, 1);
    assert.equal(currentWindow.calls.applyEntryCommands, 1);
    assert.equal(currentWindow.completedCalls.applyEntryCommands, 1);
    assert.equal(currentWindow.successfulCalls.applyEntryCommands, 1);
    assert.equal(currentWindow.attempts.applyEntryCommands, 1);
    assert.equal(currentWindow.upsertCallCount, 1);
    assert.equal(currentWindow.upsertEntryCount, 1);
  });
});

test('uses a stable keyset cursor without duplicates when newer rows arrive between pages', async () => {
  const entries = [
    entry('d', '2026-08-24T10:03:00.000Z'),
    entry('c', '2026-08-24T10:02:00.000Z'),
    entry('b', '2026-08-24T10:01:00.000Z'),
    entry('a', '2026-08-24T10:00:00.000Z')
  ];
  await withWorker(entries, async (worker, dir) => {
    const first = await worker.queryEntries({ view: 'all', limit: 2 });
    assert.deepEqual(first.items.map((item) => item.id), ['d', 'c']);
    assert.equal(typeof first.nextCursor, 'string');

    const writer = new EntryStateDb(dir);
    writer.upsertEntries([entry('new', '2026-08-24T10:04:00.000Z')]);
    writer.db.close();
    const second = await worker.queryEntries({ view: 'all', limit: 2, cursor: first.nextCursor });
    assert.deepEqual(second.items.map((item) => item.id), ['b', 'a']);
    assert.equal(second.nextCursor, null);
  });
});

test('orders equal timestamps by canonical key so keyset pages match the synchronous timeline', async () => {
  const timestamp = '2026-08-24T10:00:00.000Z';
  const entries = [
    entry('z-id', timestamp, { title: 'A', link: 'https://example.com/a' }),
    entry('a-id', timestamp, { title: 'Z', link: 'https://example.com/z' }),
    entry('m-id', timestamp, { title: 'M', link: 'https://example.com/m' })
  ];
  const expected = ['a-id', 'm-id', 'z-id'];
  assert.deepEqual(dedupeTimelineEntries(entries).map((item) => item.id), expected);
  assert.deepEqual(dedupeSharedTimelineEntries(entries).map((item) => item.id), expected);
  await withWorker(entries, async (worker) => {
    const seen = [];
    let cursor = null;
    do {
      const page = await worker.queryEntries({ view: 'all', limit: 1, cursor });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(seen, expected);
    assert.equal(new Set(seen).size, entries.length);
  });
});

test('continues after the last key when an earlier row is deleted between pages', async () => {
  const entries = [
    entry('d', '2026-08-24T10:03:00.000Z'),
    entry('c', '2026-08-24T10:02:00.000Z'),
    entry('b', '2026-08-24T10:01:00.000Z'),
    entry('a', '2026-08-24T10:00:00.000Z')
  ];
  await withWorker(entries, async (worker, dir) => {
    const first = await worker.queryEntries({ view: 'all', limit: 2 });
    const decoded = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'));
    assert.deepEqual(decoded, {
      revision: 0,
      queryFingerprint: entryQueryFingerprint({ view: 'all' }),
      total: 4,
      lastTimelineAt: entries[1].updatedAt,
      lastCanonicalKey: canonicalEntryKey(entries[1])
    });

    const writer = new EntryStateDb(dir);
    writer.removeEntries(['d']);
    writer.db.close();
    const second = await worker.queryEntries({ view: 'all', limit: 2, cursor: first.nextCursor });
    assert.deepEqual(second.items.map((item) => item.id), ['b', 'a']);
  });
});

test('reuses the first-page total on later pages at the same revision', async () => {
  const entries = Array.from({ length: 5 }, (_, index) => entry(
    `total-${index}`,
    new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString()
  ));
  await withWorker(entries, async (worker) => {
    const first = await worker.queryEntries({ view: 'all', limit: 2, includeDiagnostics: true });
    const second = await worker.queryEntries({
      view: 'all', limit: 2, cursor: first.nextCursor, includeDiagnostics: true
    });

    assert.equal(first.total, entries.length);
    assert.equal(first.diagnostics.countedRows, entries.length);
    assert.equal(second.total, entries.length);
    assert.equal(second.diagnostics.countedRows, 0);
  });
});

test('binds a cursor to the normalized query scope', async () => {
  const entries = [
    entry('scope-a', '2026-08-24T10:02:00.000Z', { feedId: 'feed-a', accountId: 'account-a', starred: true }),
    entry('scope-b', '2026-08-24T10:01:00.000Z', { feedId: 'feed-b', accountId: 'account-a', starred: true }),
    entry('scope-c', '2026-08-24T10:00:00.000Z', { feedId: 'feed-c', accountId: 'account-b', starred: true })
  ];
  await withWorker(entries, async (worker) => {
    const scope = {
      view: 'all', feedIds: ['feed-b', 'feed-a'], accountId: 'account-a', read: false, starred: true, limit: 1
    };
    const first = await worker.queryEntries(scope);
    assert.deepEqual(first.items.map((item) => item.id), ['scope-a']);
    assert.deepEqual(
      (await worker.queryEntries({ ...scope, feedIds: ['feed-a', 'feed-b'], cursor: first.nextCursor })).items.map((item) => item.id),
      ['scope-b']
    );

    const incompatibleScopes = [
      { ...scope, view: 'articles' },
      { ...scope, feedIds: ['feed-a'] },
      { view: 'all', feedIds: scope.feedIds, read: false, starred: true },
      { ...scope, accountId: 'account-b' },
      { ...scope, read: true },
      { view: 'all', feedIds: scope.feedIds, accountId: 'account-a', starred: true },
      { ...scope, starred: false },
      { view: 'all', feedIds: scope.feedIds, accountId: 'account-a', read: false }
    ];
    for (const incompatible of incompatibleScopes) {
      await assert.rejects(
        worker.queryEntries({ ...incompatible, cursor: first.nextCursor }),
        (error) => error?.code === 'ENTRY_QUERY_CURSOR_STALE'
      );
    }
    const decoded = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'));
    const tamperedCursor = Buffer.from(JSON.stringify({ ...decoded, revision: decoded.revision + 1 })).toString('base64url');
    await assert.rejects(
      worker.queryEntries({ ...scope, cursor: tamperedCursor }),
      (error) => error?.code === 'ENTRY_QUERY_CURSOR_STALE'
    );
    const diagnostics = worker.readDiagnostics();
    assert.equal(diagnostics.canceledCallCount, incompatibleScopes.length + 1);
    assert.equal(diagnostics.canceledCalls.queryEntries, incompatibleScopes.length + 1);
    assert.equal(diagnostics.failedCallCount, 0);
  });
});

test('invalidates a cursor once per committed write batch before rows can move across its boundary', async () => {
  const entries = [
    entry('d', '2026-08-24T10:03:00.000Z'),
    entry('c', '2026-08-24T10:02:00.000Z'),
    entry('b', '2026-08-24T10:01:00.000Z'),
    entry('a', '2026-08-24T10:00:00.000Z')
  ];
  await withWorker(entries, async (worker) => {
    const first = await worker.queryEntries({ view: 'all', limit: 2 });
    assert.deepEqual(first.items.map((item) => item.id), ['d', 'c']);
    assert.equal(JSON.parse(Buffer.from(first.nextCursor, 'base64url')).revision, 0);

    await worker.applyEntryCommands([
      { method: 'upsertEntries', args: [[{ ...entries[2], updatedAt: '2026-08-24T10:04:00.000Z' }]] },
      { method: 'upsertEntries', args: [[{ ...entries[0], updatedAt: '2026-08-24T09:59:00.000Z' }]] }
    ]);

    await assert.rejects(
      worker.queryEntries({ view: 'all', limit: 2, cursor: first.nextCursor }),
      (error) => error?.code === 'ENTRY_QUERY_CURSOR_STALE'
    );
    const restarted = await worker.queryEntries({ view: 'all', limit: 2 });
    assert.deepEqual(restarted.items.map((item) => item.id), ['b', 'c']);
    assert.equal(JSON.parse(Buffer.from(restarted.nextCursor, 'base64url')).revision, 1);
    const remainder = await worker.queryEntries({ view: 'all', limit: 2, cursor: restarted.nextCursor });
    assert.deepEqual(remainder.items.map((item) => item.id), ['a', 'd']);
  });
});

test('keeps a cursor valid after an atomic write batch rolls back', async () => {
  await withWorker([
    entry('page-a', '2026-08-24T10:00:00.000Z'),
    entry('page-b', '2026-08-24T09:00:00.000Z')
  ], async (worker) => {
    const first = await worker.queryEntries({ view: 'all', limit: 1 });
    await assert.rejects(worker.applyEntryCommands([
      { method: 'upsertEntries', args: [[entry('rolled-back-write', '2026-08-24T11:00:00.000Z')]] },
      { method: 'unsupported', args: [] }
    ]), (error) => error?.code === 'ENTRY_STORAGE_COMMAND_UNSUPPORTED');
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', limit: 1, cursor: first.nextCursor })).items.map((item) => item.id),
      ['page-b']
    );
  });
});

test('keeps a keyset cursor valid after the query worker restarts', async () => {
  const dir = seed([
    entry('restart-a', '2026-08-24T10:00:00.000Z'),
    entry('restart-b', '2026-08-24T09:00:00.000Z')
  ]);
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir);
  try {
    const first = await worker.queryEntries({ view: 'all', limit: 1 });
    const original = worker.queryWorker;
    const exited = new Promise((resolve) => original.once('exit', resolve));
    await original.terminate();
    await exited;

    const second = await worker.queryEntries({ view: 'all', limit: 1, cursor: first.nextCursor });
    assert.deepEqual(second.items.map((item) => item.id), ['restart-b']);
    assert.equal(second.nextCursor, null);
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', limit: 1 })).items.map((item) => item.id),
      ['restart-a']
    );
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps a keyset cursor valid after storage repair resets both worker lanes without a commit', async () => {
  await withWorker([
    entry('repair-restart-a', '2026-08-24T10:00:00.000Z'),
    entry('repair-restart-b', '2026-08-24T09:00:00.000Z')
  ], async (worker) => {
    const first = await worker.queryEntries({ view: 'all', limit: 1 });

    await worker.restartForRepair();

    const second = await worker.queryEntries({ view: 'all', limit: 1, cursor: first.nextCursor });
    assert.deepEqual(second.items.map((item) => item.id), ['repair-restart-b']);
    assert.equal(second.nextCursor, null);
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', limit: 1 })).items.map((item) => item.id),
      ['repair-restart-a']
    );
  });
});

test('keeps the group cursor stable when a richer copy changes the representative id', async () => {
  const timestamp = '2026-08-24T10:00:00.000Z';
  const firstCopy = entry('zz-old-representative', timestamp, {
    title: 'Z story',
    link: 'https://example.com/z-story',
    text: 'short'
  });
  const nextGroup = entry('next-group', timestamp, {
    title: 'A story',
    link: 'https://example.com/a-story'
  });
  await withWorker([firstCopy, nextGroup], async (worker, dir) => {
    const first = await worker.queryEntries({ view: 'all', limit: 1 });
    assert.deepEqual(first.items.map((item) => item.id), ['zz-old-representative']);

    const writer = new EntryStateDb(dir);
    writer.upsertEntries([entry('aa-new-representative', timestamp, {
      title: firstCopy.title,
      link: firstCopy.link,
      text: 'a much richer replacement copy'
    })]);
    writer.db.close();
    const second = await worker.queryEntries({ view: 'all', limit: 1, cursor: first.nextCursor });

    assert.deepEqual(second.items.map((item) => item.id), ['next-group']);
    assert.equal(second.nextCursor, null);
  });
});

test('applies view, feed, account, read and starred filters inside the worker', async () => {
  const entries = [
    entry('article-a', '2026-08-24T10:05:00.000Z', { feedId: 'feed-a', accountId: 'account-a', read: false, starred: true }),
    entry('article-b', '2026-08-24T10:04:00.000Z', { feedId: 'feed-b', accountId: 'account-a', read: true, starred: true }),
    entry('picture-a', '2026-08-24T10:03:00.000Z', { feedId: 'feed-a', accountId: 'account-a', type: 'pictures' }),
    entry('article-c', '2026-08-24T10:02:00.000Z', { feedId: 'feed-a', accountId: 'account-b', starred: true })
  ];
  await withWorker(entries, async (worker) => {
    const result = await worker.queryEntries({
      view: 'articles', feedIds: ['feed-a'], accountId: 'account-a', read: false, starred: true, limit: 20
    });
    assert.deepEqual(result.items.map((item) => item.id), ['article-a']);
    assert.equal(result.total, 1);
  });
});

test('filters canonical groups with all-read and any-starred aggregate semantics', async () => {
  const copies = [
    entry('mixed-unread', '2026-08-24T10:00:00.000Z', {
      title: 'Mixed state', link: 'https://example.com/mixed', read: false, starred: false
    }),
    entry('mixed-read-starred', '2026-08-24T10:00:00.000Z', {
      title: 'Mixed state', link: 'https://example.com/mixed', read: true, starred: true, text: 'richer'
    }),
    entry('all-read-a', '2026-08-24T09:00:00.000Z', {
      title: 'All read', link: 'https://example.com/read', read: true
    }),
    entry('all-read-b', '2026-08-24T09:00:00.000Z', {
      title: 'All read', link: 'https://example.com/read', read: true
    })
  ];
  await withWorker(copies, async (worker) => {
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', read: false })).items.map((item) => item.id),
      ['mixed-read-starred']
    );
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', read: true })).items.map((item) => item.id),
      ['all-read-a']
    );
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', starred: true })).items.map((item) => item.id),
      ['mixed-read-starred']
    );
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', starred: false })).items.map((item) => item.id),
      ['all-read-a']
    );
  });
});

test('matches canonical duplicate merge semantics and keeps remote-first input local-first', async () => {
  const entries = [
    entry('remote', '2026-08-24T10:00:00.000Z', {
      feedId: 'feed-remote', accountId: 'account-a', title: 'Shared story - News', sourceTitle: 'News',
      link: 'https://example.com/story', read: true, starred: true, text: 'a much richer copy of the story'
    }),
    entry('local', '2026-08-24T10:00:00.000Z', {
      feedId: 'feed-local', title: 'Shared story', sourceTitle: 'News',
      link: 'https://example.com/story?utm_source=rss', read: false, starred: false, text: 'short'
    }),
    entry('distinct', '2026-08-24T09:00:00.000Z')
  ];
  await withWorker(entries, async (worker) => {
    const result = await worker.queryEntries({ view: 'all', limit: 20 });
    const expected = dedupeTimelineEntries(entries);
    const groupState = (item) => ({
      id: item.id,
      feedId: item.feedId,
      accountId: item.accountId,
      read: item.read,
      starred: item.starred,
      duplicateIds: item.duplicateIds,
      feedIds: item.feedIds,
      copies: item.copies
    });
    assert.deepEqual(result.items.map(groupState), expected.map(groupState));
    assert.equal(result.total, 2);
    assert.deepEqual(result.items[0].duplicateIds, ['local', 'remote']);
    assert.deepEqual(result.items[0].feedIds, ['feed-local', 'feed-remote']);
    assert.equal(result.items[0].read, false);
    assert.equal(result.items[0].starred, true);
  });
});

test('returns a bounded list payload without article detail fields', async () => {
  const huge = 'detail payload '.repeat(600);
  const entries = Array.from({ length: 200 }, (_, index) => entry(
    `compact-${String(index).padStart(3, '0')}`,
    new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString(),
    {
      sourceTitle: 'Compact Feed',
      summary: `Summary ${index}`,
      text: huge,
      contentHtml: `<article>${huge}</article>`,
      body: [{ t: 'p', zh: huge }],
      attachments: { comments: [{ body: huge }] },
      translations: { English: { title: huge, paragraphs: [huge] } },
      aiSummary: huge
    }
  ));
  await withWorker(entries, async (worker) => {
    const result = await worker.queryEntries({
      view: 'all',
      limit: 200,
      includeDiagnostics: true,
      includePayloadDiagnostics: true
    });

    assert.equal(result.items.length, 200);
    assert.equal(result.diagnostics.serializedItemsBytes, Buffer.byteLength(JSON.stringify(result.items)));
    assert.ok(result.diagnostics.sourcePayloadBytes > 8 * 1024 * 1024);
    assert.ok(result.diagnostics.serializedItemsBytes < 256 * 1024);
    assert.ok(result.diagnostics.serializedItemsBytes * 20 < result.diagnostics.sourcePayloadBytes);
    for (const item of result.items) {
      for (const field of ['summary', 'text', 'contentHtml', 'body', 'attachments', 'translations', 'aiSummary']) {
        assert.equal(Object.hasOwn(item, field), false, `${field} crossed the Worker list boundary`);
      }
      assert.equal(item.bodyExpected, true);
      assert.equal(item.listHasSubstantialContent, true);
    }
  });
});

test('bounds payload scans to the requested canonical page instead of the library size', async () => {
  const entries = Array.from({ length: 2000 }, (_, index) => entry(
    `bounded-${String(index).padStart(4, '0')}`,
    new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString()
  ));
  await withWorker(entries, async (worker) => {
    const result = await worker.queryEntries({ view: 'all', limit: 5, includeDiagnostics: true });

    assert.equal(result.total, entries.length);
    assert.equal(result.items.length, 5);
    assert.deepEqual(result.diagnostics, {
      candidateRows: 6,
      scannedRows: 5,
      parsedRows: 5,
      parseFailures: 0,
      countedRows: entries.length
    });
  });
});

test('expands every scoped copy of a selected canonical group without parsing unrelated groups', async () => {
  const shared = [
    entry('local-copy', '2026-08-24T10:10:00.000Z', {
      feedId: 'feed-local',
      title: 'Shared story',
      sourceTitle: 'News',
      link: 'https://example.com/shared?utm_source=rss',
      text: 'short'
    }),
    entry('same-richness-older-copy', '2026-08-24T10:08:00.000Z', {
      feedId: 'feed-second-remote',
      accountId: 'account-b',
      title: 'Shared story',
      link: 'https://example.com/shared',
      text: 'the richer remote copy'
    }),
    entry('remote-copy', '2026-08-24T10:09:00.000Z', {
      feedId: 'feed-remote',
      accountId: 'account-a',
      title: 'Shared story - News',
      sourceTitle: 'News',
      link: 'https://example.com/shared',
      text: 'the richer remote copy',
      starred: true
    })
  ];
  const unrelated = Array.from({ length: 500 }, (_, index) => entry(
    `unrelated-${String(index).padStart(3, '0')}`,
    new Date(Date.UTC(2026, 7, 24, 9) - index * 1000).toISOString()
  ));
  await withWorker([...shared, ...unrelated], async (worker) => {
    const all = await worker.queryEntries({ view: 'all', limit: 1, includeDiagnostics: true });
    assert.equal(all.items[0].id, 'same-richness-older-copy');
    assert.deepEqual(all.items[0].duplicateIds, ['local-copy', 'same-richness-older-copy', 'remote-copy']);
    assert.deepEqual(all.items[0].copies, [
      { id: 'local-copy', feedId: 'feed-local', accountId: '' },
      { id: 'same-richness-older-copy', feedId: 'feed-second-remote', accountId: 'account-b' },
      { id: 'remote-copy', feedId: 'feed-remote', accountId: 'account-a' }
    ]);
    assert.equal(all.diagnostics.scannedRows, 3);
    assert.equal(all.diagnostics.parsedRows, 1);

    const remote = await worker.queryEntries({
      view: 'all', accountId: 'account-a', limit: 1, includeDiagnostics: true
    });
    assert.deepEqual(remote.items.map((item) => item.id), ['remote-copy']);
    assert.deepEqual(remote.items[0].duplicateIds, ['remote-copy']);
    assert.equal(remote.diagnostics.scannedRows, 1);
  });
});

test('bounds a 2000-copy canonical group while preserving aggregate state and representative ownership', async () => {
  const shared = Array.from({ length: 2000 }, (_, index) => entry(
    `copy-${String(index).padStart(4, '0')}`,
    new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString(),
    {
      feedId: `feed-${index}`,
      accountId: index === 0 ? 'account-representative' : `account-${index}`,
      title: 'One canonical story',
      link: 'https://example.com/one-canonical-story',
      text: index === 0 ? 'rich representative body' : '',
      read: index !== 1999,
      starred: index === 1999
    }
  ));
  await withWorker(shared, async (worker) => {
    const result = await worker.queryEntries({
      view: 'all', limit: 1, includeDiagnostics: true, includePayloadDiagnostics: true
    });
    const item = result.items[0];

    assert.equal(result.total, 1);
    assert.equal(item.id, shared[0].id);
    assert.equal(item.copies[0].id, shared[0].id);
    assert.equal(item.copies.length, 64);
    assert.equal(item.duplicateIds.length, 64);
    assert.equal(item.feedIds.length, 64);
    assert.equal(item.totalCopyCount, 2000);
    assert.equal(item.hasMoreCopies, true);
    assert.equal(item.read, false);
    assert.equal(item.starred, true);
    assert.equal(result.diagnostics.scannedRows, 64);
    assert.ok(result.diagnostics.serializedItemsBytes < 32 * 1024);
  });
});

test('counts the full scope without parsing payloads outside the selected page', async () => {
  const entries = Array.from({ length: 200 }, (_, index) => entry(
    `count-${String(index).padStart(3, '0')}`,
    new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString()
  ));
  await withWorker(entries, async (worker, dir) => {
    const writer = new EntryStateDb(dir);
    writer.db.prepare('UPDATE entries SET payload = ? WHERE id = ?').run('{bad-json', entries.at(-1).id);
    writer.db.close();

    const result = await worker.queryEntries({ view: 'all', limit: 1, includeDiagnostics: true });
    assert.equal(result.total, entries.length);
    assert.deepEqual(result.diagnostics, {
      candidateRows: 2,
      scannedRows: 1,
      parsedRows: 1,
      parseFailures: 0,
      countedRows: entries.length
    });
  });
});

test('keeps a consistent WAL snapshot across group selection and copy expansion', async () => {
  const original = entry('snapshot-original', '2026-08-24T10:00:00.000Z', {
    title: 'Snapshot story',
    link: 'https://example.com/snapshot',
    text: 'short'
  });
  await withWorker([original], async (worker, dir) => {
    const writer = new EntryStateDb(dir);
    try {
      let markCandidatesSelected;
      let releaseSnapshotQuery;
      const candidatesSelected = new Promise((resolve) => { markCandidatesSelected = resolve; });
      const snapshotQueryReleased = new Promise((resolve) => { releaseSnapshotQuery = resolve; });
      const duringWrite = worker.queryEntries({
        view: 'all',
        limit: 1,
        testCandidateBarrier: {
          reached: markCandidatesSelected,
          release: snapshotQueryReleased
        }
      });
      await candidatesSelected;
      writer.upsertEntries([entry('snapshot-richer', '2026-08-24T09:00:00.000Z', {
        title: original.title,
        link: original.link,
        text: 'a much richer copy committed during the read transaction'
      })]);
      releaseSnapshotQuery();

      const snapshot = await duringWrite;
      assert.equal(snapshot.items[0].id, 'snapshot-original');
      assert.deepEqual(snapshot.items[0].duplicateIds, ['snapshot-original']);

      const refreshed = await worker.queryEntries({ view: 'all', limit: 1 });
      assert.equal(refreshed.items[0].id, 'snapshot-richer');
      assert.deepEqual(refreshed.items[0].duplicateIds, ['snapshot-original', 'snapshot-richer']);
    } finally {
      writer.db.close();
    }
  });
});

test('supersedes only queued queries without cancelling the active query', async () => {
  await withWorker([entry('one', '2026-08-24T10:00:00.000Z')], async (worker) => {
    const completionOrder = [];
    const active = worker.queryEntries({ view: 'all', limit: 1, testDelayMs: 100 })
      .then((result) => { completionOrder.push('active'); return result; });
    const stale = worker.queryEntries({ view: 'all', limit: 1 });
    const staleRejected = assert.rejects(stale, (error) => error?.code === 'ENTRY_QUERY_SUPERSEDED');
    const latest = worker.queryEntries({ view: 'all', limit: 1 })
      .then((result) => { completionOrder.push('latest'); return result; });

    await Promise.all([active, latest]);
    assert.deepEqual(completionOrder, ['active', 'latest']);
    await staleRejected;
  });
});

test('keeps queued queries from different consumers responsive during queued writes', async () => {
  await withWorker([], async (worker) => {
    const firstWrite = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('first', '2026-08-24T10:00:00.000Z')]]
    }], { testDelayMs: 75 });
    const secondWrite = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('second', '2026-08-24T10:01:00.000Z')]]
    }]);
    const articles = worker.queryEntries({ view: 'all', limit: 10, consumerId: 'articles' });
    const media = worker.queryEntries({ view: 'all', limit: 10, consumerId: 'media' });

    await firstWrite;
    const [articleResult, mediaResult] = await Promise.all([articles, media]);
    assert.deepEqual(articleResult.items.map((item) => item.id), []);
    assert.deepEqual(mediaResult.items.map((item) => item.id), []);
    await secondWrite;
    assert.deepEqual((await worker.queryEntries({ view: 'all', limit: 10 })).items.map((item) => item.id), ['second', 'first']);
  });
});

test('lets a foreground query run during the active write and before queued background writes', async () => {
  await withWorker([], async (worker) => {
    const firstWrite = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('background-a', '2026-08-24T10:00:00.000Z')]]
    }], { testDelayMs: 75 });
    const secondWrite = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('background-b', '2026-08-24T10:01:00.000Z')]]
    }]);
    const query = worker.queryEntries({ view: 'all', limit: 10 });

    const result = await query;
    await Promise.all([firstWrite, secondWrite]);
    assert.deepEqual(result.items.map((item) => item.id), []);
    await secondWrite;
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', limit: 10 })).items.map((item) => item.id),
      ['background-b', 'background-a']
    );
  });
});

test('serves a committed WAL snapshot while a large write transaction is paused', async () => {
  const before = entry('before-large-write', '2026-08-24T09:00:00.000Z');
  await withWorker([before], async (worker) => {
    let reached;
    let release;
    const paused = new Promise((resolve) => { reached = resolve; });
    const resume = new Promise((resolve) => { release = resolve; });
    const large = Array.from({ length: 400 }, (_, index) => entry(
      `large-write-${index}`,
      new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString(),
      { text: 'x'.repeat(200_000) }
    ));
    const write = worker.applyEntryCommands(
      [{ method: 'upsertEntries', args: [large] }],
      { testWriteBarrier: { reached, release: resume } }
    );
    await paused;

    try {
      const startedAt = performance.now();
      const snapshot = await worker.queryEntries({ view: 'all', limit: 10 });
      const queryMs = performance.now() - startedAt;
      assert.equal(snapshot.total, 1);
      assert.deepEqual(snapshot.items.map((item) => item.id), [before.id]);
      assert.ok(queryMs < 100, `query took ${queryMs.toFixed(1)}ms during an active write`);
    } finally {
      // Never mask the original query failure with a close timeout on the
      // deliberately paused writer.
      release();
      await write;
    }
    assert.equal((await worker.queryEntries({ view: 'all', limit: 1 })).total, large.length + 1);
  });
});

test('keeps a foreground query behind an earlier flush barrier', async () => {
  await withWorker([], async (worker) => {
    const backgroundWrite = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('background-before-flush', '2026-08-24T10:00:00.000Z')]]
    }], { testDelayMs: 75 });
    const userWrite = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('user-before-flush', '2026-08-24T10:01:00.000Z')]]
    }]);
    const flush = worker.flush();
    const result = await worker.queryEntries({ view: 'all', limit: 10 });

    await Promise.all([backgroundWrite, userWrite, flush]);
    assert.deepEqual(
      result.items.map((item) => item.id),
      ['user-before-flush', 'background-before-flush']
    );
  });
});

test('keeps writes independent when concurrent query consumers read the committed snapshot', async () => {
  await withWorker([], async (worker) => {
    const completionOrder = [];
    let releaseQueuedWrite;
    let markQueuedWriteStarted;
    const queuedWriteReached = new Promise((resolve) => { markQueuedWriteStarted = resolve; });
    const queuedWriteRelease = new Promise((resolve) => { releaseQueuedWrite = resolve; });
    const activeWrite = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('fairness-first', '2026-08-24T10:00:00.000Z')]]
    }], { testDelayMs: 75 });
    const queuedWrite = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('fairness-second', '2026-08-24T10:01:00.000Z')]]
    }], {
      testWriteBarrier: { reached: markQueuedWriteStarted, release: queuedWriteRelease }
    }).then(() => completionOrder.push('write'));
    const firstArticles = worker.queryEntries({
      view: 'all', limit: 10, consumerId: 'articles', testDelayMs: 30
    });
    const media = worker.queryEntries({
      view: 'all', limit: 10, consumerId: 'media', testDelayMs: 30
    });

    await activeWrite;
    await queuedWriteReached;
    const latestArticles = worker.queryEntries({
      view: 'all', limit: 10, consumerId: 'articles'
    }).then((result) => { completionOrder.push('latest-query'); return result; });

    await Promise.all([firstArticles, media, latestArticles]);
    assert.deepEqual(completionOrder, ['latest-query']);
    assert.deepEqual((await latestArticles).items.map((item) => item.id), ['fairness-first']);
    releaseQueuedWrite();
    await queuedWrite;
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', limit: 10 })).items.map((item) => item.id),
      ['fairness-second', 'fairness-first']
    );
  });
});

test('applies a write batch atomically before exposing it to queries', async () => {
  await withWorker([], async (worker) => {
    await worker.resetDiagnostics();
    await assert.rejects(worker.applyEntryCommands([
      { method: 'upsertEntries', args: [[entry('rolled-back', '2026-08-24T10:00:00.000Z')]] },
      { method: 'unsupported', args: [] }
    ]), (error) => error?.code === 'ENTRY_STORAGE_COMMAND_UNSUPPORTED');
    const diagnostics = worker.readDiagnostics();
    assert.equal(diagnostics.callCount, 1);
    assert.equal(diagnostics.completedCallCount, 1);
    assert.equal(diagnostics.successfulCallCount, 0);
    assert.equal(diagnostics.failedCallCount, 1);
    assert.equal(diagnostics.attemptCount, 1);
    assert.equal(diagnostics.upsertCallCount, 0);
    assert.equal(diagnostics.upsertEntryCount, 0);

    const result = await worker.queryEntries({ view: 'all', limit: 10 });
    assert.deepEqual(result.items, []);
  });
});

test('streams oversized Unicode fields without losing surrogate pairs or partially committing a failed write', async () => {
  await withWorker([], async (worker) => {
    const source = entry('text-frames', '2026-08-24T11:00:00Z', {
      text: '文'.repeat(256 * 1024 - 1) + '🪁文章结尾',
      contentHtml: '<article>' + 'a'.repeat(600 * 1024) + '</article>',
      body: [{ t: 'p', zh: '读'.repeat(280 * 1024), en: 'line\n'.repeat(60000) }],
      extra: { textPart: 'more', nested: [null, '字段'.repeat(132 * 1024)] }
    });
    const commands = [{ method: 'upsertEntries', args: [[source]] }];
    await assert.rejects(worker.applyEntryCommands(commands, { testFailAfterChunks: 2 }),
      (error) => error.code === 'ENTRY_STORAGE_CHUNK_TEST_FAILURE');
    assert.equal(await worker.queryEntryPayload(source.id), null);
    const frames = [];
    await worker.applyEntryCommands(commands, {
      testCrashAfterChunks: 2,
      testChunkObserver: (frame) => frames.push(frame)
    });
    assert.ok(frames.length > 8);
    assert.ok(frames.every((frame) => frame.byteLength <= 512 * 1024));
    assert.equal(worker.readDiagnostics().attempts.applyEntryCommands, 3);
    assert.deepEqual(await worker.queryEntryPayload(source.id), source);
  });
});

test('rolls back every transmitted chunk when a later chunk fails', async () => {
  await withWorker([], async (worker) => {
    const entries = Array.from({ length: 130 }, (_, index) => entry(
      `chunk-failure-${index}`,
      new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString()
    ));
    await assert.rejects(
      worker.applyEntryCommands([{ method: 'upsertEntries', args: [entries] }], { testFailAfterChunks: 2 }),
      (error) => error?.code === 'ENTRY_STORAGE_CHUNK_TEST_FAILURE'
    );
    assert.equal((await worker.queryEntries({ view: 'all', limit: 1 })).total, 0);
  });
});

test('restarts a crashed chunk transfer from the beginning without exposing a partial commit', async () => {
  await withWorker([], async (worker) => {
    const entries = Array.from({ length: 130 }, (_, index) => entry(
      `chunk-retry-${index}`,
      new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString()
    ));
    await worker.applyEntryCommands(
      [{ method: 'upsertEntries', args: [entries] }],
      { testCrashAfterChunks: 2 }
    );
    const result = await worker.queryEntries({ view: 'all', limit: 1 });
    assert.equal(result.total, entries.length);
    assert.equal(worker.readDiagnostics().attempts.applyEntryCommands, 2);
  });
});

test('chunks replaceEntries inside one transaction while clearing the table only once', async () => {
  await withWorker([entry('obsolete', '2026-08-24T08:00:00.000Z')], async (worker) => {
    const entries = Array.from({ length: 130 }, (_, index) => entry(
      `replacement-${index}`,
      new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString()
    ));
    await worker.applyEntryCommands([{ method: 'replaceEntries', args: [entries] }]);
    const result = await worker.queryEntries({ view: 'all', limit: 1 });
    assert.equal(result.total, entries.length);
    assert.equal(result.items.some((item) => item.id === 'obsolete'), false);
  });
});

class FailingWorker extends EventEmitter {
  constructor(mode) {
    super();
    this.mode = mode;
  }

  postMessage() {
    if (this.mode === 'throw') throw new Error('postMessage failed');
    queueMicrotask(() => {
      if (this.mode === 'error') this.emit('error', new Error('worker failed'));
      else this.emit('exit', 0);
    });
  }

  terminate() {
    return Promise.resolve(0);
  }
}

class CommitThenExitWorker extends EventEmitter {
  constructor(dir) {
    super();
    this.dir = dir;
    this.db = null;
  }

  postMessage(message) {
    if (message.type === 'applyEntryCommandsBegin') {
      this.db = new EntryStateDb(this.dir);
      this.db.beginBatch();
      queueMicrotask(() => this.emit('message', { id: message.id, checkpoint: 'entry-command-begin' }));
      return;
    }
    if (message.type === 'applyEntryCommandsChunk') {
      this.frames ||= [];
      this.frames.push(Buffer.from(message.payload.frame));
      if (message.payload.commandComplete) {
        const { command } = deserialize(Buffer.concat(this.frames));
        this.frames = [];
        this.db[command.method](...command.args);
      }
      queueMicrotask(() => this.emit('message', { id: message.id, checkpoint: 'entry-command-chunk' }));
      return;
    }
    if (message.type === 'applyEntryCommandsCommit') {
      this.db.commitBatch();
      this.db.close();
      this.db = null;
      queueMicrotask(() => this.emit('exit', 1));
    }
  }

  terminate() {
    if (this.db) {
      try { this.db.rollbackBatch(); } catch {}
      this.db.close();
      this.db = null;
    }
    return Promise.resolve(0);
  }
}

class SilentWorker extends EventEmitter {
  constructor(options = {}) {
    super();
    this.hangTerminate = options.hangTerminate === true;
    this.terminateCalls = 0;
  }

  postMessage() {}

  terminate() {
    this.terminateCalls += 1;
    if (this.hangTerminate) return new Promise(() => {});
    return Promise.resolve(0);
  }
}

test('retries an idempotent write once after a worker crash without losing or duplicating it', async () => {
  const dir = seed([]);
  let creations = 0;
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir, {
    workerFactory(filename, options) {
      creations += 1;
      return creations === 1 ? new CommitThenExitWorker(dir) : new Worker(filename, options);
    }
  });
  try {
    await worker.resetDiagnostics();
    await worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('retry-write', '2026-08-24T10:00:00.000Z')]]
    }]);
    const diagnostics = worker.readDiagnostics();
    assert.equal(diagnostics.workerStartCount, 2);
    assert.equal(diagnostics.callCount, 1);
    assert.equal(diagnostics.completedCallCount, 1);
    assert.equal(diagnostics.successfulCallCount, 1);
    assert.equal(diagnostics.failedCallCount, 0);
    assert.equal(diagnostics.attemptCount, 2);
    assert.equal(diagnostics.calls.applyEntryCommands, 1);
    assert.equal(diagnostics.completedCalls.applyEntryCommands, 1);
    assert.equal(diagnostics.successfulCalls.applyEntryCommands, 1);
    assert.equal(diagnostics.attempts.applyEntryCommands, 2);
    assert.equal(diagnostics.upsertCallCount, 1);
    assert.equal(diagnostics.upsertEntryCount, 1);
    const result = await worker.queryEntries({ view: 'all', limit: 10 });
    assert.deepEqual(result.items.map((item) => item.id), ['retry-write']);
    assert.equal(result.total, 1);
    assert.equal(creations, 3);
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps queries responsive on the committed snapshot during an in-flight write retry', async () => {
  const dir = seed([]);
  let creations = 0;
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir, {
    workerFactory(filename, options) {
      creations += 1;
      return creations === 1 ? new FailingWorker('error') : new Worker(filename, options);
    }
  });
  try {
    const write = worker.applyEntryCommands([{
      method: 'upsertEntries',
      args: [[entry('retry-before-query', '2026-08-24T10:00:00.000Z')]]
    }]);
    const result = await worker.queryEntries({ view: 'all', limit: 10 });
    await write;
    assert.deepEqual(result.items.map((item) => item.id), []);
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', limit: 10 })).items.map((item) => item.id),
      ['retry-before-query']
    );
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps an in-flight query cursor valid when the write worker restarts without committing', async () => {
  const dir = seed([
    entry('cursor-a', '2026-08-24T10:02:00.000Z'),
    entry('cursor-b', '2026-08-24T10:01:00.000Z'),
    entry('cursor-c', '2026-08-24T10:00:00.000Z')
  ]);
  let writeCreations = 0;
  let releaseQuery = () => {};
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir, {
    workerFactory(filename, options) {
      if (options.workerData.readOnly) return new Worker(filename, options);
      writeCreations += 1;
      return writeCreations === 1 ? new FailingWorker('error') : new Worker(filename, options);
    }
  });
  try {
    let markCandidatesSelected;
    const candidatesSelected = new Promise((resolve) => { markCandidatesSelected = resolve; });
    const queryRelease = new Promise((resolve) => { releaseQuery = resolve; });
    const firstPage = worker.queryEntries({
      view: 'all',
      limit: 1,
      testCandidateBarrier: { reached: markCandidatesSelected, release: queryRelease }
    });
    await candidatesSelected;

    await assert.rejects(worker.applyEntryCommands([
      { method: 'upsertEntries', args: [[entry('rolled-back-write', '2026-08-24T11:00:00.000Z')]] },
      { method: 'unsupported', args: [] }
    ]), (error) => error?.code === 'ENTRY_STORAGE_COMMAND_UNSUPPORTED');
    assert.equal(writeCreations, 2);

    releaseQuery();
    const first = await firstPage;
    assert.deepEqual(first.items.map((item) => item.id), ['cursor-a']);
    assert.deepEqual(
      (await worker.queryEntries({ view: 'all', limit: 1, cursor: first.nextCursor })).items.map((item) => item.id),
      ['cursor-b']
    );
  } finally {
    releaseQuery();
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of ['exit', 'error', 'throw']) {
  test(`restarts after worker ${mode} failure and serves the next query`, async () => {
    const dir = seed([entry('recovered', '2026-08-24T10:00:00.000Z')]);
    let creations = 0;
    const EntryQueryWorker = queryWorker();
    const worker = new EntryQueryWorker(dir, {
      workerFactory(filename, options) {
        creations += 1;
        return creations === 1 ? new FailingWorker(mode) : new Worker(filename, options);
      }
    });
    try {
      const recovered = await worker.queryEntries({ view: 'all', limit: 1 });
      assert.deepEqual(recovered.items.map((item) => item.id), ['recovered']);
      assert.equal(creations, 2);
    } finally {
      await worker.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('migrates legacy rows into materialized canonical query columns exactly once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-entry-query-migration-'));
  const file = path.join(dir, 'tidings-entries.sqlite3');
  const legacy = entry('legacy', '2026-08-24T10:00:00.000Z', {
    title: 'Legacy story - News',
    sourceTitle: 'News',
    link: 'https://example.com/legacy?utm_source=rss',
    starred: true,
    text: 'legacy body'
  });
  const seedDb = new DatabaseSync(file);
  seedDb.exec(`
    CREATE TABLE entries (
      id TEXT PRIMARY KEY,
      feed_id TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'articles',
      published_at TEXT NOT NULL DEFAULT '',
      is_read INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL
    )
  `);
  seedDb.prepare(`
    INSERT INTO entries(id, feed_id, type, published_at, is_read, payload)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(legacy.id, legacy.feedId, legacy.type, legacy.publishedAt, 0, JSON.stringify(legacy));
  seedDb.close();

  try {
    const migrated = new EntryStateDb(dir);
    const columns = migrated.db.prepare('PRAGMA table_info(entries)').all().map((row) => row.name);
    for (const name of ['account_id', 'timeline_at', 'timeline_ms', 'canonical_key', 'richness', 'is_starred', 'cache_bytes']) {
      assert.equal(columns.includes(name), true, `missing ${name}`);
    }
    const row = migrated.db.prepare(`
      SELECT timeline_at, timeline_ms, canonical_key, richness, is_starred, cache_bytes
      FROM entries WHERE id = ?
    `).get(legacy.id);
    assert.deepEqual({ ...row }, {
      timeline_at: legacy.updatedAt,
      timeline_ms: Date.parse(legacy.updatedAt),
      canonical_key: canonicalEntryKey(legacy),
      richness: entryRichnessScore(legacy),
      is_starred: 1,
      cache_bytes: entryCacheBytes(legacy)
    });
    migrated.db.close();

    const reopened = new EntryStateDb(dir);
    assert.deepEqual({ ...reopened.db.prepare(`
      SELECT timeline_at, timeline_ms, canonical_key, richness, is_starred, cache_bytes
      FROM entries WHERE id = ?
    `).get(legacy.id) }, { ...row });
    reopened.db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('streams legacy load input and output through bounded frames and preserves enqueue-time data', { timeout: 60_000 }, async () => {
  const dir = seed([]);
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir);
  const legacyEntries = Array.from({ length: 130 }, (_, index) => entry(
    `legacy-stream-${index}`,
    new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString(),
    { text: `${index}:${'x'.repeat(700_000)}` }
  ));
  const inputFrames = [];
  const outputFrames = [];
  try {
    const loadedPromise = worker.loadEntries(legacyEntries, {
      testChunkObserver: (chunk) => inputFrames.push(chunk),
      testLoadResultObserver: (chunk) => outputFrames.push(chunk)
    });
    legacyEntries[0].title = 'Mutated after load enqueue';
    const loaded = await loadedPromise;

    assert.equal(loaded.entries.length, legacyEntries.length);
    assert.equal(loaded.entries.find((item) => item.id === 'legacy-stream-0').title, 'legacy-stream-0');
    assert.equal(loaded.migratedLegacyEntries, true);
    assert.ok(inputFrames.length > legacyEntries.length);
    assert.ok(outputFrames.length > legacyEntries.length);
    assert.equal(inputFrames.every((frame) => frame.byteLength <= 512 * 1024), true);
    assert.equal(outputFrames.every((frame) => frame.byteLength <= 512 * 1024), true);
    assert.ok(Math.max(...inputFrames.map((frame) => frame.serializeMs)) < 50);
    assert.ok(Math.max(...inputFrames.map((frame) => frame.postMessageMs)) < 50);
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rolls back every legacy load chunk when migration fails', async () => {
  const dir = seed([]);
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir);
  const legacyEntries = Array.from({ length: 130 }, (_, index) => entry(
    `legacy-failure-${index}`,
    new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString()
  ));
  try {
    await assert.rejects(
      worker.loadEntries(legacyEntries, { testFailAfterChunks: 2 }),
      (error) => error?.code === 'ENTRY_STORAGE_CHUNK_TEST_FAILURE'
    );
    const db = new EntryStateDb(dir);
    try {
      assert.equal(db.loadEntries().length, 0);
    } finally {
      db.close();
    }
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restarts legacy load after an input crash without leaving a partial migration', async () => {
  const dir = seed([]);
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir);
  const legacyEntries = Array.from({ length: 130 }, (_, index) => entry(
    `legacy-retry-${index}`,
    new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString()
  ));
  try {
    const loaded = await worker.loadEntries(legacyEntries, { testCrashAfterChunks: 2 });
    assert.equal(loaded.entries.length, legacyEntries.length);
    assert.equal(worker.readDiagnostics().attempts.loadEntries, 2);
    assert.equal((await worker.queryEntries({ view: 'all', limit: 1 })).total, legacyEntries.length);
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restarts legacy load result streaming after commit without duplicating entries', async () => {
  const dir = seed([]);
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir);
  const legacyEntries = Array.from({ length: 130 }, (_, index) => entry(
    `legacy-result-retry-${index}`,
    new Date(Date.UTC(2026, 7, 24, 10) - index * 1000).toISOString()
  ));
  try {
    const loaded = await worker.loadEntries(legacyEntries, { testCrashAfterResultFrames: 1 });
    assert.equal(loaded.entries.length, legacyEntries.length);
    assert.equal(new Set(loaded.entries.map((item) => item.id)).size, legacyEntries.length);
    assert.equal(worker.readDiagnostics().attempts.loadEntries, 2);
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('close settles pending requests and rejects new work without leaving the worker alive', async () => {
  const dir = seed([entry('one', '2026-08-24T10:00:00.000Z')]);
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir);
  try {
    const pending = worker.queryEntries({ view: 'all', limit: 1, testDelayMs: 10_000 });
    pending.catch(() => {});
    await worker.close();
    await assert.rejects(pending, (error) => error?.code === 'ENTRY_QUERY_WORKER_CLOSED');
    await assert.rejects(
      worker.queryEntries({ view: 'all', limit: 1 }),
      (error) => error?.code === 'ENTRY_QUERY_WORKER_CLOSED'
    );
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('close drains an active write before closing the database', async () => {
  const dir = seed([]);
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir);
  const pendingWrite = worker.applyEntryCommands([{
    method: 'upsertEntries',
    args: [[entry('close-write', '2026-08-24T10:00:00.000Z')]]
  }], { testDelayMs: 75 });

  await worker.close();
  await pendingWrite;
  const persisted = new EntryStateDb(dir);
  try {
    assert.equal(persisted.loadEntries().some((item) => item.id === 'close-write'), true);
  } finally {
    persisted.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reserves termination time inside the total close budget', () => {
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker('/tmp', { closeTimeoutMs: 5_000 });

  assert.equal(worker.closeTimeoutMs, 5_000);
  assert.equal(worker.closeDrainTimeoutMs, 4_500);
  assert.equal(worker.terminationTimeoutMs, 500);
  worker.closed = true;
});

test('close times out an unresponsive active write and settles every promise', async () => {
  const dir = seed([]);
  const timers = [];
  const workers = [];
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir, {
    closeTimeoutMs: 50,
    workerFactory: () => {
      const instance = new SilentWorker({ hangTerminate: true });
      workers.push(instance);
      return instance;
    },
    setTimer(callback, delay) {
      const timer = {
        delay,
        cleared: false,
        fired: false,
        callback() {
          timer.fired = true;
          callback();
        },
        unref() {}
      };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) timer.cleared = true;
    }
  });
  const write = worker.applyEntryCommands([{
    method: 'upsertEntries',
    args: [[entry('never-acknowledged', '2026-08-24T10:00:00.000Z')]]
  }]);
  write.catch(() => {});
  const queuedWrite = worker.applyEntryCommands([{
    method: 'upsertEntries',
    args: [[entry('never-started', '2026-08-24T10:01:00.000Z')]]
  }]);
  queuedWrite.catch(() => {});
  const close = worker.close();
  close.catch(() => {});

  try {
    await Promise.resolve();
    const closeTimer = timers.find((timer) => timer.delay === 25 && !timer.cleared && !timer.fired);
    assert.ok(closeTimer);
    closeTimer.callback();

    await assert.rejects(write, (error) => error?.code === 'ENTRY_QUERY_WORKER_CLOSE_TIMEOUT');
    await assert.rejects(queuedWrite, (error) => error?.code === 'ENTRY_QUERY_WORKER_CLOSE_TIMEOUT');
    const terminateTimer = timers.find((timer) => timer !== closeTimer && timer.delay === 25
      && !timer.cleared && !timer.fired);
    assert.ok(terminateTimer);
    terminateTimer.callback();
    await assert.rejects(close, (error) => error?.code === 'ENTRY_QUERY_WORKER_CLOSE_TIMEOUT');
    assert.equal(workers.reduce((total, item) => total + item.terminateCalls, 0), 1);
    assert.equal(worker.pending.size, 0);
    await assert.rejects(
      worker.queryEntries({ view: 'all', limit: 1 }),
      (error) => error?.code === 'ENTRY_QUERY_WORKER_CLOSED'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('request timeout terminates and rejects an unresponsive active write after one retry', async () => {
  const dir = seed([]);
  const timers = [];
  const workers = [];
  const EntryQueryWorker = queryWorker();
  const worker = new EntryQueryWorker(dir, {
    requestTimeoutMs: 25,
    closeTimeoutMs: 100,
    workerFactory: () => {
      const instance = new SilentWorker();
      workers.push(instance);
      return instance;
    },
    setTimer(callback, delay) {
      const timer = {
        delay,
        cleared: false,
        fired: false,
        callback() {
          timer.fired = true;
          callback();
        },
        unref() {}
      };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) timer.cleared = true;
    }
  });
  const write = worker.applyEntryCommands([{
    method: 'upsertEntries',
    args: [[entry('request-timeout', '2026-08-24T10:00:00.000Z')]]
  }]);
  write.catch(() => {});

  try {
    const firstTimeout = timers.find((timer) => timer.delay === 25 && !timer.cleared && !timer.fired);
    assert.ok(firstTimeout);
    firstTimeout.callback();
    await new Promise((resolve) => setImmediate(resolve));

    const secondTimeout = timers.find((timer) => timer.delay === 25 && !timer.cleared && !timer.fired);
    assert.ok(secondTimeout);
    assert.notEqual(secondTimeout, firstTimeout);
    secondTimeout.callback();

    await assert.rejects(write, (error) => error?.code === 'ENTRY_QUERY_WORKER_TIMEOUT');
    await worker.close();
    assert.equal(workers.length, 2);
    assert.equal(workers.every((instance) => instance.terminateCalls === 1), true);
    assert.equal(worker.pending.size, 0);
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('direct upserts and replacements keep the submitted nested data until every frame is sent', async () => {
  await withWorker([], async (worker) => {
    for (const method of ['upsertEntries', 'replaceEntries']) {
      const original = entry(method, '2026-08-24T13:00:00.000Z', {
        text: '重复正文'.repeat(100000), body: [{ t: 'p', zh: '原始段落' }],
        attachments: { pages: [{ title: 'original' }] }
      });
      const rows = [original];
      const command = { method, args: [rows] };
      const write = worker.applyEntryCommands([command]);
      original.text = '';
      original.body[0].zh = 'changed';
      original.attachments.pages[0].title = 'changed';
      command.method = 'removeEntries';
      rows.length = 0;
      await write;
      const stored = await worker.queryEntryPayload(method);
      assert.equal(stored.text, '重复正文'.repeat(100000));
      assert.equal(stored.body[0].zh, '原始段落');
      assert.equal(stored.attachments.pages[0].title, 'original');
    }
  });
});

test('a bulk write can create a library when the optional reader cannot start yet', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-new-library-'));
  const EntryQueryWorker = queryWorker();
  let attempts = 0;
  const worker = new EntryQueryWorker(dir, {
    workerFactory(file, options) {
      if (options.workerData.readOnly && ++attempts === 1) throw new Error('reader temporarily unavailable');
      return new Worker(file, options);
    }
  });
  try {
    const rows = Array.from({ length: 150 }, (_, i) => entry('new-' + i, '2026-08-24T13:00:00Z'));
    await worker.applyEntryCommands([{ method: 'upsertEntries', args: [rows] }]);
    assert.equal(attempts, 1);
    assert.equal((await worker.queryEntries({ view: 'all', limit: 10 })).total, rows.length);
    assert.equal(attempts, 2);
    assert.equal(worker.readDiagnostics().attempts.applyEntryCommands, 1);
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
