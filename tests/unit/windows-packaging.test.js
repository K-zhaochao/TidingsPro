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

test('Windows ASAR integrity covers the archive header and changes with equal-size content', async (t) => {
  const { archiveIntegrity } = require('../../packaging/windows-resources');
  const { createPackage, getRawHeader } = await import('@electron/asar');
  const { createHash } = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Tidings 程序 '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(archiveIntegrity(dir), { code: 'ENOENT' });
  const source = path.join(dir, 'app');
  fs.mkdirSync(source);
  const build = async (value) => {
    const root = path.join(dir, 'build ' + value);
    const target = path.join(root, 'resources', 'app.asar');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(path.join(source, 'main.js'), value);
    await createPackage(source, target);
    const record = await archiveIntegrity(root);
    const { header, headerString } = getRawHeader(target);
    assert.equal(header.files['main.js'].integrity.hash, createHash('sha256').update(value).digest('hex'));
    assert.deepEqual(record, [{
      file: 'resources\\app.asar', alg: 'SHA256',
      value: createHash('sha256').update(headerString).digest('hex')
    }]);
    return record[0].value;
  };
  assert.notEqual(await build('one'), await build('two'));
});
