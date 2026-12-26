const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createHash } = require('node:crypto');
const { Data, NtExecutable, NtExecutableResource, Resource } = require('resedit');
const { version } = require('../package.json');

async function writeWindowsResources(bundle) {
  const { default: pngToIco } = await import('png-to-ico');
  const icon = await pngToIco(path.join(__dirname, '../src/main/assets/dock-icon.png'));
  fs.writeFileSync(path.join(bundle, 'Tidings.ico'), icon);
  const executable = path.join(bundle, 'Tidings.exe');
  // This is a new unsigned application built from the Electron distribution.
  const exe = NtExecutable.from(fs.readFileSync(executable), { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
  const info = Resource.VersionInfo.fromEntries(resources.entries);
  if (!groups.length || !info.length) throw Error('Missing Electron icon or version resources');
  const images = Data.IconFile.from(icon).icons.map((item) => item.data);
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, groups[0].id, groups[0].lang, images);
  for (const vi of info) {
    vi.setFileVersion(version);
    vi.setProductVersion(version);
    for (const lang of vi.getAllLanguagesForStringValues()) {
      vi.setStringValues(lang, {
        FileDescription: 'TidingsPro',
        FileVersion: version,
        InternalName: 'TidingsPro',
        OriginalFilename: 'Tidings.exe',
        ProductName: 'TidingsPro',
        ProductVersion: version,
        CompanyName: 'TidingsPro contributors',
        LegalCopyright: 'Copyright 2026 Fuxiao (fuxiaoai) and contributors'
      });
    }
    vi.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(exe);
  fs.writeFileSync(executable, Buffer.from(exe.generate()));
}

function findCompiler(env = process.env, arch = process.arch) {
  if (arch !== 'x64') throw Error('Build the Windows x64 installer with x64 Node.js.');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid installer version');
  const candidates = env.ISCC_PATH ? [env.ISCC_PATH] : [
    env['ProgramFiles(x86)'], env.ProgramFiles,
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')
  ].filter(Boolean).map((base) => path.join(base, 'Inno Setup 6', 'ISCC.exe'));
  const compiler = candidates.find((file) =>
    path.isAbsolute(file) && fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!compiler) throw Error('Install Inno Setup 6 or set ISCC_PATH to the full path of ISCC.exe.');
  return compiler;
}

async function compileInstaller(compiler, bundle, out) {
  // Use this specific staging directory, even if dist contains older builds.
  childProcess.execFileSync(compiler, ['/Qp', '/O' + out, '/DAppVersion=' + version, '/DBundle=' + bundle,
    path.join(__dirname, 'windows.iss')], { stdio: 'inherit' });
  const name = 'TidingsPro-' + version + '-Windows-x64-Setup.exe';
  const file = path.join(out, name);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  fs.writeFileSync(path.join(out, 'SHA256SUMS.txt'), hash.digest('hex') + '  ' + name + '\n', 'ascii');
  return file;
}

module.exports = { writeWindowsResources, findCompiler, compileInstaller };
