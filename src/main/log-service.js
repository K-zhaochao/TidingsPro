const fs = require('node:fs');
const path = require('node:path');
const { createErrorDiagnostic, formatErrorDiagnostic, sanitizeDiagnosticText } = require('./error-diagnostics');

const LOG_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const LOG_MAINTENANCE_MS = 6 * 60 * 60 * 1000;
const LOG_TAIL_MAX_BYTES = 96 * 1024;
const LOG_MAX_FILE_BYTES = 8 * 1024 * 1024;
const LOG_MAX_ROTATIONS = 2;
const LOG_FILE_PATTERN = /^tidings-\d{4}-\d{2}-\d{2}\.log(?:\.[1-2])?$/;

class LogService {
  constructor(dataDir, options = {}) {
    this.directory = path.join(dataDir, 'logs');
    this.now = options.now || (() => Date.now());
    this.fileSystem = options.fileSystem || fs;
    this.maintenanceTimer = null;
    this.ensureDirectory();
    this.cleanup();
  }

  ensureDirectory() {
    this.fileSystem.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    try { this.fileSystem.chmodSync(this.directory, 0o700); } catch {}
    return this.directory;
  }

  filePath(at = this.now()) {
    return path.join(this.directory, `tidings-${new Date(at).toISOString().slice(0, 10)}.log`);
  }

  append(level, message) {
    const at = new Date(this.now()).toISOString();
    const clean = sanitizeDiagnosticText(message, { maxLines: 50, maxBytes: 12 * 1024 });
    const line = `[${at}] ${String(level || 'info').toUpperCase()} ${clean}\n`;
    const target = this.filePath();
    if ((this.fileSystem.statSync(target, { throwIfNoEntry: false })?.size || 0)
        + Buffer.byteLength(line) > LOG_MAX_FILE_BYTES) this.rotate(target);
    this.fileSystem.appendFileSync(target, line, { encoding: 'utf8', mode: 0o600 });
    try { this.fileSystem.chmodSync(target, 0o600); } catch {}
    this.cleanup();
    return target;
  }

  info(message, context = {}) {
    const suffix = Object.entries(context)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(' ');
    return this.append('info', suffix ? `${message} ${suffix}` : message);
  }

  error(error, context = {}) {
    const diagnostic = createErrorDiagnostic(error, context);
    return this.append('error', formatErrorDiagnostic(diagnostic));
  }

  rotate(target) {
    this.fileSystem.rmSync(`${target}.${LOG_MAX_ROTATIONS}`, { force: true });
    for (let index = LOG_MAX_ROTATIONS - 1; index >= 1; index -= 1) {
      const source = `${target}.${index}`;
      if (this.fileSystem.existsSync(source)) this.fileSystem.renameSync(source, `${target}.${index + 1}`);
    }
    if (this.fileSystem.existsSync(target)) this.fileSystem.renameSync(target, `${target}.1`);
  }

  limitFileSize(target, size) {
    if (size <= LOG_MAX_FILE_BYTES) return;
    const temporary = `${target}.${process.pid}.tmp`;
    let source;
    let destination;
    try {
      source = this.fileSystem.openSync(target, 'r');
      destination = this.fileSystem.openSync(temporary, 'w', 0o600);
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let position = size - LOG_MAX_FILE_BYTES;
      while (position < size) {
        const bytes = this.fileSystem.readSync(source, buffer, 0, Math.min(buffer.length, size - position), position);
        if (!bytes) break;
        let written = 0;
        while (written < bytes) written += this.fileSystem.writeSync(destination, buffer, written, bytes - written);
        position += bytes;
      }
      this.fileSystem.closeSync(destination);
      destination = null;
      this.fileSystem.closeSync(source);
      source = null;
      this.fileSystem.renameSync(temporary, target);
    } finally {
      if (destination !== null && destination !== undefined) this.fileSystem.closeSync(destination);
      if (source !== null && source !== undefined) this.fileSystem.closeSync(source);
      this.fileSystem.rmSync(temporary, { force: true });
    }
  }

  cleanup() {
    this.ensureDirectory();
    const cutoff = this.now() - LOG_RETENTION_MS;
    for (const name of this.fileSystem.readdirSync(this.directory)) {
      if (!LOG_FILE_PATTERN.test(name)) continue;
      const target = path.join(this.directory, name);
      try {
        const stat = this.fileSystem.statSync(target);
        if (stat.mtimeMs < cutoff) this.fileSystem.unlinkSync(target);
        else this.limitFileSize(target, stat.size);
      } catch {}
    }
  }

  startMaintenance() {
    if (this.maintenanceTimer) return;
    this.maintenanceTimer = setInterval(() => this.cleanup(), LOG_MAINTENANCE_MS);
    this.maintenanceTimer.unref?.();
  }

  stopMaintenance() {
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = null;
  }

  recent(options = {}) {
    this.cleanup();
    const limitBytes = Math.max(1024, Math.min(LOG_TAIL_MAX_BYTES, Number(options.maxBytes) || 48 * 1024));
    const files = this.fileSystem.readdirSync(this.directory)
      .filter((name) => LOG_FILE_PATTERN.test(name))
      .sort((left, right) => {
        const dayOrder = right.slice(0, 18).localeCompare(left.slice(0, 18));
        return dayOrder || Number(left.match(/\.log\.(\d)$/)?.[1] || 0)
          - Number(right.match(/\.log\.(\d)$/)?.[1] || 0);
      });
    let remaining = limitBytes;
    const chunks = [];
    for (const name of files) {
      if (remaining <= 0) break;
      const target = path.join(this.directory, name);
      const stat = this.fileSystem.statSync(target);
      const size = Math.min(stat.size, remaining);
      const handle = this.fileSystem.openSync(target, 'r');
      try {
        const buffer = Buffer.alloc(size);
        this.fileSystem.readSync(handle, buffer, 0, size, Math.max(0, stat.size - size));
        chunks.unshift(buffer.toString('utf8'));
        remaining -= size;
      } finally {
        this.fileSystem.closeSync(handle);
      }
    }
    return {
      text: sanitizeDiagnosticText(chunks.join('\n'), { maxLines: 500, maxBytes: limitBytes }),
      fileCount: files.length,
      retentionDays: 3
    };
  }
}

module.exports = {
  LogService,
  LOG_RETENTION_MS,
  LOG_TAIL_MAX_BYTES,
  LOG_MAX_FILE_BYTES,
  LOG_MAX_ROTATIONS
};
