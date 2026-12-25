const fs = require('node:fs');
const crypto = require('node:crypto');

function corruptBackupError(message = 'Feed migration backup is invalid') {
  const error = new Error(message);
  error.code = 'SYNC_MIGRATION_BACKUP_CORRUPT';
  return error;
}

async function verifyFeedMigrationBackup(file, expectedSha256, onProgress = () => {}) {
  let stream;
  try {
    stream = fs.createReadStream(file);
    const hash = crypto.createHash('sha256');
    for await (const chunk of stream) {
      hash.update(chunk);
      onProgress();
    }
    if (!expectedSha256 || hash.digest('hex') !== expectedSha256) {
      throw corruptBackupError('Feed migration backup integrity check failed');
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const missing = new Error('Feed migration backup is missing');
      missing.code = 'SYNC_MIGRATION_BACKUP_MISSING';
      throw missing;
    }
    throw error;
  } finally {
    stream?.destroy();
  }
}

// Both the original and streamed v1 writers put entries last in their JSON
// object. Decode one entry at a time so a large backup never enters one heap.
async function streamFeedMigrationBackup(file, { migrationId, onHeader, onEntry }) {
  let state = 'header';
  let header = '';
  let headerDepth = 0;
  let headerString = false;
  let headerEscape = false;
  let entry = '';
  let entryDepth = 0;
  let entryString = false;
  let entryEscape = false;
  let entryCount = 0;
  for await (const chunk of fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 })) {
    for (const char of chunk) {
      if (state === 'header') {
        header += char;
        if (headerString) {
          if (headerEscape) headerEscape = false;
          else if (char === '\\') headerEscape = true;
          else if (char === '"') headerString = false;
        } else if (char === '"') headerString = true;
        else if (char === '{' || char === '[') headerDepth += 1;
        else if (char === '}' || char === ']') headerDepth -= 1;
        if (char === '[' && !headerString && headerDepth === 2
            && /,"entries"\s*:\s*\[$/.test(header.slice(-64))) {
          let parsed;
          try { parsed = JSON.parse(`${header}]}`); } catch { throw corruptBackupError(); }
          if (parsed?.migrationId !== migrationId || !Array.isArray(parsed.feeds)
              || !Array.isArray(parsed.categories)) throw corruptBackupError();
          await onHeader(parsed);
          header = '';
          state = 'entry-or-end';
        }
        continue;
      }
      if (state === 'entry-or-end') {
        if (/\s/.test(char)) continue;
        if (char === ']') { state = 'tail'; continue; }
        if (char !== '{') throw corruptBackupError();
        state = 'entry';
        entry = '{';
        entryDepth = 1;
        entryString = false;
        entryEscape = false;
        continue;
      }
      if (state === 'entry') {
        entry += char;
        if (entryString) {
          if (entryEscape) entryEscape = false;
          else if (char === '\\') entryEscape = true;
          else if (char === '"') entryString = false;
        } else if (char === '"') entryString = true;
        else if (char === '{' || char === '[') entryDepth += 1;
        else if (char === '}' || char === ']') entryDepth -= 1;
        if (entryDepth === 0) {
          let parsed;
          try { parsed = JSON.parse(entry); } catch { throw corruptBackupError(); }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
              || !parsed.id || !parsed.feedId) throw corruptBackupError();
          await onEntry(parsed);
          entryCount += 1;
          entry = '';
          state = 'separator';
        }
        continue;
      }
      if (state === 'separator') {
        if (/\s/.test(char)) continue;
        if (char === ',') { state = 'entry-or-end'; continue; }
        if (char === ']') { state = 'tail'; continue; }
        throw corruptBackupError();
      }
      if (state === 'tail') {
        if (/\s/.test(char)) continue;
        if (char !== '}') throw corruptBackupError();
        state = 'done';
        continue;
      }
      if (state === 'done' && !/\s/.test(char)) throw corruptBackupError();
    }
  }
  if (state !== 'done') throw corruptBackupError();
  return entryCount;
}

module.exports = { verifyFeedMigrationBackup, streamFeedMigrationBackup };
