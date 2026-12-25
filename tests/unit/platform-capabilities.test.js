const test = require('node:test');
const assert = require('node:assert/strict');
const { platformCapabilities } = require('../../src/shared/platform-capabilities');

test('exposes macOS-only capabilities without weakening Windows boundaries', () => {
  assert.deepEqual(platformCapabilities('darwin'), {
    os: 'darwin',
    isMac: true,
    isWindows: false,
    dockBadge: true
  });
  assert.deepEqual(platformCapabilities('win32'), {
    os: 'win32',
    isMac: false,
    isWindows: true,
    dockBadge: false
  });
});
