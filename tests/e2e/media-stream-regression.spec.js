const { test, expect, _electron: electron } = require('@playwright/test');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { JsonStore } = require('../../src/main/store');
const { ARTICLE_EXTRACT_VERSION } = require('../../src/main/app-service');

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function makeValidPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowBytes = width * 3 + 1;
  const raw = Buffer.alloc(rowBytes * height, 0x50);
  for (let y = 0; y < height; y += 1) raw[y * rowBytes] = 0;
  const compressed = zlib.deflateSync(raw, { level: 0 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

test('real Electron session.fetch media, image, and feed proxy cancellation causes zero uncaught errors', async () => {
  const electronBinary = require('electron');
  const driverPath = path.resolve(__dirname, 'media-stream-regression-driver.js');
  const { stdout, stderr } = await new Promise((resolve, reject) => {
    execFile(electronBinary, [driverPath], {
      cwd: path.resolve(__dirname, '../..'),
      timeout: 60_000,
      maxBuffer: 1024 * 1024
    }, (error, out, err) => {
      if (error) {
        error.message = `${error.message}\nSTDOUT:\n${out}\nSTDERR:\n${err}`;
        reject(error);
        return;
      }
      resolve({ stdout: out, stderr: err });
    });
  });
  expect(stdout).toContain('ELECTRON_MEDIA_STREAM_REGRESSION_OK');
  expect(stderr).not.toContain('ERR_INVALID_STATE');
});

test('desktop reader loads >256 KiB single-chunk PNGs and survives >8 MiB images and rapid switching without fatal dialogs', async () => {
  const mediumPng = makeValidPng(512, 512);
  const hugePng = makeValidPng(2048, 2048);
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/medium-')) {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(mediumPng);
      return;
    }
    if (req.url === '/huge.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      let offset = 0;
      const chunkSize = 512 * 1024;
      const push = () => {
        if (res.destroyed) return;
        if (offset >= hugePng.length) { res.end(); return; }
        res.write(hugePng.subarray(offset, Math.min(hugePng.length, offset + chunkSize)));
        offset += chunkSize;
        setTimeout(push, 2);
      };
      push();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-media-regression-'));

  let app = null;
  try {
    const store = new JsonStore(dataDir);
    store.load();
    store.updateSettings({ general: { categoryDisplayMode: 'expanded', language: 'zh-CN' } });
    const feed = store.upsertFeed({
      title: 'Media Regression Feed',
      xmlUrl: `${baseUrl}/feed.xml`,
      siteUrl: baseUrl,
      type: 'articles',
      category: 'Tech'
    });
    const entries = [];
    for (let i = 0; i < 6; i += 1) {
      const imgUrl = i === 1 ? `${baseUrl}/huge.png` : `${baseUrl}/medium-${i}.png`;
      entries.push({
        id: `entry-${i}`,
        title: `Article ${i}`,
        link: `${baseUrl}/article-${i}`,
        publishedAt: new Date(Date.now() - i * 60_000).toISOString(),
        read: false,
        fullTextStatus: 'full',
        fullTextVersion: ARTICLE_EXTRACT_VERSION,
        imageUrl: imgUrl,
        images: [imgUrl],
        body: [
          { t: 'p', zh: `Article ${i} content` },
          { t: 'img', src: imgUrl, alt: `img-${i}` }
        ],
        contentHtml: `<p>Article ${i} content</p><img src="${imgUrl}" alt="img-${i}">`
      });
    }
    store.upsertEntries(feed.id, entries);

    app = await electron.launch({
      args: ['.'],
      cwd: path.resolve(__dirname, '../..'),
      env: {
        ...process.env,
        TIDINGS_DATA_DIR: dataDir,
        TIDINGS_DISABLE_AUTO_REFRESH: '1',
        TIDINGS_ENABLE_TEST_API: '1',
        TIDINGS_UI_LOCALE: 'zh-CN'
      }
    });

    const page = await app.firstWindow();
    const rows = page.locator('#listBody .art-item[data-entry-id]');
    await expect(rows).toHaveCount(6, { timeout: 15_000 });

    // Rapidly switch across entries including the >8 MiB image and >256 KiB single-chunk PNGs.
    for (let round = 0; round < 2; round += 1) {
      for (const index of [0, 1, 2, 3, 1, 0]) {
        await rows.nth(index).click();
        await page.waitForTimeout(40);
      }
    }

    // Settle on Article 0 and verify its 512x512 single-chunk PNG renders completely.
    await rows.nth(0).click();
    await expect.poll(async () => page.evaluate(() => {
      const img = document.querySelector('.article-image-frame img');
      return img ? { complete: img.complete, width: img.naturalWidth, height: img.naturalHeight } : null;
    }), { timeout: 15_000 }).toEqual({ complete: true, width: 512, height: 512 });

    // Wait past any delayed stream callbacks and verify no fatal error diagnostic was persisted.
    await page.waitForTimeout(300);
    const fatalErrorPath = path.join(dataDir, 'diagnostics', 'last-main-error.txt');
    expect(fs.existsSync(fatalErrorPath)).toBe(false);
  } finally {
    if (app) await app.close().catch(() => {});
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
