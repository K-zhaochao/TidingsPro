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
