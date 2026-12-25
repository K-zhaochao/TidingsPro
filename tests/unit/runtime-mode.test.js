const test = require('node:test');
const assert = require('node:assert/strict');
const { testApiEnabled } = require('../../src/main/runtime-mode');

test('test APIs remain unavailable in packaged and production builds', () => {
  assert.equal(testApiEnabled({ TIDINGS_ENABLE_TEST_API: '1' }, { isPackaged: true }), false);
  assert.equal(testApiEnabled({ NODE_ENV: 'production', TIDINGS_ENABLE_TEST_API: '1' }), false);
  assert.equal(testApiEnabled({ TIDINGS_ENABLE_TEST_API: '1' }, { isPackaged: false }), true);
  assert.equal(testApiEnabled({}, { isPackaged: false }), false);
});
