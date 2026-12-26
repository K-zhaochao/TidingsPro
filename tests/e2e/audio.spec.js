const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');

function launchEnv(dataDir) {
  return {
    ...process.env,
    TIDINGS_DATA_DIR: dataDir,
    TIDINGS_DISABLE_AUTO_REFRESH: '1',
    TIDINGS_ENABLE_TEST_API: '1',
    TIDINGS_UI_LOCALE: 'zh-CN'
  };
}

function silentWav(seconds = 45, sampleRate = 8000) {
  const samples = seconds * sampleRate;
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

async function seedAudioLibrary(dataDir) {
  const wav = silentWav();
  const server = http.createServer((request, response) => {
    if (request.url === '/episode.wav') {
      const range = String(request.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      if (range) {
        const start = Number(range[1]);
        const end = Math.min(wav.length - 1, range[2] ? Number(range[2]) : wav.length - 1);
        response.writeHead(206, {
          'content-type': 'audio/wav',
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${wav.length}`,
          'content-length': end - start + 1
        });
        response.end(wav.subarray(start, end + 1));
        return;
      }
      response.writeHead(200, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': wav.length });
      response.end(wav);
      return;
    }
    response.writeHead(200, { 'content-type': 'application/rss+xml' });
    response.end('<?xml version="1.0"?><rss version="2.0"><channel><title>Audio fixture</title></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const store = new JsonStore(dataDir);
  store.load();
  if (process.env.TIDINGS_AUDIO_THEME === 'dark') store.updateSettings({ appearance: { theme: 'dark' } });
  const feed = store.upsertFeed({ title: 'Audio fixture', xmlUrl: `${origin}/feed.xml`, type: 'audio' });
  store.upsertEntries(feed.id, [{
    id: 'audio-e2e-entry',
    title: 'A complete podcast episode',
    type: 'audio',
    sourceTitle: 'Audio fixture',
    link: `${origin}/episode`,
    audioUrl: `${origin}/episode.wav`,
    audioMime: 'audio/wav',
    audioBytes: wav.length,
    duration: '0:45',
    media: [{ role: 'audio', type: 'audio/wav', url: `${origin}/episode.wav`, length: wav.length }],
    publishedAt: '2026-08-30T08:00:00.000Z',
    body: [{ t: 'p', zh: 'Episode notes' }]
  }]);
  store.entryStateDb.close();
  return server;
}

test('restores a podcast position and speed on demand across restarts and clears finished episodes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-audio-resume-'));
  const server = await seedAudioLibrary(dir);
  let app;
  try {
    const open = async () => {
      app = await electron.launch({ args: ['.'], env: launchEnv(dir) });
      const page = await app.firstWindow();
      await page.locator('#viewTabs [data-view-key="audio"]').click();
      await expect(page.locator('.audio-detail-player')).toBeVisible();
      return page;
    };
    let page = await open();
    await page.locator('.audio-detail-player [data-audio-toggle]').click();
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.duration)).toBe(45);
    await page.locator('#audioDock').hover();
    await page.locator('[data-audio-rate]').selectOption('1.5');
    await page.locator('#audioEngine').evaluate((engine) => {
      engine.pause();
      engine.currentTime = 19;
    });
    await expect.poll(() => page.evaluate(() =>
      JSON.parse(localStorage.getItem('tidings.playback.v1'))?.entries?.[0]?.time)).toBe(19);
    await app.close();
    page = await open();
    await expect(page.locator('#audioDock')).toBeHidden();
    await expect(page.locator('.audio-detail-player [data-audio-toggle]')).toHaveAttribute('aria-label', '从 0:19 继续播放');
    expect(await page.locator('#audioEngine').evaluate((engine) => engine.currentSrc)).toBe('');
    await page.locator('.audio-detail-player [data-audio-toggle]').click();
    await expect.poll(() => page.locator('#audioEngine').evaluate((engine) => engine.currentTime)).toBeGreaterThanOrEqual(19);
    expect(await page.locator('#audioEngine').evaluate((engine) => engine.playbackRate)).toBe(1.5);
    await page.locator('#audioEngine').evaluate((engine) => { engine.currentTime = 44.9; });
    await expect.poll(() => page.locator('#audioEngine').evaluate((engine) => engine.ended)).toBe(true);
    await expect.poll(() => page.evaluate(() =>
      JSON.parse(localStorage.getItem('tidings.playback.v1')).entries)).toEqual([]);
    await page.locator('#audioDock').hover();
    await page.locator('[data-audio-close]').click();
    await expect(page.locator('.audio-detail-player [data-audio-current]')).toHaveText('0:00');
  } finally {
    await app?.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('customizes audio view tabs and keeps one global podcast player across views', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-audio-'));
  const server = await seedAudioLibrary(dataDir);
  const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#viewTabs [data-view-key="audio"]')).toBeVisible();
    await page.locator('#viewTabs [data-view-key="audio"]').click();
    await expect(page.locator('.art-item', { hasText: 'A complete podcast episode' })).toBeVisible();
    await expect(page.locator('.audio-detail-player')).toBeVisible();
    const detailSkipButtons = page.locator('.audio-detail-player .audio-skip');
    await expect(detailSkipButtons).toHaveCount(2);
    for (const button of await detailSkipButtons.all()) {
      await expect(button).toHaveCSS('border-top-width', '0px');
      await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const box = await button.boundingBox();
      expect(Math.round(box.width)).toBe(Math.round(box.height));
    }

    await page.locator('.audio-detail-player [data-audio-toggle]').click();
    await expect(page.locator('#audioDock')).toBeVisible();
    await expect(page.locator('#audioDock')).toContainText('A complete podcast episode');
    await expect(page.locator('#audioDock .audio-dock-cover-fallback')).toBeVisible();
    const dockSummaryOrder = await page.locator('#audioDock .audio-dock-summary').evaluate((root) => {
      const cover = root.querySelector('.audio-dock-cover').getBoundingClientRect();
      const copy = root.querySelector('.audio-dock-copy').getBoundingClientRect();
      const play = root.querySelector('.audio-dock-play').getBoundingClientRect();
      return { coverRight: cover.right, copyLeft: copy.left, copyRight: copy.right, playLeft: play.left };
    });
    expect(dockSummaryOrder.coverRight).toBeLessThanOrEqual(dockSummaryOrder.copyLeft);
    expect(dockSummaryOrder.copyRight).toBeLessThanOrEqual(dockSummaryOrder.playLeft);
    if (process.env.TIDINGS_AUDIO_DOCK_SCREENSHOT) {
      await page.screenshot({ path: process.env.TIDINGS_AUDIO_DOCK_SCREENSHOT, fullPage: true });
    }
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.paused)).toBe(false);
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.duration)).toBeGreaterThan(40);
    await page.locator('#audioEngine').evaluate((audio) => { audio.pause(); audio.currentTime = 20; });
    await page.locator('.audio-detail-player [data-audio-seek="-15"]').click();
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.currentTime)).toBeLessThan(7);
    await page.locator('.audio-detail-player [data-audio-seek="15"]').click();
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.currentTime)).toBeGreaterThan(18);
    await page.locator('#viewTabs [data-view-key="all"]').click();
    await expect(page.locator('#audioDock')).toBeVisible();
    await expect(page.locator('#audioDock .audio-dock-more')).toHaveCount(0);
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.currentSrc.startsWith('tidings-media://stream/'))).toBe(true);

    await page.locator('#audioDock').hover();
    await expect(page.locator('.audio-dock-advanced')).toBeVisible();
    const dockSkipButtons = page.locator('#audioDock .audio-skip');
    await expect(dockSkipButtons).toHaveCount(2);
    for (const button of await dockSkipButtons.all()) {
      await expect(button).toHaveCSS('border-top-width', '0px');
      await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
    await page.locator('#audioEngine').evaluate((audio) => { audio.currentTime = 20; });
    await page.locator('#audioDock [data-audio-seek="-15"]').click();
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.currentTime)).toBeLessThan(7);
    await page.locator('#audioDock [data-audio-seek="15"]').click();
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.currentTime)).toBeGreaterThan(18);
    await page.locator('[data-audio-rate]').selectOption('1.5');
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.playbackRate)).toBe(1.5);
    await page.locator('#audioDock [data-audio-toggle]').click();
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.paused)).toBe(false);
    await page.locator('#audioDock [data-audio-toggle]').click();
    await expect.poll(() => page.locator('#audioEngine').evaluate((audio) => audio.paused)).toBe(true);

    await app.evaluate(({ ipcMain }) => {
      global.__audioDownloadCalls = [];
      ipcMain.removeHandler('tidings:downloadAudio');
      ipcMain.handle('tidings:downloadAudio', async (_event, entryId) => {
        global.__audioDownloadCalls.push(entryId);
        return { ok: true, data: { canceled: false, filePath: '/tmp/episode.wav', bytes: 42 } };
      });
    });
    await page.locator('#audioDock [data-audio-download]').click();
    await expect(page.locator('#toast')).toContainText('音频已保存');
    await expect.poll(() => app.evaluate(() => global.__audioDownloadCalls)).toEqual(['audio-e2e-entry']);

    await page.locator('#viewTabs [data-view-key="audio"]').click();
    await page.locator('#btnSettings').click();
    await page.locator('[data-settings-tab="appearance"]').click();
    await page.locator('#btnCustomizeViews').click();
    const audioItem = page.locator('[data-view-zone="shown"] [data-view-action="audio"]');
    await expect(audioItem).toBeVisible();
    if (process.env.TIDINGS_VIEW_SCREENSHOT) {
      await page.screenshot({ path: process.env.TIDINGS_VIEW_SCREENSHOT, fullPage: true });
    }
    await audioItem.locator('[data-view-move="-1"]').click();
    await page.locator('[data-view-save]').click();
    await expect.poll(() => page.evaluate(async () => (await window.tidings.getSnapshot()).settings.appearance.viewOrder)).toEqual([
      'all', 'articles', 'x', 'pictures', 'audio', 'videos'
    ]);

    await page.locator('#btnCustomizeViews').click();
    await page.locator('[data-view-zone="shown"] [data-view-action="audio"] [data-view-toggle]').click();
    await page.locator('[data-view-save]').click();
    await expect(page.locator('#viewTabs [data-view-key="audio"]')).toHaveCount(0);
    await expect(page.locator('#viewTabs [data-view-key="all"]')).toHaveClass(/active/);
    await expect(page.locator('#audioDock')).toBeVisible();
    await expect.poll(() => page.evaluate(async () => (await window.tidings.getSnapshot()).settings.appearance.hiddenViews)).toContain('audio');
  } finally {
    await app.close();
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('routes a newly added podcast to audio and guides there when the view is hidden', async () => {
  const wav = silentWav();
  let origin = '';
  const server = http.createServer((request, response) => {
    if (request.url === '/episode.wav') {
      response.writeHead(200, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': wav.length });
      response.end(wav);
      return;
    }
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
      response.end(`<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel>
          <title>Opaque podcast source</title>
          <podcast:medium>podcast</podcast:medium>
          <item><guid>new-audio-entry</guid><title>Newly added episode</title>
            <link>${origin}/episode</link><pubDate>Sun, 30 Aug 2026 08:00:00 GMT</pubDate>
            <enclosure url="${origin}/episode.wav" type="audio/wav" length="${wav.length}"/>
            <itunes:duration>45</itunes:duration><description>Episode notes</description>
          </item>
        </channel></rss>`);
    }, 250);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;

  try {
    for (const hiddenViews of [[], ['all', 'audio']]) {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-e2e-audio-add-'));
      if (hiddenViews.length || process.env.TIDINGS_AUDIO_THEME === 'dark') {
        const store = new JsonStore(dataDir);
        store.load();
        store.updateSettings({ appearance: {
          ...(hiddenViews.length ? { hiddenViews } : {}),
          ...(process.env.TIDINGS_AUDIO_THEME === 'dark' ? { theme: 'dark' } : {})
        } });
      }
      const app = await electron.launch({ args: ['.'], env: launchEnv(dataDir) });
      try {
        const page = await app.firstWindow();
        await page.locator('#btnAdd').click();
        await page.locator('#addInput').fill(`${origin}/feed.xml`);
        await page.locator('#addSearch').click();
        await expect(page.locator('.add-progress-single.running')).toBeVisible();
        await expect(page.locator('.add-progress-card-head')).toContainText('正在识别订阅源');
        await expect(page.locator('.add-progress-single.ok')).toBeVisible({ timeout: 15000 });
        await expect(page.locator('.add-progress-card-head')).toContainText('已识别为音频源');
        await expect(page.locator('.add-progress-copy')).toContainText('“音频”视图');
        await expect(page.locator('#toast.error.show')).toHaveCount(0);
        if (process.env.TIDINGS_ADD_PROGRESS_SCREENSHOT && !hiddenViews.length) {
          await page.screenshot({ path: process.env.TIDINGS_ADD_PROGRESS_SCREENSHOT, fullPage: true });
        }
        await expect(page.locator('#addModal')).not.toHaveClass(/open/, { timeout: 15000 });
        if (!hiddenViews.length) {
          await expect(page.locator('#viewTabs [data-view-key="audio"]')).toHaveClass(/active/);
        } else {
          await expect(page.locator('.list-view-mismatch')).toBeVisible();
          await expect(page.locator('#btnOpenCorrectView')).toContainText('音频');
          await page.locator('#btnOpenCorrectView').click();
          await expect(page.locator('#viewTabs [data-view-key="audio"]')).toHaveClass(/active/);
        }
        await expect(page.locator('.art-item', { hasText: 'Newly added episode' })).toBeVisible();
        const snapshot = await page.evaluate(() => window.tidings.getSnapshot());
        expect(snapshot.feedsRaw[0].type).toBe('audio');
      } finally {
        await app.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
