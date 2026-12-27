const { contextBridge, ipcRenderer } = require('electron');

const invoke = async (channel, ...args) => {
  const result = await ipcRenderer.invoke(`tidings:${channel}`, ...args);
  if (!result || !result.ok) {
    const code = result?.code || '';
    const importDetails = ['SYNC_IMPORT_PARTIAL', 'SYNC_IMPORT_TIMEOUT'].includes(code)
      ? `\n${JSON.stringify({
          total: Number.isInteger(result?.total) ? result.total : 0,
          confirmed: Number.isInteger(result?.confirmed) ? result.confirmed : 0,
          missing: Number.isInteger(result?.missing) ? result.missing : 0
        })}`
      : '';
    const error = new Error(`${result?.error || 'IPC_CALL_FAILED'}${importDetails}`);
    error.code = code;
    error.diagnostic = result?.diagnostic || '';
    for (const key of ['total', 'confirmed', 'missing']) {
      if (Number.isInteger(result?.[key])) error[key] = result[key];
    }
    throw error;
  }
  return result.data;
};

const testApiEnabled = typeof process !== 'undefined'
  && Array.isArray(process.argv)
  && process.argv.includes('--tidings-test-api=enabled')
  && !process.argv.includes('--tidings-test-api=disabled');
const testApi = testApiEnabled ? {
  resetTestPerformanceMetrics: (options) => options === undefined
    ? invoke('resetTestPerformanceMetrics')
    : invoke('resetTestPerformanceMetrics', options),
  getTestPerformanceMetrics: (options) => options === undefined
    ? invoke('getTestPerformanceMetrics')
    : invoke('getTestPerformanceMetrics', options)
} : {};

