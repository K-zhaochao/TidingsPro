// Windows preflight only. The candidate is not public yet, so provide its
// metadata and bytes locally. Run the same cache, verification and launch
// code as an opt-in automatic update, then wait for the real installer.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { WindowsUpdater, launchInstaller } = require('../src/main/windows-updater');
const { installerName, installerUrl } = require('../src/main/windows-release');
const { version } = require('../package.json');

async function main() {
  assert.equal(process.platform, 'win32');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  const { RUNNER_TEMP, UPGRADE_FROM, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
  assert.ok(UPGRADE_FROM && path.isAbsolute(RUNNER_TEMP));
  const executable = path.join(RUNNER_TEMP, 'Tidings 测试', 'Tidings.exe');
  const dataDir = path.join(RUNNER_TEMP, `测试阅读库 ${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`);
  assert.ok(fs.statSync(executable).isFile());
  assert.ok(fs.statSync(path.join(dataDir, 'tidings-data.json')).isFile());
  const name = installerName(version);
  const installer = path.join(__dirname, '..', 'dist', name);
  const sha256 = fs.readFileSync(path.join(path.dirname(installer), 'SHA256SUMS.txt'), 'ascii').trim().split('  ')[0];
  const url = installerUrl(version, false);
  const metadata = {
    tag_name: 'v' + version, draft: false, prerelease: false,
    assets: [{ name, size: fs.statSync(installer).size, digest: 'sha256:' + sha256, browser_download_url: url }]
  };
  const updater = new WindowsUpdater({
    currentVersion: UPGRADE_FROM, dataDir,
    open: async (target) => {
      if (target === url) return { status: 200, body: fs.createReadStream(installer) };
      assert.equal(target, 'https://api.github.com/repos/K-zhaochao/TidingsPro/releases/latest');
      return { status: 200, body: Readable.from([Buffer.from(JSON.stringify(metadata))]) };
    },
    launch: async (file, automatic) => {
      assert.equal(file, path.join(dataDir, 'windows-updates', name));
      assert.equal(automatic, true);
      const child = await launchInstaller(file, automatic, executable);
      child.ref();
      const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(90000) });
      assert.equal(code, 0, 'Inno Setup upgrade failed');
    }
  });
  updater.configure({ mode: 'install', route: 'official' });
  const state = await updater.check();
  assert.equal(state.status, 'ready', JSON.stringify(state));
  updater.beginShutdown();
  assert.equal(await updater.afterDurableShutdown(), true);
  console.log('Verified automatic installation with local release data and Inno Setup', UPGRADE_FROM, '->', version);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
