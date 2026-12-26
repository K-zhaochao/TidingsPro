const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { TidingsService } = require('../../src/main/app-service');
const ai = require('../../src/main/ai-service');

test('shutdown drains an unfinished article download without replacing existing content', { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-drain-'));
  const started = Promise.withResolvers();
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.write('<article>Not finished');
    started.resolve();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const service = new TidingsService(dir);
  t.after(async () => {
    service.beginShutdown();
    server.closeAllConnections();
    server.close();
    await service.waitForStorageProducers();
    service.store.entryStateDb?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await service.init();
  const base = 'http://127.0.0.1:' + server.address().port;
  const feed = service.store.upsertFeed({ title: 'Local', xmlUrl: base + '/rss' });
  service.store.upsertEntries(feed.id, [{
    id: 'pending', link: base + '/page', title: 'Article', text: 'Cached', fullTextStatus: 'feed'
  }]);
  const task = service.enrichEntry('pending', { attachments: false });
  await started.promise;
  service.beginShutdown();
  await service.waitForStorageProducers();
  assert.equal((await task).text, 'Cached');
  assert.equal(service.data.entries[0].fullTextStatus, 'feed');
  assert.equal(service.entryFullTextTasks.size, 0);
});

test('cancelled AI tasks never start provider requests, including Radar retries', async () => {
  const signal = AbortSignal.abort();
  const entry = { title: 'Article', body: [{ t: 'p', zh: 'One' }] };
  for (const call of [
    () => ai.testConnection({}, { signal }),
    () => ai.summarize({}, entry, { signal }),
    () => ai.chat({}, entry, 'Question', { signal }),
    () => ai.translateParagraphs({}, entry, 'English', { signal }),
    () => ai.briefUnread({}, { references: [] }, { signal }),
    () => ai.verifyRadarClaims({}, {}, { signal }),
    () => ai.repairRadarLines({}, {}, { signal })
  ]) await assert.rejects(call, { name: 'AbortError' });
});
