const fs = require('node:fs');
const path = require('node:path');
const v8 = require('node:v8');

const ALLOWED_PHASES = new Set([
  'before-ready',
  'app-ready',
  'network-client',
  'service-construction',
  'service-init',
  'migration',
  'cache-cleanup',
  'entry-load',
  'storage-ready',
  'service-ready',
  'window-create',
  'window-ready',
  'startup-refresh-scheduled',
  'startup-refresh-running',
  'startup-refresh-complete',
  'steady-state',
  'startup-error',
  'main-error',
  'shutdown',
  'clean-exit'
]);
const MAX_SAMPLES = 24;
const MAX_CRASH_DUMPS = 20;
const MAX_CRASH_DUMP_BYTES = 512 * 1024 * 1024;
const STARTUP_SAMPLE_MS = 5_000;
const STEADY_SAMPLE_MS = 60_000;

function memorySample(processRef = process) {
  const memory = processRef.memoryUsage();
  return {
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    externalBytes: memory.external,
    arrayBuffersBytes: memory.arrayBuffers,
    heapLimitBytes: v8.getHeapStatistics().heap_size_limit
  };
}

class StartupDiagnostics {
  constructor({ app, crashReporter, dataDir, buildVersion = '', processRef = process, fileSystem = fs, now = Date.now } = {}) {
    this.app = app;
    this.crashReporter = crashReporter;
    this.buildVersion = String(buildVersion);
    this.processRef = processRef;
    this.fs = fileSystem;
    this.now = now;
    this.directory = path.join(dataDir, 'diagnostics');
    this.crashDumpsDirectory = path.join(this.directory, 'Crashpad');
    this.statePath = path.join(this.directory, 'last-runtime-state.json');
    this.previousStatePath = path.join(this.directory, 'previous-unclean-state.json');
    this.phase = 'before-ready';
    this.samples = [];
    this.events = [];
    this.startedAt = new Date(this.now()).toISOString();
    this.reporterEnabled = false;
    this.reporterStarted = false;
    this.timer = null;
    this.samplingSteady = false;
    this.started = false;
    this.closing = false;
  }

  startReporter() {
    if (this.reporterStarted) return;
    this.reporterStarted = true;
    try {
      this.fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.fs.mkdirSync(this.crashDumpsDirectory, { recursive: true, mode: 0o700 });
      this.fs.chmodSync(this.directory, 0o700);
      this.fs.chmodSync(this.crashDumpsDirectory, 0o700);
    } catch {}

    try {
      this.app.setPath('crashDumps', this.crashDumpsDirectory);
      this.crashReporter.start({
        productName: 'Tidings',
        uploadToServer: false,
        extra: { tidings_phase: this.phase },
        globalExtra: { tidings_diagnostic_version: '1', tidings_build: this.buildVersion }
      });
      this.reporterEnabled = true;
    } catch {}
  }

  start() {
    if (this.started) return;
    this.startReporter();
    this.started = true;
    try {
      if (this.fs.existsSync(this.statePath)) {
        const previous = JSON.parse(this.fs.readFileSync(this.statePath, 'utf8'));
        if (previous.status === 'running') {
          this.fs.copyFileSync(this.statePath, this.previousStatePath);
          this.fs.chmodSync(this.previousStatePath, 0o600);
        }
      }
    } catch {}
    this.mark(this.phase);
    setImmediate(() => this.pruneCrashDumps()).unref?.();
    this.timer = setInterval(() => this.sample(), STARTUP_SAMPLE_MS);
    this.timer.unref?.();
  }

