const fs = require('node:fs');
const path = require('node:path');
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

module.exports = { writeWindowsResources };
