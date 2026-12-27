const { app, BrowserWindow, screen, Menu, shell, protocol, powerMonitor, session, dialog, clipboard, nativeTheme, crashReporter } = require('electron');
const path = require('path');
const packageJson = require('./package.json');
const { loadWindowPlacement, rememberWindowPlacement } = require('./src/main/window-state');
const { StartupDiagnostics } = require('./src/main/startup-diagnostics');
const dataDir = path.resolve(process.env.TIDINGS_DATA_DIR || path.join(app.getPath('appData'), 'TidingsReader'));
require('node:fs').mkdirSync(dataDir, { recursive: true });
app.setPath('userData', dataDir);
app.setPath('sessionData', dataDir);
const startupDiagnostics = new StartupDiagnostics({
  app, crashReporter, dataDir, buildVersion: packageJson.build?.buildVersion
});
startupDiagnostics.startReporter();
const { TidingsService } = require('./src/main/app-service');
const { DailyRadarScheduler } = require('./src/main/daily-radar-scheduler');
const { registerIpc } = require('./src/main/ipc');
const { registerMediaProtocol } = require('./src/main/media-protocol');
const { configureSystemProxyTransport } = require('./src/main/network-policy');
const {
  installElectronResponseHeaderGuard,
  isRecoverableElectronFetchHeaderError
} = require('./src/main/electron-response-headers');
const {
  installReadableToWebGuard,
  observeElectronFetchResponse,
  responseStreamTracker
} = require('./src/main/response-stream-guard');
installReadableToWebGuard();
const { configureProviderFetch } = require('./src/main/ai-service');
const { createFatalErrorHandler } = require('./src/main/fatal-error-handler');
const { closeFeedParserPool } = require('./src/main/feed-parser-pool');
const { FeedNetworkClient } = require('./src/main/feed-network-client');
const { createAutomaticRefreshPump, AUTOMATIC_REFRESH_BATCH_SIZE } = require('./src/main/feed-refresh-scheduler');
const { createMainPerformanceMonitor } = require('./src/main/performance-monitor');
const { testApiEnabled } = require('./src/main/runtime-mode');
const { LogService } = require('./src/main/log-service');
const { DEFAULT_SHORTCUTS, matchesSpec } = require('./src/shared/shortcut-utils');
const {
  isExternalHttpUrl,
  matchesStoredWebviewUrl,
  matchesAllowedWebviewNavigation,
  isWechatVerificationNavigation,
  isTrustedRendererNavigation,
  hardenWebviewPreferences,
  denySessionPermissions,
  installRendererRequestGuard
} = require('./src/main/window-security');

const logService = new LogService(dataDir);
logService.startMaintenance();
let service = null;
let refreshTimer = null;
let startupRefreshTimer = null;
let automaticRefreshPump = null;
let automaticRefreshWake = null;
let automaticRefreshDrainTask = null;
// Delay before the first automatic full refresh after launch. Kept well past
// first paint so startup and the user's first interactions stay smooth.
const STARTUP_REFRESH_DELAY_MS = 4000;
const DUE_REFRESH_PUMP_MS = 60 * 1000;
let dailyRadarScheduler = null;
let windowsUpdater = null;
let feedNetworkClient = null;
let shutdownComplete = false;
let shutdownRequested = false;
const allowTestApi = testApiEnabled(process.env, { isPackaged: app.isPackaged === true });
const performanceMonitor = allowTestApi ? createMainPerformanceMonitor() : null;
const handleFatalError = createFatalErrorHandler({
  app,
  dialog,
  clipboard,
  dataDir,
  getLocale: () => service?.data?.settings?.general?.language || (app.getLocale?.() === 'zh-CN' ? 'zh-CN' : 'en-US'),
  getAppVersion: () => app.getVersion(),
  getRecentStreams: () => responseStreamTracker.formatRecent(),
  beforeExit: (options) => prepareShutdownForExit(options),
  logger: { error: (message) => logService.append('error', message) }
});