  pruneCrashDumps() {
    try {
      const dumps = [];
      for (const directory of ['pending', 'completed']) {
        const folder = path.join(this.crashDumpsDirectory, directory);
        let entries;
        try { entries = this.fs.readdirSync(folder, { withFileTypes: true }); } catch { continue; }
        for (const name of entries) {
          if (!name.isFile() || !name.name.endsWith('.dmp')) continue;
          const file = path.join(folder, name.name);
          const stat = this.fs.statSync(file);
          dumps.push({ file, bytes: stat.size, modified: stat.mtimeMs });
        }
      }
      dumps.sort((left, right) => right.modified - left.modified);
      let retainedBytes = 0;
      dumps.forEach((dump, index) => {
        if (index === 0 || (index < MAX_CRASH_DUMPS && retainedBytes + dump.bytes <= MAX_CRASH_DUMP_BYTES)) {
          retainedBytes += dump.bytes;
        } else {
          this.fs.unlinkSync(dump.file);
        }
      });
    } catch {}
  }

  mark(phase) {
    if (!this.started || !ALLOWED_PHASES.has(phase)
        || (this.closing && phase !== 'clean-exit' && phase !== 'main-error')) return;
    if (phase === 'shutdown') this.closing = true;
    this.phase = phase;
    try { this.crashReporter?.addExtraParameter?.('tidings_phase', phase); } catch {}
    this.sample();
  }

  recordProcessGone(kind, details = {}) {
    if (!this.started || !['renderer', 'child'].includes(kind)) return;
    const event = {
      at: new Date(this.now()).toISOString(),
      kind,
      reason: ['clean-exit', 'abnormal-exit', 'killed', 'crashed', 'oom', 'launch-failed', 'integrity-failure', 'memory-eviction'].includes(details.reason)
        ? details.reason : 'unknown',
      exitCode: Number.isInteger(details.exitCode) ? details.exitCode : null
    };
    if (kind === 'child') {
      event.type = ['Utility', 'Zygote', 'Sandbox helper', 'GPU', 'Pepper Plugin', 'Pepper Plugin Broker', 'Unknown'].includes(details.type)
        ? details.type : 'Unknown';
    }
    this.events.push(event);
    this.events = this.events.slice(-8);
    this.sample();
  }

  recordRendererLoaded() {
    if (!this.started) return;
    this.events.push({ at: new Date(this.now()).toISOString(), kind: 'renderer-loaded' });
    this.events = this.events.slice(-8);
    this.sample();
  }

  recordEntryLoadRecovery(count) {
    if (!this.started || !Number.isSafeInteger(count) || count <= 0) return;
    this.events.push({
      at: new Date(this.now()).toISOString(),
      kind: 'entry-load-recovery',
      skippedOversizedEntries: count
    });
    this.events = this.events.slice(-8);
    this.sample();
  }

  sample() {
    if (!this.started) return;
    try {
      this.samples.push({ at: new Date(this.now()).toISOString(), phase: this.phase, ...memorySample(this.processRef) });
      this.samples = this.samples.slice(-MAX_SAMPLES);
      const state = {
        schemaVersion: 1,
        status: this.phase === 'clean-exit' ? 'closed' : 'running',
        startedAt: this.startedAt,
        pid: this.processRef.pid,
        version: this.app.getVersion(),
        buildVersion: this.buildVersion,
        electron: this.processRef.versions.electron || '',
        platform: this.processRef.platform,
        arch: this.processRef.arch,
        crashReporterEnabled: this.reporterEnabled,
        phase: this.phase,
        samples: this.samples,
        events: this.events
      };
      const temporary = `${this.statePath}.${this.processRef.pid}.tmp`;
      this.fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      this.fs.renameSync(temporary, this.statePath);
      this.fs.chmodSync(this.statePath, 0o600);
    } catch {}
    if (this.phase === 'steady-state' && this.timer && !this.samplingSteady) {
      clearInterval(this.timer);
      this.timer = setInterval(() => this.sample(), STEADY_SAMPLE_MS);
      this.timer.unref?.();
      this.samplingSteady = true;
    }
  }

  stop() {
    this.mark('clean-exit');
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
  }
}

module.exports = { StartupDiagnostics, ALLOWED_PHASES, memorySample };
