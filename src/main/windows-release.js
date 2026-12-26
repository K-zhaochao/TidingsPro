// Release metadata and checksums always come from GitHub. A user-selected
// relay can transport the installer bytes only, never a URL or a trust anchor.
const REPO = 'K-zhaochao/TidingsPro';
const RELEASES = `https://github.com/${REPO}/releases`;
const API = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELAY = 'https://gh-proxy.com/';
const MAX_INSTALLER_BYTES = 256 * 1024 * 1024;
const STABLE = /^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})$/;
const ASSET_HOSTS = new Set(['api.github.com', 'github.com', 'objects.githubusercontent.com',
  'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com']);

function updateError(code) {
  return Object.assign(new Error(code), { code });
}

function validTarget(value, accelerated = false) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash
      && (ASSET_HOSTS.has(url.hostname) || (accelerated && url.origin === new URL(RELAY).origin));
  } catch {
    return false;
  }
}

// Electron's network service respects the system proxy and certificate store.
// Its request API exposes redirects before following them and streams the body.
function electronReleaseTransport(net, session) {
  return (url, { signal, accelerated = false }) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (!validTarget(url, accelerated)) throw updateError('UPDATE_LOCATION');
    const request = net.request({
      url, session, method: 'GET', redirect: 'manual', useSessionCookies: false, credentials: 'omit'
    });
    let redirects = 0;
    let response;
    const detach = () => signal.removeEventListener('abort', abort);
    const fail = (error) => {
      detach();
      if (response) response.destroy(error);
      reject(error);
    };
    const abort = () => {
      fail(signal.reason || updateError('UPDATE_CANCELED'));
      request.abort();
    };
    signal.addEventListener('abort', abort, { once: true });
    request.on('error', fail);
    request.on('login', (_auth, callback) => callback());
    request.on('redirect', (_status, method, location) => {
      if (++redirects > 6 || method !== 'GET' || !validTarget(location, accelerated)) {
        fail(updateError('UPDATE_LOCATION'));
        request.abort();
        return;
      }
      request.followRedirect();
    });
    request.once('response', (message) => {
      response = message;
      message.once('end', detach);
      message.once('close', detach);
      message.on('error', detach);
      resolve({ status: message.statusCode, body: message });
    });
    request.setHeader('User-Agent', 'TidingsPro-Windows-Updater');
    request.setHeader('Accept', url === API ? 'application/vnd.github+json' : 'application/octet-stream');
    request.setHeader('Cache-Control', 'no-cache');
    request.end();
  });
}

function compareVersions(a, b) {
  if (!STABLE.test(a) || !STABLE.test(b)) throw updateError('UPDATE_METADATA');
  const parts = b.split('.');
  for (const [i, value] of a.split('.').entries()) {
    const delta = Number(value) - Number(parts[i]);
    if (delta) return Math.sign(delta);
  }
  return 0;
}

function installerName(version) {
  if (!STABLE.test(version)) throw updateError('UPDATE_METADATA');
  return `TidingsPro-${version}-Windows-x64-Setup.exe`;
}

function releaseFromChecksum(text, expectedVersion) {
  const parts = /^([a-f\d]{64}) [ *]TidingsPro-(\d+\.\d+\.\d+)-Windows-x64-Setup\.exe$/i.exec(text.trim());
  if (!parts || (expectedVersion && parts[2] !== expectedVersion)) throw updateError('UPDATE_METADATA');
  const version = parts[2];
  const name = installerName(version);
  if (!text.trim().endsWith(name)) throw updateError('UPDATE_METADATA');
  return { version, name, sha256: parts[1].toLowerCase(), size: 0 };
}

async function releaseText(open, url, signal, limit) {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(14000)]);
  const { status, body } = await open(url, { signal: budget });
  if (status !== 200) {
    body.destroy?.();
    throw updateError('UPDATE_OFFLINE');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of body) {
    budget.throwIfAborted();
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw updateError('UPDATE_METADATA');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function latestRelease(open, signal) {
  let text;
  try {
    text = await releaseText(open, API, signal, 1024 * 1024);
  } catch (error) {
    signal.throwIfAborted();
    if (['UPDATE_METADATA', 'UPDATE_LOCATION'].includes(error.code)) throw error;
    // GitHub's unauthenticated API can be rate limited on a shared network.
    // Use the official latest-release checksum, never a mirror response.
    const sums = await releaseText(open, `${RELEASES}/latest/download/SHA256SUMS.txt`, signal, 2048);
    return releaseFromChecksum(sums);
  }
  let release;
  try { release = JSON.parse(text); } catch { throw updateError('UPDATE_METADATA'); }
  const tag = release?.tag_name;
  if (typeof tag !== 'string' || !tag.startsWith('v') || release.draft !== false
      || release.prerelease !== false || !Array.isArray(release.assets)) throw updateError('UPDATE_METADATA');
  const version = tag.slice(1);
  const name = installerName(version);
  const assets = release.assets.filter((asset) => asset?.name === name);
  const asset = assets[0];
  if (assets.length !== 1 || asset.browser_download_url !== `${RELEASES}/download/${tag}/${name}`
      || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_INSTALLER_BYTES) {
    throw updateError('UPDATE_METADATA');
  }
  let sha256;
  if (asset.digest == null) {
    const sums = await releaseText(open, `${RELEASES}/download/${tag}/SHA256SUMS.txt`, signal, 2048);
    sha256 = releaseFromChecksum(sums, version).sha256;
  } else {
    if (typeof asset.digest !== 'string' || !/^sha256:[a-f\d]{64}$/i.test(asset.digest)) throw updateError('UPDATE_METADATA');
    sha256 = asset.digest.slice(7).toLowerCase();
  }
  return { version, name, sha256, size: asset.size };
}

function installerUrl(version, accelerated) {
  return `${accelerated ? RELAY : ''}${RELEASES}/download/v${version}/${installerName(version)}`;
}

module.exports = {
  MAX_INSTALLER_BYTES, compareVersions, installerName, installerUrl,
  electronReleaseTransport, latestRelease, updateError, validTarget
};
