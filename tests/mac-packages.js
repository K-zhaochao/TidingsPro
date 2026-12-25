const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync: run } = require('node:child_process');
const { version } = require('../package.json');

const folder = process.argv[2];
assert(folder, 'Pass the output directory from npm run build.');
const expected = {
  [`Tidings-${version}-macOS-Apple-Silicon-arm64.zip`]: 'arm64',
  [`Tidings-${version}-macOS-Intel-x64.zip`]: 'x86_64'
};
assert.deepEqual(fs.readdirSync(folder).filter(f => f.endsWith('.zip')).sort(), Object.keys(expected));
for (const [name, arch] of Object.entries(expected)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-package-'));
  try {
    const zip = path.resolve(folder, name);
    const app = path.join(dir, 'Tidings.app');
    run('ditto', ['-x', '-k', zip, dir]);
    run('codesign', ['--verify', '--deep', '--strict', app]);
    const payload = path.join(app, 'Contents', 'Resources', 'app');
    const expectedFiles = fs.readFileSync('build-files.txt', 'utf8').trim().split(/\r?\n/);
    const actualFiles = fs.readdirSync(payload, { recursive: true })
      .filter(name => !name.startsWith('node_modules/') && !fs.lstatSync(path.join(payload, name)).isDirectory());
    assert.deepEqual(actualFiles.sort(), expectedFiles.sort());
    for (const name of expectedFiles) {
      assert.ok(fs.readFileSync(path.join(payload, name)).equals(fs.readFileSync(name)), name);
    }
    const files = run('find', [app, '-type', 'f', '-exec', 'file', '-N', '{}', '+'], { encoding: 'utf8' });
    const binaries = files.split('\n').filter(line => line.includes(': Mach-O ')).map(line => line.split(': Mach-O ')[0]);
    assert(binaries.includes(path.join(app, 'Contents/MacOS/Tidings')));
    assert(binaries.some(file => file.endsWith('/Electron Framework')));
    for (const file of binaries) {
      assert.equal(run('lipo', ['-archs', file], { encoding: 'utf8' }).trim(), arch, file);
    }
    console.log(name, fs.statSync(zip).size, 'bytes,', binaries.length, 'binaries:', arch);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