process.on('uncaughtException', (error) => {
  if (isRecoverableElectronFetchHeaderError(error)) {
    try { logService.error(error, { phase: 'electron-fetch-response-header' }); } catch {}
    return;
  }
  startupDiagnostics.mark('main-error');
  void handleFatalError(error, 'uncaughtException');
});
process.on('unhandledRejection', (error) => {
  startupDiagnostics.mark('main-error');
  void handleFatalError(error, 'unhandledRejection');
});

app.on('render-process-gone', (_event, _contents, details) => startupDiagnostics.recordProcessGone('renderer', details));
app.on('child-process-gone', (_event, details) => startupDiagnostics.recordProcessGone('child', details));

function handlePowerResume() {
  dailyRadarScheduler?.wake();
  automaticRefreshWake?.();
}

app.setName(process.platform === 'win32' ? 'TidingsPro' : 'Tidings');
if (process.platform === 'win32') app.setAppUserModelId('org.tidings.reader');
protocol.registerSchemesAsPrivileged([{
  scheme: 'tidings-media',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);

function menuCopy(key) {
  const locale = service.data?.settings?.general?.language === 'zh-CN' ? 'zh-CN' : 'en-US';
  const dict = {
    'zh-CN': {
      edit: '编辑',
      findInArticle: '在文章中查找'
    },
    'en-US': {
      edit: 'Edit',
      findInArticle: 'Find in Article'
    }
  };
  return dict[locale][key] || dict['en-US'][key] || key;
}

function openFindInFocusedWindow() {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed()) return;
  win.webContents.send('tidings:openFind');
}

function shortcutActionForInput(input = {}) {
  if (input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing || !service) return '';
  const event = {
    key: input.key,
    code: input.code,
    metaKey: !!input.meta,
    ctrlKey: !!input.control,
    altKey: !!input.alt,
    shiftKey: !!input.shift
  };
  const shortcuts = service.data?.settings?.shortcuts || DEFAULT_SHORTCUTS;
  return Object.keys(DEFAULT_SHORTCUTS).find((key) => matchesSpec(event, shortcuts[key] || DEFAULT_SHORTCUTS[key])) || '';
}

async function webviewFocusIsEditable(guestContents) {
  try {
    return !!await guestContents.executeJavaScript(`(() => {
      const element = document.activeElement;
      if (!element) return false;
      return element.isContentEditable || element.matches('input, textarea, select, [role="textbox"], [contenteditable="true"]');
    })()`);
  } catch {
    return false;
  }
}

function buildApplicationMenu() {
  if (process.platform === 'win32') {
    Menu.setApplicationMenu(null);
    return;
  }
  const isMac = process.platform === 'darwin';
  const template = [];
  if (isMac) {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    });
  }
  template.push({
    label: menuCopy('edit'),
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
      { type: 'separator' },
      {
        label: menuCopy('findInArticle'),
        accelerator: 'CommandOrControl+F',
        click: openFindInFocusedWindow
      }
    ]
  });
  template.push({ role: 'viewMenu' });
  template.push({ role: 'windowMenu' });
  const menu = Menu.buildFromTemplate(template);
  if (service.data?.settings?.general?.language === 'zh-CN') {
    // Electron otherwise uses the OS language for built-in menu roles.
    const labels = {
      about: `关于 ${app.name}`, hide: `隐藏 ${app.name}`, hideothers: '隐藏其他应用',
      unhide: '全部显示', quit: `退出 ${app.name}`, undo: '撤销', redo: '重做',
      cut: '剪切', copy: '复制', paste: '粘贴', selectall: '全选',
      viewmenu: '视图', reload: '重新加载', forcereload: '强制重新加载',
      toggledevtools: '切换开发者工具', resetzoom: '实际大小', zoomin: '放大',
      zoomout: '缩小', togglefullscreen: '切换全屏', windowmenu: '窗口',
      minimize: '最小化', zoom: '缩放', front: '全部置于前台', close: '关闭窗口'
    };
    for (const group of menu.items) {
      for (const item of [group, ...(group.submenu?.items || [])]) {
        const key = item.role?.toLowerCase();
        if (Object.hasOwn(labels, key)) item.label = labels[key];
      }
    }
  }
  Menu.setApplicationMenu(menu);
}

