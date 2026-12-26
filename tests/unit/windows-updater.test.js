const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Readable, PassThrough } = require('node:stream');
const { WindowsUpdater, normalizeUpdateSettings, prepareCache } = require('../../src/main/windows-updater');
const { compareVersions, installerUrl, installerName, latestRelease, validTarget, electronReleaseTransport } = require('../../src/main/windows-release');

const payload = Buffer.from('MZ test bytes (never executed)');
const digest = createHash('sha256').update(payload).digest('hex');
const version = '2.10.1';
const name = installerName(version);
const url = installerUrl(version, false);
const checksum = `${digest}  ${name}\n`;
const metadata = () => ({
  tag_name: 'v' + version,
  prerelease: false, draft: false,
  assets: [{ name, digest: 'sha256:' + digest, size: payload.length, browser_download_url: url }]
});
const response = (value, status = 200) => ({ status, body: Readable.from([Buffer.from(value)]) });

function fixture(t, override = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Tidings 更新 '));
  const events = [];
  const calls = [];
  const launches = [];
  const updater = new WindowsUpdater({
    currentVersion: '2.9.9',
    dataDir: dir,
    open: async (input, options) => {
      calls.push([input, !!options.accelerated]);
      if (input.includes('/releases/latest')) return response(JSON.stringify(metadata()));
      if (override.download) return override.download(input, options);
      return { status: 200, body: Readable.from([payload.subarray(0, 1), payload.subarray(1)]) };
    },
    notify: (state) => events.push(state),
    launch: (file, automatic) => launches.push([file, automatic])
  });
  t.after(() => {
    updater.beginShutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { updater, events, calls, launches, file: path.join(updater.folder, name) };
}

test('only newer stable versions, the exact project and fixed HTTPS routes are accepted', () => {
  assert.equal(compareVersions('2.10.1', '2.9.14'), 1);
  assert.equal(compareVersions('2.10.1', '2.10.1'), 0);
  assert.equal(compareVersions('2.10.1', '3.0.0'), -1);
  for (const input of ['v2.2.0', '2.2.0-beta', '2.2', '02.0.0', '1.2.3/evil', '1.0.0?x=1']) {
    assert.throws(() => installerName(input), { code: 'UPDATE_METADATA' });
  }
  assert.equal(url, 'https://github.com/K-zhaochao/TidingsPro/releases/download/v2.10.1/TidingsPro-2.10.1-Windows-x64-Setup.exe');
  assert.equal(installerUrl(version, true), 'https://gh-proxy.com/' + url);
  assert.equal(validTarget(installerUrl(version, true)), false);
  assert.equal(validTarget(installerUrl(version, true), true), true);
  assert.equal(validTarget('https://release-assets.githubusercontent.com/name?sig=temporary'), true);
  for (const target of ['https://github.com.evil.example', 'http://github.com/v', 'file:///file', 'https://example.com@github.com/x',
    'https://user:pass@github.com', 'https://github.com:444/', 'https://gh-proxy.com.example.org/', 'https://127.0.0.1']) {
    assert.equal(validTarget(target, true), false, target);
  }
  assert.deepEqual(normalizeUpdateSettings({ mode: true, route: 'http://abc' }), { mode: 'manual', route: 'official' });
});

test('metadata is pinned to official asset identity, stable version, SHA-256 and bounded size', async () => {
  const signal = new AbortController().signal;
  const latest = await latestRelease(async () => response(JSON.stringify(metadata())), signal);
  assert.deepEqual(latest, { version, name, sha256: digest, size: payload.length });
  for (const mutate of [
    (r) => { r.draft = true; }, (r) => { r.prerelease = true; }, (r) => { r.tag_name += '-beta'; },
    (r) => { r.assets[0].name = '../setup.exe'; }, (r) => { r.assets[0].browser_download_url = 'https://github.com/test'; },
    (r) => { r.assets[0].size = 2 ** 30; }, (r) => { r.assets[0].size = 0; },
    (r) => { r.assets.push(r.assets[0]); }, (r) => { r.assets[0].digest = 'md5:123'; }
  ]) {
    const data = metadata();
    mutate(data);
    await assert.rejects(latestRelease(async () => response(JSON.stringify(data)), signal), { code: 'UPDATE_METADATA' });
  }
  await assert.rejects(latestRelease(async () => response('x'.repeat(1048577)), signal), { code: 'UPDATE_METADATA' });
});

test('API outages and missing digests use official GitHub checksums only', async () => {
  const signal = new AbortController().signal;
  for (const rateLimited of [true, false]) {
    const open = async (target, options) => {
      assert.equal(options.accelerated, undefined);
      if (target.includes('api.github.com')) {
        const r = metadata();
        r.assets[0].digest = null;
        return rateLimited ? response('', 403) : response(JSON.stringify(r));
      }
      assert.equal(target, 'https://github.com/K-zhaochao/TidingsPro/releases/'
        + (rateLimited ? 'latest/download/' : 'download/v' + version + '/') + 'SHA256SUMS.txt');
      return response(checksum);
    };
    assert.equal((await latestRelease(open, signal)).sha256, digest);
  }
  for (const sum of ['<html>', checksum + checksum, checksum.replace('Windows', 'linux'), checksum.replace(name, '../' + name)]) {
    await assert.rejects(latestRelease(async (target) => target.includes('api.github.com')
      ? response('', 502) : response(sum), signal), { code: 'UPDATE_METADATA' });
  }
});

test('manual verification finishes before the signed-off shutdown step and never accepts a renderer path', async (t) => {
  const { updater, launches, file, calls, events } = fixture(t);
  assert.equal(updater.snapshot().status, 'idle');
  assert.equal(updater.timer, null);
  assert.equal(calls.length, 0);
  assert.equal((await updater.check()).status, 'available');
  assert.equal((await updater.download()).status, 'ready');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.at(-1), [url, false]);
  assert.deepEqual(fs.readFileSync(file), payload);
  assert.deepEqual(fs.readdirSync(updater.folder), [name]);
  assert.equal(events.at(-1).bytes, payload.length);
  assert.equal(updater.confirm(file), false);
  assert.equal(updater.confirm(version), true);
  assert.equal(await updater.afterDurableShutdown(), false);
  assert.deepEqual(launches, []);
  updater.beginShutdown();
  assert.equal(await updater.afterDurableShutdown(), true);
  assert.equal(await updater.afterDurableShutdown(), false);
  assert.deepEqual(launches, [[file, false]]);
});

test('automatic checks are opt-in, check-only mode never downloads and pending timers can be turned off', async (t) => {
  const { updater, calls } = fixture(t);
  updater.configure({ mode: 'check' });
  assert.ok(updater.timer);
  assert.equal((await updater.check()).status, 'available');
  assert.equal(calls.length, 1);
  updater.configure({ mode: 'manual' });
  assert.equal(updater.timer, null);
  updater.currentVersion = '3.0.0';
  updater.configure({ mode: 'install' });
  assert.equal((await updater.check()).status, 'current');
  assert.equal(calls.length, 2);
  assert.equal(updater.confirm(version), false);
});

test('a relay receives only the installer request and opt-in installs once after normal shutdown', async (t) => {
  const { updater, calls, launches, file } = fixture(t);
  updater.configure({ route: 'accelerated', mode: 'install' });
  assert.equal((await updater.check()).status, 'ready');
  assert.deepEqual(calls, [
    ['https://api.github.com/repos/K-zhaochao/TidingsPro/releases/latest', false],
    [installerUrl(version, true), true]
  ]);
  assert.equal(launches.length, 0);
  updater.beginShutdown();
  assert.equal(await updater.afterDurableShutdown(), true);
  assert.deepEqual(launches, [[file, true]]);
});

test('verified cached files are reused, opting out before exit prevents automatic installation', async (t) => {
  const { updater, calls, launches } = fixture(t);
  updater.configure({ mode: 'install' });
  await updater.check();
  assert.equal((await updater.check()).status, 'ready');
  assert.equal(calls.length, 3);
  updater.configure({ mode: 'download' });
  updater.beginShutdown();
  assert.equal(await updater.afterDurableShutdown(), false);
  assert.deepEqual(launches, []);
});

test('corrupt or truncated downloads cannot replace a verified installer or leave partial files', async (t) => {
  for (const bad of [Buffer.from('MZ'), Buffer.concat([payload, payload]), Buffer.alloc(payload.length), Buffer.from('MZ' + 'x'.repeat(payload.length - 2))]) {
    const { updater, launches } = fixture(t, { download: () => response(bad) });
    updater.configure({ mode: 'install', route: 'accelerated' });
    const state = await updater.check();
    assert.equal(state.status, 'failed');
    assert.equal(state.code, 'UPDATE_VERIFY');
    assert.deepEqual(fs.readdirSync(updater.folder), []);
    assert.equal(updater.confirm(version), false);
    updater.beginShutdown();
    assert.equal(await updater.afterDurableShutdown(), false);
    assert.equal(launches.length, 0);
  }
});

test('a changed file on disk fails the second verification and cannot launch', async (t) => {
  const { updater, launches, file } = fixture(t);
  updater.configure({ mode: 'install' });
  await updater.check();
  fs.writeFileSync(file, 'MZ edited');
  updater.beginShutdown();
  await assert.rejects(updater.afterDurableShutdown(), { code: 'UPDATE_VERIFY' });
  assert.equal(launches.length, 0);
});

test('cancellation aborts the stream, removes temporary files and ignores duplicate commands', async (t) => {
  let started;
  const pending = new Promise((resolve) => { started = resolve; });
  const { updater, calls } = fixture(t, { download: () => {
    const body = new PassThrough();
    body.write('MZ');
    started();
    return { status: 200, body };
  } });
  await updater.check();
  const downloading = updater.download();
  await pending;
  await updater.download();
  await updater.check();
  assert.equal(calls.length, 2);
  updater.cancel();
  assert.equal((await downloading).status, 'available');
  assert.deepEqual(fs.readdirSync(updater.folder), []);
});

test('cache cleanup removes only recognized old installers or interrupted parts', async (t) => {
  const { updater } = fixture(t);
  const keep = ['my-file.exe', installerName('3.0.0'), 'custom.part'];
  fs.mkdirSync(updater.folder);
  for (const filename of [...keep, name, installerName('1.0.0'), name + '.' + 'a'.repeat(36) + '.part']) {
    fs.writeFileSync(path.join(updater.folder, filename), '');
  }
  await prepareCache(updater.folder, version);
  assert.deepEqual(fs.readdirSync(updater.folder).sort(), keep.sort());
});

test('Electron network requests omit credentials and reject an untrusted redirect before following', async () => {
  const request = new EventEmitter();
  let aborted = false;
  const open = electronReleaseTransport({ request: (options) => {
    assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.useSessionCookies, false);
    return Object.assign(request, {
      setHeader() {}, abort() { aborted = true; }, followRedirect() { assert.fail('redirect was followed'); },
      end() { request.emit('redirect', 302, 'GET', 'https://untrusted.example/setup.exe'); }
    });
  } }, {});
  await assert.rejects(open(url, { signal: new AbortController().signal }), { code: 'UPDATE_LOCATION' });
  assert.equal(aborted, true);
});
