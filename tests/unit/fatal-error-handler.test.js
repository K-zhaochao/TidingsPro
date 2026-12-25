const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFatalErrorHandler } = require('../../src/main/fatal-error-handler');

test('copies one sanitized fatal diagnostic and safely relaunches once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-fatal-handler-'));
  const copied = [];
  const order = [];
  const calls = { relaunch: 0, exit: 0, dialog: 0 };
  const handler = createFatalErrorHandler({
    dataDir: dir,
    getLocale: () => 'zh-CN',
    getAppVersion: () => '1.1.4',
    getRecentStreams: () => ['#9 kind=image:scope transport=electron-proxy state=canceled bytes=512 first=512 dur=5ms ago=1ms reason=abort'],
    logger: { error() {} },
    beforeExit: async () => { order.push('drain'); return { durable: true }; },
    clipboard: { writeText: (text) => copied.push(text) },
    dialog: {
      showMessageBox: async (options) => {
        calls.dialog += 1;
        assert.match(options.message, /安全重启/);
        return { response: 0 };
      }
    },
    app: {
      isReady: () => true,
      relaunch: () => { calls.relaunch += 1; order.push('relaunch'); },
      exit: () => { calls.exit += 1; order.push('exit'); }
    }
  });
  const error = new Error('failed https://user:password@example.com/feed?token=secret');
  error.code = 'EHOSTUNREACH';
  const first = handler(error, 'uncaughtException');
  const duplicate = handler(error, 'unhandledRejection');
  assert.equal(duplicate, first);
  await first;

  assert.equal(calls.dialog, 1);
  assert.equal(calls.relaunch, 1);
  assert.equal(calls.exit, 1);
  assert.deepEqual(order, ['drain', 'relaunch', 'exit']);
  assert.equal(copied.length, 1);
  assert.doesNotMatch(copied[0], /password|secret/);
  assert.match(copied[0], /Recent streams:\n#9 kind=image:scope transport=electron-proxy/);
  const file = path.join(dir, 'diagnostics', 'last-main-error.txt');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('retries a failed durability shutdown before restarting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-fatal-retry-'));
  const responses = [0];
  const attempts = [];
  let exits = 0;
  let relaunches = 0;
  const handler = createFatalErrorHandler({
    dataDir: dir,
    getLocale: () => 'en-US',
    logger: { error() {} },
    beforeExit: async ({ retry }) => {
      attempts.push(retry);
      return { durable: retry };
    },
    dialog: { showMessageBox: async () => ({ response: responses.shift() }) },
    app: {
      isReady: () => true,
      relaunch: () => { relaunches += 1; },
      exit: () => { exits += 1; }
    }
  });

  await handler(new Error('fatal'), 'uncaughtException');

  assert.deepEqual(attempts, [false, true]);
  assert.equal(responses.length, 0);
  assert.equal(relaunches, 1);
  assert.equal(exits, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('allows an explicit forced exit when fatal durability preparation fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-fatal-force-exit-'));
  let exits = 0;
  let relaunches = 0;
  let shown;
  const handler = createFatalErrorHandler({
    dataDir: dir,
    getLocale: () => 'en-US',
    logger: { error() {} },
    beforeExit: async () => { throw new Error('storage unavailable'); },
    dialog: {
      showMessageBox: async (options) => { shown = options; return { response: 2 }; }
    },
    app: {
      isReady: () => true,
      relaunch: () => { relaunches += 1; },
      exit: () => { exits += 1; }
    }
  });

  await handler(new Error('fatal'), 'unhandledRejection');

  assert.match(shown.message, /could not safely finish saving/);
  assert.deepEqual(shown.buttons, ['Retry safe shutdown and restart', 'Force restart', 'Force quit']);
  assert.equal(relaunches, 0);
  assert.equal(exits, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
