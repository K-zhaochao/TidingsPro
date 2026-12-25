const NON_BYTE_STRING = /[^\u0000-\u00ff]+/gu;

function encodeNonByteString(value) {
  return value.replace(NON_BYTE_STRING, (part) => Buffer.from(part, 'utf8')
    .toString('hex').replace(/../g, (byte) => `%${byte.toUpperCase()}`));
}

function installElectronResponseHeaderGuard(proxySession, onSanitized = () => {}) {
  proxySession.webRequest.onHeadersReceived((details, callback) => {
    const original = details.responseHeaders;
    if (!original) return callback({});
    let sanitized = null;
    const changed = [];
    for (const [name, values] of Object.entries(original)) {
      const next = values.map((value) => encodeNonByteString(value));
      if (next.some((value, index) => value !== values[index])) {
        sanitized ||= { ...original };
        sanitized[name] = next;
        changed.push(name);
      }
    }
    callback(sanitized ? { responseHeaders: sanitized } : {});
    if (changed.length) {
      try {
        onSanitized({ host: new URL(details.url).host, headers: changed });
      } catch {}
    }
  });
}

function isRecoverableElectronFetchHeaderError(error) {
  return error instanceof TypeError
    && /Cannot convert argument to a ByteString/.test(error.message)
    && /at Headers\.set \(node:internal\/deps\/undici\//.test(error.stack)
    && /at ClientRequest\..*\(node:electron\/js2c\/browser_init:/.test(error.stack);
}

module.exports = { installElectronResponseHeaderGuard, isRecoverableElectronFetchHeaderError };