function createWindow() {
  const themePreference = service?.data?.settings?.appearance?.theme || 'system';
  const darkBackground = themePreference === 'dark'
    || (themePreference === 'system' && nativeTheme?.shouldUseDarkColors);
  const placement = process.platform === 'win32' ? loadWindowPlacement(dataDir, screen) : null;
  if (placement) nativeTheme.themeSource = themePreference;
  const win = new BrowserWindow({
    ...(placement?.bounds || { width: 1280, height: 800, minWidth: 900, minHeight: 600 }),
    ...(placement ? { icon: path.join(__dirname, 'src/main/assets/dock-icon.png'), title: 'TidingsPro' } : {}),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    autoHideMenuBar: process.platform === 'win32',
    backgroundColor: darkBackground ? '#161616' : '#f7f7f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: true,
      additionalArguments: [`--tidings-test-api=${allowTestApi ? 'enabled' : 'disabled'}`]
    }
  });
  if (placement) {
    rememberWindowPlacement(win, dataDir, screen);
    if (placement.maximized) win.maximize();
  }
  win.on('focus', () => service?.signalForegroundActivity?.());

  const storedWebviewTarget = (value) => matchesStoredWebviewUrl(value, service.data.entries);
  const pendingWebviewTargets = new WeakMap();

  const openExternal = (url) => {
    if (!isExternalHttpUrl(url)) return;
    shell.openExternal(url).catch(() => {});
  };
  const denyAndOpenExternal = ({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  };

  win.webContents.setWindowOpenHandler(denyAndOpenExternal);
  denySessionPermissions(win.webContents.session);
  installRendererRequestGuard(win.webContents.session);
  win.webContents.on('will-navigate', (event, url) => {
    if (isTrustedRendererNavigation(url, __dirname)) return;
    event.preventDefault();
    openExternal(url);
  });
  win.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    const target = storedWebviewTarget(params.src);
    if (!target) {
      event.preventDefault();
      return;
    }
    const guestSession = params.partition
      ? session.fromPartition(params.partition)
      : win.webContents.session;
    pendingWebviewTargets.set(guestSession, target);
    installRendererRequestGuard(guestSession, {
      allowValidationUnavailable: target.kind === 'original',
      allowedOrigins: target.kind === 'original' ? [target.url] : []
    });
    hardenWebviewPreferences(webPreferences, params);
  });
  win.webContents.on('did-attach-webview', (_event, guestContents) => {
    const pendingTarget = pendingWebviewTargets.get(guestContents.session) || null;
    pendingWebviewTargets.delete(guestContents.session);
    const requestGuard = installRendererRequestGuard(guestContents.session);
    const pendingOrigins = pendingTarget?.kind === 'original' ? [pendingTarget.url] : [];
    const attachedTarget = storedWebviewTarget(guestContents.getURL());
    const allowedTarget = attachedTarget || pendingTarget;
    if (attachedTarget && pendingTarget
        && (attachedTarget.entryId !== pendingTarget.entryId || attachedTarget.kind !== pendingTarget.kind)) {
      requestGuard?.releaseOrigins(pendingOrigins);
      guestContents.destroy();
      return;
    }
    if (!allowedTarget) {
      requestGuard?.releaseOrigins(pendingOrigins);
      guestContents.destroy();
      return;
    }
    denySessionPermissions(guestContents.session);
    guestContents.once('destroyed', () => requestGuard?.releaseOrigins(pendingOrigins));
    const notifyOriginalFailure = (reason, detail = '') => {
      if (allowedTarget.kind !== 'original' || win.isDestroyed() || win.webContents.isDestroyed()) return;
      win.webContents.send('tidings:originalViewFailed', {
        entryId: allowedTarget.entryId,
        url: allowedTarget.url,
        reason,
        detail: String(detail || '').slice(0, 120)
      });
    };
    guestContents.setWindowOpenHandler(denyAndOpenExternal);
    guestContents.on('before-input-event', (_inputEvent, input) => {
      const action = shortcutActionForInput(input);
      if (!action) return;
      webviewFocusIsEditable(guestContents).then((editable) => {
        if (editable || win.isDestroyed() || win.webContents.isDestroyed()) return;
        win.webContents.send('tidings:shortcutAction', action);
      });
    });
    guestContents.on('will-navigate', (event, url) => {
      if (isWechatVerificationNavigation(url, allowedTarget)) {
        event.preventDefault();
        notifyOriginalFailure('verification', 'wechat');
        return;
      }
      if (matchesAllowedWebviewNavigation(url, allowedTarget)) return;
      event.preventDefault();
      notifyOriginalFailure('navigation', 'cross-origin');
    });
    guestContents.on('will-redirect', (event, url) => {
      if (isWechatVerificationNavigation(url, allowedTarget)) {
        event.preventDefault();
        notifyOriginalFailure('verification', 'wechat');
        return;
      }
      if (matchesAllowedWebviewNavigation(url, allowedTarget)) return;
      event.preventDefault();
      notifyOriginalFailure('redirect', 'cross-origin');
    });
    if (allowedTarget.kind === 'original') {
      guestContents.on('did-fail-load', (_loadEvent, errorCode, errorDescription, _validatedUrl, isMainFrame) => {
        if (isMainFrame === false || errorCode === -3) return;
        notifyOriginalFailure('load', `${errorCode}:${errorDescription}`);
      });
      guestContents.on('did-navigate', (_navigateEvent, _url, httpResponseCode) => {
        if (Number(httpResponseCode) < 400) return;
        notifyOriginalFailure('http', httpResponseCode);
      });
      guestContents.on('render-process-gone', (_goneEvent, details) => {
        notifyOriginalFailure('renderer', details?.reason);
      });
    }
  });

  win.webContents.once('did-finish-load', () => {
    startupDiagnostics.recordRendererLoaded();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  return win;
}

const allowParallelTestInstances = process.env.TIDINGS_ENABLE_TEST_API === '1' && !app.isPackaged;
const hasSingleInstanceLock = allowParallelTestInstances || app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) app.quit();
else startupDiagnostics.start();

