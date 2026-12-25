const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ArticleExtractorPool } = require('../../src/main/article-extractor-pool');
const { parseArticleExtractorTask } = require('../../src/main/article-extractor-worker');

class FakeWorker extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.messages = [];
  }

  postMessage(message) {
    if (this.options.postError) throw this.options.postError;
    this.messages.push(message);
  }

  terminate() {
    this.terminated = true;
    return Promise.resolve(0);
  }
}

test('starts extractor workers only for active articles', async () => {
  const workers = [];
  const pool = new ArticleExtractorPool({
    size: 3,
    sourceFetcher: async (url) => ({ url, contentType: 'text/html', text: '<article>source</article>' }),
    workerFactory: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }
  });
  assert.equal(workers.length, 0);
  const first = pool.run('https://example.com/first');
  assert.equal(workers.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  workers[0].emit('message', { id: workers[0].messages[0].id, result: { title: 'first' } });
  assert.deepEqual(await first, { title: 'first' });
  assert.equal(workers.length, 1);

  const second = pool.run('https://example.com/second');
  const third = pool.run('https://example.com/third');
  assert.equal(workers.length, 2);
  await new Promise((resolve) => setImmediate(resolve));
  workers[0].emit('message', { id: workers[0].messages[1].id, result: { title: 'second' } });
  workers[1].emit('message', { id: workers[1].messages[0].id, result: { title: 'third' } });
  assert.deepEqual(await Promise.all([second, third]), [{ title: 'second' }, { title: 'third' }]);
  await pool.close();
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[1].terminated, true);
});

test('bounds the heap of a real extractor worker', async () => {
  const pool = new ArticleExtractorPool({ size: 1 });
  assert.equal(pool.workers[0], null);
  try {
    const task = pool.rebuildCachedBlocks({ contentHtml: '<p>cached article</p>' });
    const limits = pool.workers[0].worker.resourceLimits;
    assert.equal(limits.maxYoungGenerationSizeMb, 128);
    assert.equal(limits.maxOldGenerationSizeMb, 512);
    assert.equal(limits.stackSizeMb, 4);
    assert.equal((await task).body.length, 1);
  } finally {
    await pool.close();
  }
});

test('replaces a failed worker, rejects its task and continues queued extraction', async () => {
  const workers = [];
  const pool = new ArticleExtractorPool({
    size: 1,
    sourceFetcher: async (url) => ({ url, contentType: 'text/html', text: '<article>source</article>' }),
    workerFactory: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }
  });
  const firstTask = pool.run('https://example.com/first');
  const secondTask = pool.run('https://example.com/second');
  const workerFailure = new Error('worker crashed');
  workers[0].emit('error', workerFailure);
  await assert.rejects(firstTask, /worker crashed/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(workers.length, 2);
  assert.equal(workers[1].messages[0].url, 'https://example.com/second');
  workers[1].emit('message', { id: workers[1].messages[0].id, result: { title: 'recovered' } });
  assert.deepEqual(await secondTask, { title: 'recovered' });
  await pool.close();
});

test('rejects every queued extraction if a failed worker cannot be restarted', async () => {
  const firstWorker = new FakeWorker();
  let attempts = 0;
  const pool = new ArticleExtractorPool({
    size: 1,
    sourceFetcher: async (url) => ({ url, contentType: 'text/html', text: '<article>source</article>' }),
    workerFactory: () => {
      if (attempts++ === 0) return firstWorker;
      throw new Error('worker unavailable');
    }
  });
  const tasks = [1, 2, 3].map((index) => pool.run(`https://example.com/${index}`));
  const settled = Promise.allSettled(tasks);
  firstWorker.emit('error', new Error('worker crashed'));
  const results = await settled;
  assert.deepEqual(results.map((result) => result.status), ['rejected', 'rejected', 'rejected']);
  assert.match(results[0].reason.message, /worker crashed/);
  assert.match(results[1].reason.message, /worker unavailable/);
  assert.match(results[2].reason.message, /worker unavailable/);
  await pool.close();
});

