function testApiEnabled(env = process.env, runtime = {}) {
  if (runtime.isPackaged === true || env.NODE_ENV === 'production') return false;
  return env.TIDINGS_ENABLE_TEST_API === '1';
}

module.exports = { testApiEnabled };
