const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const PRIVATE_EXPORT_MODE = 0o600;

function safeFileName(value = 'untitled', platform = process.platform) {
  // Leave space for the extension, a collision suffix and an editor's
  // temporary files. Avoid cutting a multi-byte character or surrogate.
  const title = String(value || '').toWellFormed().normalize('NFC')
    .replace(/[\\/:*?"<>|#\x00-\x1f\x7f]/g, '-').replace(/\s+/g, ' ').trim();
  let name = '';
  let bytes = 0;
  for (const char of title) {
    bytes += Buffer.byteLength(char);
    if (name.length + char.length > 90 || bytes > 210) break;
    name += char;
  }
  name = name.trimEnd();
  if (platform === 'win32') {
    name = name.replace(/[ .]+$/g, '');
    if (/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)) name = '_' + name;
  }
  return !name || /^\.{1,2}$/.test(name) ? 'untitled' : name;
}

function temporaryExportPath(filePath, extension = 'tmp') {
  return path.join(path.dirname(filePath), `.tidings-${randomUUID()}.${extension}`);
}

function writePrivateExportFile(filePath, content, fileSystem = fs, { unique = false } = {}) {
  const temporary = temporaryExportPath(filePath);
  let ownsTemporary = true;
  try {
    try {
      fileSystem.writeFileSync(temporary, content, { encoding: 'utf8', mode: PRIVATE_EXPORT_MODE, flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') ownsTemporary = false;
      throw error;
    }
    fileSystem.chmodSync(temporary, PRIVATE_EXPORT_MODE);
    if (!unique) {
      fileSystem.renameSync(temporary, filePath);
      ownsTemporary = false;
      return filePath;
    }
    const { dir, name, ext } = path.parse(filePath);
    for (let index = 1; ; index += 1) {
      const next = index === 1 ? filePath : path.join(dir, `${name} (${index})${ext}`);
      try {
        // Obsidian exports have no overwrite dialog. Exclusive creation also
        // guards against another process adding a note after a name check.
        fileSystem.copyFileSync(temporary, next, fs.constants.COPYFILE_EXCL);
        return next;
      } catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'EISDIR') throw error;
      }
    }
  } finally {
    if (ownsTemporary) { try { fileSystem.unlinkSync(temporary); } catch {} }
  }
}

function renderPdfHtml(entry, markdown) {
  // Only load the Markdown parser for PDF exports. Keep raw HTML disabled
  // and route images through the same entry-bound checks as the reader.
  const md = require('markdown-it')({ html: false, breaks: true });
  md.validateLink = (url) => {
    try {
      const parsed = new URL(url);
      return /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password;
    } catch { return false; }
  };
  md.renderer.rules.image = (tokens, index) => {
    const token = tokens[index];
    const src = token.attrGet('src');
    if (!md.validateLink(src)) return '';
    const url = `tidings-media://image/${encodeURIComponent(entry.id)}?url=${encodeURIComponent(src)}&p=background`;
    return `<img src="${md.utils.escapeHtml(url)}" alt="${md.utils.escapeHtml(token.content)}">`;
  };
  return `<!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src tidings-media:; base-uri 'none'">
    <title>${md.utils.escapeHtml(String(entry.title || ''))}</title><style>
      @page { margin: 18mm 17mm 20mm; }
      body { font: 11pt/1.7 "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
        color: #22262d; overflow-wrap: anywhere; margin: 0; }
      h1,h2,h3,h4,h5,h6 { line-height: 1.35; break-after: avoid; }
      h1 { font-size: 21pt; margin: 0 0 1em; }
      h2 { font-size: 15pt; margin: 1.6em 0 .7em; border-bottom: 1px solid #ddd; padding-bottom: .35em; }
      a { color: #1e5388; text-decoration-thickness: .7px; }
      p,li { widows: 3; orphans: 3; }
      img { display: block; max-width: 100%; max-height: 240mm; margin: 1em auto; object-fit: contain; }
      pre,code { font: 9.5pt/1.55 Consolas, monospace; background: #f1f3f6; white-space: pre-wrap; }
      pre { padding: 12px; border-radius: 6px; }
      blockquote { border-left: 3px solid #ced3da; margin: 1em 0; padding-left: 16px; color: #495263; }
      table { width: 100%; border-collapse: collapse; text-align: left; }
      th,td { border: 1px solid #d4d8dd; padding: 5px 8px; }
      th { background: #f4f6f8; }
      tr { break-inside: avoid; }
    </style></head><body>${md.render(markdown)}</body></html>`;
}

async function printArticlePdf(BrowserWindow, html) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false }
  });
  let temporary;
  try {
    // Percent-encoding takes up to three characters per UTF-8 byte.
    // Avoid materializing a URL larger than Chromium's 2 MiB limit.
    if (Buffer.byteLength(html) < 630_000) {
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html.toWellFormed()));
    } else {
      const target = path.join(os.tmpdir(), `tidings-print-${randomUUID()}.html`);
      const file = await fs.promises.open(target, 'wx', PRIVATE_EXPORT_MODE);
      temporary = target;
      try { await file.writeFile(html); } finally { await file.close(); }
      await win.loadFile(temporary);
    }
    return await win.webContents.printToPDF({ printBackground: true, pageSize: 'A4' });
  } finally {
    try { win.destroy(); } finally {
      if (temporary) await fs.promises.unlink(temporary).catch(() => {});
    }
  }
}

module.exports = {
  PRIVATE_EXPORT_MODE, safeFileName, temporaryExportPath, writePrivateExportFile, renderPdfHtml, printArticlePdf
};
