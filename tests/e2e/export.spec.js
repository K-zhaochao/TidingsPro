const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');
const { ARTICLE_EXTRACT_VERSION } = require('../../src/main/app-service');

test('PDF exports a real article with a protected image and a clickable link into a Unicode path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-pdf-'));
  const pdfPath = path.join(dir, '阅读 测试.pdf');
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAKAQMAAACHcEzfAAAAA1BMVEX/XAAP7BtvAAAAC0lEQVQI12NgwAcAAB4AAW6FRzIAAAAASUVORK5CYII=', 'base64');
  const server = http.createServer((req, res) => {
    if (req.url === '/image.png') res.writeHead(200, { 'Content-type': 'image/png' }).end(image);
    else res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const store = new JsonStore(dir);
  store.load();
  const feed = store.upsertFeed({ title: 'Journal', xmlUrl: origin + '/feed', type: 'articles' });
  store.upsertEntries(feed.id, [{
    id: 'pdf-article', title: '导出测试 Export', link: origin + '/article', type: 'articles',
    body: [{ t: 'h2', zh: 'Headline' }, { t: 'p', zh: 'A bold statement', html: '<p>A <b>bold</b> statement</p>' },
      { t: 'img', src: origin + '/image.png' }, { t: 'quote', zh: 'An observation' },
      { t: 'pre', zh: '<b>text</b> remains code.' }],
    fullTextStatus: 'full', fullTextVersion: ARTICLE_EXTRACT_VERSION
  }]);
  store.entryStateDb.close();
  const app = await electron.launch({ args: ['.'], env: {
    ...process.env, TIDINGS_DATA_DIR: dir, TIDINGS_ENABLE_TEST_API: '1', TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_TEST_PDF_EXPORT_PATH: pdfPath
  } });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#contentTitle')).toContainText('导出测试');
    const result = await page.evaluate(() => window.tidings.exportEntryToPdf('pdf-article'));
    expect(result.filePath).toBe(pdfPath);
    const pdf = fs.readFileSync(pdfPath);
    if (process.env.TIDINGS_PDF_REPORT_DIR) fs.copyFileSync(pdfPath, path.join(process.env.TIDINGS_PDF_REPORT_DIR, 'article.pdf'));
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.includes(Buffer.from('/Subtype /Image'))).toBe(true);
    expect(pdf.includes(Buffer.from(origin + '/article'))).toBe(true);
    expect(pdf.includes(Buffer.from('%%EOF'))).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(pdfPath).mode & 0o777).toBe(0o600);
  } finally {
    await app.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
