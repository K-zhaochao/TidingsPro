function platformCapabilities(platform = process.platform) {
  const os = String(platform || process.platform);
  const isMac = os === 'darwin';
  return {
    os,
    isMac,
    isWindows: os === 'win32',
    dockBadge: isMac
  };
}

module.exports = { platformCapabilities };