contextBridge.exposeInMainWorld('tidings', {
  ...testApi,
  getSnapshot: () => invoke('snapshot'),
  // Fire-and-forget interaction ping so the main process can pause background
  // refresh admission while the user scrolls/selects/types. One-way (no ack)
  // to keep it cheap on hot paths.
  signalActivity: (windowMs) => { try { ipcRenderer.send('tidings:foregroundActivity', windowMs); } catch {} },
  signalVisibleFeeds: (feedIds) => { try { ipcRenderer.send('tidings:visibleFeeds', feedIds); } catch {} },
  getShellSnapshot: () => invoke('shellSnapshot'),
  listNotes: (options) => invoke('listNotes', options),
  getNoteArticle: (id) => invoke('getNoteArticle', id),
  saveNote: (input) => invoke('saveNote', input),
  exportNotes: () => invoke('exportNotes'),
  deleteNote: (id) => invoke('deleteNote', id),
  getEntryDetail: (entryId) => invoke('entryDetail', entryId),
  queryEntries: (options) => invoke('queryEntries', options),
  searchLibrary: (options) => invoke('searchLibrary', options),
  checkMainlandNetwork: () => invoke('checkMainlandNetwork'),
  windowsUpdate: (action, version) => invoke('windowsUpdate', action, version),
  onWindowsUpdate: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('tidings:windowsUpdate', listener);
    return () => ipcRenderer.removeListener('tidings:windowsUpdate', listener);
  },
  markQueryRead: (options, read) => invoke('markQueryRead', options, read),
  getAiProviderDisclosure: (scene) => invoke('getAiProviderDisclosure', scene),
  grantAiInsecureHttpConsent: (input) => invoke('grantAiInsecureHttpConsent', input),
  grantAiProviderConsent: (input) => invoke('grantAiProviderConsent', input),
  revokeAiProviderConsent: (fingerprint) => invoke('revokeAiProviderConsent', fingerprint),
  listSyncAccounts: () => invoke('listSyncAccounts'),
  addSyncAccount: (input) => invoke('addSyncAccount', input),
  updateSyncAccount: (accountId, patch) => invoke('updateSyncAccount', accountId, patch),
  removeSyncAccount: (accountId) => invoke('removeSyncAccount', accountId),
  syncAccountNow: (accountId) => invoke('syncAccountNow', accountId),
  previewFeedMigration: (input) => invoke('previewFeedMigration', input),
  migrateFeedsToSyncAccount: (input) => invoke('migrateFeedsToSyncAccount', input),
  onSyncAccountsChanged: (callback) => {
    const listener = (_event, accounts) => callback(accounts);
    ipcRenderer.on('tidings:syncAccountsChanged', listener);
    return () => ipcRenderer.removeListener('tidings:syncAccountsChanged', listener);
  },
  getRecentLogs: (options) => invoke('getRecentLogs', options),
  showLogsInFolder: () => invoke('showLogsInFolder'),
  refreshAll: (options) => invoke('refreshAll', options),
  refreshFeed: (feedId) => invoke('refreshFeed', feedId),
  copyFeedDiagnostic: (feedId) => invoke('copyFeedDiagnostic', feedId),
  copyEntryDiagnostic: (entryId, key) => invoke('copyEntryDiagnostic', entryId, key),
  prioritizeFeedIcon: (feedId) => invoke('prioritizeFeedIcon', feedId),
  onRefreshProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('tidings:refreshProgress', listener);
    return () => ipcRenderer.removeListener('tidings:refreshProgress', listener);
  },
  onFeedIconChanged: (callback) => {
    const listener = (_event, change) => callback(change);
    ipcRenderer.on('tidings:feedIconChanged', listener);
    return () => ipcRenderer.removeListener('tidings:feedIconChanged', listener);
  },
  enrichEntry: (entryId, options) => invoke('enrichEntry', entryId, options),
  prefetchEntries: (entryIds, options) => invoke('prefetchEntries', entryIds, options),
  enrichEntryComments: (entryId, options) => invoke('enrichEntryComments', entryId, options),
  fetchImage: (url, options) => invoke('fetchImage', url, options),
  cancelImageRequests: (activeGeneration) => invoke('cancelImageRequests', activeGeneration),
  validateWebviewTarget: (entryId, kind, url) => invoke('validateWebviewTarget', entryId, kind, url),
  recordOriginalViewFailure: (entryId, failure) => invoke('recordOriginalViewFailure', entryId, failure),
  onOriginalViewFailed: (callback) => {
    const listener = (_event, failure) => callback(failure);
    ipcRenderer.on('tidings:originalViewFailed', listener);
    return () => ipcRenderer.removeListener('tidings:originalViewFailed', listener);
  },
  configureFeedAccess: (input) => invoke('configureFeedAccess', input),
  loadFeedHistory: (feedId) => invoke('loadFeedHistory', feedId),
  addFeed: (input) => invoke('addFeed', input),
  addFeeds: (requestId, input) => invoke('addFeeds', requestId, input),
  replaceRssHubFeed: (feedId, candidateUrl) => invoke('replaceRssHubFeed', feedId, candidateUrl),
  onAddFeedsProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('tidings:addFeedsProgress', listener);
    return () => ipcRenderer.removeListener('tidings:addFeedsProgress', listener);
  },
  onOpmlImportProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('tidings:opmlImportProgress', listener);
    return () => ipcRenderer.removeListener('tidings:opmlImportProgress', listener);
  },
  onOpenFind: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('tidings:openFind', listener);
    return () => ipcRenderer.removeListener('tidings:openFind', listener);
  },
  onShortcutAction: (callback) => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on('tidings:shortcutAction', listener);
    return () => ipcRenderer.removeListener('tidings:shortcutAction', listener);
  },
  onRadarChanged: (callback) => {
    const listener = (_event, change) => callback(change);
    ipcRenderer.on('tidings:radarChanged', listener);
    return () => ipcRenderer.removeListener('tidings:radarChanged', listener);
  },
  moveFeeds: (feedIds, patch) => invoke('moveFeeds', feedIds, patch),
  updateFeed: (feedId, patch) => invoke('updateFeed', feedId, patch),
  updateCategory: (categoryId, patch) => invoke('updateCategory', categoryId, patch),
  removeCategory: (categoryId, options) => invoke('removeCategory', categoryId, options),
  removeFeed: (feedId) => invoke('removeFeed', feedId),
  removeFeeds: (feedIds) => invoke('removeFeeds', feedIds),
  importStarterFeeds: () => invoke('importStarterFeeds'),
  importOpml: (options = {}) => invoke('importOpmlDialog', options),
  importOpmlPath: (filePath, options = {}) => invoke('importOpmlPath', filePath, options),
  exportOpml: () => invoke('exportOpmlDialog'),
  exportConfig: (options) => invoke('exportConfigDialog', options),
  importConfig: (options) => invoke('importConfigDialog', options),
  chooseDirectory: (options) => invoke('chooseDirectory', options),
  exportConfigPath: (filePath, options) => invoke('exportConfigPath', filePath, options),
  importConfigPath: (filePath, options) => invoke('importConfigPath', filePath, options),
  updateSettings: (patch) => invoke('updateSettings', patch),
  clearCache: () => invoke('clearCache'),
  testAi: () => invoke('testAi'),
  summarize: (entryId) => invoke('summarize', entryId),
  summarizeStream: (requestId, entryId) => invoke('summarizeStream', requestId, entryId),
  onSummaryStream: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('tidings:summaryStream', listener);
    return () => ipcRenderer.removeListener('tidings:summaryStream', listener);
  },
  generateUnreadBrief: (options) => invoke('generateUnreadBrief', options),
  exportEntry: (entryId, format) => invoke('exportEntry', entryId, format),
  exportEntryToObsidian: (entryId) => invoke('exportEntryToObsidian', entryId),
  exportEntryToPdf: (entryId) => invoke('exportEntryToPdf', entryId),
  downloadAudio: (entryId) => invoke('downloadAudio', entryId),
  findInPage: (text, options) => invoke('findInPage', text, options),
  clearFindInPage: () => invoke('clearFindInPage'),
  translate: (entryId) => invoke('translate', entryId),
  onTranslationProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('tidings:translationProgress', listener);
    return () => ipcRenderer.removeListener('tidings:translationProgress', listener);
  },
  chat: (entryId, question) => invoke('chat', entryId, question),
  cancelChat: (requestId) => invoke('cancelChat', requestId),
  chatStream: (requestId, entryId, question) => invoke('chatStream', requestId, entryId, question),
  onChatStream: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('tidings:chatStream', listener);
    return () => ipcRenderer.removeListener('tidings:chatStream', listener);
  },
  markRead: (entryId, read) => invoke('markRead', entryId, read),
  markEntriesRead: (entryIds, read) => invoke('markEntriesRead', entryIds, read),
  markFeedRead: (feedId, read) => invoke('markFeedRead', feedId, read),
  toggleStar: (entryId) => invoke('toggleStar', entryId),
  openBriefReference: (briefId, referenceNumber) => invoke('openBriefReference', briefId, referenceNumber),
  openExternal: (url) => invoke('openExternal', url),
  copyText: (text) => invoke('copyText', text)
});
