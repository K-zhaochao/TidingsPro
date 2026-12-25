const fs = require('node:fs');
const path = require('node:path');
const { createErrorDiagnostic, formatErrorDiagnostic, normalizeError } = require('./error-diagnostics');

function persistFatalDiagnostic(dataDir, error, context = {}) {
  const diagnostic = createErrorDiagnostic(normalizeError(error), context);
  const text = formatErrorDiagnostic(diagnostic);
  let filePath = '';
  try {
    const directory = path.join(dataDir, 'diagnostics');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    filePath = path.join(directory, 'last-main-error.txt');
    fs.writeFileSync(filePath, text, { mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
  } catch {}
  return { diagnostic, text, filePath };
}

function createFatalErrorHandler(options = {}) {
  const electronApp = options.app;
  const dialog = options.dialog;
  const clipboard = options.clipboard;
  const dataDir = options.dataDir || process.cwd();
  const getLocale = options.getLocale || (() => 'en-US');
  const getAppVersion = options.getAppVersion || (() => '');
  const getRecentStreams = typeof options.getRecentStreams === 'function' ? options.getRecentStreams : null;
  const beforeExit = typeof options.beforeExit === 'function' ? options.beforeExit : null;
  const logger = options.logger || console;
  let handlingPromise = null;
  const prepareExit = async (shutdownOptions) => {
    if (!beforeExit) return true;
    try {
      const outcome = await beforeExit(shutdownOptions);
      return outcome?.durable === true;
    } catch (error) {
      try { logger.error(formatErrorDiagnostic(createErrorDiagnostic(normalizeError(error), { phase: 'fatal-shutdown' }))); } catch {}
      return false;
    }
  };

  return function handleFatalError(error, phase = 'main-process') {
    if (handlingPromise) return handlingPromise;
    handlingPromise = (async () => {
      let recentStreams = [];
      try {
        const snapshot = getRecentStreams?.();
        if (Array.isArray(snapshot)) recentStreams = snapshot;
      } catch {}
      const report = persistFatalDiagnostic(dataDir, error, {
        phase,
        appVersion: getAppVersion(),
        recentStreams
      });
      try { logger.error(report.text); } catch {}
      let durable = await prepareExit({ retry: false });

      const chinese = getLocale() === 'zh-CN';
      const copy = {
        title: chinese ? 'Tidings 遇到意外错误' : 'Tidings encountered an unexpected error',
        message: chinese
          ? '已保存脱敏诊断。为避免数据状态继续受影响，建议安全重启 Tidings。'
          : 'A sanitized diagnostic was saved. Restart Tidings safely to avoid further state problems.',
        detail: chinese
          ? '订阅源、图片或网络错误通常会被单独隔离；这是未能在局部恢复的主进程错误。诊断不会包含 API Key、Cookie 或 URL 凭据。'
          : 'Feed, image, and network failures are normally isolated. This main-process error could not be recovered locally. The diagnostic excludes API keys, cookies, and URL credentials.',
        buttons: chinese ? ['复制诊断并重启', '直接重启', '退出'] : ['Copy diagnostic and restart', 'Restart', 'Quit']
      };

      try {
        if (!electronApp?.isReady?.()) await electronApp?.whenReady?.();
        while (!durable) {
          const retry = await dialog.showMessageBox({
            type: 'error',
            title: copy.title,
            message: chinese
              ? 'Tidings 尚未能安全保存全部数据。'
              : 'Tidings could not safely finish saving all data.',
            detail: chinese
              ? '可以重试安全关闭，或强制重启/退出。强制退出可能丢失尚未写入磁盘的最新更改。'
              : 'Retry safe shutdown, or force restart/quit. Forcing exit may discard the latest changes not yet written to disk.',
            buttons: chinese
              ? ['重试安全关闭并重启', '强制重启', '强制退出']
              : ['Retry safe shutdown and restart', 'Force restart', 'Force quit'],
            defaultId: 0,
            cancelId: 2,
            noLink: true
          });
          if (retry.response === 0) {
            durable = await prepareExit({ retry: true });
            if (!durable) continue;
          }
          if (durable || retry.response === 1) electronApp?.relaunch?.();
          electronApp?.exit?.(1);
          return;
        }
        const result = await dialog.showMessageBox({
          type: 'error',
          title: copy.title,
          message: copy.message,
          detail: copy.detail,
          buttons: copy.buttons,
          defaultId: 0,
          cancelId: 2,
          noLink: true
        });
        if (result.response === 0) clipboard?.writeText?.(report.text);
        if (result.response === 0 || result.response === 1) electronApp?.relaunch?.();
      } catch {}
      electronApp?.exit?.(1);
    })();
    return handlingPromise;
  };
}

module.exports = { createFatalErrorHandler, persistFatalDiagnostic };
