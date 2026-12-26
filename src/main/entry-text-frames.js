// Keep large strings out of the synchronous V8 serialization step. Entry
// commands are JSON records. V8 preserves references between a field's owner
// and the command, so no keys or sentinel values are reserved in user data.
const MIN_TEXT_UNITS = 256 * 1024;

function prepareTextFrames(command) {
  const values = [];
  const fields = [];
  const copy = (value) => {
    if (value === null || typeof value !== 'object') return value;
    const result = Array.isArray(value) ? value.slice() : { ...value };
    for (const key of Object.keys(result)) {
      const child = result[key];
      if (typeof child === 'string' && child.length >= MIN_TEXT_UNITS) {
        values.push(child);
        fields.push([result, key]);
        result[key] = null;
      } else if (child && typeof child === 'object') result[key] = copy(child);
    }
    return result;
  };
  const skeleton = copy(command);
  return { command: skeleton, fields, values, index: 0, offset: 0 };
}

function nextTextFrame(text, maxBytes) {
  const value = text.values[text.index];
  const start = text.offset;
  const end = Math.min(start + Math.floor(maxBytes / 2), value.length);
  // UTF-16 preserves even a surrogate pair split across two frames. Allocate
  // the exact backing buffer so posting it can transfer ownership to the worker.
  const frame = Buffer.allocUnsafeSlow((end - start) * 2);
  frame.write(value.slice(start, end), 'utf16le');
  const complete = end === value.length;
  if (complete) {
    text.index += 1;
    text.offset = 0;
  } else text.offset = end;
  return { frame, textPart: complete ? 'last' : 'more', commandComplete: false };
}

function protocolError() {
  return Object.assign(new Error('Entry storage text frames are out of sequence'), {
    code: 'ENTRY_STORAGE_PROTOCOL_ERROR'
  });
}

function acceptTextFrame(write, frame, part) {
  if (frame.length % 2 || write.frames?.length || !['more', 'last'].includes(part)) throw protocolError();
  write.textParts ||= [];
  write.textParts.push(frame.toString('utf16le'));
  if (part === 'last') {
    write.textValues ||= [];
    write.textValues.push(write.textParts.join(''));
    write.textParts = [];
  }
}

function restoreTextFields(write, decoded) {
  const fields = decoded.fields || [];
  const values = write.textValues || [];
  if (write.textParts?.length || fields.length !== values.length) throw protocolError();
  for (let index = 0; index < fields.length; index += 1) {
    const [owner, key] = fields[index];
    if (!owner || !Object.hasOwn(owner, key) || owner[key] !== null) throw protocolError();
    owner[key] = values[index];
  }
  write.textValues = null;
}

module.exports = { MIN_TEXT_UNITS, prepareTextFrames, nextTextFrame, acceptTextFrame, restoreTextFields };
