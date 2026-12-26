const { _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore } = require('../../src/main/store');

function fromCommandLine() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--installed' || !path.isAbsolute(args[1]))) {
    throw new Error('Use --installed with the absolute path to the installed application executable');
  }
  return (prefix, seed, measure) => withDesktop(prefix, seed, measure, args[1]);
}

async function withDesktop(prefix, seed, measure, executablePath, locale) {
  if (executablePath && !path.isAbsolute(executablePath)) throw new Error('Expected an absolute application path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let app;
  try {
    const store = new JsonStore(dataDir, { initialLocale: locale || 'zh-CN' });
    try {
      store.load();
      await seed(store);
    } finally {
      // An open SQLite file can prevent cleanup on Windows.
      clearTimeout(store.cacheEnforcementTimer);
      store.entryStateDb?.close();
    }
    const env = { ...process.env, TIDINGS_DATA_DIR: dataDir, TIDINGS_DISABLE_AUTO_REFRESH: '1' };
    if (locale) env.TIDINGS_UI_LOCALE = locale;
    if (executablePath) {
      delete env.TIDINGS_ENABLE_TEST_API;
      app = await electron.launch({ executablePath, cwd: path.dirname(executablePath), env, timeout: 45000 });
      const info = await app.evaluate(({ app }) => ({
        packaged: app.isPackaged, version: app.getVersion(), profile: app.getPath('userData')
      }));
      if (!info.packaged || path.relative(dataDir, info.profile) !== '') {
        throw new Error('Expected a packaged application with an isolated test library');
      }
      console.error('Testing installed TidingsPro', info.version, prefix);
    } else {
      env.TIDINGS_ENABLE_TEST_API = '1';
      app = await electron.launch({ args: ['.'], env });
    }
    return await measure(await app.firstWindow());
  } finally {
    try { await app?.close(); } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

module.exports = { withDesktop, fromCommandLine };