app.on('second-instance', () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

if (hasSingleInstanceLock) app.whenReady().then(async () => {
  startupDiagnostics.mark('app-ready');
  const proxySession = session.fromPartition('tidings-system-proxy');
  const loggedResponseHeaders = new Set();
  installElectronResponseHeaderGuard(proxySession, ({ host, headers }) => {
    const key = `${host}:${headers.join(',')}`;
    if (loggedResponseHeaders.has(key)) return;
    if (loggedResponseHeaders.size >= 128) loggedResponseHeaders.delete(loggedResponseHeaders.values().next().value);
    loggedResponseHeaders.add(key);
    logService.info('Encoded non-ByteString response headers', { host, headers: headers.join(',') });
  });
  const browserUserAgent = proxySession.getUserAgent();
  const outboundFetch = (url, options = {}) => proxySession.fetch(url, {
    ...options,
    credentials: 'omit',
    cache: 'no-store'
  }).then(observeElectronFetchResponse);
  const systemProxyTransport = {
    resolveProxy: (url) => proxySession.resolveProxy(url),
    fetch: outboundFetch
  };
  configureSystemProxyTransport(systemProxyTransport);
  configureProviderFetch(outboundFetch);
  if (shutdownRequested) return;
  startupDiagnostics.mark('network-client');
  feedNetworkClient = new FeedNetworkClient({ systemProxyTransport });
  startupDiagnostics.mark('service-construction');
  service = new TidingsService(dataDir, {
    initialLocale: process.env.TIDINGS_UI_LOCALE || app.getLocale(),
    networkFetch: outboundFetch,
    imageUserAgent: browserUserAgent,
    logService,
    feedNetworkClient,
    onStartupPhase: (phase) => startupDiagnostics.mark(phase),
    onEntryLoadRecovery: (count) => startupDiagnostics.recordEntryLoadRecovery(count),
    onAutomaticRefreshScheduleChanged: () => automaticRefreshWake?.(),
    useEntryStorageWorker: true
  });
  startupDiagnostics.mark('service-init');
  await service.init();
  startupDiagnostics.mark('service-ready');
  if (shutdownRequested) return;
  registerMediaProtocol(protocol, service, { userAgent: browserUserAgent });
  dailyRadarScheduler = new DailyRadarScheduler({
    getDailyTime: () => service.data.settings.brief?.dailyTime,
    runIfDue: ({ now, views }) => service.runScheduledRadarIfDue({ now, views }),
    onError: (error) => service.reportBackgroundError(error, { phase: 'daily-radar-scheduler' })
  });
  powerMonitor.on('resume', handlePowerResume);
  automaticRefreshPump = createAutomaticRefreshPump({
    batchSize: AUTOMATIC_REFRESH_BATCH_SIZE,
    shouldStart: () => service.hasDueAutomaticRefreshWork(),
    onStart: ({ source }) => service.beginAutomaticRefreshOperation({ scope: 'all', source, total: 0 }),
    runBatch: ({ source, context, excludeFeedIds, excludeAccountIds, automaticBatchSize }) => service.refreshAll({
      feedIds: null,
      fetchSubtitles: false,
      fetchIcon: false,
      deferDockBadge: true,
      source,
      refreshOperationId: context,
      excludeFeedIds,
      excludeAccountIds,
      automaticBatchSize
    }),
    onFinish: ({ context }) => service.finishAutomaticRefreshOperation(context)
  });
  const runAutomaticRefresh = (source, options = {}) => {
    if (shutdownRequested || process.env.TIDINGS_DISABLE_AUTO_REFRESH === '1' || !automaticRefreshPump) {
      return Promise.resolve([]);
    }
    const task = options.wake === true
      ? automaticRefreshPump.wake({ source })
      : automaticRefreshPump.run({ source });
    return task.catch((error) => {
      service.reportBackgroundError(error, { phase: `${source}-refresh` });
      return [];
    });
  };
  automaticRefreshWake = () => runAutomaticRefresh('scheduled', { wake: true });
  const scheduleRefresh = () => {
    if (shutdownRequested || process.env.TIDINGS_DISABLE_AUTO_REFRESH === '1') return;
    if (refreshTimer) return;
    refreshTimer = setInterval(() => runAutomaticRefresh('scheduled'), DUE_REFRESH_PUMP_MS);
  };
  buildApplicationMenu();
  if (app.isPackaged && process.platform === 'win32' && process.arch === 'x64') {
    const { WindowsUpdater, prepareCache } = require('./src/main/windows-updater');
    const { electronReleaseTransport } = require('./src/main/windows-release');
    windowsUpdater = new WindowsUpdater({
      currentVersion: packageJson.version,
      dataDir,
      open: electronReleaseTransport(require('electron').net, session.fromPartition('tidings-releases')),
      notify: (status) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed() && isTrustedRendererNavigation(win.webContents.getURL(), __dirname)) {
            win.webContents.send('tidings:windowsUpdate', status);
          }
        }
      }
    });
    if (require('node:fs').existsSync(windowsUpdater.folder)) {
      await prepareCache(windowsUpdater.folder, packageJson.version).catch(() => {});
    }
    windowsUpdater.configure(service.data.settings.windowsUpdates);
  }
  registerIpc(service, {
    baseDir: __dirname,
    logService,
    performanceMonitor,
    windowsUpdater,
    confirmInstall: async (win, version) => {
      const status = windowsUpdater.snapshot();
      if (!win || status.status !== 'ready' || version !== status.version) return status;
      const zh = service.data.settings.general.language === 'zh-CN';
      const answer = await dialog.showMessageBox(win, {
        type: 'question', title: 'TidingsPro',
        message: zh ? `退出并安装 TidingsPro ${version}？` : `Quit and install TidingsPro ${version}?`,
        detail: zh ? '安装包已经通过 GitHub 官方 SHA-256 校验。应用将保存阅读数据并退出。安装包未签名，Windows 可能显示安全提示。'
          : 'The installer matches the GitHub SHA-256 checksum. Your reading data will be saved before exit. Windows may warn about the unsigned installer.',
        buttons: zh ? ['退出并安装', '取消'] : ['Quit and install', 'Cancel'],
        cancelId: 1, defaultId: 1, noLink: true
      });
      if (answer.response === 0 && windowsUpdater.confirm(version)) app.quit();
      return windowsUpdater.snapshot();
    },
    onSettingsUpdated: () => {
      windowsUpdater?.configure(service.data.settings.windowsUpdates);
      if (process.platform === 'win32') nativeTheme.themeSource = service.data.settings.appearance.theme;
      dailyRadarScheduler?.reschedule();
      buildApplicationMenu();
    }
  });
  startupDiagnostics.mark('window-create');
  createWindow();
  startupDiagnostics.mark('window-ready');
  let startupRefresh = Promise.resolve();
  if (process.env.TIDINGS_DISABLE_AUTO_REFRESH !== '1') {
    // Defer the startup refresh well past first paint so launching the app,
    // the initial list render, and the user's first scroll/selection are not
    // fighting a 700+ feed fetch+parse storm. Foreground-yield then keeps the
    // trickle out of the way while the user browses. A test hook can shorten
    // this so E2E/perf runs don't wait seconds.
    const startupDelayMs = Number(process.env.TIDINGS_STARTUP_REFRESH_DELAY_MS)
      || STARTUP_REFRESH_DELAY_MS;
    startupDiagnostics.mark('startup-refresh-scheduled');
    startupRefresh = new Promise((resolve) => {
      startupRefreshTimer = setTimeout(() => {
        startupRefreshTimer = null;
        startupDiagnostics.mark('startup-refresh-running');
        runAutomaticRefresh('startup').then(resolve);
      }, startupDelayMs);
    });
    scheduleRefresh();
  }
  startupRefresh.then(() => {
    startupDiagnostics.mark('startup-refresh-complete');
    startupDiagnostics.mark('steady-state');
  });
  dailyRadarScheduler.startAfter(startupRefresh);
  app.on('activate', () => {
    if (shutdownRequested) return;
    service?.signalForegroundActivity?.();
    dailyRadarScheduler?.wake();
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((error) => {
  startupDiagnostics.mark('startup-error');
  return handleFatalError(error, 'startup');
});

function createShutdownAttemptController(runAttempt) {
  let activeAttempt = null;
  let settledAttempt = null;
  let settledDurably = false;
  return function requestShutdownAttempt({ retry = false } = {}) {
    if (activeAttempt) return activeAttempt;
    if (settledAttempt && (!retry || settledDurably)) return settledAttempt;
    const attempt = Promise.resolve().then(runAttempt);
    activeAttempt = attempt;
    attempt.then((outcome) => {
      settledAttempt = attempt;
      settledDurably = outcome?.durable === true;
      if (activeAttempt === attempt) activeAttempt = null;
    }, () => {
      settledAttempt = attempt;
      settledDurably = false;
      if (activeAttempt === attempt) activeAttempt = null;
    });
    return attempt;
  };
}

async function runShutdownSequence({
  service,
  automaticRefreshTask,
  feedNetworkClient,
  closeFeedParserPool,
  logError,
  totalTimeoutMs = 30_000,
  repairReserveMs = 10_000,
  closeReserveMs = 5_000,
  networkCloseTimeoutMs = 2_000,
  drainTimeoutMs = 10_000,
  stepTimeoutMs = 5_000,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  const deadlineAt = now() + totalTimeoutMs;
  const remaining = (reserveMs = 0, cap = Number.POSITIVE_INFINITY) => (
    Math.max(1, Math.min(cap, deadlineAt - now() - reserveMs))
  );
  const settle = async (operation, phase, timeoutMs) => {
    let timer = null;
    try {
      const value = await Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => {
          timer = setTimer(() => {
            const error = new Error(`Shutdown phase timed out: ${phase}`);
            error.code = 'TIDINGS_SHUTDOWN_TIMEOUT';
            reject(error);
          }, timeoutMs);
          timer?.unref?.();
        })
      ]);
      return { ok: true, value };
    } catch (error) {
      try { logError(error, { phase }); } catch {}
      return { ok: false, error };
    } finally {
      if (timer) clearTimer(timer);
    }
  };
  await settle(
    () => service?.store?.flushCacheEnforcement?.(),
    'shutdown:cache-before-producers',
    remaining(repairReserveMs + closeReserveMs + networkCloseTimeoutMs, drainTimeoutMs)
  );
  await settle(
    () => closeFeedParserPool(),
    'shutdown:feed-parser',
    remaining(repairReserveMs + closeReserveMs + networkCloseTimeoutMs, stepTimeoutMs)
  );
  const automaticRefresh = await settle(
    () => automaticRefreshTask,
    'shutdown:automatic-refresh',
    remaining(repairReserveMs + closeReserveMs + networkCloseTimeoutMs, drainTimeoutMs)
  );
  const producers = await settle(
    () => service?.waitForStorageProducers?.(),
    'shutdown:producers',
    remaining(repairReserveMs + closeReserveMs + networkCloseTimeoutMs, drainTimeoutMs)
  );
  await settle(
    () => feedNetworkClient?.close?.(),
    'shutdown:feed-network',
    remaining(repairReserveMs + closeReserveMs, networkCloseTimeoutMs)
  );
  const cache = await settle(
    () => service?.store?.flushCacheEnforcement?.(),
    'shutdown:cache',
    remaining(repairReserveMs + closeReserveMs, drainTimeoutMs)
  );
  if (!automaticRefresh.ok || !producers.ok || !cache.ok) {
    const error = new Error('Shutdown could not prove entry durability while producers or cache cleanup were active');
    error.code = 'TIDINGS_SHUTDOWN_DURABILITY_FAILED';
    try { logError(error, { phase: 'shutdown:durability' }); } catch {}
    await settle(
      () => service?.articleExtractor?.close?.(),
      'shutdown:article-extractor',
      remaining(0, stepTimeoutMs)
    );
    return { durable: false, repaired: false };
  }

  const flushOperation = Promise.resolve().then(() => {
    if (service?.store?.flushEntryPersistenceWithoutRepair) {
      return service.store.flushEntryPersistenceWithoutRepair();
    }
    return service?.store?.flushEntryPersistence?.();
  });
  let persistence = await settle(
    () => flushOperation,
    'shutdown:persistence',
    remaining(repairReserveMs + closeReserveMs)
  );
  let repaired = false;
  if (!persistence.ok && service?.entryQueryWorker?.restartForRepair) {
    const restarted = await settle(
      () => service.entryQueryWorker.restartForRepair(),
      'shutdown:entry-storage-restart',
      remaining(closeReserveMs, stepTimeoutMs)
    );
    if (restarted.ok) {
      const originalFlushSettled = await settle(
        () => flushOperation.then(() => undefined, () => undefined),
        'shutdown:persistence-settle',
        remaining(closeReserveMs)
      );
      if (originalFlushSettled.ok) {
        persistence = await settle(
          () => service?.store?.repairEntryPersistenceAfterRestart?.(),
          'shutdown:persistence-repair',
          remaining(closeReserveMs)
        );
        repaired = persistence.ok;
      }
    }
  }

  if (!persistence.ok) {
    if (service?.entryQueryWorker?.restartForRepair) {
      await settle(
        () => service.entryQueryWorker.restartForRepair(),
        'shutdown:entry-storage-reset',
        remaining(0, stepTimeoutMs)
      );
    }
    const error = new Error('Shutdown could not persist the current entry state');
    error.code = 'TIDINGS_SHUTDOWN_DURABILITY_FAILED';
    try { logError(error, { phase: 'shutdown:durability' }); } catch {}
    await settle(
      () => service?.articleExtractor?.close?.(),
      'shutdown:article-extractor',
      remaining(0, stepTimeoutMs)
    );
    return { durable: false, repaired: false };
  }

  await settle(
    () => service?.noteStore?.close?.(),
    'shutdown:notes',
    remaining(0, closeReserveMs)
  );
  await settle(
    () => service?.entryQueryWorker?.close?.(),
    'shutdown:entry-storage',
    remaining(0, closeReserveMs)
  );
  await settle(
    () => service?.articleExtractor?.close?.(),
    'shutdown:article-extractor',
    remaining(0, stepTimeoutMs)
  );
  return { durable: true, repaired };
}

