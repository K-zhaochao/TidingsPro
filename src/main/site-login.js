const { randomUUID } = require('node:crypto');
const { denySessionPermissions } = require('./window-security');
const { inspectTarget, derivedPublicPolicy } = require('./network-policy');

const failure = code => Object.assign(new Error(code), { code });

// Start a new, memory-only browser for one interactive sign-in. Never use the
// reader's browser session, read a password, or expose cookies to the renderer.
async function signIn(url, { parent, chinese, signal }) {
  const { BrowserWindow, dialog, session } = require('electron');
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password) throw failure('FEED_ACCESS_HTTPS');
  const inspected = await inspectTarget(target.href, derivedPublicPolicy(), { signal, allowSystemProxy: true });
  if (signal?.aborted || parent?.isDestroyed()) throw failure('FEED_ACCESS_CANCELLED');
  const isolated = session.fromPartition(`feed-login-${randomUUID()}`, { cache: false });
  if (inspected.proxyDnsOnly && !/\b(?:PROXY|HTTPS|SOCKS[45]?)\s/i.test(await isolated.resolveProxy(target.origin))) {
    throw failure('FEED_LOGIN_UNAVAILABLE');
  }
  if (signal?.aborted || parent?.isDestroyed()) throw failure('FEED_ACCESS_CANCELLED');
  denySessionPermissions(isolated);
  isolated.on('will-download', event => event.preventDefault());
  const sameOrigin = value => {
    try {
      const next = new URL(value);
      return next.origin === target.origin && !next.username && !next.password && next.protocol === 'https:';
    } catch { return false; }
  };
  isolated.webRequest.onBeforeRequest((details, callback) => {
    const allowed = details.resourceType === 'mainFrame' ? sameOrigin(details.url)
      : /^(https:|data:|blob:)/i.test(details.url);
    callback({ cancel: !allowed });
  });
  const title = chinese ? `登录 ${target.host} · 完成后关闭此窗口` : `Sign in to ${target.host} · Close when done`;
  const win = new BrowserWindow({
    parent, modal: !!parent, title, width: 900, height: 740, autoHideMenuBar: true,
    webPreferences: {
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, webviewTag: false, devTools: false, safeDialogs: true
    }
  });
  win.removeMenu();
  win.on('page-title-updated', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, next) => { if (!sameOrigin(next)) event.preventDefault(); });
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  return new Promise((resolve, reject) => {
    let confirming = false;
    let done = false;
    const finish = (error, cookies) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', cancel);
      if (!win.isDestroyed()) win.destroy();
      isolated.clearStorageData().catch(() => {});
      if (error) reject(error);
      else resolve(cookies);
    };
    const cancel = () => finish(failure('FEED_ACCESS_CANCELLED'));
    signal?.addEventListener('abort', cancel, { once: true });
    win.once('closed', cancel);
    win.on('close', async event => {
      if (done) return;
      event.preventDefault();
      if (confirming) return;
      confirming = true;
      try {
        const { response } = await dialog.showMessageBox(win, {
          type: 'question', defaultId: 0, cancelId: 0,
          buttons: chinese ? ['取消授权', '继续登录', '授权此订阅'] : ['Cancel', 'Keep signing in', 'Authorize feed'],
          message: chinese ? `已在 ${target.host} 完成登录？` : `Signed in to ${target.host}?`,
          detail: chinese ? '只将本窗口中适用于该订阅的登录凭据用于同站刷新。你可以随时在“设置 → 订阅源”中撤销授权。'
            : 'Use this window’s site session only for this subscription. You can revoke access in feed settings.'
        });
        if (done || response === 0) return cancel();
        if (response !== 2) return;
        const cookies = await isolated.cookies.get({ url: target.href });
        if (!cookies.length) return finish(failure('FEED_LOGIN_REQUIRED'));
        finish(null, cookies.map(({ name, value, path, expirationDate }) => ({ name, value, path, expirationDate })));
      } catch { finish(failure('FEED_LOGIN_REQUIRED')); }
      finally { confirming = false; }
    });
    win.loadURL(new URL(target.origin === 'https://linux.do' ? '/login' : '/', target.origin).href)
      .catch(error => { if (error.code !== 'ERR_ABORTED') finish(failure('FEED_LOGIN_UNAVAILABLE')); });
  });
}

module.exports = { signIn };
