const iconv = require('iconv-lite');

const TEXT_ENCODING_SNIFF_BYTES = 4096;

function declaredHttpCharset(contentType = '') {
  const match = String(contentType).match(/(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i);
  return String(match?.[1] || match?.[2] || match?.[3] || '').trim();
}

function declaredXmlCharset(buffer) {
  const sample = buffer.subarray(0, TEXT_ENCODING_SNIFF_BYTES).toString('latin1');
  const match = sample.match(/^\s*<\?xml\b[^>]*\bencoding\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
  return String(match?.[1] || match?.[2] || '').trim();
}

function bomCharset(buffer) {
  if (buffer.length >= 4 && buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0xfe && buffer[3] === 0xff) return 'utf-32be';
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xfe && buffer[2] === 0x00 && buffer[3] === 0x00) return 'utf-32le';
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return 'utf-8';
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return 'utf-16be';
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return 'utf-16le';
  if (buffer.length >= 4 && buffer[0] === 0x00 && buffer[1] === 0x3c && buffer[2] === 0x00 && buffer[3] === 0x3f) return 'utf-16be';
  if (buffer.length >= 4 && buffer[0] === 0x3c && buffer[1] === 0x00 && buffer[2] === 0x3f && buffer[3] === 0x00) return 'utf-16le';
  return '';
}

function decodeTextBuffer(value, contentType = '') {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value || '');
  const candidates = [
    bomCharset(buffer),
    declaredHttpCharset(contentType),
    declaredXmlCharset(buffer),
    'utf-8'
  ];
  const charset = candidates.find((candidate) => candidate && candidate.length <= 64 && iconv.encodingExists(candidate)) || 'utf-8';
  return { charset: charset.toLowerCase(), text: iconv.decode(buffer, charset) };
}

module.exports = { decodeTextBuffer };