const requestShutdownAttempt = createShutdownAttemptController(() => runShutdownSequence({
  service,
  automaticRefreshTask: automaticRefreshDrainTask,
  feedNetworkClient,
  closeFeedParserPool,
  logError: (error, context) => logService.error(error, context)
}));

function prepareShutdownForExit(options = {}) {
  if (!shutdownRequested) {
    shutdownRequested = true;
    windowsUpdater?.beginShutdown();
    if (startupRefreshTimer) clearTimeout(startupRefreshTimer);
    startupRefreshTimer = null;
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
    automaticRefreshDrainTask = automaticRefreshPump?.inFlight || automaticRefreshDrainTask;
    automaticRefreshPump?.stop();
    automaticRefreshPump = null;
    automaticRefreshWake = null;
    dailyRadarScheduler?.stop();
    dailyRadarScheduler = null;
    if (powerMonitor?.removeListener) powerMonitor.removeListener('resume', handlePowerResume);
    service?.beginShutdown?.();
    logService.stopMaintenance();
    performanceMonitor?.close();
  }
  return requestShutdownAttempt(options);
}

app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (shutdownRequested) return;
  startupDiagnostics.mark('shutdown');
  void prepareShutdownForExit().then(async (outcome) => {
    if (!outcome?.durable) {
      const error = new Error('Tidings could not complete a durable shutdown');
      error.code = 'TIDINGS_SHUTDOWN_DURABILITY_FAILED';
      return handleFatalError(error, 'shutdown:durability');
    }
    if (windowsUpdater) {
      try {
        await windowsUpdater.afterDurableShutdown();
      } catch (error) {
        logService.error(error, { phase: 'windows-update:install' });
        const zh = service?.data?.settings?.general?.language === 'zh-CN';
        dialog.showErrorBox('TidingsPro', zh
          ? '安装包复核或启动失败。阅读数据已保存。请重新打开应用并检查更新，或从 GitHub Release 获取安装包。'
          : 'Could not verify or start the installer. Your data has been saved. Reopen the app to retry or download from GitHub Releases.');
      }
    }
    shutdownComplete = true;
    startupDiagnostics.stop();
    app.quit();
  }, (error) => {
    void handleFatalError(error, 'shutdown:unexpected');
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
