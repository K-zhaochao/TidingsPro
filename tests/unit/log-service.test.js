const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LogService, LOG_RETENTION_MS, LOG_MAX_FILE_BYTES, LOG_MAX_ROTATIONS } = require('../../src/main/log-service');

test('writes sanitized owner-only logs, returns a bounded tail, and removes files older than three days', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-logs-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const now = Date.now();
  const service = new LogService(dataDir, { now: () => now });
  const current = service.error(new Error('update failed api_key=super-secret'), { phase: 'update-install' });
  const old = path.join(service.directory, 'tidings-2020-01-01.log');
  fs.writeFileSync(old, 'old private log', { mode: 0o600 });
  const oldTime = new Date(now - LOG_RETENTION_MS - 1000);
  fs.utimesSync(old, oldTime, oldTime);

  const recent = service.recent({ maxBytes: 4096 });
  assert.equal(fs.existsSync(old), false);
  assert.equal(recent.fileCount, 1);
  assert.equal(recent.retentionDays, 3);
  assert.match(recent.text, /update-install/);
  assert.doesNotMatch(recent.text, /super-secret/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(service.directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(current).mode & 0o777, 0o600);
  }
});

test('bounds daily logs with rotation, retains the latest errors, and trims a pre-upgrade oversized log', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-logs-bounded-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const now = Date.now();
  const service = new LogService(dataDir, { now: () => now });
  const current = service.filePath();

  fs.writeFileSync(current, `oldest\n${'a'.repeat(LOG_MAX_FILE_BYTES)}\npre-upgrade-tail\n`);
  service.cleanup();
  assert.equal(fs.statSync(current).size, LOG_MAX_FILE_BYTES);
  assert.match(fs.readFileSync(current, 'utf8').slice(-32), /pre-upgrade-tail/);

  for (let index = 0; index <= LOG_MAX_ROTATIONS; index += 1) {
    service.info(`latest-${index}`);
    if (index < LOG_MAX_ROTATIONS) fs.writeFileSync(current, `${'b'.repeat(LOG_MAX_FILE_BYTES - 16)}\nlatest-${index}\n`);
  }

  const files = fs.readdirSync(service.directory).filter((name) => name.startsWith('tidings-'));
  assert.equal(files.length, LOG_MAX_ROTATIONS + 1);
  for (const name of files) assert.ok(fs.statSync(path.join(service.directory, name)).size <= LOG_MAX_FILE_BYTES);
  assert.match(service.recent({ maxBytes: 4096 }).text, /latest-2/);
  assert.doesNotMatch(service.recent({ maxBytes: 4096 }).text, /oldest/);
});
