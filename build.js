const fs = require('node:fs');
const path = require('node:path');
const { execFileSync: run } = require('node:child_process');
const { version } = require('./package.json');
const mac = process.platform === 'darwin';
if (!mac && process.platform !== 'win32') throw Error('Build on macOS or Windows.');
const macTargets = { arm64: 'Apple-Silicon', x64: 'Intel' };
const requested = process.argv[2];
const installer = !mac && requested === '--installer';
if (requested && !installer && (!mac || !Object.hasOwn(macTargets, requested))) {
  throw Error('Use arm64 or x64 on macOS, or --installer on Windows x64.');
}
const compiler = installer ? require('./packaging/windows-resources').findCompiler() : null;
const out = path.resolve('dist');
fs.mkdirSync(out, { recursive: true });
const staging = fs.mkdtempSync(path.join(out, 'reader-'));

// A checkout may contain local feeds, credentials or editor backups.
const appFiles = fs.readFileSync('build-files.txt', 'utf8').trim().split(/\r?\n/);
for (const name of appFiles) {
  if (!/^[\w-][\w.-]*(\/[\w-][\w.-]*)*$/.test(name)) throw Error('Invalid build path');
  for (let part = name; part !== '.'; part = path.dirname(part)) {
    const stat = fs.lstatSync(part);
    if (part === name ? !stat.isFile() : !stat.isDirectory()) throw Error(`Unsafe build path: ${name}`);
  }
}

function installApp(resources, app = path.join(resources, 'app')) {
  fs.unlinkSync(path.join(resources, 'default_app.asar'));
  fs.mkdirSync(app);
  for (const name of appFiles) {
    const target = path.join(app, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(name, target);
  }
  run(process.execPath, [process.env.npm_execpath,'ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund',
    '--registry=https://registry.npmjs.org'], {cwd:app,stdio:'inherit'});
}

async function buildMac(arch) {
  const { downloadArtifact } = require('@electron/get');
  const archive = await downloadArtifact({
    version: require('electron/package.json').version,
    checksums: require('./node_modules/electron/checksums.json'),
    artifactName: 'electron', platform: 'darwin', arch
  });
  const dist = path.join(staging, arch);
  const bundle = path.join(dist, 'Tidings.app');
  const resources = path.join(bundle, 'Contents', 'Resources');
  run('ditto', ['-x', '-k', archive, dist]);
  fs.renameSync(path.join(dist, 'Electron.app'), bundle);
  const plist = path.join(bundle, 'Contents', 'Info.plist');
  for (const [key, value] of Object.entries({
    CFBundleExecutable: 'Tidings', CFBundleName: 'Tidings', CFBundleDisplayName: 'Tidings', CFBundleIdentifier: 'org.tidings.reader',
    CFBundleShortVersionString: version, CFBundleVersion: version
  })) run('plutil', ['-replace', key, '-string', value, plist]);
  run('plutil', ['-remove', 'ElectronAsarIntegrity', plist]);
  const macOS = path.join(bundle, 'Contents', 'MacOS');
  fs.renameSync(path.join(macOS, 'Electron'), path.join(macOS, 'Tidings'));
  const frameworks = path.join(bundle, 'Contents', 'Frameworks');
  for (const file of fs.readdirSync(frameworks).filter(name => name.endsWith('.app'))) {
    const oldName = path.basename(file, '.app');
    const name = oldName.replace(/^Electron/, 'Tidings');
    const helper = path.join(frameworks, file);
    const info = path.join(helper, 'Contents', 'Info.plist');
    const bin = path.join(helper, 'Contents', 'MacOS');
    run('plutil', ['-replace', 'CFBundleIdentifier', '-string', 'org.tidings.reader.helper', info]);
    run('plutil', ['-replace', 'CFBundleName', '-string', name, info]);
    run('plutil', ['-replace', 'CFBundleExecutable', '-string', name, info]);
    fs.renameSync(path.join(bin, oldName), path.join(bin, name));
    fs.renameSync(helper, path.join(frameworks, name + '.app'));
  }
  const icons = path.join(staging, 'reader.iconset');
  fs.mkdirSync(icons);
  for (const size of [16,32,128,256,512]) {
    for (const scale of [1,2]) {
      const file = 'icon_' + size + 'x' + size + (scale === 2 ? '@2x' : '') + '.png';
      run('sips', ['-Z', String(size * scale), 'src/main/assets/icon.png', '--out', path.join(icons, file)]);
    }
  }
  run('iconutil', ['-c', 'icns', icons, '-o', path.join(resources, 'electron.icns')]);
  fs.rmSync(icons, {recursive:true});
  for (const name of ['LICENSE', 'LICENSES.chromium.html']) fs.copyFileSync(path.join(dist,name),path.join(resources,name));
  installApp(resources);
  const expected = arch === 'x64' ? 'x86_64' : 'arm64';
  for (const file of [path.join(macOS, 'Tidings'), path.join(frameworks, 'Electron Framework.framework', 'Electron Framework')]) {
    const actual = run('lipo', ['-archs', file], { encoding: 'utf8' }).trim();
    if (actual !== expected) throw Error(`Expected ${expected}, found ${actual} in ${file}`);
  }
  for (const name of fs.readdirSync(frameworks)) {
    if (/\.(app|framework)$/.test(name)) {
      run('codesign', ['--force', '--deep', '--sign', '-', path.join(frameworks, name)]);
    }
  }
  run('codesign', ['--force', '--sign', '-', bundle]);
  run('codesign', ['--verify', '--deep', '--strict', bundle]);
  const zip = path.join(staging, `Tidings-${version}-macOS-${macTargets[arch]}-${arch}.zip`);
  run('ditto', ['-c', '-k', '--norsrc', '--noextattr', '--noacl', '--zlibCompressionLevel', '9', '--keepParent', bundle, zip]);
  fs.rmSync(dist, { recursive: true });
  console.log(path.relative(process.cwd(), zip));
}

async function build() {
  if (mac) {
    for (const arch of requested ? [requested] : Object.keys(macTargets)) await buildMac(arch);
    return;
  }
  require('electron');
  const bundle = path.join(staging, 'Tidings');
  fs.cpSync(path.resolve('node_modules/electron/dist'), bundle, { recursive: true });
  fs.renameSync(path.join(bundle, 'electron.exe'), path.join(bundle, 'Tidings.exe'));
  // Keep thousands of small JavaScript and license files together. Stage
  // outside the shipped bundle so the archive is the only application copy.
  const { createPackageWithOptions, statFile } = await import('@electron/asar');
  const resources = path.join(bundle, 'resources');
  const app = path.join(staging, 'app');
  const archive = path.join(resources, 'app.asar');
  installApp(resources, app);
  await createPackageWithOptions(app, archive, { dot: false });
  for (const name of [...appFiles, 'node_modules/rss-parser/package.json', 'node_modules/markdown-it/package.json', 'node_modules/pinyin-pro/package.json']) {
    const entry = statFile(archive, path.normalize(name));
    if (!entry?.size || !entry.integrity?.hash) throw Error(`Missing or unverified archive entry: ${name}`);
  }
  fs.rmSync(app, { recursive: true });
  await require('./packaging/windows-resources').writeWindowsResources(bundle);
  console.log(path.relative(process.cwd(), bundle));
  if (installer) {
    const file = await require('./packaging/windows-resources').compileInstaller(compiler, bundle, out);
    console.log(path.relative(process.cwd(), file));
  }
}

build().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
