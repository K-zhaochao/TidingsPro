const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StartupDiagnostics } = require('../../src/main/startup-diagnostics');

function fixture(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-crash-diagnostics-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const app = {
    setPath(name, value) { calls.push(['setPath', name, value]); },
    getVersion() { return '1.1.23'; }
  };
  const crashReporter = {
    start(options) { calls.push(['start', options]); },
    addExtraParameter(key, value) { calls.push(['extra', key, value]); }
  };
  const processRef = {
    pid: 12345,
    versions: { electron: '43.1.0' },
    platform: 'darwin',
    arch: 'arm64',
    memoryUsage: () => ({ rss: 450, heapUsed: 100, external: 30, arrayBuffers: 15 })
  };
  return {
    dataDir,
    calls,
    app,
    crashReporter,
    diagnostics: new StartupDiagnostics({ app, crashReporter, dataDir, buildVersion: '43', processRef, ...options })
  };
}

test('starts local-only Crashpad before readiness and keeps owner-only numeric breadcrumbs', (t) => {
  const { dataDir, calls, diagnostics } = fixture(t);
  diagnostics.startReporter();
  assert.deepEqual(calls.slice(0, 2).map((call) => call[0]), ['setPath', 'start']);
  assert.equal(calls[0][1], 'crashDumps');
  assert.equal(calls[0][2], path.join(dataDir, 'diagnostics', 'Crashpad'));
  assert.equal(calls[1][1].uploadToServer, false);
  assert.equal(calls[1][1].submitURL, undefined);
  assert.equal(calls[1][1].globalExtra.tidings_build, '43');
  assert.equal(fs.existsSync(path.join(dataDir, 'diagnostics', 'last-runtime-state.json')), false);

  diagnostics.start();
  diagnostics.mark('migration');
  diagnostics.mark('secret=do-not-record');
  diagnostics.recordRendererLoaded();
  diagnostics.recordProcessGone('child', {
    type: 'GPU', reason: 'oom', exitCode: 137,
    serviceName: 'do-not-record', url: 'https://example.com/?token=do-not-record'
  });
  const file = path.join(dataDir, 'diagnostics', 'last-runtime-state.json');
  const raw = fs.readFileSync(file, 'utf8');
  const state = JSON.parse(raw);
  assert.equal(state.phase, 'migration');
  assert.equal(state.crashReporterEnabled, true);
  assert.equal(state.buildVersion, '43');
  assert.equal(state.samples.at(-1).rssBytes, 450);
  assert.equal(state.samples.at(-1).heapUsedBytes, 100);
  assert.equal(state.samples.at(-1).heapLimitBytes > 0, true);
  assert.equal(state.events[0].kind, 'renderer-loaded');
  assert.deepEqual(state.events[1], {
    at: state.events[1].at,
    kind: 'child',
    reason: 'oom',
    exitCode: 137,
    type: 'GPU'
  });
  assert.doesNotMatch(raw, /do-not-record|https:\/\//);
  assert.ok(calls.some((call) => call[0] === 'extra' && call[1] === 'tidings_phase' && call[2] === 'migration'));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dataDir, 'diagnostics', 'Crashpad')).mode & 0o777, 0o700);
  }
  diagnostics.stop();
});

test('preserves the last unclean run and does not overwrite a clean exit after late callbacks', (t) => {
  const { dataDir, diagnostics } = fixture(t);
  const directory = path.join(dataDir, 'diagnostics');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'last-runtime-state.json'), JSON.stringify({
    status: 'running', startedAt: '2026-09-24T01:02:03.000Z', phase: 'entry-load'
  }));
  diagnostics.start();
  const previous = JSON.parse(fs.readFileSync(path.join(directory, 'previous-unclean-state.json'), 'utf8'));
  assert.equal(previous.phase, 'entry-load');
  diagnostics.mark('shutdown');
  diagnostics.mark('startup-refresh-complete');
  assert.equal(diagnostics.phase, 'shutdown');
  diagnostics.stop();
  diagnostics.mark('steady-state');
  const state = JSON.parse(fs.readFileSync(path.join(directory, 'last-runtime-state.json'), 'utf8'));
  assert.equal(state.status, 'closed');
  assert.equal(state.phase, 'clean-exit');
});

test('records cache cleanup before entry loading as a diagnostic startup phase', (t) => {
  const { dataDir, calls, diagnostics } = fixture(t);
  diagnostics.start();
  diagnostics.mark('cache-cleanup');
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'diagnostics', 'last-runtime-state.json'), 'utf8'));
  assert.equal(state.phase, 'cache-cleanup');
  assert.ok(calls.some((call) => call[0] === 'extra' && call[1] === 'tidings_phase' && call[2] === 'cache-cleanup'));
  diagnostics.stop();
});

test('records only an oversized-entry count during startup recovery', (t) => {
  const { dataDir, diagnostics } = fixture(t);
  diagnostics.start();
  diagnostics.recordEntryLoadRecovery(3);
  diagnostics.recordEntryLoadRecovery(-1);
  diagnostics.recordEntryLoadRecovery(1.5);
  diagnostics.recordEntryLoadRecovery({ count: 4, id: 'private-entry' });
  const raw = fs.readFileSync(path.join(dataDir, 'diagnostics', 'last-runtime-state.json'), 'utf8');
  const state = JSON.parse(raw);
  assert.deepEqual(state.events, [{
    at: state.events[0].at,
    kind: 'entry-load-recovery',
    skippedOversizedEntries: 3
  }]);
  assert.doesNotMatch(raw, /private-entry/);
  diagnostics.stop();
});

test('falls back to breadcrumbs if local Crashpad initialization fails', (t) => {
  const { dataDir, app, diagnostics } = fixture(t);
  app.setPath = () => { throw new Error('crash path unavailable'); };
  diagnostics.start();
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'diagnostics', 'last-runtime-state.json'), 'utf8'));
  assert.equal(state.crashReporterEnabled, false);
  diagnostics.stop();
});

test('keeps the newest local crash dumps within a bounded retention count', (t) => {
  const { dataDir, diagnostics } = fixture(t);
  const completed = path.join(dataDir, 'diagnostics', 'Crashpad', 'completed');
  fs.mkdirSync(completed, { recursive: true });
  for (let index = 0; index < 22; index += 1) {
    const file = path.join(completed, `${String(index).padStart(2, '0')}.dmp`);
    fs.writeFileSync(file, 'crash');
    const time = new Date(Date.UTC(2026, 8, 24, 0, index));
    fs.utimesSync(file, time, time);
  }
  diagnostics.pruneCrashDumps();
  const remaining = fs.readdirSync(completed);
  assert.equal(remaining.length, 20);
  assert.equal(remaining.includes('00.dmp'), false);
  assert.equal(remaining.includes('01.dmp'), false);
  assert.equal(remaining.includes('21.dmp'), true);
});
