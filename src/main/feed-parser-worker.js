const { parentPort } = require('node:worker_threads');
const { parseFetchedFeedContent } = require('./feed-service');

const RESULT_CHUNK_BYTES = 64 * 1024;
const MAX_RESULT_RECORD_BYTES = 8 * 1024 * 1024;

function serializeError(error) {
  const value = {
    name: error?.name || 'Error',
    message: error?.message || String(error)
  };
  for (const key of ['code', 'status', 'retryAfterMs', 'feedCandidates']) {
    if (error?.[key] !== undefined) value[key] = error[key];
  }
  return value;
}

const acknowledgements = new Map();
let activeTaskId = null;

function postFrame(frame, transferList) {
  parentPort.postMessage({ ...frame, workerSentAt: Date.now() }, transferList);
}

function postChunkAndWaitForAck(id, kind, index, chunkIndex, body) {
  return new Promise((resolve, reject) => {
    acknowledgements.set(id, { kind, index, chunkIndex, resolve });
    try {
      postFrame({ id, type: 'record-chunk', kind, index, chunkIndex, body }, [body]);
    } catch (error) {
      acknowledgements.delete(id);
      reject(error);
    }
  });
}

async function postRecord(id, kind, index, value) {
  const encoded = Buffer.from(JSON.stringify(value));
  if (!encoded.byteLength || encoded.byteLength > MAX_RESULT_RECORD_BYTES) {
    const error = new Error(`Feed parser ${kind} exceeds output limit`);
    error.code = kind === 'entry' ? 'FEED_PARSER_ENTRY_TOO_LARGE' : 'FEED_PARSER_OUTPUT_TOO_LARGE';
    throw error;
  }
  const chunkCount = Math.ceil(encoded.byteLength / RESULT_CHUNK_BYTES);
  postFrame({ id, type: 'record-start', kind, index, byteLength: encoded.byteLength, chunkCount });
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const start = chunkIndex * RESULT_CHUNK_BYTES;
    const end = Math.min(encoded.byteLength, start + RESULT_CHUNK_BYTES);
    const body = Uint8Array.from(encoded.subarray(start, end)).buffer;
    await postChunkAndWaitForAck(id, kind, index, chunkIndex, body);
  }
  postFrame({ id, type: 'record-end', kind, index, byteLength: encoded.byteLength, chunkCount });
}

parentPort.on('message', async ({ id, type, kind, index, chunkIndex, payload }) => {
  if (type === 'ack') {
    const pending = acknowledgements.get(id);
    if (!pending || pending.kind !== kind || pending.index !== index || pending.chunkIndex !== chunkIndex) return;
    acknowledgements.delete(id);
    pending.resolve();
    return;
  }
  if (activeTaskId !== null) {
    try {
      postFrame({
        id,
        error: serializeError(Object.assign(new Error('Feed parser worker is busy'), {
          code: 'FEED_PARSER_PROTOCOL_ERROR'
        }))
      });
    } catch {}
    return;
  }
  activeTaskId = id;
  try {
    const result = await parseFetchedFeedContent(payload.fetched, payload.options);
    const { entries, ...metadata } = result;
    postFrame({ id, type: 'start', entryCount: entries.length });
    await postRecord(id, 'metadata', 0, metadata);
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
      await postRecord(id, 'entry', entryIndex, entries[entryIndex]);
    }
    postFrame({ id, type: 'done', entryCount: entries.length });
  } catch (error) {
    acknowledgements.delete(id);
    try {
      postFrame({ id, error: serializeError(error) });
    } catch {
      parentPort.close();
      process.exitCode = 1;
    }
  } finally {
    activeTaskId = null;
  }
});
