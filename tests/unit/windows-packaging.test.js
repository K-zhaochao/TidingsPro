const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findCompiler } = require('../../packaging/windows-resources');

test('Windows installer requires x64 and a known absolute Inno Setup path', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'Tidings 编译 '));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const perUser = path.join(temp, 'Programs', 'Inno Setup 6', 'ISCC.exe');
  const system = path.join(temp, 'Inno Setup 6', 'ISCC.exe');
  const env = { LOCALAPPDATA: temp, 'ProgramFiles(x86)': temp };
  assert.throws(() => findCompiler(env, 'arm64'), /x64/);
  assert.throws(() => findCompiler(env, 'x64'), /ISCC_PATH/);
  for (const file of [perUser, system]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    assert.equal(findCompiler(env, 'x64'), file);
  }
  assert.equal(findCompiler({ ...env, ISCC_PATH: perUser }, 'x64'), perUser);
  for (const invalid of [temp, 'ISCC.exe', path.join(temp, 'missing.exe')]) {
    assert.throws(() => findCompiler({ ...env, ISCC_PATH: invalid }, 'x64'), /ISCC_PATH/);
  }
});

test('installer compiles the current staged app and checksums only that version', async (t) => {
  const { compileInstaller } = require('../../packaging/windows-resources');
  const { version } = require('../../package.json');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'Tidings 发布 '));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const bundle = path.join(out, 'reader-current', 'Tidings');
  const old = path.join(out, 'reader-old', 'Tidings');
  for (const dir of [bundle, old]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(out, 'previous-Setup.exe'), 'old');
  const name = 'TidingsPro-' + version + '-Windows-x64-Setup.exe';
  const expected = path.join(out, name);
  const compiler = path.join(out, 'Inno Setup 6', 'ISCC.exe');
  t.mock.method(require('node:child_process'), 'execFileSync', (program, args) => {
    assert.equal(program, compiler);
    assert.deepEqual(args, ['/Qp', '/O' + out, '/DAppVersion=' + version, '/DBundle=' + bundle,
      path.resolve(__dirname, '../../packaging/windows.iss')]);
    fs.writeFileSync(expected, 'abc');
  });
  assert.equal(await compileInstaller(compiler, bundle, out), expected);
  const manifest = fs.readFileSync(path.join(out, 'SHA256SUMS.txt'), 'ascii');
  assert.equal(manifest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  ' + name + '\n');
});
