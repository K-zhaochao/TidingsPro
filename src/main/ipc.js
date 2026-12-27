const { ipcMain, BrowserWindow, clipboard, app } = require('electron');
const path = require('node:path');
const { assertTrustedIpcSender, validateStoredWebviewTarget } = require('./window-security');
const { testApiEnabled } = require('./runtime-mode');
const { createErrorDiagnostic, formatErrorDiagnostic, sanitizeDiagnosticText } = require('./error-diagnostics');
const APP_VERSION = require('../../package.json').version;
// 2,000 is the largest corpus in the renderer performance baseline. Larger
// libraries must use the bounded shell/query/detail IPC contract.
const MAX_TEST_FULL_SNAPSHOT_ENTRIES = 2000;

function testDelayMs(name, enabled = testApiEnabled(process.env, { isPackaged: app?.isPackaged === true })) {
  if (!enabled) return 0;
  const value = Number(process.env[`TIDINGS_TEST_${name}_DELAY_MS`] || 0);
  return Number.isFinite(value) ? Math.max(0, Math.min(5000, value)) : 0;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeIpcError(error, context = {}) {
  const diagnosticRecord = createErrorDiagnostic(error, {
    ...context,
    appVersion: context.appVersion || APP_VERSION
  });
  const code = String(error?.code || diagnosticRecord.code || '').trim().toUpperCase();
  const providerDetails = code === 'AI_PROVIDER_HTTP_ERROR'
    ? sanitizeDiagnosticText(error?.details || '').trim().slice(0, 180)
    : '';
  const diagnostic = formatErrorDiagnostic(diagnosticRecord);
  const importDetails = ['SYNC_IMPORT_PARTIAL', 'SYNC_IMPORT_TIMEOUT'].includes(code)
    ? Object.fromEntries(['total', 'confirmed', 'missing'].map((key) => [
        key,
        Number.isFinite(Number(error?.[key])) ? Math.max(0, Math.min(5000, Math.trunc(Number(error[key])))) : 0
      ]))
    : {};
  return {
    ok: false,
    error: providerDetails ? `${code}\n${providerDetails}` : (code || 'OPERATION_FAILED'),
    code,
    diagnostic,
    ...importDetails
  };
}

function productIpcError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function safeString(value, maxLength = 512) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function normalizeOpmlImportOptions(options) {
  return {
    targetAccountId: safeString(options?.targetAccountId)
  };
}

function normalizeFeedMigrationInput(input, { includeConfirmationToken = false } = {}) {
  const sourceIds = Array.isArray(input?.feedIds) ? input.feedIds : [];
  const feedIds = [];
  const seen = new Set();
  for (const value of sourceIds.slice(0, 5000)) {
    const feedId = safeString(value);
    if (!feedId || seen.has(feedId)) continue;
    seen.add(feedId);
    feedIds.push(feedId);
  }
  const normalized = {
    feedIds,
    targetAccountId: safeString(input?.targetAccountId)
  };
  if (includeConfirmationToken) {
    normalized.confirmationToken = safeString(input?.confirmationToken, 2048);
  }
  return normalized;
}

function normalizeRefreshAllOptions(options) {
  const input = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const normalized = {};
  for (const key of ['feedIds', 'accountIds']) {
    if (!Array.isArray(input[key])) continue;
    normalized[key] = [...new Set(input[key].slice(0, 5000).map((value) => safeString(value)).filter(Boolean))];
  }
  for (const key of ['categoryId', 'accountId']) {
    if (typeof input[key] === 'string') normalized[key] = safeString(input[key]);
  }
  return normalized;
}

function resolveBriefReference(service, briefId, referenceNumber) {
  const id = String(briefId || '').trim();
  const refNumber = String(referenceNumber || '').trim();
  const brief = (service?.data?.briefs || []).find((item) => item.id === id);
  if (!brief || !/^\d+$/.test(refNumber)) throw productIpcError('BRIEF_REFERENCE_NOT_FOUND');

  const reference = (brief.references || []).find((item) => String(item.ref) === refNumber);
  const entry = (service.data.entries || []).find((item) => item.id === reference?.id);
  const isCited = new RegExp(`\\[${refNumber}\\]`).test(String(brief.markdown || ''));
  if (!reference || !entry || !isCited) throw productIpcError('BRIEF_REFERENCE_NOT_FOUND');

  return { brief, reference, entry };
}

function buildIpcSnapshot(service, { allowTestApi = false } = {}) {
  const entryCount = Array.isArray(service?.data?.entries) ? service.data.entries.length : null;
  if (!allowTestApi || entryCount === null || entryCount > MAX_TEST_FULL_SNAPSHOT_ENTRIES) {
    return service.buildShellSnapshotAsync?.() || service.buildShellSnapshot();
  }
  return service.buildSnapshot();
}

async function readTestStorageDiagnostics(service, { reset = false } = {}) {
  const worker = service?.entryQueryWorker;
  const read = reset ? worker?.resetDiagnostics : worker?.readDiagnostics;
  if (typeof read !== 'function') throw productIpcError('TEST_STORAGE_DIAGNOSTICS_UNAVAILABLE');
  const diagnostics = await read.call(worker);
  if (!diagnostics || typeof diagnostics !== 'object') {
    throw productIpcError('TEST_STORAGE_DIAGNOSTICS_UNAVAILABLE');
  }
  return {
    ...diagnostics,
    workerEnabled: service?.useEntryStorageWorker === true,
    adapterAttached: !!service?.store?.entryPersistence,
    mainDatabaseClosed: !!service?.store && service.store.entryStateDb === null
  };
}

// A long import or AI request can outlive the initiating renderer. Keep
// completed work even after its window closes or the main frame is replaced.
function sendProgress(event, channel, payload) {
  const sender = event.sender;
  if (sender.isDestroyed()) return;
  const frame = event.senderFrame;
  if (!frame || frame.detached || frame !== sender.mainFrame) return;
  sender.send(channel, payload);
}

function registerIpc(service, hooks = {}) {
  const baseDir = hooks.baseDir || path.resolve(__dirname, '..', '..');
  const allowTestApi = testApiEnabled(process.env, { isPackaged: app?.isPackaged === true });
  const readOnlyChannels = new Set([
    'snapshot', 'shellSnapshot', 'entryDetail', 'queryEntries', 'searchLibrary', 'checkMainlandNetwork', 'windowsUpdate',
    'resetTestPerformanceMetrics', 'getTestPerformanceMetrics',
    'getAiProviderDisclosure', 'validateWebviewTarget', 'listNotes', 'getNoteArticle',
    'recordOriginalViewFailure',
    'findInPage', 'clearFindInPage',
    'openBriefReference',
    'openExternal', 'copyText', 'copyFeedDiagnostic', 'copyEntryDiagnostic',
    'getRecentLogs', 'showLogsInFolder'
  ]);
  const entryMutationReadOnlyChannels = new Set(['recordOriginalViewFailure']);
  const handle = (name, fn) => {
    ipcMain.handle(`tidings:${name}`, async (event, ...args) => {
      try {
        assertTrustedIpcSender(event, baseDir, BrowserWindow);
        const invoke = () => fn(event, ...args);
        const mutation = !readOnlyChannels.has(name);
        let result;
        try {
          result = mutation && typeof service.runStorageTask === 'function'
          ? service.runStorageTask(`ipc:${name}`, invoke)
          : invoke();
          result = await result;
        } finally {
          if (mutation || entryMutationReadOnlyChannels.has(name)) {
            await service.store?.flushEntryPersistence?.();
          }
        }
        // Send only the mutated flags after persistence, never the full article body.
        if (result && (name === 'markRead' || name === 'toggleStar')) {
          const field = name === 'markRead' ? 'read' : 'starred';
          result = { id: result.id, ...(field in result ? { [field]: !!result[field] } : {}) };
        }
        return { ok: true, data: result };
      } catch (error) {
        hooks.logService?.error?.(error, { phase: `ipc:${name}`, appVersion: APP_VERSION });
        return safeIpcError(error, { phase: `ipc:${name}` });
      }
    });
  };

  handle('snapshot', () => buildIpcSnapshot(service, { allowTestApi }));
  if (allowTestApi) {
    handle('resetTestPerformanceMetrics', async (_event, options = {}) => {
      if (!hooks.performanceMonitor) throw productIpcError('TEST_PERFORMANCE_MONITOR_UNAVAILABLE');
      const includeStorage = options?.includeStorage !== false;
      const storage = includeStorage ? await readTestStorageDiagnostics(service, { reset: true }) : null;
      return {
        ...hooks.performanceMonitor.reset(),
        ...(includeStorage ? { storage } : {})
      };
    });
    handle('getTestPerformanceMetrics', async (_event, options = {}) => {
      if (!hooks.performanceMonitor) throw productIpcError('TEST_PERFORMANCE_MONITOR_UNAVAILABLE');
      const metrics = hooks.performanceMonitor.read();
      const includeStorage = options?.includeStorage !== false;
      const storage = includeStorage ? await readTestStorageDiagnostics(service) : null;
      return {
        ...metrics,
        ...(includeStorage ? { storage } : {})
      };
    });
  }
  handle('shellSnapshot', () => service.buildShellSnapshotAsync?.() || service.buildShellSnapshot());
  handle('entryDetail', async (_event, entryId) => {
    const detail = await service.getEntryDetail(entryId);
    if (!detail) return null;
    // The reader consumes structured blocks. Keep the second, original HTML
    // copy on the storage side for extraction, notes and exports.
    const { rawHtml, ...readerDetail } = detail;
    return readerDetail;
  });
  handle('queryEntries', async (_event, options = {}) => {
    const delayMs = testDelayMs('QUERY_ENTRIES', allowTestApi);
    if (delayMs) await wait(delayMs);
    const input = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    const queryOptions = {};
    for (const key of ['view', 'cursor', 'limit', 'feedIds', 'accountId', 'read', 'starred']) {
      if (Object.hasOwn(input, key)) queryOptions[key] = input[key];
    }
    const consumer = input.consumer;
    const consumerScope = ['article-list', 'media-list'].includes(consumer) ? consumer : 'list';
    return service.queryEntriesAsync({
      ...queryOptions,
      consumerKey: `renderer:${String(_event.sender?.id ?? 'default')}:${consumerScope}`
    });
  });
  handle('searchLibrary', (_event, options = {}) => service.searchLibrary(options));
  handle('checkMainlandNetwork', () => service.checkMainlandNetwork());
  handle('windowsUpdate', (event, action, version) => {
    const updater = hooks.windowsUpdater;
    if (!updater) return { status: 'unsupported' };
    if (action === 'check') return updater.check();
    if (action === 'download') return updater.download();
    if (action === 'cancel') updater.cancel();
    if (action === 'install') return hooks.confirmInstall(BrowserWindow.fromWebContents(event.sender), version);
    return updater.snapshot();
  });
  handle('markQueryRead', (_event, options = {}, read = true) => service.markQueryRead(options, read));
  handle('getAiProviderDisclosure', (_event, scene) => service.getAiProviderDisclosure(scene));
  handle('grantAiInsecureHttpConsent', (_event, input) => service.grantAiInsecureHttpConsent(input));
  handle('grantAiProviderConsent', (_event, input) => service.grantAiProviderConsent(input));
  handle('revokeAiProviderConsent', (_event, fingerprint) => service.revokeAiProviderConsent(fingerprint));
  handle('listSyncAccounts', () => service.listSyncAccounts());
  handle('addSyncAccount', (_event, input) => service.addSyncAccount(input));
  handle('updateSyncAccount', (_event, accountId, patch) => service.updateSyncAccount(accountId, patch));
  handle('removeSyncAccount', (_event, accountId) => service.removeSyncAccount(accountId));
  handle('syncAccountNow', (_event, accountId) => service.syncAccountNow(accountId));
  handle('previewFeedMigration', (_event, input = {}) => (
    service.previewFeedMigration(normalizeFeedMigrationInput(input))
  ));
  handle('migrateFeedsToSyncAccount', (_event, input = {}) => (
    service.migrateFeedsToSyncAccount(normalizeFeedMigrationInput(input, { includeConfirmationToken: true }))
  ));
  handle('getRecentLogs', (_event, options = {}) => service.getRecentLogs(options));
  handle('showLogsInFolder', () => service.showLogsInFolder());
  handle('refreshAll', (_event, options = {}) => service.refreshAll({
    ...normalizeRefreshAllOptions(options),
    fetchSubtitles: false,
    fetchIcon: false,
    source: 'manual'
  }));
  handle('refreshFeed', (_event, feedId) => service.refreshFeed(feedId, {
    fetchSubtitles: false,
    fetchIcon: false,
    source: 'manual'
  }));
  handle('copyFeedDiagnostic', (_event, feedId) => {
    const diagnostic = service.getFeedDiagnostic(feedId);
    if (!diagnostic) throw productIpcError('FEED_DIAGNOSTIC_UNAVAILABLE');
    clipboard.writeText(diagnostic);
    return { ok: true };
  });
  handle('copyEntryDiagnostic', async (_event, entryId, key) => {
    const diagnostic = await service.getEntryAttachmentDiagnostic(entryId, key);
    if (!diagnostic) throw productIpcError('ENTRY_DIAGNOSTIC_UNAVAILABLE');
    clipboard.writeText(diagnostic);
    return { ok: true };
  });
  handle('prioritizeFeedIcon', (_event, feedId) => service.prioritizeFeedIcon(feedId));
  handle('enrichEntry', async (_event, entryId, options = {}) => {
    // The next detail request reads the authoritative projection after the
    // mutation flush. Do not also send the raw article, HTML and translations.
    const entry = await service.enrichEntry(entryId, options);
    return { id: entry.id, fullTextStatus: entry.fullTextStatus, fullTextError: entry.fullTextError };
  });
  handle('prefetchEntries', (_event, entryIds = [], options = {}) => service.prefetchEntries(entryIds, options));
  handle('enrichEntryComments', async (_event, entryId, options = {}) => {
    const entry = await service.enrichEntryComments(entryId, options);
    return { id: entry.id, attachments: entry.attachments || {} };
  });
  handle('fetchImage', (_event, url, options = {}) => service.fetchImageDataUrl(url, options));
  handle('cancelImageRequests', (_event, activeGeneration) => service.cancelImageRequests(activeGeneration));
  handle('validateWebviewTarget', async (_event, entryId, kind, url) => {
    const validation = await validateStoredWebviewTarget(entryId, kind, url, service.data.entries);
    return {
      allowed: validation.allowed,
      code: validation.allowed ? '' : validation.code
    };
  });
  handle('recordOriginalViewFailure', (_event, entryId, failure = {}) => service.recordOriginalViewFailure(entryId, failure));
  handle('configureFeedAccess', (event, input) => service.configureFeedAccess(input, BrowserWindow.fromWebContents(event.sender)));
  handle('loadFeedHistory', (_event, id) => service.loadFeedHistory(safeString(id)));
  handle('addFeed', (_event, input) => service.addAndRefreshFeed(input));
  handle('addFeeds', (event, requestId, input) => service.addFeeds(input, {
    onProgress: (progress) => sendProgress(event, 'tidings:addFeedsProgress', { requestId, ...progress })
  }));
  handle('replaceRssHubFeed', (_event, feedId, candidateUrl) => service.replaceRssHubFeed(feedId, candidateUrl));
  handle('moveFeeds', (_event, feedIds, patch) => service.moveFeeds(feedIds, patch));
  handle('updateFeed', (_event, feedId, patch) => service.updateFeed(feedId, patch));
  handle('updateCategory', (_event, categoryId, patch) => service.updateCategory(categoryId, patch));
  handle('removeCategory', (_event, categoryId, options) => service.removeCategory(categoryId, options));
  handle('removeFeed', (_event, feedId) => service.removeFeed(feedId));
  handle('removeFeeds', (_event, feedIds) => service.removeFeeds(feedIds));
  const reportOpmlProgress = (event) => (progress) => {
    sendProgress(event, 'tidings:opmlImportProgress', progress);
  };
  // Only the bundled collection can be imported this way, always into the local library.
  handle('importStarterFeeds', (event) => service.importOpmlAndRefresh(
    path.join(__dirname, 'assets', 'tidings-top200.opml'),
    { onAccepted: reportOpmlProgress(event) }
  ));
  handle('importOpmlDialog', (event, options = {}) => service.importOpmlDialog(BrowserWindow.fromWebContents(event.sender), {
    ...normalizeOpmlImportOptions(options),
    onAccepted: reportOpmlProgress(event)
  }));
  if (allowTestApi) {
    handle('importOpmlPath', (_event, filePath, options = {}) => (
      service.importOpmlAndRefresh(filePath, normalizeOpmlImportOptions(options))
    ));
  }
  handle('exportOpmlDialog', (event) => service.exportOpmlDialog(BrowserWindow.fromWebContents(event.sender)));
  handle('exportConfigDialog', (event, options = {}) => service.exportConfigDialog(BrowserWindow.fromWebContents(event.sender), options));
  handle('importConfigDialog', (event, options = {}) => service.importConfigDialog(BrowserWindow.fromWebContents(event.sender), options));
  handle('chooseDirectory', (event, options = {}) => service.chooseDirectory(BrowserWindow.fromWebContents(event.sender), options));
  if (allowTestApi) {
    handle('exportConfigPath', (_event, filePath, options = {}) => service.exportConfigToPath(filePath, options));
    handle('importConfigPath', (_event, filePath, options = {}) => service.importConfig(filePath, options));
  }
  handle('updateSettings', (_event, patch) => {
    const settings = service.updateSettings(patch);
    hooks.onSettingsUpdated?.(settings);
    return settings;
  });
  handle('listNotes', (_event, options) => service.listNotes(options));
  handle('getNoteArticle', (_event, id) => service.getNoteArticle(id));
  handle('saveNote', (_event, input) => service.saveNote(input));
  handle('exportNotes', (event) => service.exportNotes({ browserWindow: BrowserWindow.fromWebContents(event.sender) }));
  handle('deleteNote', (_event, id) => service.deleteNote(id));
  handle('clearCache', () => service.clearCache());
  handle('testAi', () => service.testAi());
  handle('summarize', (_event, entryId) => service.summarize(entryId));
  handle('summarizeStream', async (event, requestId, entryId) => {
    try {
      const result = await service.summarize(entryId, {
        onToken: (progress) => sendProgress(event, 'tidings:summaryStream', { requestId, phase: 'delta', ...progress })
      });
      sendProgress(event, 'tidings:summaryStream', {
        requestId, entryId, phase: 'done', content: result.content, usage: result.usage, skipped: result.skipped === true
      });
      return result;
    } catch (error) {
      const safe = safeIpcError(error);
      sendProgress(event, 'tidings:summaryStream', { requestId, entryId, phase: 'error', error: safe.error, code: safe.code });
      throw error;
    }
  });
  handle('generateUnreadBrief', (_event, options = {}) => service.generateUnreadBrief({
    ...options,
    qualityMode: 'delivery',
    generationTrigger: 'manual'
  }));
  handle('exportEntry', (event, entryId, format) => service.exportEntry(entryId, format, {
    browserWindow: BrowserWindow.fromWebContents(event.sender)
  }));
  handle('exportEntryToObsidian', (_event, entryId) => service.exportEntryToObsidian(entryId));
  handle('exportEntryToPdf', (event, entryId) => service.exportEntryToPdf(entryId, {
    browserWindow: BrowserWindow.fromWebContents(event.sender)
  }));
  handle('downloadAudio', (event, entryId) => service.downloadAudio(entryId, {
    browserWindow: BrowserWindow.fromWebContents(event.sender)
  }));
  handle('findInPage', (event, text, options = {}) => new Promise((resolve) => {
    const query = String(text || '');
    const webContents = event.sender;
    if (!query) {
      webContents.stopFindInPage('clearSelection');
      resolve({ matches: 0, activeMatchOrdinal: 0 });
      return;
    }
    let requestId = 0;
    const done = (result) => {
      webContents.removeListener('found-in-page', onFound);
      clearTimeout(timer);
      resolve(result || { matches: 0, activeMatchOrdinal: 0 });
    };
    const onFound = (_foundEvent, result) => {
      if (result.requestId === requestId) done(result);
    };
    const timer = setTimeout(() => done({ matches: 0, activeMatchOrdinal: 0 }), 1500);
    webContents.on('found-in-page', onFound);
    requestId = webContents.findInPage(query, {
      findNext: !!options.findNext,
      forward: options.forward !== false
    });
  }));
  handle('clearFindInPage', (event) => {
    event.sender.stopFindInPage('clearSelection');
    return { ok: true };
  });
  handle('translate', (event, entryId) => service.translate(entryId, {
    onProgress: (progress) => {
      sendProgress(event, 'tidings:translationProgress', progress);
    }
  }));
  handle('chat', (_event, entryId, question) => service.chat(entryId, question));
  const chats = new Map();
  handle('cancelChat', (event, requestId) => chats.get(event.sender.id + ':' + requestId)?.abort());
  handle('chatStream', async (event, requestId, entryId, question) => {
    const key = event.sender.id + ':' + requestId;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    chats.set(key, controller);
    event.sender.once('destroyed', cancel);
    try {
      const result = await service.chatStream(entryId, question, {
        signal: controller.signal,
        onToken: (progress) => sendProgress(event, 'tidings:chatStream', { requestId, phase: 'delta', ...progress })
      });
      sendProgress(event, 'tidings:chatStream', { requestId, phase: 'done', answer: result.answer, usage: result.usage });
      return result;
    } catch (error) {
      if (controller.signal.aborted) return { canceled: true };
      const safe = safeIpcError(error);
      sendProgress(event, 'tidings:chatStream', { requestId, phase: 'error', error: safe.error, code: safe.code });
      throw error;
    } finally {
      event.sender.removeListener('destroyed', cancel);
      chats.delete(key);
    }
  });
  handle('markRead', async (_event, entryId, read) => {
    const delayMs = testDelayMs('MARK_READ', allowTestApi);
    if (delayMs) await wait(delayMs);
    return service.markRead(entryId, read);
  });
  handle('markEntriesRead', (_event, entryIds, read) => service.markEntriesRead(entryIds, read));
  handle('markFeedRead', (_event, feedId, read) => service.markFeedRead(feedId, read));
  handle('toggleStar', (_event, entryId) => service.toggleStar(entryId));
  handle('openBriefReference', async (_event, briefId, referenceNumber) => {
    const target = resolveBriefReference(service, briefId, referenceNumber);
    return {
      opened: true,
      entryId: target.entry.id,
      view: target.entry.type === 'x' ? 'x' : 'articles',
      item: service.toArticleItem(target.entry)
    };
  });
  handle('openExternal', (_event, url) => service.openExternal(url));
  handle('copyText', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });

  // One-way, high-frequency interaction ping. It must never throw back into the
  // renderer and must not run update-blocking wrappers; it only nudges the
  // foreground-busy window so background refresh admission parks briefly.
  ipcMain.on('tidings:foregroundActivity', (event, windowMs) => {
    try {
      assertTrustedIpcSender(event, baseDir, BrowserWindow);
      service.signalForegroundActivity?.(windowMs);
    } catch (error) {
      hooks.logService?.error?.(error, { phase: 'ipc:foregroundActivity', appVersion: APP_VERSION });
    }
  });
  ipcMain.on('tidings:visibleFeeds', (event, feedIds) => {
    try {
      assertTrustedIpcSender(event, baseDir, BrowserWindow);
      service.signalVisibleFeeds?.(feedIds);
    } catch (error) {
      hooks.logService?.error?.(error, { phase: 'ipc:visibleFeeds', appVersion: APP_VERSION });
    }
  });
}

module.exports = {
  registerIpc,
  safeIpcError,
  buildIpcSnapshot,
  MAX_TEST_FULL_SNAPSHOT_ENTRIES,
  resolveBriefReference,
  normalizeOpmlImportOptions,
  normalizeFeedMigrationInput,
  normalizeRefreshAllOptions,
  testDelayMs
};
