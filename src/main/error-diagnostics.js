const os = require('node:os');
const { sanitizeUrl } = require('./config-package');

const MAX_DIAGNOSTIC_BYTES = 8 * 1024;
const MAX_DIAGNOSTIC_LINES = 40;

function truncateUtf8(value, maxBytes = MAX_DIAGNOSTIC_BYTES) {
  const source = String(value || '');
  if (Buffer.byteLength(source, 'utf8') <= maxBytes) return source;
  let low = 0;
  let high = source.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(source.slice(0, middle), 'utf8') <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return `${source.slice(0, low).replace(/\s+$/, '')}\n…[truncated]`;
}

function sanitizeEmbeddedUrl(value) {
  const source = String(value || '');
  const trailing = source.match(/[),.;!?]+$/)?.[0] || '';
  const candidate = trailing ? source.slice(0, -trailing.length) : source;
  return `${sanitizeUrl(candidate) || '<redacted-url>'}${trailing}`;
}

function sanitizeDiagnosticText(value = '', options = {}) {
  let source = String(value || '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/https?:\/\/[^\s<>"']+/gi, sanitizeEmbeddedUrl)
    .replace(/\b(authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+/gi, '$1: <redacted>')
    .replace(/\b(api[_ -]?key|access[_ -]?token|refresh[_ -]?token|session[_ -]?token|id[_ -]?token|token|secret|password|passwd|signature|sig)\s*[:=]\s*([^\s,;}&]+)/gi, '$1=<redacted>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer <redacted>')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic <redacted>')
    .replace(/\/(?:Users|home)\/[^/\s]+/g, '~')
    .replace(/\b([A-Za-z]):\\Users\\[^\\\s]+/g, '$1:\\Users\\<user>');
  const maxLines = Math.max(1, Number(options.maxLines) || MAX_DIAGNOSTIC_LINES);
  const lines = source.split(/\r?\n/);
  if (lines.length > maxLines) {
    source = maxLines === 1
      ? '…[truncated]'
      : `${lines.slice(0, maxLines - 1).join('\n')}\n…[truncated]`;
  }
  return truncateUtf8(source, Math.max(256, Number(options.maxBytes) || MAX_DIAGNOSTIC_BYTES));
}

function normalizeError(error) {
  if (error instanceof Error) return error;
  const message = typeof error === 'string'
    ? error
    : (error && typeof error === 'object' && typeof error.message === 'string'
      ? error.message
      : 'Unknown error');
  const normalized = new Error(message);
  if (error && typeof error === 'object') {
    for (const key of ['name', 'code', 'errno', 'syscall']) {
      if (error[key] !== undefined && error[key] !== null) normalized[key] = error[key];
    }
    if (typeof error.stack === 'string') normalized.stack = error.stack;
  }
  return normalized;
}

function stableErrorCode(error) {
  const explicit = String(error?.code || '').trim().toUpperCase();
  if (explicit) return explicit;
  const text = `${error?.name || ''} ${error?.message || ''}`.toUpperCase();
  const network = text.match(/\b(EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EADDRNOTAVAIL)\b/)?.[1];
  if (network) return network;
  const http = text.match(/\bHTTP\s+(\d{3})\b/)?.[1];
  if (http) return `HTTP_${http}`;
  if (/ABORT(?:ED)?|TIMED?\s*OUT/.test(text)) return 'ETIMEDOUT';
  return '';
}

