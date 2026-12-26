const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const {
  MAX_INSTALLER_BYTES, compareVersions, installerName, installerUrl, latestRelease, updateError
} = require('./windows-release');

const DAY_MS = 24 * 60 * 60 * 1000;
const AUTO_START_MS = 30000;
const MAX_DOWNLOAD_MS = 15 * 60 * 1000;

function normalizeUpdateSettings(input) {
  return {
    mode: ['check', 'download', 'install'].includes(input?.mode) ? input.mode : 'manual',
    route: input?.route === 'accelerated' ? 'accelerated' : 'official'
  };
}

function installerVerifier(release) {
  const hash = createHash('sha256');
  let bytes = 0;
  let magic = '';
  return {
    push(chunk) {
      bytes += chunk.length;
      if (bytes > (release.size || MAX_INSTALLER_BYTES)) throw updateError('UPDATE_VERIFY');
      if (magic.length < 2) magic += chunk.subarray(0, 2 - magic.length).toString('latin1');
      hash.update(chunk);
      return bytes;
    },
    verify() {
      if (magic !== 'MZ' || (release.size && bytes !== release.size) || hash.digest('hex') !== release.sha256) {
        throw updateError('UPDATE_VERIFY');
      }
      return bytes;
    }
  };
}

async function verifyFile(file, release, signal) {
  const info = await fs.promises.lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_INSTALLER_BYTES) throw updateError('UPDATE_VERIFY');
  const guard = installerVerifier(release);
  for await (const chunk of fs.createReadStream(file, { signal })) guard.push(chunk);
  return guard.verify();
}

async function prepareCache(folder, currentVersion) {
  await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
  const info = await fs.promises.lstat(folder);
  if (!info.isDirectory() || info.isSymbolicLink()) throw updateError('UPDATE_STORAGE');
  const files = await fs.promises.readdir(folder, { withFileTypes: true });
  for (const file of files) {
    const match = /^TidingsPro-(\d{1,5}\.\d{1,5}\.\d{1,5})-Windows-x64-Setup\.exe(\.[a-f0-9-]{36}\.part)?$/.exec(file.name);
    if (!match || !file.isFile()) continue;
    try {
      if (match[2] || compareVersions(match[1], currentVersion) <= 0) {
        await fs.promises.unlink(path.join(folder, file.name));
      }
    } catch {
      // An older installer may still be locked by Windows.
    }
  }
}

async function downloadInstaller(open, release, file, route, signal, progress) {
  const accelerated = route === 'accelerated';
  const part = file + '.' + randomUUID() + '.part';
  const budget = AbortSignal.any([signal, AbortSignal.timeout(MAX_DOWNLOAD_MS)]);
  const guard = installerVerifier(release);
  const { status, body } = await open(installerUrl(release.version, accelerated), { signal: budget, accelerated });
  if (status !== 200) {
    body.destroy?.();
    throw updateError('UPDATE_DOWNLOAD');
  }
  try {
    const verify = new Transform({
      transform(chunk, encoding, done) {
        try {
          progress(guard.push(chunk));
          done(null, chunk);
        } catch (error) {
          done(error);
        }
      }
    });
    await pipeline(body, verify, fs.createWriteStream(part, { flags: 'wx', mode: 0o600 }), { signal: budget });
    const bytes = guard.verify();
    budget.throwIfAborted();
    await fs.promises.rename(part, file);
    return bytes;
  } finally {
    await fs.promises.unlink(part).catch(() => {});
  }
}

function launchInstaller(file, automatic, executable = process.execPath) {
  const args = ['/SP-', '/NORESTART', '/NORESTARTAPPLICATIONS', '/DIR=' + path.dirname(executable)];
  if (automatic) args.push('/SILENT', '/SUPPRESSMSGBOXES');
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, shell: false, stdio: 'ignore', cwd: path.dirname(file) });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(child); });
  });
}

class WindowsUpdater {
  constructor({ currentVersion, dataDir, open, notify = () => {}, launch = launchInstaller }) {
    this.currentVersion = currentVersion;
    this.folder = path.join(dataDir, 'windows-updates');
    this.open = open;
    this.notify = notify;
    this.launch = launch;
    this.state = { status: 'idle', version: '', total: 0, bytes: 0, code: '', checkedAt: 0 };
    this.preferences = normalizeUpdateSettings();
    this.timer = null;
    this.operation = null;
    this.release = null;
    this.stopping = false;
    this.confirmed = false;
  }