test('turns postMessage throws and unexpected exits into task failures without uncaught errors', async () => {
  const workers = [];
  let creation = 0;
  const pool = new ArticleExtractorPool({
    size: 1,
    sourceFetcher: async (url) => ({ url, contentType: 'text/html', text: '<article>source</article>' }),
    workerFactory: () => {
      const worker = new FakeWorker(creation++ === 0 ? { postError: Object.assign(new Error('post failed'), { code: 'ERR_WORKER_NOT_RUNNING' }) } : {});
      workers.push(worker);
      return worker;
    }
  });
  await assert.rejects(pool.run('https://example.com/post'), /post failed/);
  const exitTask = pool.run('https://example.com/exit');
  workers.at(-1).emit('exit', 1);
  await assert.rejects(exitTask, /exited with code 1/);
  await pool.close();
});

test('fetches article HTML outside the worker and isolates network failures from the worker lifecycle', async () => {
  const worker = new FakeWorker();
  let calls = 0;
  const pool = new ArticleExtractorPool({
    size: 1,
    workerFactory: () => worker,
    sourceFetcher: async (url) => {
      calls += 1;
      if (url.endsWith('/failed')) throw Object.assign(new Error('proxy unavailable'), { code: 'NETWORK_PROXY_RESOLUTION_FAILED' });
      return { url, contentType: 'text/html', text: '<article>proxied source</article>' };
    }
  });
  await assert.rejects(pool.run('https://example.com/failed'), (error) => error.code === 'NETWORK_PROXY_RESOLUTION_FAILED');
  assert.equal(worker.terminated, undefined);
  const recovered = pool.run('https://example.com/ok');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(worker.messages[0].source.text, '<article>proxied source</article>');
  worker.emit('message', { id: worker.messages[0].id, result: { title: 'parsed in worker' } });
  assert.deepEqual(await recovered, { title: 'parsed in worker' });
  assert.equal(calls, 2);
  await pool.close();
});

test('rebuilds cached article blocks in the worker without fetching the source URL', async () => {
  const worker = new FakeWorker();
  let fetchCalls = 0;
  const pool = new ArticleExtractorPool({
    size: 1,
    workerFactory: () => worker,
    sourceFetcher: async () => {
      fetchCalls += 1;
      throw new Error('cached rebuild must not fetch');
    }
  });
  const task = pool.rebuildCachedBlocks({
    contentHtml: '<p>完整缓存正文</p>',
    text: '完整缓存正文',
    images: [],
    actionLinks: [{ role: 'pdf', url: 'https://example.com/paper.pdf' }]
  }, 10);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetchCalls, 0);
  assert.equal(worker.messages[0].type, 'rebuild-cached-blocks');
  worker.emit('message', {
    id: worker.messages[0].id,
    result: { body: [{ t: 'p', zh: '完整缓存正文' }] }
  });
  assert.deepEqual(await task, { body: [{ t: 'p', zh: '完整缓存正文' }] });
  await pool.close();
});

test('worker cached rebuild preserves all blocks and trailing actions', () => {
  const contentHtml = Array.from({ length: 130 }, (_, index) => `<p>缓存段落 ${index + 1}</p>`).join('');
  const result = parseArticleExtractorTask({
    type: 'rebuild-cached-blocks',
    source: {
      contentHtml,
      text: '',
      images: [],
      actionLinks: [{ role: 'source', url: 'https://example.com/original' }]
    }
  });
  assert.equal(result.body.length, 131);
  assert.match(result.body[129].zh, /缓存段落 130/);
  assert.deepEqual(result.body.at(-1), {
    t: 'actions',
    items: [{ role: 'source', url: 'https://example.com/original' }]
  });
});

test('ignores stale or duplicate worker responses instead of resolving the wrong task', async () => {
  const worker = new FakeWorker();
  const pool = new ArticleExtractorPool({
    size: 1,
    workerFactory: () => worker,
    sourceFetcher: async (url) => ({ url, contentType: 'text/html', text: '<article>source</article>' })
  });
  const first = pool.run('https://example.com/first');
  const second = pool.run('https://example.com/second');
  await new Promise((resolve) => setImmediate(resolve));
  const firstId = worker.messages[0].id;
  worker.emit('message', { id: firstId + 999, result: { title: 'stale' } });
  assert.equal(worker.messages.length, 1);
  worker.emit('message', { id: firstId, result: { title: 'first' } });
  assert.deepEqual(await first, { title: 'first' });
  await new Promise((resolve) => setImmediate(resolve));
  const secondId = worker.messages[1].id;
  worker.emit('message', { id: firstId, result: { title: 'late duplicate' } });
  worker.emit('message', { id: secondId, result: { title: 'second' } });
  assert.deepEqual(await second, { title: 'second' });
  await pool.close();
});