function createErrorDiagnostic(error, context = {}) {
  const normalized = normalizeError(error);
  const safeUrl = context.url ? sanitizeUrl(context.url) : '';
  const recentStreams = Array.isArray(context.recentStreams)
    ? context.recentStreams
      .slice(-6)
      .map((item) => sanitizeDiagnosticText(item, { maxLines: 1, maxBytes: 240 }))
      .filter(Boolean)
    : [];
  return {
    at: context.now || new Date().toISOString(),
    phase: sanitizeDiagnosticText(context.phase || 'unknown', { maxLines: 1, maxBytes: 120 }),
    source: sanitizeDiagnosticText(context.source || '', { maxLines: 1, maxBytes: 120 }),
    feedId: sanitizeDiagnosticText(context.feedId || '', { maxLines: 1, maxBytes: 160 }),
    url: safeUrl,
    name: sanitizeDiagnosticText(normalized.name || 'Error', { maxLines: 1, maxBytes: 80 }),
    code: sanitizeDiagnosticText(stableErrorCode(normalized), { maxLines: 1, maxBytes: 120 }).toUpperCase(),
    errno: sanitizeDiagnosticText(normalized.errno ?? '', { maxLines: 1, maxBytes: 80 }),
    syscall: sanitizeDiagnosticText(normalized.syscall || '', { maxLines: 1, maxBytes: 80 }),
    message: sanitizeDiagnosticText(normalized.message || 'Unknown error', { maxLines: 8, maxBytes: 1600 }),
    stack: sanitizeDiagnosticText(normalized.stack || '', { maxLines: 20, maxBytes: 4200 }),
    recentStreams,
    appVersion: sanitizeDiagnosticText(context.appVersion || '', { maxLines: 1, maxBytes: 80 }),
    electron: sanitizeDiagnosticText(context.electron ?? process.versions?.electron ?? '', { maxLines: 1, maxBytes: 80 }),
    node: sanitizeDiagnosticText(context.node ?? process.versions?.node ?? '', { maxLines: 1, maxBytes: 80 }),
    platform: sanitizeDiagnosticText(context.platform || process.platform, { maxLines: 1, maxBytes: 80 }),
    arch: sanitizeDiagnosticText(context.arch || process.arch, { maxLines: 1, maxBytes: 80 }),
    osRelease: sanitizeDiagnosticText(context.osRelease || os.release(), { maxLines: 1, maxBytes: 120 })
  };
}

function formatErrorDiagnostic(diagnostic = {}) {
  const rows = [
    'Tidings diagnostic',
    `Time: ${diagnostic.at || ''}`,
    `Phase: ${diagnostic.phase || 'unknown'}`,
    diagnostic.source ? `Source: ${diagnostic.source}` : '',
    diagnostic.feedId ? `Feed ID: ${diagnostic.feedId}` : '',
    diagnostic.url ? `URL: ${diagnostic.url}` : '',
    `App: ${diagnostic.appVersion || 'unknown'}`,
    `Runtime: Electron ${diagnostic.electron || 'unknown'} / Node ${diagnostic.node || 'unknown'}`,
    `System: ${diagnostic.platform || 'unknown'} ${diagnostic.osRelease || ''} ${diagnostic.arch || ''}`.trim(),
    `Error: ${diagnostic.name || 'Error'}${diagnostic.code ? ` [${diagnostic.code}]` : ''}`,
    diagnostic.errno !== '' && diagnostic.errno !== undefined ? `Errno: ${diagnostic.errno}` : '',
    diagnostic.syscall ? `Syscall: ${diagnostic.syscall}` : '',
    `Message: ${diagnostic.message || 'Unknown error'}`,
    diagnostic.stack ? `Stack:\n${diagnostic.stack}` : '',
    Array.isArray(diagnostic.recentStreams) && diagnostic.recentStreams.length
      ? `Recent streams:\n${diagnostic.recentStreams.join('\n')}`
      : ''
  ].filter(Boolean);
  return sanitizeDiagnosticText(rows.join('\n'), { maxLines: MAX_DIAGNOSTIC_LINES, maxBytes: MAX_DIAGNOSTIC_BYTES });
}

module.exports = {
  MAX_DIAGNOSTIC_BYTES,
  MAX_DIAGNOSTIC_LINES,
  createErrorDiagnostic,
  formatErrorDiagnostic,
  normalizeError,
  stableErrorCode,
  sanitizeDiagnosticText
};