  snapshot() {
    return { ...this.state };
  }

  emit(status, fields = {}) {
    this.state = { ...this.state, status, code: '', ...fields };
    if (!this.stopping) this.notify(this.snapshot());
  }

  configure(input) {
    if (this.stopping) return;
    const before = this.preferences;
    const next = normalizeUpdateSettings(input);
    this.preferences = next;
    if (before.route !== next.route || (before.mode !== 'manual' && next.mode === 'manual')) this.cancel();
    if (before.mode !== next.mode) this.schedule(AUTO_START_MS);
  }

  schedule(delay) {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.stopping || this.preferences.mode === 'manual') return;
    this.timer = setTimeout(() => {
      this.schedule(DAY_MS);
      if (!this.operation) void this.check();
    }, delay);
    this.timer.unref?.();
  }

  cancel() {
    if (!this.stopping) this.operation?.abort();
  }

  async run(action) {
    if (this.stopping || this.operation || this.confirmed) return this.snapshot();
    const controller = new AbortController();
    this.operation = controller;
    try {
      await action(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) {
        this.emit(this.release ? 'available' : 'idle', { bytes: 0 });
      } else {
        const code = ['UPDATE_LOCATION', 'UPDATE_METADATA', 'UPDATE_VERIFY', 'UPDATE_STORAGE'].includes(error?.code)
          ? error.code
          : (['EACCES', 'ENOSPC', 'EPERM', 'EROFS'].includes(error?.code)
              ? 'UPDATE_STORAGE' : (this.release ? 'UPDATE_DOWNLOAD' : 'UPDATE_OFFLINE'));
        this.emit('failed', { code, bytes: 0 });
      }
    } finally {
      this.operation = null;
    }
    return this.snapshot();
  }

  check() {
    return this.run(async (signal) => {
      this.release = null;
      this.emit('checking', { version: '', bytes: 0, total: 0 });
      const release = await latestRelease(this.open, signal);
      signal.throwIfAborted();
      const checkedAt = Date.now();
      if (compareVersions(release.version, this.currentVersion) <= 0) {
        this.emit('current', { checkedAt });
        return;
      }
      this.release = release;
      this.emit('available', { version: release.version, total: release.size, checkedAt });
      if (['download', 'install'].includes(this.preferences.mode)) await this.fetchInstaller(signal);
    });
  }

  download() {
    return this.run(async (signal) => {
      if (!this.release || this.state.status === 'ready') return;
      await this.fetchInstaller(signal);
    });
  }

  async fetchInstaller(signal) {
    const release = this.release;
    const file = path.join(this.folder, installerName(release.version));
    const route = this.preferences.route;
    this.emit('downloading', { bytes: 0 });
    await prepareCache(this.folder, this.currentVersion);
    signal.throwIfAborted();
    let bytes;
    try {
      bytes = await verifyFile(file, release, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error.code === 'UPDATE_VERIFY') await fs.promises.unlink(file);
      else if (error.code !== 'ENOENT') throw error;
      let lastProgress = 0;
      bytes = await downloadInstaller(this.open, release, file, route, signal, (count) => {
        const now = Date.now();
        if (now - lastProgress < 200) return;
        lastProgress = now;
        this.emit('downloading', { bytes: count });
      });
    }
    signal.throwIfAborted();
    this.emit('ready', { bytes, total: bytes });
  }

  confirm(version) {
    if (this.stopping || this.operation || this.state.status !== 'ready' || version !== this.release?.version) return false;
    this.confirmed = true;
    return true;
  }

  beginShutdown() {
    this.stopping = true;
    clearTimeout(this.timer);
    this.operation?.abort();
  }

  // Called by the main process only after the reader has durably saved data.
  async afterDurableShutdown() {
    if (!this.stopping || this.operation || this.state.status !== 'ready'
      || (!this.confirmed && this.preferences.mode !== 'install')) return false;
    const release = this.release;
    this.emit('installing');
    const file = path.join(this.folder, installerName(release.version));
    await verifyFile(file, release, AbortSignal.timeout(30000));
    await this.launch(file, !this.confirmed);
    return true;
  }
}

module.exports = { WindowsUpdater, normalizeUpdateSettings, verifyFile, prepareCache, launchInstaller };
