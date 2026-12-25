const test = require('node:test');
const assert = require('node:assert/strict');
const {
  installElectronResponseHeaderGuard,
  isRecoverableElectronFetchHeaderError
} = require('../../src/main/electron-response-headers');

test('sanitizes a non-ByteString response header before Electron constructs Headers', () => {
  let listener;
  const webRequest = { onHeadersReceived(callback) { listener = callback; } };
  const changed = [];
  installElectronResponseHeaderGuard({ webRequest }, (event) => changed.push(event));

  let result;
  listener({
    url: 'https://example.com/private?token=secret',
    responseHeaders: {
      'Content-Disposition': ['attachment; filename="每分钟.xml"'],
      'Content-Type': ['application/xml; charset=utf-8'],
      'Set-Cookie': ['sid=abc']
    }
  }, (value) => { result = value; });

  const headers = new Headers();
  for (const [name, values] of Object.entries(result.responseHeaders)) {
    for (const value of values) headers.append(name, value);
  }
  assert.match(headers.get('content-disposition'), /%E5%88%86/);
  assert.equal(headers.get('content-type'), 'application/xml; charset=utf-8');
  assert.deepEqual(result.responseHeaders['Set-Cookie'], ['sid=abc']);
  assert.deepEqual(changed, [{ host: 'example.com', headers: ['Content-Disposition'] }]);
});

test('leaves valid responses untouched', () => {
  let listener;
  installElectronResponseHeaderGuard({ webRequest: { onHeadersReceived(callback) { listener = callback; } } });
  let result;
  listener({ responseHeaders: { ETag: ['"caf\u00e9"'] } }, (value) => { result = value; });
  assert.deepEqual(result, {});
});

test('only classifies Electron response header ByteString failures as recoverable', () => {
  const error = new TypeError('Cannot convert argument to a ByteString because the character at index 18 has a value of 20998 which is greater than 255.');
  error.stack += '\n at Headers.set (node:internal/deps/undici/undici:11418:35)\n at ClientRequest.<anonymous> (node:electron/js2c/browser_init:2:55558)';
  assert.equal(isRecoverableElectronFetchHeaderError(error), true);
  assert.equal(isRecoverableElectronFetchHeaderError(new TypeError(error.message)), false);
  assert.equal(isRecoverableElectronFetchHeaderError(new Error('database write failed')), false);
});
