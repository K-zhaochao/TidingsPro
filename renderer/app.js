// Tidings renderer. It keeps the prototype DOM/CSS contract and swaps mock
// data for the secure preload API when the Electron bridge is available.

const $ = (sel) => document.querySelector(sel);
const api = window.tidings || null;

// Throttled interaction ping. Tells the main process the user is actively
// scrolling/selecting/typing so it can park background refresh admission and
// keep the current interaction smooth. The IPC send is throttled to ~one per
// frame-ish window, but the local timestamp always updates so the renderer's
// own engagement checks stay accurate.
let lastInteractionAt = 0;
let lastInteractionPingAt = 0;
function noteInteraction() {
  const now = Date.now();
  lastInteractionAt = now;
  if (!api?.signalActivity) return;
  if (now - lastInteractionPingAt < 120) return;
  lastInteractionPingAt = now;
  api.signalActivity();
}

let appData = window.DATA || DATA;
let savedHead = null;
let contextMenuClickHandler = null;
let contextMenuKeyHandler = null;
let visibleFeedScopeTimer = 0;
let visibleFeedScopeKey = '';

class BoundedDataUrlCache extends Map {
  constructor(maxEntries, maxBytes) {
    super();
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.bytes = 0;
  }

  set(key, value) {
    const bytes = String(value || '').length * 2;
    this.delete(key);
    if (!bytes || bytes > this.maxBytes) return this;
    while (this.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      const oldest = this.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    super.set(key, { value, bytes });
    this.bytes += bytes;
    return this;
  }

  get(key) {
    const cached = super.get(key);
    if (!cached) return undefined;
    super.delete(key);
    super.set(key, cached);
    return cached.value;
  }

  delete(key) {
    const cached = super.get(key);
    if (cached) this.bytes = Math.max(0, this.bytes - cached.bytes);
    return super.delete(key);
  }

  clear() {
    super.clear();
    this.bytes = 0;
  }
}

const imageDataUrlCache = new BoundedDataUrlCache(48, 32 * 1024 * 1024);
class BoundedObjectUrlCache extends Map {
  constructor(maxEntries, maxBytes) {
    super();
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.bytes = 0;
  }

  set(key, value) {
    this.delete(key);
    const bytes = Math.max(0, Number(value?.bytes) || 0);
    while (this.size >= this.maxEntries || (this.size && this.bytes + bytes > this.maxBytes)) {
      this.delete(this.keys().next().value);
    }
    super.set(key, { url: value.url, bytes });
    this.bytes += bytes;
    return this;
  }

  get(key) {
    const cached = super.get(key);
    if (!cached) return undefined;
    super.delete(key);
    super.set(key, cached);
    return cached.url;
  }

  delete(key) {
    const cached = super.get(key);
    if (cached) {
      this.bytes = Math.max(0, this.bytes - cached.bytes);
      URL.revokeObjectURL?.(cached.url);
    }
    return super.delete(key);
  }

  clear() {
    for (const key of [...this.keys()]) this.delete(key);
  }
}

const imageObjectUrlCache = new BoundedObjectUrlCache(96, 48 * 1024 * 1024);
let proxiedImageObserver = null;
const proxiedImageQueue = [];
const activeProxiedImageTasks = new Set();
const proxiedImageActive = { article: 0, scope: 0, background: 0 };
let imageRequestSequence = 0;
let backgroundImageGeneration = 0;
let backgroundImageScopeKey = '';
let imageViewerSession = null;
let imageViewerController = null;
let audioSession = null;
const playbackHistory = window.TIDINGS_PLAYBACK.createHistory();
let audioDownloadBusy = false;
const PROXIED_IMAGE_FOREGROUND_CONCURRENCY = 3;
const PROXIED_IMAGE_SCOPE_CONCURRENCY = 4;
// Speculative images stay serial. The selected article and the currently
// focused feed/category each own a separate lane, so neither can be starved by
// stale offscreen work.
const PROXIED_IMAGE_BACKGROUND_CONCURRENCY = 1;
const ARTICLE_IMAGE_RETRY_DELAY_MS = 400;
const PROTOCOL_THUMBNAIL_MAX_ATTEMPTS = 2;
const PROTOCOL_THUMBNAIL_RETRY_DELAY_MS = 500;
const ARTICLE_IMAGE_HASH_SIZE = 16;
const ARTICLE_IMAGE_HASH_MAX_DISTANCE = 22;
const ARTICLE_IMAGE_COLOR_MAX_DISTANCE = 36;
const IMAGE_VIEWER_MIN_ZOOM = 1;
const IMAGE_VIEWER_MAX_ZOOM = 5;
const IMAGE_VIEWER_ZOOM_STEP = 0.25;
const LIST_VIRTUAL_THRESHOLD = 10;
const LIST_VIRTUAL_ROW_HEIGHT = 92;
const LIST_VIRTUAL_OVERSCAN = 8;
const GLOBAL_SEARCH_ROW_HEIGHT = 58;
const GLOBAL_SEARCH_OVERSCAN = 4;
const LIST_SCROLL_CACHE_LIMIT = 24;
const FEED_TREE_VIRTUAL_THRESHOLD = 10;
const FEED_TREE_ROW_HEIGHT = 34;
const FEED_TREE_CHUNK_SIZE = 20;
const FEED_TREE_OVERSCAN_CHUNKS = 1;
const CONTEXT_SUBMENU_VIRTUAL_THRESHOLD = 10;
const CONTEXT_SUBMENU_ROW_HEIGHT = 32;
const CONTEXT_SUBMENU_VISIBLE_ROWS = 7;
const CONTEXT_SUBMENU_OVERSCAN = 3;
const MEDIA_VIRTUAL_THRESHOLD = 10;
const MEDIA_VIRTUAL_POOL_SIZE = 60;
const MEDIA_VIRTUAL_OVERSCAN_ROWS = 2;
const ARTICLE_PREFETCH_DELAY_MS = 180;
const ARTICLE_PREFETCH_CONCURRENCY = 2;
const ARTICLE_PREFETCH_TOTAL_LIMIT = 6;
const ARTICLE_PREFETCH_PER_FEED_LIMIT = 2;
const LOW_ARTICLE_PREFETCH_DELAY_MS = 600;
const LOW_ARTICLE_PREFETCH_CONCURRENCY = 1;
const LOW_ARTICLE_PREFETCH_TOTAL_LIMIT = 2;
const LOW_ARTICLE_PREFETCH_PER_FEED_LIMIT = 1;
let articlePrefetchTimer = 0;
let articlePrefetchToken = 0;
let articleHoverTimer = 0;
let listThumbnailTimer = 0;
let articleListLoadLoop = null;
let pendingArticleListReset = false;
let mediaListLoadLoop = null;
let pendingMediaListReset = false;
let refreshReconcileTimer = 0;
let refreshReconcilePending = false;
let refreshSnapshotPending = false;
let snapshotLoadTail = Promise.resolve();
let syncProjectionReloadPromise = null;
let syncProjectionForcePending = false;
const syncProjectionRequestedAt = new Map();
const syncProjectionAppliedAt = new Map();

const runtimeIndex = {
  source: null,
  articleCopies: new Map(),
  mediaById: new Map(),
  feedRowsById: new Map(),
  unreadByView: new Map()
};

const listScrollPositions = new Map();

const state = {
  view: 'articles',
  activeArticle: '',
  activeFeedId: '',
  activeCategoryId: '',
  activeAccountId: null,
  collapsedCategoryIds: new Set(),
  collapsedAccountIds: new Set(),
  activeVideo: '',
  activePicture: '',
  reading: false,
  translated: false,
  originalView: false,
  originalFallbackEntryId: '',
  assistantOpen: false,
  assistantBusy: false,
  summaryTasks: new Map(),
  summaryDrafts: new Map(),
  summaryRequestIds: new Map(),
  briefGenerating: false,
  briefPending: null,
  radarHistoryOpen: false,
  briefReturnContext: null,
  assistantMessages: [],
  enriching: new Set(),
  commentEnriching: new Set(),
  translating: new Set(),
  showFavorites: false,
  showRadar: false,
  settingsTab: 'ai',
  feedSearch: '',
  feedSearchComposing: false,
  globalSearchOpen: false,
  globalSearchType: 'feeds',
  globalSearchQuery: '',
  globalSearchResults: [],
  globalSearchTotal: 0,
  globalSearchLoading: false,
  globalSearchAppending: false,
  globalSearchRevision: null,
  globalSearchActiveIndex: 0,
  globalSearchRequestGeneration: 0,
  globalSearchSubmitGeneration: null,
  globalSearchTimer: 0,
  globalSearchFrame: 0,
  globalSearchComposing: false,
  globalSearchDialogSession: null,
  feedSaveQueues: new Map(),
  feedSort: '',
  feedSortDirection: 'asc',
  feedCategoryFilter: 'all',
  feedAccountFilter: 'all',
  feedViewFilter: 'all',
  feedRenderLimit: 50,
  selectedFeedIds: new Set(),
  feedMigrationBusy: false,
  shortcutRecordingKey: '',
  unreadListScopeKey: '',
  unreadRetainedReadIds: new Set(),
  scrollReadEntryIds: new Set(),
  activeAiProviderId: '',
  revealedAiProviderKeys: {},
  draftAiProviders: [],
  providerCatalogOpen: false,
  providerCatalogGroup: 'featured',
  providerCatalogQuery: '',
  syncAccounts: [],
  syncAccountsLoaded: false,
  syncAccountsLoading: false,
  syncAccountsLoadError: '',
  activeSyncAccountId: '',
  syncAccountDraft: null,
  syncAccountBusy: '',
  syncAccountRenderLimit: 10,
  syncCredentialStorageStatus: '',
  videoListScrollTop: 0,
  listVirtualItems: [],
  listVirtualActive: false,
  listVirtualFrame: 0,
  listVirtualRange: '',
  listVirtualStart: 0,
  listVirtualPool: [],
  listVirtualItemById: new Map(),
  listScopeKey: '',
  articleListPage: { key: '', nextCursor: null, loading: false },
  mediaListPage: { key: '', nextCursor: null, loading: false },
  mediaVirtualItems: [],
  mediaVirtualActive: false,
  mediaVirtualFrame: 0,
  mediaVirtualRange: '',
  mediaVirtualVisibleRange: '',
  mediaVirtualPool: [],
  mediaVirtualStart: -1,
  mediaVirtualLayout: '',
  feedTreeRows: [],
  feedTreeVirtualActive: false,
  feedTreeFrame: 0,
  feedTreeRange: '',
  videoRestoreScrollTop: null,
  contentRenderToken: 0,
  readerScrollRestore: null,
  contentResizeObserver: null,
  detachPlayerResize: null,
  selectionGeneration: 0,
  addProgressRequestId: '',
  addProgress: [],
  addProgressSummary: null,
  addTargetAccountId: '',
  addDestinationRenderLimit: 10,
  opmlImporting: false,
  configIncludeSecrets: false,
  configImportSecrets: false,
  logsOpen: false,
  logsLoading: false,
  logsRecent: null,
  refreshing: false,
  refreshProgress: { active: false, total: 0, completed: 0, ok: 0, failed: 0 },
  loading: false,
  error: ''
};

const articleFindState = {
  open: false,
  query: '',
  matches: [],
  activeIndex: -1,
  composed: false,
  highlighted: null,
  frame: 0
};

let readerPanel;
let settingsSearch;
const readerNavigationState = {
  frame: 0,
  layoutFrame: 0,
  railFrame: 0,
  railMetrics: null,
  headings: [],
  headingTops: [],
  activeIndex: -1,
  percent: -1,
  contentId: ''
};

const I18N = window.TIDINGS_I18N || {
  LOCALES: [{ value: 'zh-CN', label: '简体中文', ai: '简体中文' }, { value: 'en-US', label: 'English', ai: 'English' }],
  normalizeLocale: (locale) => locale || 'en-US',
  t: (_locale, key, params = {}) => String(key).replace(/\{(\w+)\}/g, (_, name) => params[name] ?? ''),
  aiLanguage: (locale) => (locale === 'en-US' ? 'English' : '简体中文')
};
const SHORTCUTS = window.TIDINGS_SHORTCUTS;
const DEFAULT_SHORTCUTS = SHORTCUTS.DEFAULT_SHORTCUTS;
const SHORTCUT_ACTION_KEYS = Object.keys(DEFAULT_SHORTCUTS);
const FEED_MANAGER_BATCH_SIZE = 50;
const CATEGORY_MANAGER_BATCH_SIZE = 20;
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const platformInfo = () => appData.platform || DATA.platform || {
  os: IS_MAC ? 'darwin' : 'unknown', isMac: IS_MAC, isWindows: false, dockBadge: IS_MAC
};
const platformKey = (key) => (platformInfo().isWindows ? `${key}.windows` : key);
const applyPlatformPresentation = () => {
  document.documentElement.dataset.platform = platformInfo().os || 'unknown';
  if (platformInfo().isWindows) document.title = 'TidingsPro';
};
const currentLocale = () => I18N.normalizeLocale(appData.settings?.general?.language || 'en-US');
// Keep IDs, form values, sync and OPML tied to the original library names.
const categoryLabelsBySnapshot = new WeakMap();
function categoryLabel(name) {
  const locale = currentLocale();
  if (!name || locale !== 'zh-CN') return name;
  const categories = appData.categories;
  if (categories && !categoryLabelsBySnapshot.has(categories)) {
    categoryLabelsBySnapshot.set(categories, window.TIDINGS_CATEGORY_LABELS.displayNames(categories, locale));
  }
  return categoryLabelsBySnapshot.get(categories)?.get(name) ?? window.TIDINGS_CATEGORY_LABELS.categoryLabel(name, locale);
}

const t = (key, params) => I18N.t(currentLocale(), key, params);
const uiIcon = window.tidingsIcon;
const languageLabel = (item) => currentLocale() === 'zh-CN' ? item.zhLabel || item.label : item.label;
const localeOptions = () => I18N.LOCALES.map((item) => ({ value: item.value, label: languageLabel(item) }));
const aiOutputLanguageOptions = () => I18N.LOCALES.map((item) => ({ value: item.ai || item.label, label: languageLabel(item) }));
const viewLabel = (key) => t(`view.${key === 'x' ? 'x' : key}`);
const feedViewOptions = () => FEED_VIEW_OPTIONS.map((item) => ({ value: item.value, label: viewLabel(item.value) }));
const settingsNavItems = () => {
  const items = [...(appData.settingsNav || DATA.settingsNav)];
  if (!items.some((item) => item.key === 'syncAccounts')) {
    const dataIndex = items.findIndex((item) => item.key === 'data');
    items.splice(dataIndex < 0 ? items.length : dataIndex, 0, { key: 'syncAccounts', icon: '⇄' });
  }
  return items.map((item) => ({ ...item, label: t(`nav.${item.key}`) }));
};
const aiSceneDefs = () => AI_SCENES.map((scene) => ({
  ...scene,
  label: t(scene.labelKey),
  desc: t(scene.descKey)
}));

const ICONS = {
  all: '<svg viewBox="0 0 24 24" fill="none"><path d="M4 6h16M4 12h16M4 18h10" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  articles: '<svg viewBox="0 0 24 24" fill="none"><rect x="4" y="3" width="16" height="18" rx="2" stroke="currentColor" stroke-width="1.8"/><path d="M8 8h8M8 12h8M8 16h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  x: '<svg class="view-icon-forum" viewBox="0 0 1024 1024" fill="none"><path d="M262.9632 748.9024c-6.8608 0-13.6192-2.2528-19.2512-6.7072a30.80704 30.80704 0 0 1-10.5472-32.5632c1.28-4.5056 2.6112-9.1648 3.9936-13.9776 6.144-21.4528 17.3056-60.416 15.5136-73.6256-87.2448-50.176-139.2128-131.1232-139.2128-217.2416 0-147.6096 150.4768-267.6736 335.4112-267.6736 184.9344 0 335.4112 120.064 335.4112 267.6736s-150.4768 267.6736-335.4112 267.6736c-13.568 0-27.2384-0.6656-40.6528-1.9456-10.752 0.4608-50.2272 25.3952-76.3904 41.8816-18.2272 11.52-37.0688 23.3984-53.9136 32.6656-4.6592 2.56-9.8304 3.84-14.9504 3.84zM448.9216 178.0736c-162.3552 0-294.4512 101.6832-294.4512 226.7136 0 72.192 45.5168 140.7488 121.7536 183.4496 27.8016 15.5648 17.6128 58.1632 3.2768 108.544 10.0352-6.0928 20.4288-12.6464 30.6176-19.0976 50.7904-32.0512 80.5376-50.1248 102.144-47.9744 12.1344 1.1776 24.4736 1.7408 36.7104 1.7408 162.3552 0 294.4512-101.6832 294.4512-226.7136-0.0512-124.9792-132.1472-226.6624-294.5024-226.6624z" fill="currentColor"/><path d="M804.3008 884.6848c-4.7104 0-9.472-1.1776-13.824-3.584-13.056-7.168-27.5456-16.3328-41.5744-25.1904-18.8416-11.8784-47.2064-29.7472-56.32-31.2832-10.1376 0.9728-20.48 1.4336-30.7712 1.4336-86.1696 0-166.7584-33.8944-215.552-90.624a20.50048 20.50048 0 0 1 2.1504-28.8768 20.50048 20.50048 0 0 1 28.8768 2.1504c41.1648 47.8208 110.1312 76.3392 184.5248 76.3392 9.2672 0 18.5856-0.4608 27.648-1.3312 18.0736-1.6896 41.4208 12.3904 81.2544 37.4784l13.0048 8.192c-9.5232-35.328-14.0288-64.512 8.0384-76.8512 56.832-31.8464 90.7776-82.7904 90.7776-136.3456 0-46.3872-24.2688-89.6512-68.3008-121.9072a20.46464 20.46464 0 0 1-4.4032-28.6208 20.46464 20.46464 0 0 1 28.6208-4.4032c54.0672 39.5776 85.0432 96.0512 85.0432 154.9824 0 66.9184-39.7824 129.792-106.752 169.216 0.0512 11.1616 7.5776 37.4272 11.776 52.224 1.0752 3.6864 2.0992 7.2704 3.072 10.752a28.416 28.416 0 0 1-9.728 30.0032c-5.0176 4.1472-11.264 6.2464-17.5616 6.2464z" fill="currentColor"/></svg>',
  pictures: '<svg viewBox="0 0 24 24" fill="none"><rect x="3" y="4" width="18" height="16" rx="2.5" stroke="currentColor" stroke-width="1.8"/><circle cx="8.5" cy="9" r="1.8" stroke="currentColor" stroke-width="1.5"/><path d="M4 17l4.5-4 3 2.5L15 11l5 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  videos: '<svg class="view-icon-video" viewBox="0 0 24 24" fill="none"><rect class="video-frame" x="2.5" y="5" width="19" height="14" rx="4" stroke="currentColor" stroke-width="1.7" fill="none"/><path class="video-play" d="M10 9.2v5.6l5-2.8-5-2.8Z" fill="currentColor"/></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none"><rect x="8" y="3" width="8" height="13" rx="4" stroke="currentColor" stroke-width="1.8"/><path d="M5 11.5a7 7 0 0 0 14 0M12 18.5V22M8.5 22h7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  audioForward15: '<svg viewBox="0 0 1031 1024" aria-hidden="true"><path d="M873.409939 772.336485a15.522909 15.522909 0 0 0-25.654303-17.462303c-78.731636 115.704242-207.507394 188.276364-350.037333 193.24897C253.882182 956.648727 49.314909 765.889939 40.804848 522.061576S223.053576 73.658182 466.881939 65.148121c203.403636-7.105939 383.922424 125.47103 439.753697 318.239031a15.515152 15.515152 0 1 0 29.804606-8.626425C876.675879 168.409212 683.48897 26.530909 465.795879 34.133333 204.838788 43.248485.682667 262.182788 9.790061 523.139879s228.049455 465.12097 489.006545 456.005818c152.521697-5.329455 290.373818-83.013818 374.613333-206.809212z"/><path d="M1000.773818 278.985697a15.515152 15.515152 0 1 0-27.027394-15.235879l-61.920969 109.816243a15.515152 15.515152 0 1 0 27.027393 15.235878l61.92097-109.816242zM1011.285333 605.222788a15.515152 15.515152 0 1 0 0-31.030303h-162.909091a15.515152 15.515152 0 1 0 0 31.030303h162.909091z"/><path d="M915.393939 671.162182a15.515152 15.515152 0 1 0 31.030303 0v-162.909091a15.515152 15.515152 0 1 0-31.030303 0v162.909091zM327.672242 408.855273h24.576v199.400727h-32.674909V448.232727c-12.008727 10.891636-27.089455 18.990545-45.521454 24.296728v-32.395637c8.936727-2.234182 18.432-6.144 28.485818-11.729454 10.053818-6.144 18.432-12.567273 25.134545-19.549091zM403.075879 408.855273h121.483636v28.765091H429.327515l-5.585454 54.737454h.837818a54.900364 54.900364 0 0 1 21.224727-13.405091c7.261091-2.792727 15.36-4.189091 24.296727-4.189091 18.711273 0 34.071273 6.144 45.800728 18.432 11.729455 12.288 17.873455 29.323636 17.873454 50.827637 0 20.666182-7.819636 37.422545-23.458909 50.548363-14.522182 11.729455-31.557818 17.594182-51.386182 17.594182-18.152727 0-33.792-5.026909-46.638545-14.801454-14.522182-10.891636-22.341818-25.693091-23.738182-44.125091h32.116364c1.396364 10.891636 5.585455 18.990545 12.846545 24.296727 6.144 4.468364 14.801455 6.981818 25.693091 6.981818 11.729455 0 21.783273-3.630545 29.882182-10.891636 7.819636-7.261091 12.008727-17.035636 12.008727-29.323637 0-13.405091-3.630545-24.017455-10.333091-31.557818-6.702545-7.819636-16.756364-11.450182-29.602909-11.450182-8.657455 0-16.197818 1.396364-22.341818 4.468364-6.981818 3.351273-12.288 8.378182-16.197818 15.36h-30.440728l10.891637-112.267636zM616.16097 459.962182c37.981091 0 58.926545 15.080727 62.277818 45.800727h-30.999273c-2.234182-7.261091-5.585455-12.567273-10.053818-15.36-4.747636-3.072-12.008727-4.468364-21.783273-4.468364-8.378182 0-14.801455 1.117091-18.990545 3.630546-5.026909 2.513455-7.261091 6.423273-7.261091 12.008727 0 4.468364 3.630545 8.657455 11.450182 12.008727 4.747636 1.954909 14.242909 4.747636 28.765091 8.378182 16.197818 3.909818 28.485818 8.378182 36.305454 13.684364 11.450182 7.261091 17.314909 17.594182 17.314909 30.440727 0 30.72-21.783273 46.08-65.070545 46.08-40.215273 0-61.719273-17.035636-64.791273-50.827636h30.999273c1.675636 9.216 5.026909 15.639273 9.774545 19.549091 4.747636 3.351273 12.288 5.306182 22.900364 5.306182 22.341818 0 33.512727-6.144 33.512727-17.873455 0-6.702545-4.189091-12.008727-12.567273-15.918545-4.468364-2.234182-13.963636-4.747636-28.485818-8.09891-17.035636-3.909818-29.044364-8.098909-36.026182-12.567272-11.170909-6.981818-16.756364-16.756363-16.756363-29.323637 0-13.405091 5.306182-23.738182 16.477091-30.999272 10.891636-7.819636 25.134545-11.450182 43.008-11.450182z"/></svg>',
  audioBack15: '<svg viewBox="0 0 1031 1024" aria-hidden="true"><path d="M147.991273 772.336485a15.522909 15.522909 0 0 1 25.654303-17.462303c78.731636 115.704242 207.507394 188.276364 350.037333 193.24897 243.828364 8.517818 448.395636-182.248727 456.913455-426.077091 8.517818-243.828364-182.248727-448.395636-426.077091-456.913455-203.403636-7.105939-383.922424 125.47103-439.753697 318.23903a15.515152 15.515152 0 1 1-29.804606-8.626424C144.725333 168.409212 337.912242 26.530909 555.605333 34.133333c260.957091 9.115152 465.12097 228.049455 456.005819 489.006546-9.115152 260.957091-228.049455 465.12097-489.006546 456.005818-152.513939-5.329455-290.373818-83.013818-374.613333-206.809212z"/><path d="M20.627394 278.985697a15.515152 15.515152 0 1 1 27.019636-15.243636l61.92097 109.816242a15.515152 15.515152 0 1 1-27.027394 15.235879L20.627394 278.985697zM394.627879 408.855273h24.576v199.400727h-32.674909V448.232727c-12.008727 10.891636-27.089455 18.990545-45.521455 24.296728v-32.395637c8.936727-2.234182 18.432-6.144 28.485818-11.729454 10.053818-6.144 18.432-12.567273 25.134546-19.549091zM470.031515 408.855273h121.483637v28.765091H496.283152l-5.585455 54.737454h.837818a54.900364 54.900364 0 0 1 21.224727-13.405091c7.261091-2.792727 15.36-4.189091 24.296728-4.189091 18.711273 0 34.071273 6.144 45.800727 18.432 11.729455 12.288 17.873455 29.323636 17.873455 50.827637 0 20.666182-7.819636 37.422545-23.45891 50.548363-14.522182 11.729455-31.557818 17.594182-51.386181 17.594182-18.152727 0-33.792-5.026909-46.638546-14.801454-14.522182-10.891636-22.341818-25.693091-23.738182-44.125091h32.116364c1.396364 10.891636 5.585455 18.990545 12.846545 24.296727 6.144 4.468364 14.801455 6.981818 25.693091 6.981818 11.729455 0 21.783273-3.630545 29.882182-10.891636 7.819636-7.261091 12.008727-17.035636 12.008727-29.323637 0-13.405091-3.630545-24.017455-10.33309-31.557818-6.702545-7.819636-16.756364-11.450182-29.60291-11.450182-8.657455 0-16.197818 1.396364-22.341818 4.468364-6.981818 3.351273-12.288 8.378182-16.197818 15.36h-30.440727l10.891636-112.267636zM683.116606 459.962182c37.981091 0 58.926545 15.080727 62.277818 45.800727H714.395152c-2.234182-7.261091-5.585455-12.567273-10.053819-15.36-4.747636-3.072-12.008727-4.468364-21.783272-4.468364-8.378182 0-14.801455 1.117091-18.990546 3.630546-5.026909 2.513455-7.261091 6.423273-7.261091 12.008727 0 4.468364 3.630545 8.657455 11.450182 12.008727 4.747636 1.954909 14.242909 4.747636 28.765091 8.378182 16.197818 3.909818 28.485818 8.378182 36.305455 13.684364 11.450182 7.261091 17.314909 17.594182 17.314909 30.440727 0 30.72-21.783273 46.08-65.070546 46.08-40.215273 0-61.719273-17.035636-64.791273-50.827636h30.999273c1.675636 9.216 5.026909 15.639273 9.774546 19.549091 4.747636 3.351273 12.288 5.306182 22.900363 5.306182 22.341818 0 33.512727-6.144 33.512727-17.873455 0-6.702545-4.189091-12.008727-12.567273-15.918545-4.468364-2.234182-13.963636-4.747636-28.485818-8.09891-17.035636-3.909818-29.044364-8.098909-36.026182-12.567272-11.170909-6.981818-16.756364-16.756364-16.756364-29.323637 0-13.405091 5.306182-23.738182 16.477091-30.999272 10.891636-7.819636 25.134545-11.450182 43.008-11.450182zM20.945455 581.818182c-8.572121 0-15.375515-6.94303-15.375516-15.515152s6.803394-15.515152 15.375516-15.515151h175.879757c8.572121 0 15.212606 6.94303 15.212606 15.515152s-6.640485 15.515152-15.212606 15.515152H20.945455z"/></svg>',
  audioVolume: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 10v4h4l5 4V6l-5 4H4Z" fill="currentColor"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a7.5 7.5 0 0 1 0 11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  audioMuted: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 10v4h4l5 4V6l-5 4H4Z" fill="currentColor"/><path d="m16 9 5 6m0-6-5 6" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>'
};

const isMedia = (view) => view === 'pictures' || view === 'videos';
const FEED_VIEW_OPTIONS = [
  { value: 'articles' },
  { value: 'x' },
  { value: 'pictures' },
  { value: 'videos' },
  { value: 'audio' }
];
const VIEW_KEYS = ['all', 'articles', 'x', 'pictures', 'videos', 'audio'];
const AI_SCENES = [
  { key: 'summary', setting: 'ai.summaryEnabled', icon: 'document', labelKey: 'ai.scene.summary.title', descKey: 'ai.scene.summary.desc' },
  { key: 'translate', setting: 'ai.translateEnabled', icon: 'language', labelKey: 'ai.scene.translate.title', descKey: 'ai.scene.translate.desc' },
  { key: 'chat', setting: 'ai.chatEnabled', icon: 'message', labelKey: 'ai.scene.chat.title', descKey: 'ai.scene.chat.desc' },
  { key: 'brief', setting: 'ai.briefEnabled', icon: 'radar', labelKey: 'ai.scene.brief.title', descKey: 'ai.scene.brief.desc' }
];
const BRIEF_VIEW_KEYS = { all: 'view.all', articles: 'view.articles', x: 'view.x' };
const PENDING_BRIEF_PREFIX = 'brief:pending:';
const AI_PROVIDER_TYPES = window.TIDINGS_PROVIDER_CATALOG || [
  { value: 'openai-compatible', group: 'featured', endpoint: '', model: '', icon: '' }
];
const AI_ENDPOINT_POLICY = window.TIDINGS_AI_ENDPOINT_POLICY;
const INSECURE_HTTP_CONSENT_VERSION = AI_ENDPOINT_POLICY?.INSECURE_HTTP_CONSENT_VERSION || 1;
const KNOWN_PROVIDER_ENDPOINTS = new Set(AI_PROVIDER_TYPES.map((item) => item.endpoint).filter(Boolean));
const KNOWN_PROVIDER_MODELS = new Set(AI_PROVIDER_TYPES.map((item) => item.model).filter(Boolean));
const KNOWN_PROVIDER_NAMES = new Set(AI_PROVIDER_TYPES.flatMap((item) => window.TIDINGS_I18N.LOCALES.flatMap(({ value: locale }) => {
  const key = `ai.providerTypes.${item.value}`;
  return ['label', 'name'].map((suffix) => window.TIDINGS_I18N.t(locale, `${key}.${suffix}`)).filter((name) => name && name !== `${key}.label` && name !== `${key}.name`);
})));
const KNOWN_PROVIDER_VALUES = new Set(AI_PROVIDER_TYPES.map((item) => item.value).filter(Boolean));
const RICH_HTML_TAGS = new Set(['a', 'b', 'blockquote', 'br', 'code', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'i', 'li', 'ol', 'p', 'pre', 'section', 'span', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']);
const RICH_STYLE_PROPS = new Set([
  'color', 'background-color', 'font-weight', 'font-style', 'font-size', 'line-height', 'letter-spacing',
  'text-align', 'text-decoration', 'padding', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom',
  'margin', 'margin-left', 'margin-right', 'margin-top', 'margin-bottom', 'border-left', 'border-radius'
]);
const ARTICLE_TOOLBAR_IDS = ['translate', 'original', 'refresh', 'openExternal', 'star', 'readMode', 'copyLink', 'markRead', 'copyTitleLink', 'exportMarkdown', 'exportPdf', 'exportObsidian'];
const ARTICLE_TOOLBAR_DEFAULT_QUICK = ['translate', 'original', 'refresh', 'openExternal', 'star', 'readMode', 'copyLink'];
const ARTICLE_TOOLBAR_DEFAULT_MORE = ['markRead', 'copyTitleLink', 'exportPdf', 'exportMarkdown', 'exportObsidian'];
const ARTICLE_BODY_CHUNK_SIZE = 10;
const ORIGINAL_VIEW_INITIAL_TIMEOUT_MS = 4000;
const ORIGINAL_VIEW_DOCUMENT_TIMEOUT_MS = 10000;
const ORIGINAL_VIEW_CONTENT_CHECK_TIMEOUT_MS = 500;
const ARTICLE_TOOLBAR_META = {
  translate: { buttonId: 'btnTranslate', labelKey: 'actions.translate', icon: '<svg viewBox="0 0 24 24" width="17" height="17"><path d="M4 5h7M7.5 5v2c0 3-1.5 5-4 6m1-3c0 2 2 3.5 4.5 3.5M14 19l3.5-9 3.5 9m-6-3h5" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
  original: { buttonId: 'btnOriginal', labelKey: 'actions.original', icon: '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" stroke="currentColor" stroke-width="1.7" fill="none"/><path d="M8 9h8M8 13h8M8 17h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>' },
  refresh: { buttonId: 'btnRefreshArticle', labelKey: 'actions.refreshArticle', icon: '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M20 11a8 8 0 1 0-.5 4" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/><path d="M20 4v5h-5" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
  openExternal: { buttonId: 'btnOpenExternal', labelKey: 'actions.openExternal', icon: '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/><path d="M14 4h6v6M20 4l-9 9" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
  star: { buttonId: 'btnStar', labelKey: 'actions.star', icon: '☆' },
  readMode: { buttonId: 'btnReadMode', labelKey: 'actions.readMode', icon: '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3m13 5h3a2 2 0 0 0 2-2v-3" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/></svg>' },
  copyLink: { buttonId: 'btnShare', labelKey: 'actions.copyLink', icon: '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M9.5 14.5 14.5 9.5M11 6.5l1.2-1.2a4 4 0 0 1 5.7 5.7l-1.2 1.2M13 17.5l-1.2 1.2a4 4 0 0 1-5.7-5.7l1.2-1.2" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
  markRead: { buttonId: 'btnMarkReadArticle', labelKey: 'actions.markReadToggle', icon: '<svg viewBox="0 0 24 24" width="16" height="16"><circle cx="12" cy="12" r="5.5" stroke="currentColor" stroke-width="1.8" fill="none"/></svg>' },
  copyTitleLink: { buttonId: 'btnCopyTitleLink', labelKey: 'actions.copyTitleLink', icon: '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M8 8h10M8 12h10M8 16h6M5 5h.01M5 9h.01M5 13h.01" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/></svg>' },
  exportMarkdown: { buttonId: 'btnExportMarkdown', labelKey: 'actions.exportMarkdown', icon: '<span class="toolbar-text-icon">MD</span>' },
  exportPdf: { buttonId: 'btnExportPdf', labelKey: 'actions.exportPdf', icon: '<span class="toolbar-text-icon">PDF</span>' },
  exportObsidian: { buttonId: 'btnExportObsidian', labelKey: 'actions.exportObsidian', icon: '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M7 3h7l4 4v14H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" stroke="currentColor" stroke-width="1.7" fill="none"/><path d="M14 3v5h5M9 13h6M9 17h4" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linecap="round"/></svg>' }
};
const esc = (value = '') => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
let tooltipWindowBlurWired = false;
let tooltipSuppressionCleanup = null;
function suppressFastTooltips() {
  tooltipSuppressionCleanup?.();
  document.documentElement.classList.add('tooltips-suppressed');
  const active = document.activeElement;
  if (active?.matches?.('button[data-tooltip]')) active.blur();
  const release = () => {
    document.documentElement.classList.remove('tooltips-suppressed');
    window.removeEventListener('pointermove', release, true);
    document.removeEventListener('keydown', release, true);
    if (tooltipSuppressionCleanup === cleanup) tooltipSuppressionCleanup = null;
  };
  const cleanup = () => {
    window.removeEventListener('pointermove', release, true);
    document.removeEventListener('keydown', release, true);
  };
  tooltipSuppressionCleanup = cleanup;
  window.addEventListener('pointermove', release, true);
  document.addEventListener('keydown', release, true);
}
function applyFastTooltips(root = document) {
  if (!tooltipWindowBlurWired) {
    window.addEventListener('blur', suppressFastTooltips);
    tooltipWindowBlurWired = true;
  }
  root.querySelectorAll('button[title], button[data-tooltip]').forEach((button) => {
    const label = button.dataset.tooltip || button.getAttribute('title') || '';
    if (!label) return;
    button.dataset.tooltip = label;
    if (!button.getAttribute('aria-label')) button.setAttribute('aria-label', label);
    if (!button.classList.contains('brief-ref-link')) button.removeAttribute('title');
    if (button.dataset.fastTooltipWired !== '1') {
      button.dataset.fastTooltipWired = '1';
      button.addEventListener('click', (event) => {
        if (event.detail > 0) suppressFastTooltips();
      });
    }
  });
}
const maskSecretDisplay = (value = '') => {
  const secret = String(value || '');
  if (!secret || secret.includes('••••')) return secret;
  return '••••';
};
const settings = () => appData.settings || {};
const aiSettings = () => settings().ai || {};
const isHeadingBlock = (block) => /^h[1-6]$/.test(block?.t || '');
const isTextBlock = (block) => block && (isHeadingBlock(block) || ['p', 'quote', 'list', 'pre', 'html', 'table'].includes(block.t));
const safeHttpUrl = (value = '') => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : '';
  } catch {
    return '';
  }
};
const nextFrame = (fn) => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fn);
  else setTimeout(fn, 0);
};
const afterPaint = (fn) => nextFrame(() => setTimeout(fn, 0));

function normalizeArticleToolbarLayout(toolbar = settings().toolbar || {}) {
  const known = ARTICLE_TOOLBAR_IDS;
  const unique = (list, fallback) => {
    const out = [];
    for (const item of Array.isArray(list) ? list : fallback) {
      if (known.includes(item) && !out.includes(item)) out.push(item);
    }
    return out;
  };
  const quick = unique(toolbar.articleQuick, ARTICLE_TOOLBAR_DEFAULT_QUICK);
  const more = unique(toolbar.articleMore, ARTICLE_TOOLBAR_DEFAULT_MORE).filter((item) => !quick.includes(item));
  for (const item of known) {
    if (!quick.includes(item) && !more.includes(item)) more.push(item);
  }
  return { quick, more };
}

function articleActionLabel(actionId, content = appData.content?.[state.activeArticle]) {
  if (actionId === 'markRead') return content?.read ? t('article.markUnread') : t('article.markRead');
  if (actionId === 'readMode') return readingModeLabel(state.reading);
  if (actionId === 'exportObsidian' && (!getSetting('integrations.obsidian.enabled') || !getSetting('integrations.obsidian.path'))) return t('actions.exportObsidianNeedsPath');
  const meta = ARTICLE_TOOLBAR_META[actionId];
  return meta?.labelKey ? t(meta.labelKey) : actionId;
}

function renderToolbarButton(actionId, content) {
  const meta = ARTICLE_TOOLBAR_META[actionId];
  if (!meta) return '';
  const label = articleActionLabel(actionId, content);
  const aria = actionId === 'readMode' ? readingModeLabel(state.reading, true) : label;
  const icon = actionId === 'star' && content?.starred ? '★' : meta.icon;
  return `<button class="icon-btn" id="${esc(meta.buttonId)}" data-article-action="${esc(actionId)}" title="${esc(label)}" aria-label="${esc(aria)}" data-tooltip="${esc(label)}">${icon}</button>`;
}

// Keep focus and SVG nodes while moving between entries. A restored media
// header gets fresh listeners because its actions element is a new node.
const articleToolbarKeys = new WeakMap();
function renderArticleToolbar(content = appData.content?.[state.activeArticle]) {
  readerPanel?.syncToolbar();
  const actions = $('#contentActions');
  if (!actions) return;
  const layout = normalizeArticleToolbarLayout();
  const key = JSON.stringify([layout.quick, currentLocale(), readingModeLabel(state.reading, true),
    articleActionLabel('exportObsidian')]);
  if (articleToolbarKeys.get(actions) !== key) {
    actions.innerHTML = `
      ${layout.quick.map((actionId) => renderToolbarButton(actionId, content)).join('')}
      <button class="icon-btn" title="${esc(t('common.more'))}" aria-label="${esc(t('common.more'))}" data-tooltip="${esc(t('common.more'))}" id="btnMore">⋯</button>`;
    wireContentHead();
    applyFastTooltips(actions);
    articleToolbarKeys.set(actions, key);
  }
  updateArticleToolbarState(content);
  const more = actions.querySelector('#btnMore');
  if (more) more.disabled = !content || !!content.isBrief;
}

function updateArticleToolbarState(content = appData.content?.[state.activeArticle]) {
  const url = safeHttpUrl(content?.link || '');
  const isBrief = !!content?.isBrief;
  const isBusy = !!content && state.enriching.has(content.id);
  const set = (actionId, { disabled = false, on = false, text = null, label = null, extraClass = '' } = {}) => {
    const button = $(`#${ARTICLE_TOOLBAR_META[actionId]?.buttonId}`);
    if (!button) return;
    if (button.disabled !== !!disabled) button.disabled = !!disabled;
    button.classList.toggle('on', !!on);
    button.classList.toggle('refreshing', actionId === 'refresh' && !!extraClass);
    if (text !== null && button.textContent !== text) button.textContent = text;
    if (label && button.dataset.tooltip !== label) {
      button.dataset.tooltip = label;
      button.setAttribute('aria-label', label);
    }
  };
  set('translate', { disabled: !content || isBrief, on: !!state.translated });
  set('original', { disabled: !url, on: !!state.originalView });
  set('refresh', { disabled: !content || isBrief || content?.canFetchFullText === false || isBusy, extraClass: isBusy ? 'refreshing' : '' });
  set('openExternal', { disabled: !url });
  set('star', { disabled: !content || isBrief, text: content?.starred ? '★' : '☆' });
  $('#btnStar')?.classList.toggle('starred', !!content?.starred);
  $('#btnStar')?.setAttribute('aria-pressed', String(!!content?.starred));
  set('readMode', { disabled: !content });
  set('copyLink', { disabled: !url });
  set('copyTitleLink', { disabled: !url });
  set('exportMarkdown', { disabled: !content || isBrief });
  set('exportPdf', { disabled: !content || isBrief });
  set('exportObsidian', { disabled: !content || isBrief });
  set('markRead', {
    disabled: !content || isBrief,
    label: articleActionLabel('markRead', content)
  });
}

function decodeInlineHtmlText(value = '') {
  return String(value || '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function isEscapedImagePlaceholder(value = '') {
  const decoded = decodeInlineHtmlText(value)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /^<\s*img\b[^>]*\bsrc=(?:"[^"]+"|'[^']+')[^>]*>$/i.test(decoded);
}

function setArticleImageState(img, status) {
  const frame = img.closest('.article-image-frame');
  if (!frame) return;
  if (status === 'loaded') {
    frame.style.removeProperty('aspect-ratio');
    suppressAdjacentDuplicateArticleImage(img);
    const next = frame.nextElementSibling?.querySelector?.('.article-image');
    if (next?.closest('.article-image-frame')?.classList.contains('is-loaded')) suppressAdjacentDuplicateArticleImage(next);
  }
  if (status !== 'error') delete frame.dataset.errorCode;
  frame.classList.toggle('is-loading', status === 'loading');
  frame.classList.toggle('is-loaded', status === 'loaded');
  frame.classList.toggle('is-error', status === 'error');
  if (status === 'loaded' || status === 'error') {
    frame.tabIndex = 0;
    frame.setAttribute('role', 'button');
    frame.setAttribute('aria-label', t(status === 'loaded' ? 'img.openViewer' : 'img.error'));
  } else {
    frame.removeAttribute('tabindex');
    frame.removeAttribute('role');
    frame.removeAttribute('aria-label');
  }
  if (status === 'loaded' || status === 'error') scheduleReaderHeadingTopRefresh();
  scheduleReaderNavigationUpdate();
}

function closeImageViewer({ restoreFocus = true } = {}) {
  const viewer = document.querySelector('.image-viewer');
  if (!viewer) return;
  imageViewerController?.cleanup?.();
  imageViewerController = null;
  document.documentElement.classList.remove('image-viewer-open');
  $('#app')?.removeAttribute('inert');
  imageViewerSession?.deactivate({ restoreFocus });
  imageViewerSession = null;
  viewer.remove();
}

function clampImageViewerPan(controller) {
  const rect = controller.stageRect;
  const maxX = Math.max(0, ((controller.baseWidth * controller.zoom) - rect.width) / 2);
  const maxY = Math.max(0, ((controller.baseHeight * controller.zoom) - rect.height) / 2);
  controller.panX = Math.max(-maxX, Math.min(maxX, controller.panX));
  controller.panY = Math.max(-maxY, Math.min(maxY, controller.panY));
  return { maxX, maxY };
}

function renderImageViewerTransform(controller, { announce = false } = {}) {
  const bounds = clampImageViewerPan(controller);
  controller.image.style.width = `${controller.baseWidth}px`;
  controller.image.style.height = `${controller.baseHeight}px`;
  controller.image.style.transform = `translate3d(calc(-50% + ${controller.panX}px), calc(-50% + ${controller.panY}px), 0) scale(${controller.zoom})`;
  controller.viewer.classList.toggle('is-zoomed', controller.zoom > IMAGE_VIEWER_MIN_ZOOM + 0.001);
  controller.viewer.classList.toggle('is-pannable', bounds.maxX > 0.5 || bounds.maxY > 0.5);
  const percent = Math.round(controller.zoom * 100);
  controller.output.textContent = `${percent}%`;
  controller.output.setAttribute('aria-label', t('img.zoomLevel', { percent }));
  controller.zoomOut.disabled = controller.zoom <= IMAGE_VIEWER_MIN_ZOOM + 0.001;
  controller.zoomIn.disabled = controller.zoom >= IMAGE_VIEWER_MAX_ZOOM - 0.001;
  if (announce) controller.output.setAttribute('aria-live', 'polite');
}

function fitImageViewer(controller, { preserveZoom = false } = {}) {
  const rect = controller.stage.getBoundingClientRect();
  controller.stageRect = rect;
  const fit = Math.min(rect.width / controller.naturalWidth, rect.height / controller.naturalHeight);
  controller.baseWidth = Math.max(1, controller.naturalWidth * fit);
  controller.baseHeight = Math.max(1, controller.naturalHeight * fit);
  if (!preserveZoom) {
    controller.zoom = IMAGE_VIEWER_MIN_ZOOM;
    controller.panX = 0;
    controller.panY = 0;
  }
  renderImageViewerTransform(controller);
}

function setImageViewerZoom(controller, nextZoom, options = {}) {
  const next = Math.max(IMAGE_VIEWER_MIN_ZOOM, Math.min(IMAGE_VIEWER_MAX_ZOOM, nextZoom));
  if (Math.abs(next - controller.zoom) < 0.001) return;
  const rect = controller.stageRect;
  const anchorX = Number.isFinite(options.clientX) ? options.clientX - (rect.left + (rect.width / 2)) : 0;
  const anchorY = Number.isFinite(options.clientY) ? options.clientY - (rect.top + (rect.height / 2)) : 0;
  const ratio = next / controller.zoom;
  controller.panX = anchorX - ((anchorX - controller.panX) * ratio);
  controller.panY = anchorY - ((anchorY - controller.panY) * ratio);
  controller.zoom = next;
  renderImageViewerTransform(controller, { announce: options.announce !== false });
}

function openImageViewer(img, opener) {
  const source = String(img?.currentSrc || img?.src || '');
  if (!source || !img?.complete || !img.naturalWidth || !img.naturalHeight) return;
  closeImageViewer({ restoreFocus: false });
  const viewer = document.createElement('div');
  viewer.className = 'image-viewer open';
  const titleId = `image-viewer-title-${Date.now()}`;
  viewer.innerHTML = `
    <section class="image-viewer-dialog" role="dialog" aria-modal="true" aria-labelledby="${titleId}" tabindex="-1">
      <h2 class="image-viewer-title" id="${titleId}">${esc(t('img.viewerTitle'))}</h2>
      <button class="image-viewer-close" type="button" aria-label="${esc(t('common.close'))}">
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
      </button>
      <div class="image-viewer-stage">
        <img class="image-viewer-image" src="${esc(source)}" alt="${esc(t('img.viewerAlt'))}" draggable="false">
      </div>
      <div class="image-viewer-controls" role="group" aria-label="${esc(t('img.zoomControls'))}">
        <button type="button" data-image-zoom-out aria-label="${esc(t('img.zoomOut'))}">−</button>
        <output class="image-viewer-zoom">100%</output>
        <button type="button" data-image-zoom-in aria-label="${esc(t('img.zoomIn'))}">+</button>
        <button type="button" data-image-fit aria-label="${esc(t('img.fitWindow'))}">${esc(t('img.fit'))}</button>
      </div>
    </section>`;
  const close = () => closeImageViewer();
  viewer.addEventListener('click', (event) => {
    if (!event.target.closest('.image-viewer-image, .image-viewer-close, .image-viewer-controls')) close();
  });
  const closeButton = viewer.querySelector('.image-viewer-close');
  const stage = viewer.querySelector('.image-viewer-stage');
  const viewerImage = viewer.querySelector('.image-viewer-image');
  const controller = {
    viewer,
    stage,
    sourceImage: img,
    image: viewerImage,
    output: viewer.querySelector('.image-viewer-zoom'),
    zoomOut: viewer.querySelector('[data-image-zoom-out]'),
    zoomIn: viewer.querySelector('[data-image-zoom-in]'),
    naturalWidth: img.naturalWidth,
    naturalHeight: img.naturalHeight,
    stageRect: null,
    baseWidth: 0,
    baseHeight: 0,
    zoom: IMAGE_VIEWER_MIN_ZOOM,
    panX: 0,
    panY: 0,
    drag: null,
    cleanup: null
  };
  const endDrag = (event) => {
    if (!controller.drag) return;
    if (event?.pointerId === controller.drag.pointerId && viewerImage.hasPointerCapture?.(event.pointerId)) {
      viewerImage.releasePointerCapture(event.pointerId);
    }
    controller.drag = null;
    viewer.classList.remove('is-dragging');
  };
  const onResize = () => {
    endDrag();
    fitImageViewer(controller, { preserveZoom: true });
  };
  controller.cleanup = () => window.removeEventListener('resize', onResize);
  viewerImage.addEventListener('dragstart', (event) => event.preventDefault());
  viewerImage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !viewer.classList.contains('is-pannable')) return;
    event.preventDefault();
    controller.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      panX: controller.panX,
      panY: controller.panY
    };
    viewerImage.setPointerCapture?.(event.pointerId);
    viewer.classList.add('is-dragging');
  });
  viewerImage.addEventListener('pointermove', (event) => {
    if (!controller.drag || event.pointerId !== controller.drag.pointerId) return;
    controller.panX = controller.drag.panX + event.clientX - controller.drag.startX;
    controller.panY = controller.drag.panY + event.clientY - controller.drag.startY;
    renderImageViewerTransform(controller);
  });
  viewerImage.addEventListener('pointerup', endDrag);
  viewerImage.addEventListener('pointercancel', endDrag);
  viewerImage.addEventListener('dblclick', (event) => {
    event.preventDefault();
    setImageViewerZoom(controller, controller.zoom > 1.01 ? 1 : 2, {
      clientX: event.clientX,
      clientY: event.clientY
    });
  });
  stage.addEventListener('wheel', (event) => {
    event.preventDefault();
    setImageViewerZoom(controller, controller.zoom * Math.exp(-event.deltaY * 0.0025), {
      clientX: event.clientX,
      clientY: event.clientY,
      announce: false
    });
  }, { passive: false });
  controller.zoomOut.addEventListener('click', () => {
    setImageViewerZoom(controller, controller.zoom - IMAGE_VIEWER_ZOOM_STEP);
  });
  controller.zoomIn.addEventListener('click', () => {
    setImageViewerZoom(controller, controller.zoom + IMAGE_VIEWER_ZOOM_STEP);
  });
  viewer.querySelector('[data-image-fit]').addEventListener('click', () => fitImageViewer(controller));
  viewer.addEventListener('keydown', (event) => {
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      setImageViewerZoom(controller, controller.zoom + IMAGE_VIEWER_ZOOM_STEP);
    } else if (event.key === '-') {
      event.preventDefault();
      setImageViewerZoom(controller, controller.zoom - IMAGE_VIEWER_ZOOM_STEP);
    } else if (event.key === '0') {
      event.preventDefault();
      fitImageViewer(controller);
    }
  });
  closeButton.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  });
  closeButton.addEventListener('click', (event) => {
    event.stopPropagation();
    close();
  });
  document.body.appendChild(viewer);
  document.documentElement.classList.add('image-viewer-open');
  $('#app')?.setAttribute('inert', '');
  imageViewerController = controller;
  fitImageViewer(controller);
  window.addEventListener('resize', onResize);
  imageViewerSession = activateDialog(viewer, close, closeButton, opener);
}

function articleImageFingerprint(img) {
  if (!img?.naturalWidth || !img?.naturalHeight) return null;
  const canvas = document.createElement('canvas');
  canvas.width = ARTICLE_IMAGE_HASH_SIZE;
  canvas.height = ARTICLE_IMAGE_HASH_SIZE;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  try {
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const values = [];
    let total = 0;
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let index = 0; index < pixels.length; index += 4) {
      const value = Math.round(pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114);
      values.push(value);
      total += value;
      red += pixels[index];
      green += pixels[index + 1];
      blue += pixels[index + 2];
    }
    const average = total / values.length;
    return {
      bits: values.map((value) => value >= average ? '1' : '0').join(''),
      color: [red / values.length, green / values.length, blue / values.length]
    };
  } catch {
    return null;
  }
}

function fingerprintDistance(left, right) {
  if (!left?.bits || left.bits.length !== right?.bits?.length) return Number.POSITIVE_INFINITY;
  let distance = 0;
  for (let index = 0; index < left.bits.length; index += 1) {
    if (left.bits[index] !== right.bits[index]) distance += 1;
  }
  return distance;
}

function fingerprintColorDistance(left, right) {
  if (!left?.color || !right?.color) return Number.POSITIVE_INFINITY;
  return Math.sqrt(left.color.reduce((total, value, index) => total + ((value - right.color[index]) ** 2), 0));
}

function suppressAdjacentDuplicateArticleImage(img) {
  const frame = img?.closest('.article-image-frame');
  if (!frame || frame.dataset.visualDuplicateChecked === '1') return;
  const previousFrame = frame.previousElementSibling;
  if (!previousFrame?.classList.contains('article-image-frame') || !previousFrame.classList.contains('is-loaded')) return;
  frame.dataset.visualDuplicateChecked = '1';
  const previous = previousFrame.querySelector('.article-image');
  if (!previous?.naturalWidth || !previous?.naturalHeight) return;
  if (previous.currentSrc && previous.currentSrc === img.currentSrc) {
    frame.remove();
    scheduleReaderHeadingTopRefresh();
    scheduleReaderNavigationUpdate();
    return;
  }
  const ratio = img.naturalWidth / img.naturalHeight;
  const previousRatio = previous.naturalWidth / previous.naturalHeight;
  if (!Number.isFinite(ratio) || !Number.isFinite(previousRatio) || Math.abs(ratio - previousRatio) > 0.08) return;
  const previousFingerprint = articleImageFingerprint(previous);
  const fingerprint = articleImageFingerprint(img);
  const distance = fingerprintDistance(previousFingerprint, fingerprint);
  if (distance > ARTICLE_IMAGE_HASH_MAX_DISTANCE) return;
  if (fingerprintColorDistance(previousFingerprint, fingerprint) > ARTICLE_IMAGE_COLOR_MAX_DISTANCE) return;
  frame.remove();
  scheduleReaderHeadingTopRefresh();
  scheduleReaderNavigationUpdate();
}

function retryArticleImage(img) {
  const source = safeHttpUrl(img.dataset.src || '');
  if (!safeHttpUrl(source)) {
    setArticleImageState(img, 'error');
    return;
  }
  imageDataUrlCache.delete(source);
  delete img.dataset.fallbackLoading;
  setArticleImageState(img, 'loading');
  fallbackArticleImage(img);
}

function imageErrorCode(error) {
  const raw = String(error?.code || error?.message || 'IMAGE_LOAD_FAILED').trim().toUpperCase();
  const stable = raw.match(/IMAGE_(?:HTTP_\d{3}|URL_INVALID|MIME_INVALID|EMPTY|TIMEOUT|NETWORK_FAILED)/)?.[0];
  if (stable) return stable;
  const httpStatus = raw.match(/\bHTTP\s+(\d{3})\b/)?.[1];
  if (httpStatus) return `IMAGE_HTTP_${httpStatus}`;
  const network = raw.match(/\b(ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|EPIPE|ETIMEDOUT|EAI_AGAIN)\b/)?.[1];
  if (network) return network;
  if (/\b(?:TIMED?\s*OUT|ABORT(?:ED)?)\b/.test(raw)) return 'IMAGE_TIMEOUT';
  return raw.split(/\s+/)[0];
}

function isTransientImageError(error) {
  const code = imageErrorCode(error);
  if (['IMAGE_TIMEOUT', 'IMAGE_NETWORK_FAILED', 'OPERATION_FAILED', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN'].includes(code)) return true;
  const status = Number(code.match(/^IMAGE_HTTP_(\d{3})$/)?.[1] || 0);
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function protocolThumbnailRetryDelay(attempt = 0) {
  return PROTOCOL_THUMBNAIL_RETRY_DELAY_MS * (attempt + 1);
}

function protocolImageUrl(entryId, source, generation = '', lane = 'background') {
  const currentGeneration = String(generation || '').slice(0, 80);
  const suffix = currentGeneration ? `&g=${encodeURIComponent(currentGeneration)}` : '';
  const priority = ['article', 'scope', 'background'].includes(lane) ? lane : 'background';
  return `tidings-media://image/${encodeURIComponent(entryId)}?url=${encodeURIComponent(source)}${suffix}&p=${priority}`;
}

async function loadProtocolThumbnailImage(element, streamUrl, loadToken, isCurrent, cacheKey, signal) {
  element.dataset.proxyRequestUrl = streamUrl;
  try {
    for (let attempt = 0; attempt < PROTOCOL_THUMBNAIL_MAX_ATTEMPTS; attempt += 1) {
    if (!isCurrent()) return false;
    element.style.visibility = 'hidden';
    try {
      let objectUrl = imageObjectUrlCache.get(cacheKey);
      if (!objectUrl) {
        const response = await fetch(streamUrl, { signal });
        if (!response.ok) throw new Error(`IMAGE_HTTP_${response.status}`);
        const blob = await response.blob();
        if (!blob.size || !String(blob.type || '').toLowerCase().startsWith('image/')) {
          throw new Error('IMAGE_INVALID_RESPONSE');
        }
        objectUrl = URL.createObjectURL(blob);
        imageObjectUrlCache.set(cacheKey, { url: objectUrl, bytes: blob.size });
      }
      if (!isCurrent()) return false;
      element.src = objectUrl;
      await element.decode();
    } catch (error) {
      if (!isCurrent()) {
        if (loadToken()) element.removeAttribute('src');
        return false;
      }
      imageObjectUrlCache.delete(cacheKey);
      element.removeAttribute('src');
      if (attempt + 1 >= PROTOCOL_THUMBNAIL_MAX_ATTEMPTS || !isTransientImageError(error)) throw error;
      await new Promise((resolve) => window.setTimeout(resolve, protocolThumbnailRetryDelay(attempt)));
      continue;
    }
    if (!isCurrent()) {
      if (loadToken()) element.removeAttribute('src');
      return false;
    }
    element.style.removeProperty('visibility');
      return true;
    }
    return false;
  } finally {
    if (element.dataset.proxyRequestUrl === streamUrl) delete element.dataset.proxyRequestUrl;
  }
}

function visibleFeedScopeIds() {
  const visible = [];
  if (isMedia(state.view)) {
    if ((state.view === 'videos' && state.activeVideo) || (state.view === 'pictures' && state.activePicture)) return [];
    const items = state.mediaVirtualActive
      ? state.mediaVirtualItems
      : visibleMediaItems(state.view === 'videos' ? (appData.videos || []) : (appData.pictures || []));
    if (!items.length) return [];
    if (state.mediaVirtualActive) {
      const [rawStart, rawEnd] = String(state.mediaVirtualVisibleRange || '').split(':');
      const start = Math.max(0, Number(rawStart) || 0);
      const end = Math.max(start, Number(rawEnd) || 0);
      visible.push(...items.slice(start, end));
    } else {
      const body = $('#contentBody');
      const selector = state.view === 'videos'
        ? '.video-card[data-video-id]'
        : '.pic-card[data-picture-id]';
      const renderedIds = new Set([...(body?.querySelectorAll(selector) || [])]
        .map((node) => state.view === 'videos' ? node.dataset.videoId : node.dataset.pictureId)
        .filter(Boolean));
      if (renderedIds.size) visible.push(...items.filter((item) => renderedIds.has(item.id)));
      else visible.push(...items);
    }
  } else {
    const items = state.listVirtualActive ? (state.listVirtualItems || []) : currentListItems();
    if (!items.length) return [];
    if (state.listVirtualActive) {
      const [rawStart, rawEnd] = String(state.listVirtualRange || '').split(':');
      const start = Math.max(0, Number(rawStart) || 0);
      const end = Math.max(start, Number(rawEnd) || 0);
      visible.push(...items.slice(start, end));
    } else {
      visible.push(...items);
    }
  }
  const feedIds = [];
  const seen = new Set();
  for (const item of visible) {
    for (const feedId of itemFeedIds(item)) {
      if (!feedId || seen.has(feedId)) continue;
      seen.add(feedId);
      feedIds.push(feedId);
    }
  }
  return feedIds;
}

function scheduleVisibleFeedScopeSync(delay = 80) {
  if (!api?.signalVisibleFeeds) return;
  if (visibleFeedScopeTimer) clearTimeout(visibleFeedScopeTimer);
  visibleFeedScopeTimer = window.setTimeout(() => {
    visibleFeedScopeTimer = 0;
    const feedIds = visibleFeedScopeIds();
    const key = feedIds.join('\u0000');
    if (key === visibleFeedScopeKey) return;
    visibleFeedScopeKey = key;
    api.signalVisibleFeeds(feedIds);
  }, delay);
}

function clearVisibleFeedScope() {
  if (visibleFeedScopeTimer) {
    clearTimeout(visibleFeedScopeTimer);
    visibleFeedScopeTimer = 0;
  }
  if (!api?.signalVisibleFeeds || visibleFeedScopeKey === '') return;
  visibleFeedScopeKey = '';
  api.signalVisibleFeeds([]);
}

function activeArticleImage(img, source) {
  return document.contains(img)
    && img.dataset.src === source
    && String(img.dataset.imageGeneration || '') === String(state.contentRenderToken);
}

function isForegroundImage(element) {
  return ['high', 'foreground'].includes(element?.dataset?.priority || '');
}

function proxiedImageLane(element) {
  if (isForegroundImage(element)) return 'article';
  if (element?.dataset?.priority === 'scope') return 'scope';
  return 'background';
}

function proxiedImageLaneAvailable(element) {
  const lane = proxiedImageLane(element);
  if (lane === 'article') return proxiedImageActive.article < PROXIED_IMAGE_FOREGROUND_CONCURRENCY;
  if (lane === 'scope') return proxiedImageActive.scope < PROXIED_IMAGE_SCOPE_CONCURRENCY;
  if (settings().general?.performanceMode === 'low') {
    return proxiedImageActive.article === 0
      && proxiedImageActive.scope === 0
      && proxiedImageActive.background < 1;
  }
  return proxiedImageActive.background < PROXIED_IMAGE_BACKGROUND_CONCURRENCY;
}

function releaseProxiedImageTask(task) {
  if (!task || task.released) return;
  task.released = true;
  activeProxiedImageTasks.delete(task);
  proxiedImageActive[task.lane] = Math.max(0, proxiedImageActive[task.lane] - 1);
  drainProxiedImageQueue();
}

function cancelProxiedImageTasksWithin(root) {
  if (!root?.contains) return;
  for (const target of [root, ...(root.querySelectorAll?.('[data-proxy-observed]') || [])]) {
    if (!target?._tidingsImageLoader && !target?._tidingsImageElement) continue;
    proxiedImageObserver?.unobserve?.(target);
    delete target.dataset.proxyObserved;
    delete target._tidingsImageLoader;
    delete target._tidingsImageElement;
  }
  for (const task of [...proxiedImageQueue]) {
    if (!root.contains(task.element)) continue;
    const index = proxiedImageQueue.indexOf(task);
    if (index >= 0) proxiedImageQueue.splice(index, 1);
    if (task.element?.dataset) delete task.element.dataset.proxyQueued;
  }
  for (const task of [...activeProxiedImageTasks]) {
    if (!root.contains(task.element)) continue;
    task.cancelled = true;
    task.controller?.abort();
    task.element?.removeAttribute?.('src');
  }
}

function releaseStaleProxiedImageTasks() {
  for (let index = proxiedImageQueue.length - 1; index >= 0; index -= 1) {
    const task = proxiedImageQueue[index];
    const stale = task.lane === 'article'
      ? task.renderToken !== state.contentRenderToken
      : task.backgroundGeneration !== backgroundImageGeneration;
    if (!stale) continue;
    proxiedImageQueue.splice(index, 1);
    if (task.element?.dataset) delete task.element.dataset.proxyQueued;
  }
  for (const task of [...activeProxiedImageTasks]) {
    const stale = task.lane === 'article'
      ? task.renderToken !== state.contentRenderToken
      : task.backgroundGeneration !== backgroundImageGeneration;
    if (stale) {
      task.cancelled = true;
      task.controller?.abort();
      if (task.element?.classList?.contains('article-image')
        || task.element?.classList?.contains('art-thumb')
        || task.element?.dataset?.proxyKind === 'thumbnail') {
        task.element.removeAttribute('src');
      }
    }
  }
}

async function fallbackArticleImage(img, signal) {
  const source = safeHttpUrl(img.dataset.src || '');
  if (!source || img.dataset.fallbackLoading === '1') return;
  // The observer is our lazy-loading boundary. Once an image crosses it, let
  // Chromium finish decoding even if the reader scrolls past before IPC returns.
  img.loading = 'eager';
  const entryId = img.dataset.entryId || state.activeArticle;
  if (!entryId) {
    setArticleImageState(img, 'error');
    return;
  }
  img.dataset.fallbackLoading = '1';
  setArticleImageState(img, 'loading');
  try {
    const generation = String(state.contentRenderToken);
    for (let attempt = 0; attempt < 1; attempt += 1) {
      if (!activeArticleImage(img, source)) return;
      const streamUrl = protocolImageUrl(entryId, source, `article:${generation}`, 'article');
      const loaded = await loadProtocolThumbnailImage(
        img,
        streamUrl,
        () => activeArticleImage(img, source),
        () => activeArticleImage(img, source),
        `article:${entryId}:${source}`,
        signal
      );
      if (loaded) {
        if (activeArticleImage(img, source)) setArticleImageState(img, 'loaded');
        return;
      }
      break;
    }
    if (activeArticleImage(img, source)) {
      let host = '';
      try { host = new URL(source).hostname; } catch { host = ''; }
      const frame = img.closest('.article-image-frame');
      const code = 'IMAGE_NETWORK_FAILED';
      if (frame) frame.dataset.errorCode = code;
      console.warn('[Tidings:image] stream failed', { code, host });
      setArticleImageState(img, 'error');
    }
  } catch (error) {
    if (activeArticleImage(img, source)) {
      img.style.removeProperty('visibility');
      const frame = img.closest('.article-image-frame');
      const code = imageErrorCode(error);
      if (frame) frame.dataset.errorCode = code;
      let host = '';
      try { host = new URL(source).hostname; } catch { host = ''; }
      console.warn('[Tidings:image] stream failed', { code, host });
      setArticleImageState(img, 'error');
    }
  } finally {
    delete img.dataset.fallbackLoading;
  }
}

function drainProxiedImageQueue() {
  while (proxiedImageQueue.length) {
    const taskIndex = proxiedImageQueue.findIndex(({ element }) => proxiedImageLaneAvailable(element));
    if (taskIndex < 0) return;
    const [task] = proxiedImageQueue.splice(taskIndex, 1);
    const lane = proxiedImageLane(task.element);
    delete task.element.dataset.proxyQueued;
    if (!task.element.isConnected) continue;
    task.lane = lane;
    activeProxiedImageTasks.add(task);
    proxiedImageActive[lane] += 1;
    Promise.resolve().then(() => {
      if (!task.cancelled) return task.load(task.element, task.controller.signal);
      return undefined;
    }).catch(() => {}).finally(() => {
      releaseProxiedImageTask(task);
    });
  }
}

function enqueueProxiedImage(element, load) {
  if (element.dataset.proxyQueued === '1') return;
  element.dataset.proxyQueued = '1';
  const task = {
    element,
    load,
    lane: proxiedImageLane(element),
    renderToken: state.contentRenderToken,
    backgroundGeneration: backgroundImageGeneration,
    controller: new AbortController(),
    cancelled: false,
    released: false
  };
  const rank = { article: 0, scope: 1, background: 2 }[task.lane];
  const insertion = proxiedImageQueue.findIndex((queued) => ({ article: 0, scope: 1, background: 2 }[queued.lane]) > rank);
  if (insertion < 0) proxiedImageQueue.push(task);
  else proxiedImageQueue.splice(insertion, 0, task);
  queueMicrotask(drainProxiedImageQueue);
}

function observeProxiedImage(img, load) {
  if (img.dataset.priority === 'high' || !window.IntersectionObserver) {
    enqueueProxiedImage(img, load);
    return;
  }
  if (!proxiedImageObserver) {
    proxiedImageObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        proxiedImageObserver.unobserve(entry.target);
        const loader = entry.target._tidingsImageLoader;
        const element = entry.target._tidingsImageElement || entry.target;
        delete entry.target.dataset.proxyObserved;
        delete entry.target._tidingsImageLoader;
        delete entry.target._tidingsImageElement;
        if (loader) enqueueProxiedImage(element, loader);
      });
    }, { rootMargin: '320px 0px' });
  }
  const target = img.classList.contains('article-image')
    ? (img.closest('.article-image-frame') || img)
    : img;
  target._tidingsImageLoader = load;
  target._tidingsImageElement = img;
  target.dataset.proxyObserved = '1';
  proxiedImageObserver.observe(target);
}

function wireArticleImage(img) {
  if (!img || img.dataset.imageWired === '1') return;
  img.dataset.imageWired = '1';
  img.dataset.imageGeneration = String(state.contentRenderToken);
  const source = safeHttpUrl(img.dataset.src || '');
  if (!source) {
    setArticleImageState(img, 'error');
    return;
  }
  setArticleImageState(img, 'loading');
  observeProxiedImage(img, fallbackArticleImage);
  const frame = img.closest('.article-image-frame');
  if (!frame) return;
  if (!frame.querySelector('.article-image-zoom')) {
    const hint = document.createElement('span');
    hint.className = 'article-image-zoom';
    hint.setAttribute('aria-hidden', 'true');
    hint.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18"><circle cx="10.5" cy="10.5" r="5.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m15 15 4 4M10.5 8v5M8 10.5h5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
    frame.appendChild(hint);
  }
  const activate = () => {
    if (frame.classList.contains('is-error')) {
      retryArticleImage(img);
    } else if (frame.classList.contains('is-loaded')) {
      openImageViewer(img, frame);
    }
  };
  frame.addEventListener('click', activate);
  frame.addEventListener('keydown', (event) => {
    if (!['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    activate();
  });
}

function wireArticleImages(root = document) {
  root.querySelectorAll('.article-image').forEach(wireArticleImage);
}

function safeInlineStyle(style = '') {
  return String(style || '').split(';').map((rule) => {
    const index = rule.indexOf(':');
    if (index < 1) return '';
    const prop = rule.slice(0, index).trim().toLowerCase();
    const value = rule.slice(index + 1).trim();
    if (!RICH_STYLE_PROPS.has(prop) || !value) return '';
    if (/(?:url\s*\(|expression\s*\(|javascript:|@import|behavior\s*:|var\s*\()/i.test(value)) return '';
    if (!/^[-#(),.%\w\s]+$/i.test(value)) return '';
    return `${prop}: ${value}`;
  }).filter(Boolean).join('; ');
}

function sanitizeRichHtml(html = '', options = {}) {
  const template = document.createElement('template');
  template.innerHTML = String(html || '');
  const visit = (node) => {
    [...node.children].forEach((child) => {
      const tag = child.tagName.toLowerCase();
      if (tag === 'img') {
        const className = String(child.getAttribute('class') || '').toLowerCase();
        const width = Number.parseInt(child.getAttribute('width') || '', 10);
        const height = Number.parseInt(child.getAttribute('height') || '', 10);
        const alt = String(child.getAttribute('alt') || child.getAttribute('title') || '');
        const inlineEmoji = /(?:^|\s)emoji(?:\s|$)/.test(className)
          || (/^:[a-z0-9_+\-]+:$/i.test(alt) && width > 0 && width <= 64 && height > 0 && height <= 64);
        const src = safeHttpUrl(child.getAttribute('src') || '');
        if (!inlineEmoji || !src) {
          child.remove();
          return;
        }
        [...child.attributes].forEach((attr) => child.removeAttribute(attr.name));
        child.className = 'article-image article-inline-emoji';
        child.dataset.src = src;
        child.dataset.entryId = String(options.contentId || state.activeArticle || '');
        child.dataset.referrer = safeHttpUrl(appData.content?.[options.contentId || state.activeArticle]?.link || '');
        child.dataset.priority = 'foreground';
        child.setAttribute('alt', alt || 'emoji');
        child.setAttribute('width', String(width > 0 && width <= 64 ? width : 20));
        child.setAttribute('height', String(height > 0 && height <= 64 ? height : 20));
        return;
      }
      if (tag === 'script' || tag === 'style' || tag === 'iframe' || tag === 'video' || tag === 'source') {
        child.remove();
        return;
      }
      if (!RICH_HTML_TAGS.has(tag)) {
        child.replaceWith(...child.childNodes);
        visit(node);
        return;
      }
      const hrefValue = tag === 'a' ? child.getAttribute('href') || '' : '';
      const styleValue = child.getAttribute('style') || '';
      const colspan = /^(?:td|th)$/i.test(tag) ? child.getAttribute('colspan') || '' : '';
      const rowspan = /^(?:td|th)$/i.test(tag) ? child.getAttribute('rowspan') || '' : '';
      [...child.attributes].forEach((attr) => child.removeAttribute(attr.name));
      if (tag === 'a') {
        const href = safeHttpUrl(hrefValue);
        if (href) {
          child.setAttribute('href', href);
          child.setAttribute('target', '_blank');
          child.setAttribute('rel', 'noreferrer noopener');
        }
      }
      const cleanStyle = safeInlineStyle(styleValue);
      if (cleanStyle) child.setAttribute('style', cleanStyle);
      if (colspan && /^(?:[1-9]|1[0-2])$/.test(colspan)) child.setAttribute('colspan', colspan);
      if (rowspan && /^(?:[1-9]|1[0-2])$/.test(rowspan)) child.setAttribute('rowspan', rowspan);
      visit(child);
    });
  };
  visit(template.content);
  return template.innerHTML;
}

function codeTextFromRichHtml(html = '') {
  const template = document.createElement('template');
  template.innerHTML = String(html || '').trim();
  const nodes = [...template.content.childNodes].filter((node) => node.nodeType !== 3 || node.textContent.trim());
  if (nodes.length !== 1 || nodes[0].nodeType !== 1) return '';
  const tag = nodes[0].tagName.toLowerCase();
  if (tag !== 'code' && tag !== 'pre') return '';
  const clone = nodes[0].cloneNode(true);
  clone.querySelectorAll('br').forEach((br) => br.replaceWith(document.createTextNode('\n')));
  return String(clone.textContent || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/^\n+|\n+$/g, '')
    .replace(/[ \t]+$/gm, '');
}

function normalizeCodeLanguage(language = '') {
  const clean = String(language || '').trim().toLowerCase().replace(/^language-/, '');
  const map = {
    js: 'javascript',
    jsx: 'javascript',
    ts: 'typescript',
    tsx: 'typescript',
    py: 'python',
    rb: 'ruby',
    rs: 'rust',
    sh: 'shell',
    bash: 'shell',
    zsh: 'shell',
    shell: 'shell',
    html: 'html',
    xml: 'html',
    jsonc: 'json'
  };
  return map[clean] || clean;
}

function inferCodeLanguage(code = '', explicit = '') {
  const normalized = normalizeCodeLanguage(explicit);
  if (normalized) return normalized;
  const value = String(code || '').trim();
  if (!value) return '';
  if (/^[\[{]/.test(value)) {
    try { JSON.parse(value); return 'json'; } catch {}
  }
  if (/^\s*</.test(value) && /<\/?[a-z][\s\S]*>/i.test(value)) return 'html';
  if (/\b(fn|enum|impl|match|pub|struct|trait|let mut)\b|::|Box<|#\[/.test(value)) return 'rust';
  if (/\b(interface|type|implements|readonly)\b/.test(value)) return 'typescript';
  if (/\b(const|let|function|return|import|export|async|await)\b|=>|console\./.test(value)) return 'javascript';
  if (/\b(def|class|import|from|self|print)\b/.test(value) && /:\s*(?:#.*)?$/m.test(value)) return 'python';
  if (/^\s*(?:\$|npm|pnpm|yarn|git|curl|ssh|docker|brew)\b/m.test(value)) return 'shell';
  if (/[.#]?[a-z-]+\s*\{[\s\S]*:[\s\S]*\}/i.test(value)) return 'css';
  return '';
}

function highlightPlainCode(chunk, language) {
  let html = esc(chunk);
  const stash = [];
  const keys = [];
  const alphaKey = (index) => {
    let n = index;
    let out = '';
    do {
      out = String.fromCharCode(97 + (n % 26)) + out;
      n = Math.floor(n / 26) - 1;
    } while (n >= 0);
    return `\uE000${out}\uE001`;
  };
  const put = (value, cls) => {
    const key = alphaKey(stash.length);
    keys.push(key);
    stash.push(`<span class="${cls}">${value}</span>`);
    return key;
  };
  const commentRe = language === 'html'
    ? /&lt;!--[\s\S]*?--&gt;/g
    : (language === 'python' || language === 'shell'
      ? /(^|\s)(#[^\n]*)/g
      : /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g);
  html = html.replace(commentRe, (match, prefix, comment) => {
    if (comment) return `${prefix}${put(comment, 'tok-comment')}`;
    return put(match, 'tok-comment');
  });
  html = html.replace(/(&quot;(?:\\.|[^&])*?&quot;|'(?:\\.|[^'])*'|`(?:\\.|[^`])*`)/g, (match) => put(match, 'tok-string'));
  if (language === 'json') {
    html = html.replace(/\b(true|false|null)\b/g, '<span class="tok-keyword">$1</span>');
  } else if (language === 'html') {
    html = html
      .replace(/(&lt;\/?)([a-zA-Z][\w:-]*)/g, '$1<span class="tok-keyword">$2</span>')
      .replace(/\s([a-zA-Z_:][\w:.-]*)(=)/g, ' <span class="tok-attr">$1</span>$2');
  } else {
    const groups = {
      rust: 'as|async|await|break|const|continue|crate|else|enum|fn|for|if|impl|in|let|loop|match|mod|move|mut|pub|ref|return|self|Self|static|struct|trait|type|unsafe|use|where|while',
      javascript: 'async|await|break|case|catch|class|const|continue|default|else|export|extends|finally|for|from|function|if|import|in|let|new|null|return|switch|this|throw|true|false|try|typeof|undefined|var|while|yield',
      typescript: 'abstract|async|await|break|case|catch|class|const|continue|default|else|enum|export|extends|finally|for|from|function|if|implements|import|in|interface|let|new|null|private|protected|public|readonly|return|switch|this|throw|true|false|try|type|typeof|undefined|var|while',
      python: 'and|as|assert|async|await|break|class|continue|def|elif|else|except|False|finally|for|from|if|import|in|is|lambda|None|not|or|pass|raise|return|True|try|while|with|yield',
      shell: 'case|do|done|elif|else|esac|fi|for|function|if|in|then|while|export|sudo',
      css: 'important|media|supports|keyframes|from|to'
    };
    const words = groups[language] || groups.javascript;
    html = html.replace(new RegExp(`\\b(${words})\\b`, 'g'), '<span class="tok-keyword">$1</span>');
  }
  html = html.replace(/\b(-?\d+(?:\.\d+)?(?:px|em|rem|%|ms|s)?)\b/g, '<span class="tok-number">$1</span>');
  stash.forEach((value, index) => { html = html.replaceAll(keys[index], value); });
  return html;
}

function renderCodeBlock(code = '', language = '') {
  const lang = inferCodeLanguage(code, language);
  const label = lang || 'code';
  return `<figure class="code-block" data-language="${esc(label)}"><figcaption>${esc(label)}</figcaption><pre><code class="language-${esc(label)}">${highlightPlainCode(code, lang)}</code></pre></figure>`;
}

function markdownCodeSegments(value = '') {
  const text = String(value || '').replace(/\r\n?/g, '\n');
  const segments = [];
  const re = /^```([^\n`]*)\n([\s\S]*?)^```[ \t]*$/gm;
  let last = 0;
  let match;
  while ((match = re.exec(text))) {
    if (match.index > last) segments.push({ type: 'text', value: text.slice(last, match.index) });
    segments.push({ type: 'code', language: match[1].trim(), value: match[2].replace(/\n$/, '') });
    last = re.lastIndex;
  }
  if (last < text.length) segments.push({ type: 'text', value: text.slice(last) });
  return segments.some((item) => item.type === 'code') ? segments : null;
}

function renderTextWithMarkdownCodeFences(text = '', { lead = false, transLine = '' } = {}) {
  const segments = markdownCodeSegments(text);
  if (!segments) return '';
  return segments.map((segment) => {
    if (segment.type === 'code') return renderCodeBlock(segment.value, segment.language);
    const value = segment.value.trim();
    return value ? `<p class="${lead ? 'lead' : ''}">${esc(value)}</p>` : '';
  }).join('') + transLine;
}

function renderInlineMarkdown(value = '') {
  let html = esc(value);
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  html = html.replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" data-md-link="$2">$1</a>');
  html = html.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" data-md-link="$2">$2</a>');
  return html;
}

function renderMarkdown(value = '') {
  const lines = String(value || '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let list = '';
  let inCode = false;
  let codeLanguage = '';
  let code = [];
  const closeList = () => {
    if (list) {
      html.push(`</${list}>`);
      list = '';
    }
  };
  const openList = (type) => {
    if (list !== type) {
      closeList();
      list = type;
      html.push(`<${type}>`);
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    const fence = line.trim().match(/^```([^\s`]*)?/);
    if (fence) {
      if (inCode) {
        html.push(renderCodeBlock(code.join('\n'), codeLanguage));
        code = [];
        codeLanguage = '';
        inCode = false;
      } else {
        closeList();
        inCode = true;
        codeLanguage = fence[1] || '';
      }
      continue;
    }
    if (inCode) {
      code.push(rawLine);
      continue;
    }
    if (!line.trim()) {
      closeList();
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      closeList();
      const level = Math.min(heading[1].length + 1, 6);
      html.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
      continue;
    }
    const quote = line.match(/^>\s+(.+)$/);
    if (quote) {
      closeList();
      html.push(`<blockquote>${renderInlineMarkdown(quote[1])}</blockquote>`);
      continue;
    }
    const ordered = line.match(/^\d+\.\s+(.+)$/);
    if (ordered) {
      openList('ol');
      html.push(`<li>${renderInlineMarkdown(ordered[1])}</li>`);
      continue;
    }
    const bullet = line.match(/^[-*]\s+(.+)$/);
    if (bullet) {
      openList('ul');
      html.push(`<li>${renderInlineMarkdown(bullet[1])}</li>`);
      continue;
    }
    closeList();
    html.push(`<p>${renderInlineMarkdown(line)}</p>`);
  }
  if (inCode) html.push(renderCodeBlock(code.join('\n'), codeLanguage));
  closeList();
  return `<div class="md-content">${html.join('')}</div>`;
}

function wireMarkdownLinks(root = document) {
  root.querySelectorAll('[data-md-link]').forEach((link) => {
    if (link.dataset.mdLinkWired === '1') return;
    link.dataset.mdLinkWired = '1';
    link.addEventListener('click', (event) => {
      event.preventDefault();
      const url = event.currentTarget.dataset.mdLink;
      if (safeHttpUrl(url)) api?.openExternal(url);
    });
  });
}

function wireContentLinks(root = document) {
  const selector = root.nodeType === Node.DOCUMENT_FRAGMENT_NODE
    ? 'a[href]'
    : '.cb-body a[href], .forum-comment-body a[href]';
  root.querySelectorAll(selector).forEach((link) => {
    if (link.dataset.contentLinkWired === '1') return;
    link.dataset.contentLinkWired = '1';
    link.addEventListener('click', (event) => {
      event.preventDefault();
      const url = safeHttpUrl(event.currentTarget.getAttribute('href') || '');
      if (url) api?.openExternal(url);
    });
  });
}

function getSetting(path) {
  return path.split('.').reduce((obj, key) => obj?.[key], settings());
}

function briefSettings() {
  return settings().brief || {};
}

function listSettingText(value) {
  return Array.isArray(value) ? value.join('，') : String(value || '');
}

function splitListSetting(value) {
  return String(value || '').split(/[,\n，、]/).map((item) => item.trim()).filter(Boolean);
}

function formatBytes(bytes = 0) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(1)}G`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}M`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)}K`;
  return `${value}B`;
}

function patchFromPath(path, value) {
  const keys = path.split('.');
  return keys.reverse().reduce((acc, key, index) => index === 0 ? { [key]: value } : { [key]: acc }, {});
}

function aiProviders() {
  const ai = aiSettings();
  return Array.isArray(ai.providers) ? ai.providers : [];
}

function providerType(value) {
  return value === 'custom' ? 'openai-compatible' : (value || 'openai-compatible');
}

function providerTypePreset(value) {
  return AI_PROVIDER_TYPES.find((item) => item.value === providerType(value)) || AI_PROVIDER_TYPES[0];
}

function providerTypeCopy(provider = providerTypePreset()) {
  const key = `ai.providerTypes.${provider.value}`;
  const translated = (suffix, fallback) => {
    const value = t(`${key}.${suffix}`);
    return value === `${key}.${suffix}` ? fallback : value;
  };
  const label = translated('label', provider.value);
  return {
    label,
    name: translated('name', label),
    hint: translated('hint', t('ai.provider.genericHint', { provider: label })),
    endpoint: provider.endpoint,
    model: provider.model
  };
}

function providerNameLooksGenerated(value = '') {
  const clean = value.trim();
  return !clean
    || KNOWN_PROVIDER_NAMES.has(clean)
    || KNOWN_PROVIDER_VALUES.has(clean.toLowerCase())
    || /^自定义 AI \d+$/.test(clean)
    || /^OpenAI 兼容协议 \d+$/.test(clean)
    || /^OpenAI-compatible \d+$/.test(clean);
}

function providerTypeOptions(value) {
  const selected = providerType(value);
  return AI_PROVIDER_TYPES.map((item) => `<option value="${esc(item.value)}" ${item.value === selected ? 'selected' : ''}>${esc(providerTypeCopy(item).label)}</option>`).join('');
}

function providerSelectOptions(selectedId) {
  return aiProviders().map((provider) => {
    const disabled = provider.enabled === false ? ' disabled' : '';
    return `<option value="${esc(provider.id)}" ${provider.id === selectedId ? 'selected' : ''}${disabled}>${esc(providerDisplayName(provider))}</option>`;
  }).join('');
}

function providerDisplayName(provider = {}) {
  const name = provider.name || '';
  if (providerNameLooksGenerated(name)) return providerTypeCopy(providerTypePreset(provider.provider)).name;
  return name;
}

function providerFormName(provider = {}) {
  const name = String(provider.name || '').trim();
  return providerNameLooksGenerated(name) ? '' : name;
}

function providerIconHtml(provider = {}, className = '') {
  const preset = providerTypePreset(provider.provider || provider.value);
  const label = providerTypeCopy(preset).label;
  const fallback = label.trim().slice(0, 1).toUpperCase() || 'AI';
  return `<span class="provider-icon ${esc(className)}" aria-hidden="true">${preset.icon ? `<img src="${esc(preset.icon)}" alt="">` : ''}<span>${esc(fallback)}</span></span>`;
}

function providerCatalogItems() {
  const query = state.providerCatalogQuery.trim().toLocaleLowerCase(currentLocale());
  const items = query
    ? AI_PROVIDER_TYPES.filter((item) => {
      const copy = providerTypeCopy(item);
      return `${copy.label} ${copy.name} ${item.value} ${item.aliases || ''} ${item.model}`.toLocaleLowerCase(currentLocale()).includes(query);
    })
    : AI_PROVIDER_TYPES.filter((item) => item.group === state.providerCatalogGroup
      || (state.providerCatalogGroup === 'china' && item.mainland));
  return items;
}

function renderProviderCatalog() {
  const items = providerCatalogItems();
  const groups = ['featured', 'china', 'global', 'asia'];
  return `
    <div class="provider-catalog-head">
      <div><strong>${esc(t('ai.provider.catalogTitle'))}</strong><p>${esc(t('ai.provider.catalogDesc'))}</p></div>
      <button class="usage-btn" id="btnProviderCatalogCancel">${esc(t('common.cancel'))}</button>
    </div>
    <input class="set-input wide provider-catalog-search" id="providerCatalogSearch" value="${esc(state.providerCatalogQuery)}" placeholder="${esc(t('ai.provider.catalogSearch'))}">
    <div class="provider-catalog-tabs" role="tablist">
      ${groups.map((group) => `<button type="button" role="tab" data-provider-group="${group}" aria-selected="${state.providerCatalogGroup === group}" class="${state.providerCatalogGroup === group ? 'active' : ''}">${esc(t(`ai.provider.catalogGroup.${group}`))}</button>`).join('')}
    </div>
    <div class="provider-catalog-grid">
      ${items.map((item) => {
        const copy = providerTypeCopy(item);
        return `<button class="provider-catalog-item" type="button" data-provider-preset="${esc(item.value)}">
          ${providerIconHtml(item, 'catalog')}
          <span><strong>${esc(copy.label)}</strong><em>${esc(item.model || t(item.value === 'doubao' ? 'ai.provider.arkModel' : 'ai.provider.catalogCustom'))}</em></span>
          <b aria-hidden="true">›</b>
        </button>`;
      }).join('') || `<div class="provider-catalog-empty">${esc(t('ai.provider.catalogEmpty'))}</div>`}
    </div>`;
}

function visibleAiProviders() {
  return [...aiProviders(), ...state.draftAiProviders];
}

function activeAiProvider() {
  const draft = state.draftAiProviders.find((item) => item.id === state.activeAiProviderId);
  if (draft) return draft;
  const providers = aiProviders();
  const activeId = state.activeAiProviderId || aiSettings().activeProviderId || providers[0]?.id;
  const provider = providers.find((item) => item.id === activeId) || providers[0];
  state.activeAiProviderId = provider?.id || '';
  return provider;
}

function aiSceneProviders() {
  const providers = aiProviders();
  const fallback = providers.find((provider) => provider.enabled !== false)?.id || providers[0]?.id || '';
  const current = aiSettings().sceneProviders || {};
  return AI_SCENES.reduce((acc, scene) => {
    acc[scene.key] = providers.some((provider) => provider.id === current[scene.key]) ? current[scene.key] : fallback;
    return acc;
  }, {});
}

function isAiProviderConfigured(provider) {
  const endpoint = AI_ENDPOINT_POLICY?.classifyAiEndpoint(provider?.endpoint || '');
  return !!provider
    && provider.enabled !== false
    && !!String(provider.endpoint || '').trim()
    && (endpoint?.isLocal || !!String(provider.apiKey || '').trim())
    && !!String(provider.model || '').trim();
}

function hasConfiguredAiProvider() {
  return aiProviders().some(isAiProviderConfigured);
}

function aiProviderForScene(sceneKey) {
  const selectedId = aiSceneProviders()[sceneKey];
  return aiProviders().find((provider) => provider.id === selectedId);
}

function isAiSceneProviderConfigured(sceneKey) {
  return isAiProviderConfigured(aiProviderForScene(sceneKey));
}

function switchToAiProviderSettings() {
  state.settingsTab = 'aiProviders';
  renderSettingsNav();
  renderSettingsPane();
}

function guideToAiProviderSettings() {
  state.settingsTab = 'aiProviders';
  openSettings();
  toast(t('ai.provider.configureFirst'), 'error', 5000);
}

function requireAiSceneProvider(sceneKey) {
  if (isAiSceneProviderConfigured(sceneKey)) return true;
  guideToAiProviderSettings();
  return false;
}

function jsonText(value) {
  const obj = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return JSON.stringify(obj, null, 2);
}

const dialogSessions = new Map();
const DIALOG_FOCUSABLE = [
  'button:not([disabled])',
  'summary',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',');

function dialogFocusables(root) {
  return [...(root?.querySelectorAll?.(DIALOG_FOCUSABLE) || [])]
    .filter((node) => !node.hidden && node.getAttribute('aria-hidden') !== 'true' && node.getClientRects().length > 0);
}

function activateDialog(root, close, initialFocus, restoreTarget = null) {
  for (const [existingRoot, existingSession] of dialogSessions) {
    if (!existingRoot.isConnected) existingSession.deactivate({ restoreFocus: false });
  }
  if (!root || dialogSessions.has(root)) return dialogSessions.get(root);
  const opener = restoreTarget instanceof HTMLElement
    ? restoreTarget
    : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const session = {
    root,
    close,
    opener,
    deactivate({ restoreFocus = true } = {}) {
      if (!dialogSessions.has(root)) return;
      dialogSessions.delete(root);
      if (restoreFocus && opener?.isConnected) requestAnimationFrame(() => opener.focus());
    }
  };
  dialogSessions.set(root, session);
  requestAnimationFrame(() => {
    const target = typeof initialFocus === 'string' ? root.querySelector(initialFocus) : initialFocus;
    (target || dialogFocusables(root)[0] || root.querySelector('[role="dialog"]'))?.focus?.();
  });
  return session;
}

function topDialogSession() {
  const roots = [...document.querySelectorAll('.confirm-mask.open, .image-viewer.open, #settingsModal.open, #addModal.open, #globalSearchModal.open')]
    .filter((root) => getComputedStyle(root).display !== 'none')
    .sort((left, right) => {
      const z = (node) => Number.parseInt(getComputedStyle(node).zIndex, 10) || 0;
      return z(left) - z(right) || (left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
    });
  const root = roots.at(-1);
  if (!root) return null;
  const managed = dialogSessions.get(root);
  if (managed) return managed;
  return {
    root,
    close() {
      root.querySelector('[data-confirm-cancel], [data-ai-consent-cancel], [data-toolbar-close], [data-toolbar-cancel]')?.click();
    }
  };
}

function handleDialogKeyboard(event) {
  // Shortcut recording owns Escape; the settings dialog must stay open while
  // the in-progress chord is cancelled.
  if (state.shortcutRecordingKey && event.key === 'Escape' && !event.isComposing) return;
  const session = topDialogSession();
  if (!session) return;
  if (session.root.id === 'settingsModal' && !state.shortcutRecordingKey && settingsSearch?.handleKey(event)) return;
  if (event.key === 'Escape' && !event.isComposing) {
    event.preventDefault();
    event.stopImmediatePropagation();
    session.close?.();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = dialogFocusables(session.root);
  if (!focusable.length) {
    event.preventDefault();
    session.root.querySelector('[role="dialog"]')?.focus?.();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!session.root.contains(document.activeElement)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function toast(message, type = 'info', durationMs = 3200, action = null) {
  const el = $('#toast') || document.createElement('div');
  if (!el.id) {
    el.id = 'toast';
    document.body.appendChild(el);
  }
  el.className = `toast ${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.setAttribute('aria-live', type === 'error' ? 'assertive' : 'polite');
  el.setAttribute('aria-atomic', 'true');
  el.replaceChildren();
  const copy = document.createElement('span');
  copy.className = 'toast-message';
  copy.textContent = message;
  el.appendChild(copy);
  if (action?.label && typeof action.onClick === 'function') {
    const button = document.createElement('button');
    button.className = 'toast-action';
    button.type = 'button';
    button.textContent = action.label;
    button.addEventListener('click', async () => {
      button.disabled = true;
      try { await action.onClick(); } finally { button.disabled = false; }
    });
    el.appendChild(button);
  }
  setTimeout(() => el.classList.add('show'), 0);
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), durationMs);
}

function confirmDialog({ title, message, detail = '', detailLabel = t('error.detailsLabel'), confirmText = t('common.ok'), danger = false }) {
  return new Promise((resolve) => {
    document.querySelectorAll('.confirm-mask').forEach((node) => node.remove());
    const mask = document.createElement('div');
    mask.className = 'confirm-mask open';
    const titleId = `confirm-title-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const messageId = `${titleId}-message`;
    mask.innerHTML = `
      <section class="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="${titleId}" aria-describedby="${messageId}" tabindex="-1">
        <h2 id="${titleId}">${esc(title)}</h2>
        <p id="${messageId}">${esc(message)}</p>
        ${detail ? `<pre aria-label="${esc(detailLabel)}">${esc(detail)}</pre>` : ''}
        <div class="confirm-actions">
          <button class="usage-btn" data-confirm-cancel>${esc(t('common.cancel'))}</button>
          <button class="usage-btn ${danger ? 'danger filled' : ''}" data-confirm-ok>${esc(confirmText)}</button>
        </div>
      </section>`;
    let dialogSession;
    const close = (value) => {
      dialogSession?.deactivate();
      mask.remove();
      resolve(value);
    };
    mask.addEventListener('click', (event) => {
      if (event.target === mask) close(false);
    });
    mask.querySelector('[data-confirm-cancel]').addEventListener('click', () => close(false));
    mask.querySelector('[data-confirm-ok]').addEventListener('click', () => close(true));
    document.body.appendChild(mask);
    dialogSession = activateDialog(mask, () => close(false), '[data-confirm-cancel]');
  });
}

function aiConsentDialog(disclosure) {
  return new Promise((resolve) => {
    document.querySelectorAll('.ai-consent-mask').forEach((node) => node.remove());
    const mask = document.createElement('div');
    mask.className = 'confirm-mask ai-consent-mask open';
    mask.innerHTML = `
      <section class="confirm-dialog ai-consent-dialog" role="dialog" aria-modal="true" aria-labelledby="aiConsentTitle" aria-describedby="aiConsentSummary">
        <div class="ai-consent-mark" aria-hidden="true">✦</div>
        <h2 id="aiConsentTitle">${esc(t('ai.consent.title'))}</h2>
        <p id="aiConsentSummary">${esc(t(platformKey('ai.consent.summary')))}</p>
        <dl class="ai-consent-provider">
          <div><dt>${esc(t('ai.consent.provider'))}</dt><dd>${esc(disclosure.providerName)}</dd></div>
          <div><dt>${esc(t('ai.consent.endpoint'))}</dt><dd>${esc(disclosure.endpointOrigin)}</dd></div>
        </dl>
        <div class="ai-consent-section"><strong>${esc(t('ai.consent.dataTitle'))}</strong><p>${esc(t('ai.consent.data'))}</p></div>
        <div class="ai-consent-section"><strong>${esc(t('ai.consent.purposeTitle'))}</strong><p>${esc(t('ai.consent.purpose'))}</p></div>
        <div class="confirm-actions">
          <button class="usage-btn" data-ai-consent-cancel>${esc(t('ai.consent.decline'))}</button>
          <button class="usage-btn filled" data-ai-consent-accept>${esc(t('ai.consent.accept'))}</button>
        </div>
      </section>`;
    let dialogSession;
    const close = (value) => {
      dialogSession?.deactivate();
      mask.remove();
      resolve(value);
    };
    mask.addEventListener('click', (event) => { if (event.target === mask) close(false); });
    mask.querySelector('[data-ai-consent-cancel]').addEventListener('click', () => close(false));
    mask.querySelector('[data-ai-consent-accept]').addEventListener('click', () => close(true));
    document.body.appendChild(mask);
    dialogSession = activateDialog(mask, () => close(false), '[data-ai-consent-cancel]');
  });
}

async function ensureAiProviderConsent(scene) {
  if (!api?.getAiProviderDisclosure || !api?.grantAiProviderConsent) return false;
  let disclosure = await api.getAiProviderDisclosure(scene);
  if (disclosure.requiresInsecureHttpConsent) {
    if (!api.grantAiInsecureHttpConsent) return false;
    const confirmed = await confirmDialog({
      title: t('ai.provider.httpRiskTitle'),
      message: t('ai.provider.httpRiskMessage'),
      detail: disclosure.endpointOrigin,
      detailLabel: t('ai.provider.httpRiskEndpoint'),
      confirmText: t('ai.provider.httpRiskConfirm'),
      danger: true
    });
    if (!confirmed) return false;
    disclosure = await api.grantAiInsecureHttpConsent({ scene, endpointOrigin: disclosure.endpointOrigin });
    await loadSnapshot({ silent: true });
  }
  if (!disclosure.requiresConsent) return true;
  if (!await aiConsentDialog(disclosure)) return false;
  await api.grantAiProviderConsent({ scene, fingerprint: disclosure.fingerprint });
  await loadSnapshot({ silent: true });
  return true;
}

function closeContextMenu() {
  document.querySelectorAll('.context-menu').forEach((menu) => menu.remove());
  if (contextMenuClickHandler) {
    document.removeEventListener('click', contextMenuClickHandler);
    contextMenuClickHandler = null;
  }
  if (contextMenuKeyHandler) {
    document.removeEventListener('keydown', contextMenuKeyHandler);
    contextMenuKeyHandler = null;
  }
}

function showContextMenu(items, x, y) {
  closeContextMenu();
  const acceleratorItems = items.filter((item) => item.accelerator && !item.disabled && item.action);
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  const positionMenu = () => {
    const rect = menu.getBoundingClientRect();
    const left = Math.min(x, window.innerWidth - rect.width - 8);
    const top = Math.min(y, window.innerHeight - rect.height - 8);
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;
    menu.querySelectorAll('.context-submenu[open]').forEach(positionSubmenu);
  };
  function positionSubmenu(details) {
    const flyout = details.querySelector('.context-submenu-flyout');
    const summary = details.querySelector('summary');
    if (!flyout || !summary || !details.open) return;
    const menuRect = menu.getBoundingClientRect();
    const summaryRect = summary.getBoundingClientRect();
    flyout.style.width = `${Math.min(280, Math.max(220, menuRect.width))}px`;
    flyout.style.maxHeight = `${Math.max(96, window.innerHeight - 16)}px`;
    const flyoutRect = flyout.getBoundingClientRect();
    const rightLeft = menuRect.right - 1;
    const opensRight = rightLeft + flyoutRect.width <= window.innerWidth - 8;
    const left = opensRight ? rightLeft : menuRect.left - flyoutRect.width + 1;
    const top = Math.min(
      Math.max(8, summaryRect.top - 6),
      Math.max(8, window.innerHeight - flyoutRect.height - 8)
    );
    flyout.dataset.side = opensRight ? 'right' : 'left';
    flyout.style.left = `${Math.max(8, Math.min(left, window.innerWidth - flyoutRect.width - 8))}px`;
    flyout.style.top = `${top}px`;
    summary.querySelector('b').textContent = opensRight ? '›' : '‹';
  }
  const makeButton = (item, className = '') => {
    const button = document.createElement('button');
    button.className = [item.danger ? 'danger' : '', className].filter(Boolean).join(' ');
    button.disabled = !!item.disabled;
    button.innerHTML = `<span>${esc(item.label)}</span>${item.shortcut ? `<kbd>${esc(item.shortcut)}</kbd>` : ''}`;
    button.addEventListener('click', async () => {
      closeContextMenu();
      await item.action?.();
    });
    return button;
  };
  const makeSubmenuBody = (submenuItems, submenuItem) => {
    const sub = document.createElement('div');
    sub.className = 'context-submenu-body context-submenu-flyout';
    const resolveItem = (source, index) => submenuItem ? submenuItem(source, index) : source;
    if (submenuItems.length <= CONTEXT_SUBMENU_VIRTUAL_THRESHOLD) {
      submenuItems.forEach((source, index) => sub.appendChild(makeButton(resolveItem(source, index))));
      return sub;
    }
    sub.classList.add('context-submenu-virtual');
    const viewport = document.createElement('div');
    viewport.className = 'context-submenu-viewport';
    viewport.style.height = `${CONTEXT_SUBMENU_VISIBLE_ROWS * CONTEXT_SUBMENU_ROW_HEIGHT}px`;
    const spacer = document.createElement('div');
    spacer.className = 'context-submenu-spacer';
    spacer.style.height = `${submenuItems.length * CONTEXT_SUBMENU_ROW_HEIGHT}px`;
    const itemsWindow = document.createElement('div');
    itemsWindow.className = 'context-submenu-window';
    let renderedRange = '';
    const renderWindow = () => {
      const firstVisible = Math.floor(viewport.scrollTop / CONTEXT_SUBMENU_ROW_HEIGHT);
      const start = Math.max(0, firstVisible - CONTEXT_SUBMENU_OVERSCAN);
      const end = Math.min(
        submenuItems.length,
        firstVisible + CONTEXT_SUBMENU_VISIBLE_ROWS + CONTEXT_SUBMENU_OVERSCAN
      );
      const range = `${start}:${end}`;
      if (range === renderedRange) return;
      renderedRange = range;
      itemsWindow.style.transform = `translateY(${start * CONTEXT_SUBMENU_ROW_HEIGHT}px)`;
      itemsWindow.replaceChildren(...submenuItems.slice(start, end).map((source, index) => (
        makeButton(resolveItem(source, start + index), 'context-submenu-item')
      )));
    };
    viewport.append(spacer, itemsWindow);
    viewport.addEventListener('scroll', renderWindow, { passive: true });
    sub.appendChild(viewport);
    renderWindow();
    return sub;
  };
  items.forEach((item) => {
    if (item.separator) {
      const sep = document.createElement('div');
      sep.className = 'context-separator';
      menu.appendChild(sep);
      return;
    }
    if (item.section) {
      const section = document.createElement('div');
      section.className = 'context-section';
      section.textContent = item.section;
      menu.appendChild(section);
      return;
    }
    if (item.submenu) {
      const details = document.createElement('details');
      details.className = 'context-submenu';
      details.open = !!item.open;
      const summary = document.createElement('summary');
      summary.innerHTML = `<span>${esc(item.label)}</span><b>›</b>`;
      summary.addEventListener('click', (event) => {
        event.preventDefault();
        details.open = true;
      });
      summary.addEventListener('pointermove', (event) => {
        if (Math.hypot(event.clientX - x, event.clientY - y) >= 8) details.open = true;
      });
      details.appendChild(summary);
      details.appendChild(makeSubmenuBody(item.submenu, item.submenuItem));
      details.addEventListener('toggle', () => {
        if (!details.open) return;
        menu.querySelectorAll('.context-submenu[open]').forEach((other) => {
          if (other !== details) other.open = false;
        });
        requestAnimationFrame(() => positionSubmenu(details));
      });
      menu.appendChild(details);
      return;
    }
    menu.appendChild(makeButton(item));
  });
  document.body.appendChild(menu);
  menu.addEventListener('scroll', () => {
    menu.querySelectorAll('.context-submenu[open]').forEach(positionSubmenu);
  }, { passive: true });
  positionMenu();
  setTimeout(() => {
    contextMenuClickHandler = (event) => {
      if (!menu.contains(event.target)) closeContextMenu();
    };
    contextMenuKeyHandler = (event) => {
      if (event.key === 'Escape') {
        closeContextMenu();
        return;
      }
      const item = acceleratorItems.find((candidate) => SHORTCUTS.matchesSpec(event, candidate.accelerator));
      if (!item) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeContextMenu();
      void item.action();
    };
    document.addEventListener('click', contextMenuClickHandler);
    document.addEventListener('keydown', contextMenuKeyHandler);
  }, 0);
}

async function run(label, fn) {
  try {
    state.loading = true;
    const result = await fn();
    state.error = '';
    return result;
  } catch (error) {
    state.error = errorText(error);
    const action = error?.diagnostic && api?.copyText
      ? {
          label: t('error.copyDiagnostic'),
          onClick: async () => {
            await api.copyText(error.diagnostic);
            toast(t('toast.diagnosticCopied'), 'success');
          }
        }
      : null;
    toast(t('error.operationFailed', { label, error: state.error }), 'error', action ? 9000 : 3200, action);
    throw error;
  } finally {
    state.loading = false;
  }
}

function productErrorCode(error) {
  const message = String(error?.message || error || '');
  const encodedCode = /^([A-Z][A-Z0-9_]{2,63})(?:\n|$)/.exec(message)?.[1] || '';
  return String(error?.code || encodedCode || (message === 'IPC_CALL_FAILED' ? 'IPC_CALL_FAILED' : '')).trim().toUpperCase();
}

function errorText(error) {
  const message = String(error?.message || error || '');
  const code = productErrorCode(error);
  const known = {
    IPC_CALL_FAILED: 'error.mainProcessUnavailable',
    IPC_UNTRUSTED_SENDER: 'error.securityBoundary',
    RADAR_QUALITY_FAILED: 'error.radarQualityFailed',
    AI_ENDPOINT_INVALID: 'error.aiEndpointInvalid',
    AI_ENDPOINT_CREDENTIALS_FORBIDDEN: 'error.aiEndpointCredentialsForbidden',
    AI_PROVIDER_CONFIG_INCOMPLETE: 'error.aiProviderIncomplete',
    AI_PROVIDER_DISABLED: 'error.aiProviderIncomplete',
    AI_TOKEN_LIMIT_REACHED: 'error.aiTokenLimit',
    NETWORK_SYSTEM_PROXY_REQUIRED: 'error.systemProxyRequired',
    NETWORK_PROXY_RESOLUTION_FAILED: 'error.systemProxyRequired',
    SECRET_STORAGE_UNAVAILABLE: 'error.secretStorageUnavailable',
    SECRET_STORAGE_ENCRYPT_FAILED: 'error.secretStorageUnavailable',
    SECRET_STORAGE_DECRYPT_FAILED: 'error.secretStorageUnavailable',
    FEED_NOT_FOUND: 'error.feedNotFound',
    FEED_LOGIN_REQUIRED: 'access.loginRequired',
    FEED_ACCESS_EXPIRED: 'access.expired',
    FEED_ACCESS_REVOKED: 'access.revoked',
    FEED_ACCESS_HTTPS: 'access.https',
    FEED_ACCESS_TOKEN: 'access.badToken',
    FEED_ACCESS_DENIED: 'access.denied',
    FEED_ACCESS_LOCAL: 'access.local',
    FEED_ACCESS_CANCELLED: 'access.cancelled',
    FEED_ACCESS_FAILED: 'access.failed',
    FEED_ACCESS_EXISTS: 'access.exists',
    FEED_ACCESS_BUSY: 'access.busy',
    FEED_ACCESS_REDIRECT: 'access.redirect',
    FEED_LOGIN_UNAVAILABLE: 'access.unavailable',
    FEED_PRIVATE_REQUIRED: 'access.usePrivate',
    HTTP_401: 'access.loginRequired',
    RSSHUB_BASE_INVALID: 'china.invalidBase',
    RSSHUB_MODE_DISABLED: 'china.modeOff',
    CATEGORY_NOT_FOUND: 'error.categoryNotFound',
    CATEGORY_NAME_REQUIRED: 'error.categoryNameRequired',
    CATEGORY_NAME_EXISTS: 'error.categoryNameExists',
    CATEGORY_VIEW_INVALID: 'error.categoryViewInvalid',
    CATEGORY_REMOVE_INVALID: 'error.categoryRemoveInvalid',
    CATEGORY_DEFAULT_MOVE_INVALID: 'error.categoryDefaultMoveInvalid',
    ENTRY_NOT_FOUND: 'error.entryNotFound',
    FILE_PICKER_UNAVAILABLE: 'error.filePickerUnavailable',
    FILE_SAVER_UNAVAILABLE: 'error.fileSaverUnavailable',
    IMPORT_FILE_INVALID: 'error.importFileInvalid',
    OPML_INVALID: 'error.opmlInvalid',
    IMPORT_FILE_TOO_LARGE: 'error.importFileTooLarge',
    DIRECTORY_PICKER_UNAVAILABLE: 'error.directoryPickerUnavailable',
    EXPORT_UNSUPPORTED: 'error.exportUnsupported',
    PDF_EXPORT_UNAVAILABLE: 'error.pdfExportUnavailable',
    OBSIDIAN_DISABLED: 'error.obsidianDisabled',
    OBSIDIAN_PATH_REQUIRED: 'error.obsidianPathRequired',
    SYNC_ACCOUNTS_UNAVAILABLE: 'error.syncAccountsUnavailable',
    SYNC_ACCOUNT_INVALID: 'error.syncAccountInvalid',
    SYNC_ACCOUNT_SERVER_URL_REQUIRED: 'error.syncAccountInvalid',
    SYNC_ACCOUNT_SERVER_URL_INVALID: 'error.syncAccountInvalid',
    SYNC_ACCOUNT_USERNAME_REQUIRED: 'error.syncAccountInvalid',
    SYNC_ACCOUNT_PASSWORD_REQUIRED: 'error.syncAccountInvalid',
    SYNC_ACCOUNT_NOT_FOUND: 'error.syncAccountNotFound',
    SYNC_ACCOUNT_DUPLICATE: 'error.syncAccountDuplicate',
    SYNC_ACCOUNT_DISABLED: 'error.syncAccountDisabled',
    SYNC_ACCOUNT_BUSY: 'error.syncAccountBusy',
    SYNC_PROVIDER_UNSUPPORTED: 'error.syncProviderUnsupported',
    SYNC_AUTH_FAILED: 'error.syncAuthFailed',
    SYNC_RATE_LIMITED: 'error.syncRateLimited',
    SYNC_NETWORK_ERROR: 'error.syncNetwork',
    SYNC_TEST_FAILED: 'error.syncTestFailed',
    SYNC_PULL_FAILED: 'error.syncPullFailed',
    SYNC_PUSH_FAILED: 'error.syncPushFailed',
    SYNC_IMPORT_PARTIAL: 'error.syncImportPartial',
    SYNC_IMPORT_TIMEOUT: 'error.syncImportTimeout',
    SYNC_MUTATION_INVALID: 'error.syncMutationInvalid',
    SYNC_QUEUE_FULL: 'error.syncQueueFull',
    SYNC_MIGRATION_INVALID: 'error.syncMigrationInvalid',
    SYNC_MIGRATION_PREVIEW_EXPIRED: 'error.syncMigrationPreviewExpired',
    SYNC_MIGRATION_FAILED: 'error.syncMigrationFailed',
    ENTRY_MIGRATION_BUSY: 'error.entryMigrationBusy',
    FRESHRSS_AUTH_FAILED: 'error.freshRssAuthFailed',
    FRESHRSS_API_UNAVAILABLE: 'error.freshRssUnavailable',
    FRESHRSS_INVALID_RESPONSE: 'error.freshRssInvalidResponse',
    FRESHRSS_SYNC_FAILED: 'error.freshRssSyncFailed',
    SYNC_FAILED: 'error.freshRssSyncFailed',
    AI_CONSENT_REQUIRED: 'error.aiConsentRequired',
    AI_INSECURE_HTTP_CONFIRMATION_REQUIRED: 'error.aiHttpConfirmationRequired',
    AI_SUMMARY_DISABLED: 'error.aiSummaryDisabled',
    AI_TRANSLATE_DISABLED: 'error.aiTranslateDisabled',
    AI_CHAT_DISABLED: 'error.aiChatDisabled',
    AI_RADAR_DISABLED: 'error.aiRadarDisabled',
    AI_PROVIDER_OPTIONS_INVALID: 'error.aiProviderOptionsInvalid',
    AI_PROVIDER_INVALID_RESPONSE: 'error.aiInvalidResponse',
    AI_PROVIDER_RESPONSE_TOO_LARGE: 'error.aiResponseTooLarge',
    AI_PROVIDER_STREAM_TOO_LARGE: 'error.aiResponseTooLarge',
    AI_PROVIDER_HTTP_ERROR: 'error.aiHttpError',
    RADAR_VIEW_UNSUPPORTED: 'error.radarViewUnsupported',
    RADAR_NO_UNREAD: 'error.radarNoUnread',
    RADAR_NO_ANALYZABLE_ITEMS: 'error.radarNoAnalyzable',
    LOG_FOLDER_UNAVAILABLE: 'error.logFolderUnavailable',
    ENOTFOUND: 'error.feedDns',
    EAI_AGAIN: 'error.feedDns',
    NETWORK_DNS_EMPTY: 'error.feedDns',
    EHOSTUNREACH: 'error.feedNetwork',
    ENETUNREACH: 'error.feedNetwork',
    ENETDOWN: 'error.feedNetwork',
    ECONNREFUSED: 'error.feedNetwork',
    ECONNRESET: 'error.feedNetwork',
    EADDRNOTAVAIL: 'error.feedNetwork',
    ETIMEDOUT: 'error.feedTimeout',
    HTTP_403: 'error.feedForbidden',
    HTTP_404: 'error.feedMissingRemote',
    HTTP_429: 'error.feedRateLimited',
    FEED_DIAGNOSTIC_UNAVAILABLE: 'error.feedDiagnosticUnavailable',
    ENTRY_DIAGNOSTIC_UNAVAILABLE: 'error.entryDiagnosticUnavailable'
  }[code]
    || (code.startsWith('NETWORK_') ? 'error.networkTargetBlocked' : '')
    || (code.startsWith('AI_REDIRECT_') ? 'error.aiConnectionRejected' : '');
  const platformSpecificErrors = new Set([
    'error.secretStorageUnavailable'
  ]);
  const summaryKey = known && platformSpecificErrors.has(known) ? platformKey(known) : (known || 'error.generic');
  let importDetails = null;
  if (code.startsWith('SYNC_IMPORT_')) {
    const encoded = message.split('\n').slice(1).join('\n').trim();
    try {
      const parsed = JSON.parse(encoded);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) importDetails = parsed;
    } catch {}
  }
  const importMetric = (key) => {
    const value = Number(error?.[key] ?? error?.details?.[key] ?? importDetails?.[key]);
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : '?';
  };
  const summary = t(summaryKey, code.startsWith('SYNC_IMPORT_') ? {
    total: importMetric('total'),
    confirmed: importMetric('confirmed'),
    missing: importMetric('missing')
  } : undefined);
  const rawDetails = code.startsWith('SYNC_IMPORT_')
    ? ''
    : (error?.details || (code === 'AI_PROVIDER_HTTP_ERROR' ? message.replace(/^[A-Z][A-Z0-9_]{2,63}\n?/, '') : ''));
  const details = Array.isArray(rawDetails) ? rawDetails.join('; ') : String(rawDetails || '').trim();
  const safeDetails = details
    && details.length <= 180
    && !/[\u0000-\u001f]/.test(details)
    && !/(api[_ -]?key|authorization|bearer|secret|access[_ -]?token|password)/i.test(details)
    && (currentLocale() === 'zh-CN' || !/[\u3400-\u9fff]/u.test(details));
  return safeDetails ? t('error.withDetails', { error: summary, details }) : summary;
}

function feedErrorText(feed = {}) {
  if (feed.errorCode === 'HTTP_403') return t('access.forbidden');
  const error = new Error(feed.errorCode || feed.error || 'OPERATION_FAILED');
  error.code = feed.errorCode || '';
  return errorText(error);
}

async function copyFeedDiagnostic(feedId) {
  if (!api?.copyFeedDiagnostic) return;
  try {
    await api.copyFeedDiagnostic(feedId);
    toast(t('toast.diagnosticCopied'), 'success');
  } catch (error) {
    toast(errorText(error), 'error');
  }
}

async function copyEntryDiagnostic(entryId, key = 'forumComments') {
  if (!api?.copyEntryDiagnostic) return;
  try {
    await api.copyEntryDiagnostic(entryId, key);
    toast(t('toast.diagnosticCopied'), 'success');
  } catch (error) {
    toast(errorText(error), 'error');
  }
}

function wireForumDiagnosticActions(root = document) {
  root.querySelectorAll?.('[data-copy-entry-diagnostic]').forEach((button) => {
    if (button.dataset.diagnosticWired === '1') return;
    button.dataset.diagnosticWired = '1';
    button.addEventListener('click', () => copyEntryDiagnostic(
      button.dataset.entryId,
      button.dataset.attachmentKey || 'forumComments'
    ));
  });
}

function fullTextErrorText(value) {
  return String(value || '') === 'ARTICLE_FULL_TEXT_FAILED' ? t('error.fullTextFailed') : t('error.generic');
}

const systemThemeQuery = window.matchMedia?.('(prefers-color-scheme: dark)') || null;

function applyTheme() {
  const root = document.documentElement;
  const reading = settings().appearance || {};
  root.dataset.readingFont = reading.readingFont || 'system';
  root.dataset.readingSpacing = reading.readingSpacing || 'regular';
  root.style.setProperty('--reading-size', `${Math.min(24, Math.max(13, Number(reading.readingSize) || 15))}px`);
  const preference = settings().appearance?.theme || 'system';
  document.documentElement.dataset.theme = preference === 'system'
    ? (systemThemeQuery?.matches ? 'dark' : 'light')
    : preference;
  document.documentElement.lang = currentLocale();
}

systemThemeQuery?.addEventListener?.('change', () => {
  if ((settings().appearance?.theme || 'system') === 'system') applyTheme();
});

function setButtonLabel(button, label, { text = false, title = true } = {}) {
  if (!button || !label) return;
  if (text) button.textContent = label;
  if (title) button.title = label;
  button.setAttribute('aria-label', label);
  button.dataset.tooltip = label;
}

function updateOpmlImportControls() {
  const busy = state.opmlImporting;
  [
    [$('#btnStarterFeeds'), 'list.starterFeeds'],
    [$('#btnEmptyImportOpml'), 'list.emptyImportOpml'],
    [$('#importOpmlTool'), 'add.importOpml'],
    [$('#settingsImportOpml'), 'feeds.manager.import']
  ].forEach(([button, idleKey]) => {
    if (!button) return;
    const label = t(busy ? 'add.importingOpml' : idleKey);
    button.textContent = label;
    button.disabled = busy;
    button.setAttribute('aria-busy', String(busy));
    button.setAttribute('aria-label', label);
  });
}

function applyStaticI18n() {
  applyTheme();
  document.querySelectorAll('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-title]').forEach((node) => {
    const label = t(node.dataset.i18nTitle);
    node.title = label;
    node.setAttribute('aria-label', label);
  });
  $('#viewTabs')?.setAttribute('aria-label', t('accessibility.viewNavigation'));
  $('#listBody')?.setAttribute('aria-label', t('accessibility.articleList'));
  setButtonLabel($('#btnAdd'), t('actions.addFeed'));
  setButtonLabel($('#btnGlobalSearch'), t('actions.search'));
  setButtonLabel($('#btnCollapseCategories'), t('actions.collapseAllCategories'));
  setButtonLabel($('#btnSettings'), t('common.settings'));
  setButtonLabel($('#btnMarkAllRead'), t('actions.markAllRead'));
  setButtonLabel($('#addClose'), t('common.close'), { title: false });
  setButtonLabel($('#settingsClose'), t('common.close'), { title: false });
  setButtonLabel($('#globalSearchClose'), t('common.close'), { title: false });
  const globalSearch = $('#globalSearchModal');
  if (globalSearch) {
    $('#globalSearchTitle').textContent = t('search.title');
    $('#globalSearchInput').placeholder = t(currentLocale() === 'zh-CN' && settings().general?.pinyinSearch !== false
      ? 'search.pinyinPlaceholder' : 'search.placeholder');
    $('#globalSearchTypeLegend').textContent = t('search.type');
    $('#globalSearchFeedsLabel').textContent = t('search.feeds');
    $('#globalSearchArticlesLabel').textContent = t('search.articles');
  }
  const readExit = $('#readExit');
  if (readExit) {
    readExit.title = readingModeLabel(true);
    readExit.dataset.tooltip = readingModeLabel(true);
    readExit.setAttribute('aria-label', readingModeLabel(true, true));
  }
  document.documentElement.style.setProperty('--img-loading-text', `"${t('img.loading').replace(/"/g, '\\"')}"`);
  document.documentElement.style.setProperty('--img-error-text', `"${t('img.error').replace(/"/g, '\\"')}"`);
  const addModal = $('#addModal');
  if (addModal) {
    addModal.querySelector('h1').textContent = t('add.title');
    addModal.querySelector('.modal-sub').textContent = t('add.subtitle');
    addModal.querySelector('label').textContent = t('add.address');
    $('#addInput').placeholder = t('add.placeholder');
    addModal.querySelector('.modal-hint').textContent = t('add.hint');
    $('#addDestinationLabel').textContent = t('add.destination.label');
    addModal.querySelector('.modal-tip-list')?.setAttribute('aria-label', t('add.supportedLabel'));
    const tips = addModal.querySelectorAll('.modal-tip-list span');
    if (tips[0]) tips[0].textContent = t('add.supportedFeeds');
    if (tips[1]) tips[1].textContent = t('add.supportedPages');
    if (tips[2]) tips[2].textContent = t('add.supportedBatch');
    if (!directory.busy && !directory.active) $('#addSearch').textContent = t('add.submit');
    renderAddDestination();
    updateOpmlImportControls();
  }
  $('#settingsModalTitle').textContent = t('common.settings');
  $('#settingsShortcutHint').textContent = shortcutMenuHint('settings');
  $('#settingsSearch').placeholder = t('settings.search');
  $('#settingsSearch').setAttribute('aria-label', t('settings.search'));
  $('#settingsMatches').setAttribute('aria-label', t('settings.results'));
  settingsSearch?.reset();
}

function fallbackLibrarySearch(type, query, offset = 0) {
  const needle = String(query || '').normalize('NFKC').trim().toLocaleLowerCase();
  const matches = (value) => !needle || String(value || '').normalize('NFKC').toLocaleLowerCase().includes(needle);
  const accountId = directSyncAccount()?.id || '';
  if (type === 'feeds') {
    const items = (appData.feedsRaw || []).filter((feed) => (
      (!accountId || feed.accountId === accountId)
      && (matches(feed.title || feed.text || feed.xmlUrl) || matches(feed.xmlUrl))
    ));
    return {
      items: items.slice(offset, offset + 100).map((feed) => ({
        kind: 'feed', id: feed.id, title: feed.title || feed.text || feed.xmlUrl,
        category: feed.categoryName || '', count: Number(feed.itemCount) || 0,
        viewType: feed.type || 'articles'
      })),
      total: items.length
    };
  }
  const accountFeedIds = accountId
    ? new Set((appData.feedsRaw || []).filter((feed) => feed.accountId === accountId).map((feed) => feed.id))
    : null;
  const items = collectAllArticles().filter((article) => !article.isBrief
    && (!accountFeedIds || itemFeedIds(article).some((feedId) => accountFeedIds.has(feedId)))
    && matches(article.title));
  return {
    items: items.slice(offset, offset + 100).map((article) => ({
      kind: 'article', id: article.id, feedId: article.feedId, title: article.title,
      source: article.source || '', date: article.date || '', viewType: article.viewType || 'articles'
    })),
    total: items.length
  };
}

function searchResultIconHtml(item) {
  const feed = rawFeed(item.kind === 'feed' ? item.id : item.feedId);
  if (/^data:image\//i.test(feed?.iconUrl || '')) {
    return `<span class="global-search-icon"><img src="${esc(feed.iconUrl)}" alt="" loading="lazy" /></span>`;
  }
  const fallback = String(item.kind === 'feed' ? item.title : item.source || item.title).trim().slice(0, 1).toLocaleUpperCase() || 'RSS';
  return `<span class="global-search-icon" aria-hidden="true">${esc(fallback)}</span>`;
}

function globalSearchRowHtml(item, index) {
  const active = index === state.globalSearchActiveIndex;
  const subtitle = item.kind === 'feed' ? categoryLabel(item.category) : item.source;
  const meta = item.kind === 'feed' ? String(item.count || '') : (item.date || '');
  return `<button class="global-search-row${active ? ' active' : ''}" id="globalSearchResult-${index}" type="button" role="option" aria-posinset="${index + 1}" aria-setsize="${state.globalSearchTotal}" aria-selected="${active ? 'true' : 'false'}" data-search-index="${index}" tabindex="-1">
    ${searchResultIconHtml(item)}
    <span class="global-search-copy"><strong>${esc(item.title || '')}</strong><span>${esc(subtitle || '')}</span></span>
    <span class="global-search-meta">${esc(meta)}</span>
  </button>`;
}

function renderGlobalSearchWindow(force = false) {
  const viewport = $('#globalSearchResults');
  if (!viewport || !state.globalSearchOpen) return;
  const input = $('#globalSearchInput');
  if (state.globalSearchLoading && !state.globalSearchResults.length) {
    viewport.innerHTML = `<div class="global-search-empty">${esc(t('search.loading'))}</div>`;
    input?.removeAttribute('aria-activedescendant');
    return;
  }
  if (!state.globalSearchResults.length) {
    viewport.innerHTML = `<div class="global-search-empty">${esc(t('search.empty'))}</div>`;
    input?.removeAttribute('aria-activedescendant');
    return;
  }
  let spacer = viewport.querySelector('.global-search-spacer');
  let windowNode = viewport.querySelector('.global-search-window');
  if (!spacer || !windowNode) {
    viewport.innerHTML = '<div class="global-search-spacer"></div><div class="global-search-window"></div>';
    spacer = viewport.querySelector('.global-search-spacer');
    windowNode = viewport.querySelector('.global-search-window');
  }
  spacer.style.height = `${state.globalSearchResults.length * GLOBAL_SEARCH_ROW_HEIGHT + 16}px`;
  const visibleRows = Math.ceil(Math.max(1, viewport.clientHeight) / GLOBAL_SEARCH_ROW_HEIGHT);
  const start = Math.max(0, Math.floor(viewport.scrollTop / GLOBAL_SEARCH_ROW_HEIGHT) - GLOBAL_SEARCH_OVERSCAN);
  const end = Math.min(state.globalSearchResults.length, start + visibleRows + GLOBAL_SEARCH_OVERSCAN * 2);
  if (end + GLOBAL_SEARCH_OVERSCAN >= state.globalSearchResults.length
      && state.globalSearchResults.length < state.globalSearchTotal
      && !state.globalSearchLoading && !state.globalSearchAppending) {
    void refreshGlobalSearch(true);
  }
  const range = `${start}:${end}`;
  if (!force && windowNode.dataset.range === range) return;
  windowNode.dataset.range = range;
  windowNode.style.transform = `translateY(${start * GLOBAL_SEARCH_ROW_HEIGHT}px)`;
  windowNode.innerHTML = state.globalSearchResults.slice(start, end)
    .map((item, offset) => globalSearchRowHtml(item, start + offset)).join('');
  if (state.globalSearchActiveIndex >= start && state.globalSearchActiveIndex < end) {
    input?.setAttribute('aria-activedescendant', `globalSearchResult-${state.globalSearchActiveIndex}`);
  } else input?.removeAttribute('aria-activedescendant');
}

function ensureGlobalSearchResultVisible(index) {
  const viewport = $('#globalSearchResults');
  if (!viewport) return;
  const top = 8 + index * GLOBAL_SEARCH_ROW_HEIGHT;
  const bottom = top + GLOBAL_SEARCH_ROW_HEIGHT;
  if (top < viewport.scrollTop) viewport.scrollTop = top;
  else if (bottom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = bottom - viewport.clientHeight;
  renderGlobalSearchWindow();
}

function setGlobalSearchActiveIndex(index) {
  if (state.globalSearchLoading) return;
  const total = state.globalSearchResults.length;
  const next = total ? Math.max(0, Math.min(total - 1, index)) : 0;
  if (next === state.globalSearchActiveIndex) return;
  const previous = $(`#globalSearchResult-${state.globalSearchActiveIndex}`);
  previous?.classList.remove('active');
  previous?.setAttribute('aria-selected', 'false');
  state.globalSearchActiveIndex = next;
  ensureGlobalSearchResultVisible(next);
  const row = $(`#globalSearchResult-${next}`);
  row?.classList.add('active');
  row?.setAttribute('aria-selected', 'true');
  if (row) $('#globalSearchInput')?.setAttribute('aria-activedescendant', row.id);
}

async function refreshGlobalSearch(append = false) {
  const generation = state.globalSearchRequestGeneration;
  const offset = append ? state.globalSearchResults.length : 0;
  if (append) state.globalSearchAppending = true;
  else {
    state.globalSearchTimer = 0;
    state.globalSearchLoading = true;
    $('#globalSearchCount').textContent = t('search.loading');
    // Preserve the previous viewport while the query runs. It is inert until
    // the new generation arrives, and need not be laid out a second time.
    if (!state.globalSearchResults.length) renderGlobalSearchWindow(true);
  }
  const viewport = $('#globalSearchResults');
  viewport.setAttribute('aria-busy', 'true');
  try {
    const request = {
      type: state.globalSearchType, query: state.globalSearchQuery,
      pinyin: settings().general?.pinyinSearch !== false,
      limit: 100, offset,
      ...(directSyncAccount()?.id ? { accountId: directSyncAccount().id } : {})
    };
    let result = api?.searchLibrary
      ? await api.searchLibrary({ ...request, progressive: !append })
      : fallbackLibrarySearch(state.globalSearchType, state.globalSearchQuery, offset);
    if (!state.globalSearchOpen || generation !== state.globalSearchRequestGeneration) return;
    let keepPosition = false;
    if (result.pinyinPending && !append) {
      // Literal hits are a stable prefix. Let the user navigate these while
      // the local worker finishes the initial phonetic index.
      const preview = result;
      state.globalSearchResults = preview.items;
      state.globalSearchTotal = preview.items.length;
      state.globalSearchActiveIndex = 0;
      state.globalSearchLoading = !preview.items.length;
      viewport.scrollTop = 0;
      $('#globalSearchCount').textContent = t('search.pinyinPending');
      if (preview.items.length && generation === state.globalSearchSubmitGeneration && !state.globalSearchComposing) {
        void openGlobalSearchResult(0).catch((error) => toast(errorText(error), 'error'));
        return;
      }
      renderGlobalSearchWindow(true);
      result = await api.searchLibrary(request);
      if (!state.globalSearchOpen || generation !== state.globalSearchRequestGeneration) return;
      keepPosition = preview.items.length > 0 && preview.revision === result.revision;
    }
    if (append && result.revision !== state.globalSearchRevision) {
      scheduleGlobalSearch({ immediate: true });
      return;
    }
    const items = Array.isArray(result?.items) ? result.items : [];
    state.globalSearchRevision = result.revision;
    if (append) state.globalSearchResults.push(...items);
    else {
      state.globalSearchResults = items;
      if (!keepPosition) {
        state.globalSearchActiveIndex = 0;
        viewport.scrollTop = 0;
      }
    }
    state.globalSearchTotal = items.length ? Number(result.total) || 0 : offset;
    $('#globalSearchCount').textContent = t('search.count', { count: state.globalSearchTotal });
    state.globalSearchLoading = false;
    if (!append && generation === state.globalSearchSubmitGeneration && items.length && !state.globalSearchComposing) {
      void openGlobalSearchResult(0).catch((error) => toast(errorText(error), 'error'));
      return;
    }
    renderGlobalSearchWindow(!append);
  } catch (error) {
    if (generation !== state.globalSearchRequestGeneration) return;
    const message = errorText(error);
    $('#globalSearchCount').textContent = message;
    if (!append) {
      state.globalSearchResults = [];
      state.globalSearchTotal = 0;
      viewport.innerHTML = `<div class="global-search-empty">${esc(message)}</div>`;
      $('#globalSearchInput').removeAttribute('aria-activedescendant');
    }
    toast(message, 'error');
  } finally {
    if (generation === state.globalSearchRequestGeneration) {
      state.globalSearchAppending = false;
      state.globalSearchLoading = false;
      viewport.setAttribute('aria-busy', 'false');
    }
  }
}

function scheduleGlobalSearch({ immediate = false } = {}) {
  clearTimeout(state.globalSearchTimer);
  // Invalidate in-flight pages immediately, including during the debounce.
  $('#globalSearchResults')?.setAttribute('aria-busy', 'true');
  state.globalSearchRequestGeneration += 1;
  state.globalSearchLoading = true;
  state.globalSearchAppending = false;
  if (immediate) return refreshGlobalSearch();
  state.globalSearchTimer = setTimeout(refreshGlobalSearch, 12);
}

function closeGlobalSearch({ restoreFocus = true } = {}) {
  const modal = $('#globalSearchModal');
  if (!modal || !state.globalSearchOpen) return;
  clearTimeout(state.globalSearchTimer);
  cancelAnimationFrame(state.globalSearchFrame);
  state.globalSearchFrame = 0;
  state.globalSearchTimer = 0;
  state.globalSearchSubmitGeneration = null;
  $('#globalSearchResults')?.setAttribute('aria-busy', 'false');
  state.globalSearchComposing = false;
  state.globalSearchAppending = false;
  state.globalSearchRequestGeneration += 1;
  state.globalSearchOpen = false;
  state.globalSearchLoading = false;
  state.globalSearchDialogSession?.deactivate({ restoreFocus });
  state.globalSearchDialogSession = null;
  modal.classList.remove('open');
  modal.hidden = true;
}

function openGlobalSearch(opener = document.activeElement) {
  if (state.globalSearchOpen) {
    $('#globalSearchInput')?.focus();
    $('#globalSearchInput')?.select();
    return;
  }
  closeContextMenu();
  const modal = $('#globalSearchModal');
  if (!modal) return;
  state.globalSearchOpen = true;
  state.globalSearchQuery = '';
  state.globalSearchResults = [];
  state.globalSearchTotal = 0;
  state.globalSearchActiveIndex = 0;
  modal.hidden = false;
  modal.classList.add('open');
  const input = $('#globalSearchInput');
  input.value = '';
  const selected = modal.querySelector(`input[name="globalSearchType"][value="${state.globalSearchType}"]`);
  if (selected) selected.checked = true;
  state.globalSearchDialogSession = activateDialog(modal, () => closeGlobalSearch(), input, opener);
  scheduleGlobalSearch({ immediate: true });
}

async function openGlobalSearchResult(index = state.globalSearchActiveIndex) {
  if (state.globalSearchLoading || state.globalSearchComposing) return;
  const result = state.globalSearchResults[index];
  if (!result) return;
  closeGlobalSearch({ restoreFocus: false });
  const feed = rawFeed(result.kind === 'feed' ? result.id : result.feedId);
  if (!feed) return;
  return switchView(resolveVisibleView(result.viewType), {
    feed, article: result.kind === 'article' ? result : null
  });
}

function wireGlobalSearch() {
  const modal = $('#globalSearchModal');
  const input = $('#globalSearchInput');
  const results = $('#globalSearchResults');
  if (!modal || !input || !results || modal.dataset.wired === '1') return;
  modal.dataset.wired = '1';
  $('#globalSearchClose')?.addEventListener('click', () => closeGlobalSearch());
  modal.addEventListener('click', (event) => { if (event.target === modal) closeGlobalSearch(); });
  const queryChanged = () => {
    if (state.globalSearchComposing || state.globalSearchQuery === input.value) return;
    state.globalSearchQuery = input.value;
    scheduleGlobalSearch();
  };
  input.addEventListener('compositionstart', () => {
    state.globalSearchSubmitGeneration = null;
    state.globalSearchComposing = true;
  });
  input.addEventListener('compositionend', () => {
    state.globalSearchComposing = false;
    queryChanged();
  });
  input.addEventListener('input', queryChanged);
  input.addEventListener('blur', () => { state.globalSearchSubmitGeneration = null; });
  input.addEventListener('keydown', (event) => {
    if (state.globalSearchComposing || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'PageDown' || event.key === 'PageUp') {
      event.preventDefault();
      const step = Math.max(1, Math.floor(results.clientHeight / GLOBAL_SEARCH_ROW_HEIGHT));
      setGlobalSearchActiveIndex(state.globalSearchActiveIndex + (event.key === 'PageDown' ? step : -step));
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setGlobalSearchActiveIndex(state.globalSearchActiveIndex + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (state.globalSearchLoading) {
        // A quick Enter belongs to this query only. Any newer input, change
        // of search type or closed dialog invalidates the pending selection.
        state.globalSearchSubmitGeneration = state.globalSearchRequestGeneration;
        if (state.globalSearchTimer) {
          clearTimeout(state.globalSearchTimer);
          void refreshGlobalSearch();
        }
      } else {
        openGlobalSearchResult();
      }
    }
  });
  modal.querySelectorAll('input[name="globalSearchType"]').forEach((radio) => radio.addEventListener('change', () => {
    if (!radio.checked) return;
    state.globalSearchType = radio.value === 'articles' ? 'articles' : 'feeds';
    scheduleGlobalSearch({ immediate: true });
  }));
  results.addEventListener('scroll', () => {
    if (state.globalSearchFrame) return;
    state.globalSearchFrame = requestAnimationFrame(() => {
      state.globalSearchFrame = 0;
      renderGlobalSearchWindow();
    });
  }, { passive: true });
  results.addEventListener('pointermove', (event) => {
    const row = event.target.closest('[data-search-index]');
    if (row) setGlobalSearchActiveIndex(Number(row.dataset.searchIndex));
  });
  results.addEventListener('click', (event) => {
    const row = event.target.closest('[data-search-index]');
    if (row) openGlobalSearchResult(Number(row.dataset.searchIndex));
  });
}

const detailCaches = new WeakMap();

function articleDetails() {
  const target = appData.content;
  if (!detailCaches.has(target)) {
    detailCaches.set(target, new window.TidingsEntryDetailCache(target, {
      pinned: (id) => id === state.activeArticle || id === audioSession?.entryId
        || state.enriching.has(id) || state.commentEnriching.has(id)
        || state.translating.has(id) || state.summaryTasks.has(id)
        || (state.showNotes && id === noteUi.source?.entryId)
    }));
  }
  return detailCaches.get(target);
}

function loadSnapshot(options = {}) {
  const runLoad = () => loadSnapshotNow(options);
  const task = snapshotLoadTail.then(runLoad, runLoad);
  snapshotLoadTail = task.catch(() => {});
  return task;
}

async function loadSnapshotNow({ keepSelection = true, silent = false, markedMedia = null } = {}) {
  const retainedUnreadItems = appliesUnreadFilter()
    ? collectAllArticles().filter((item) => state.unreadRetainedReadIds.has(item.id))
    : [];
  const retainedUnreadContent = new Map(retainedUnreadItems.map((item) => [item.id, appData.content?.[item.id]]));
  if (api) {
    const load = () => api.getShellSnapshot ? api.getShellSnapshot() : api.getSnapshot();
    appData = silent
      ? await load()
      : await run(t('app.loadData'), load);
  }
  applyPlatformPresentation();
  feedAccessUI.remind(appData.feedsRaw || []);
  if (appData.refreshState) {
    state.refreshProgress = appData.refreshState;
    state.refreshing = !!appData.refreshState.active;
  }
  state.view = resolveVisibleView(state.view);
  if (retainedUnreadItems.length && !isMedia(state.view)) {
    const section = appData.articles?.[state.view] || appData.articles?.articles;
    if (section) {
      const retainedIds = new Set(retainedUnreadItems.map((item) => item.id));
      section.items = [...retainedUnreadItems, ...(section.items || []).filter((item) => !retainedIds.has(item.id))];
      retainedUnreadContent.forEach((content, id) => {
        if (content && !appData.content?.[id]) articleDetails().put(content);
      });
    }
  }
  state.articleListPage = { key: '', nextCursor: null, loading: false };
  state.mediaListPage = { key: '', nextCursor: null, loading: false };
  if (api?.queryEntries) {
    if (isMedia(state.view)) {
      await loadMediaListPage({ reset: true });
      // Keep the user's current page (and any open player) after marking an
      // entire query read. The fresh first page provides the new cursor.
      if (markedMedia?.generation === state.viewSwitchGeneration && markedMedia.view === state.view
          && markedMedia.key === JSON.stringify(mediaListQuerySpec())) {
        const fresh = appData[state.view] || [];
        const byId = new Map(fresh.map((item) => [item.id, item]));
        const kept = markedMedia.items.map((item) => {
          const updated = byId.get(item.id);
          byId.delete(item.id);
          return updated || item;
        });
        appData[state.view] = [...kept, ...byId.values()];
      }
    } else await loadArticleListPage({ reset: true });
  }
  rebuildRuntimeIndex();
  applyTheme();
  if (!keepSelection || !state.activeArticle) {
    const first = firstArticle();
    state.activeArticle = first?.id || '';
  }
  if (api?.getEntryDetail && state.activeArticle && !appData.content?.[state.activeArticle]) {
    await articleDetails().load(state.activeArticle, api.getEntryDetail);
  }
  if (state.activeVideo && !(appData.videos || []).some((video) => video.id === state.activeVideo)) state.activeVideo = '';
  invalidateSettings({ nav: true, pane: true });
}

function resolveVisibleView(preferred = 'articles') {
  const visible = (appData.views || []).map((view) => view.key);
  if (visible.includes(preferred)) return preferred;
  return visible[0] || 'articles';
}

function feedMediaView(feed = {}) {
  return ['audio', 'videos', 'pictures'].includes(feed?.type) ? feed.type : '';
}

function visibleDestinationForFeed(feed = {}) {
  const target = feedMediaView(feed);
  const visible = new Set((appData.views || []).map((view) => view.key));
  if (target && visible.has(target)) return target;
  if (target && visible.has('all')) return 'all';
  return '';
}

function syncProjectionTime(account) {
  const value = Date.parse(account?.lastSyncAt || account?.lastSyncedAt || '');
  return Number.isFinite(value) ? value : 0;
}

function markSyncProjectionApplied(accounts = []) {
  for (const account of accounts) {
    const accountId = account?.id || '';
    const completedAt = syncProjectionTime(account);
    if (!accountId || !completedAt) continue;
    syncProjectionAppliedAt.set(accountId, Math.max(syncProjectionAppliedAt.get(accountId) || 0, completedAt));
  }
}

function noteSyncProjectionRefresh(accounts = []) {
  let changed = false;
  for (const account of accounts) {
    const accountId = account?.id || '';
    const completedAt = syncProjectionTime(account);
    if (!accountId || !completedAt || completedAt <= (syncProjectionAppliedAt.get(accountId) || 0)) continue;
    syncProjectionRequestedAt.set(accountId, Math.max(syncProjectionRequestedAt.get(accountId) || 0, completedAt));
    changed = true;
  }
  return changed;
}

function reconcileSyncProjection() {
  if (userIsEngaged()) {
    refreshReadChrome();
    scheduleRefreshReconcile();
  } else {
    renderAll({ preserveReaderScroll: true, preserveContent: true, stableProjection: true });
  }
  reconcileSettingsProjection();
}

async function flushSyncProjectionRefresh({ force = false } = {}) {
  if (force) syncProjectionForcePending = true;
  if (syncProjectionReloadPromise) return syncProjectionReloadPromise;
  if (!syncProjectionForcePending && !syncProjectionRequestedAt.size) return false;

  const task = (async () => {
    let refreshed = false;
    while (syncProjectionForcePending || syncProjectionRequestedAt.size) {
      const forced = syncProjectionForcePending;
      const requested = new Map(syncProjectionRequestedAt);
      syncProjectionForcePending = false;
      syncProjectionRequestedAt.clear();
      try {
        await loadSnapshot({ silent: true });
      } catch (error) {
        if (forced) syncProjectionForcePending = true;
        for (const [accountId, completedAt] of requested) {
          syncProjectionRequestedAt.set(accountId, Math.max(syncProjectionRequestedAt.get(accountId) || 0, completedAt));
        }
        throw error;
      }
      refreshed = true;
      for (const [accountId, completedAt] of requested) {
        syncProjectionAppliedAt.set(accountId, Math.max(syncProjectionAppliedAt.get(accountId) || 0, completedAt));
      }
      if (forced) markSyncProjectionApplied(state.syncAccounts);
      for (const [accountId, completedAt] of syncProjectionRequestedAt) {
        if (completedAt <= (syncProjectionAppliedAt.get(accountId) || 0)) syncProjectionRequestedAt.delete(accountId);
      }
      reconcileSyncProjection();
    }
    return refreshed;
  })();
  syncProjectionReloadPromise = task;
  try {
    return await task;
  } finally {
    if (syncProjectionReloadPromise === task) syncProjectionReloadPromise = null;
  }
}

function requestSyncProjectionRefresh(accounts = [], { defer = false } = {}) {
  if (!noteSyncProjectionRefresh(accounts) || defer) return Promise.resolve(false);
  return flushSyncProjectionRefresh();
}

function articleListQuerySpec() {
  const directAccountId = directSyncAccount()?.id;
  const accountId = directAccountId || state.activeAccountId;
  const feedIds = state.activeFeedId
    ? [state.activeFeedId]
    : (state.activeCategoryId
        ? feedIdsForCategory(state.activeCategoryId, state.view)
        : (accountId !== null
            ? (appData.feedsRaw || []).filter((feed) => (feed.accountId || '') === accountId).map((feed) => feed.id)
            : []));
  return {
    view: state.showFavorites ? 'all' : state.view,
    feedIds,
    ...(accountId !== null ? { accountId } : {}),
    ...(state.showFavorites ? { starred: true } : {}),
    ...(appliesUnreadFilter() ? { read: false } : {})
  };
}

function appliesUnreadFilter() {
  return !!settings().general?.hideRead && !state.showFavorites;
}

function articleListQueryKey(spec = articleListQuerySpec()) {
  return JSON.stringify(spec);
}

function reconcileQueriedReadState(items = []) {
  return items.map((item) => {
    const copies = runtimeIndex.source === appData ? runtimeIndex.articleCopies.get(item.id) || [] : [];
    const localContent = appData.content?.[item.id];
    const hasLocalReadState = typeof localContent?.read === 'boolean' || copies.length > 0;
    if (!hasLocalReadState) return item;
    const locallyRead = typeof localContent?.read === 'boolean'
      ? localContent.read
      : copies.every((copy) => copy.unread === false);
    return { ...item, read: locallyRead, unread: !locallyRead };
  }).filter((item) => (
    !appliesUnreadFilter()
    || item.unread !== false
    || state.unreadRetainedReadIds.has(item.id)
  ));
}

async function loadArticleListPage({ reset = false } = {}) {
  if (!api?.queryEntries || isMedia(state.view) || state.showRadar) return;
  pendingArticleListReset = pendingArticleListReset || reset;
  if (articleListLoadLoop) return articleListLoadLoop;
  const loop = (async () => {
    while (true) {
      if (isMedia(state.view) || state.showRadar) {
        state.articleListPage.loading = false;
        return;
      }
      const requestedReset = pendingArticleListReset;
      pendingArticleListReset = false;
      const spec = articleListQuerySpec();
      const key = articleListQueryKey(spec);
      const pageState = state.articleListPage;
      if (!requestedReset && pageState.key === key && pageState.nextCursor === null) {
        if (!pendingArticleListReset) return;
        continue;
      }
      const cursor = requestedReset || pageState.key !== key ? 0 : pageState.nextCursor;
      state.articleListPage = { key, nextCursor: cursor, loading: true };
      let result;
      try {
        result = await api.queryEntries({ ...spec, cursor, limit: 200, consumer: 'article-list' });
      } catch (error) {
        state.articleListPage.loading = false;
        if (
          isMedia(state.view)
          || state.showRadar
          || ['ENTRY_QUERY_SUPERSEDED', 'ENTRY_QUERY_CURSOR_STALE'].includes(error?.code)
          || articleListQueryKey() !== key
        ) {
          pendingArticleListReset = true;
          continue;
        }
        throw error;
      }
      if (isMedia(state.view) || state.showRadar || articleListQueryKey() !== key) {
        state.articleListPage.loading = false;
        pendingArticleListReset = true;
        continue;
      }
      const section = appData.articles?.[state.view];
      if (section) {
        const keepBriefs = !state.showFavorites && !state.activeFeedId && !state.activeCategoryId && state.activeAccountId === null
          ? (section.items || []).filter((item) => item.isBrief)
          : [];
        const keepRetained = appliesUnreadFilter()
          ? (section.items || []).filter((item) => state.unreadRetainedReadIds.has(item.id))
          : [];
        const resetItems = [...keepBriefs, ...keepRetained.filter((item) => !keepBriefs.some((brief) => brief.id === item.id))];
        const previous = requestedReset || cursor === 0 ? resetItems : (section.items || []);
        const seen = new Set(previous.map((item) => item.id));
        const queriedItems = reconcileQueriedReadState(result.items || []);
        section.items = [...previous, ...queriedItems.filter((item) => !seen.has(item.id))];
        state.articleListPage = { key, nextCursor: result.nextCursor, loading: false };
        rebuildRuntimeIndex();
      } else {
        state.articleListPage.loading = false;
      }
      if (!pendingArticleListReset) return;
    }
  })();
  articleListLoadLoop = loop;
  try {
    return await loop;
  } finally {
    if (articleListLoadLoop === loop) articleListLoadLoop = null;
  }
}

function mediaListQuerySpec() {
  const accountId = directSyncAccount()?.id || state.activeAccountId;
  const feedIds = state.activeFeedId
    ? [state.activeFeedId]
    : (state.activeCategoryId
        ? feedIdsForCategory(state.activeCategoryId, state.view)
        : (accountId !== null
            ? (appData.feedsRaw || []).filter((feed) => (feed.accountId || '') === accountId).map((feed) => feed.id)
            : []));
  return {
    view: state.view,
    feedIds,
    ...(accountId !== null ? { accountId } : {}),
    ...(settings().general?.hideRead ? { read: false } : {})
  };
}

async function loadMediaListPage({ reset = false } = {}) {
  if (!api?.queryEntries || !isMedia(state.view)) return;
  pendingMediaListReset = pendingMediaListReset || reset;
  if (mediaListLoadLoop) return mediaListLoadLoop;
  const loop = (async () => {
    while (true) {
      if (!isMedia(state.view)) {
        state.mediaListPage.loading = false;
        return;
      }
      const requestedReset = pendingMediaListReset;
      pendingMediaListReset = false;
      const spec = mediaListQuerySpec();
      const requestedView = spec.view;
      const target = requestedView === 'videos' ? 'videos' : 'pictures';
      const key = JSON.stringify(spec);
      const current = state.mediaListPage;
      if (!requestedReset && current.key === key && current.nextCursor === null) {
        if (!pendingMediaListReset) return;
        continue;
      }
      const cursor = requestedReset || current.key !== key ? 0 : current.nextCursor;
      state.mediaListPage = { key, nextCursor: cursor, loading: true };
      let result;
      try {
        result = await api.queryEntries({ ...spec, cursor, limit: 200, consumer: 'media-list' });
      } catch (error) {
        state.mediaListPage.loading = false;
        if (
          !isMedia(state.view)
          || state.view !== requestedView
          || ['ENTRY_QUERY_SUPERSEDED', 'ENTRY_QUERY_CURSOR_STALE'].includes(error?.code)
          || JSON.stringify(mediaListQuerySpec()) !== key
        ) {
          pendingMediaListReset = true;
          continue;
        }
        throw error;
      }
      if (!isMedia(state.view) || state.view !== requestedView || JSON.stringify(mediaListQuerySpec()) !== key) {
        state.mediaListPage.loading = false;
        pendingMediaListReset = true;
        continue;
      }
      const previous = cursor === 0 ? [] : (appData[target] || []);
      const seen = new Set(previous.map((item) => item.id));
      const queriedItems = reconcileQueriedReadState(result.items || []);
      appData[target] = [...previous, ...queriedItems.filter((item) => !seen.has(item.id))];
      state.mediaListPage = { key, nextCursor: result.nextCursor, loading: false };
      rebuildRuntimeIndex();
      if (!pendingMediaListReset) return;
    }
  })();
  mediaListLoadLoop = loop;
  try {
    return await loop;
  } finally {
    if (mediaListLoadLoop === loop) mediaListLoadLoop = null;
  }
}

function maybeLoadNextArticlePage() {
  if (!state.listVirtualActive || state.articleListPage.loading || state.articleListPage.nextCursor === null) return;
  const body = $('#listBody');
  if (!body || body.scrollTop + body.clientHeight < body.scrollHeight - LIST_VIRTUAL_ROW_HEIGHT * 20) return;
  loadArticleListPage().then(() => {
    const items = currentListItems();
    state.listVirtualItems = items;
    state.listVirtualItemById = new Map(items.map((item) => [item.id, item]));
    state.listVirtualRange = '';
    renderVirtualListWindow();
  }).catch(() => {});
}

async function loadEntryDetail(id, generation = state.selectionGeneration) {
  if (!api?.getEntryDetail) return appData.content?.[id] || null;
  const cache = articleDetails();
  if (appData.content?.[id]) {
    cache.touch(id);
    return appData.content[id];
  }
  const detail = await cache.load(id, api.getEntryDetail);
  if (cache.target !== appData.content) return null;
  if (state.activeArticle === id && state.selectionGeneration === generation) renderContent();
  return detail;
}

function rebuildRuntimeIndex() {
  const feedsChanged = runtimeIndex.source !== appData || runtimeIndex.rawFeeds !== appData.feedsRaw;
  runtimeIndex.source = appData;
  runtimeIndex.rawFeeds = appData.feedsRaw;
  runtimeIndex.articleCopies = new Map();
  runtimeIndex.mediaById = new Map();
  runtimeIndex.unreadByView = new Map();
  Object.entries(appData.articles || {}).forEach(([view, section]) => {
    (section.items || []).forEach((article) => {
      if (!runtimeIndex.articleCopies.has(article.id)) runtimeIndex.articleCopies.set(article.id, []);
      runtimeIndex.articleCopies.get(article.id).push(article);
    });
  });
  (appData.views || []).forEach((view) => {
    const count = Number(view.unreadCount);
    if (view.unreadCount != null && Number.isFinite(count)) runtimeIndex.unreadByView.set(view.key, count);
  });
  for (const [view, items] of [['videos', appData.videos || []], ['pictures', appData.pictures || []]]) {
    let unread = 0;
    items.forEach((item) => {
      runtimeIndex.mediaById.set(item.id, { item, view });
      if (item.unread) unread += 1;
    });
    if (!runtimeIndex.unreadByView.has(view)) runtimeIndex.unreadByView.set(view, unread);
  }
  // Entry pages share the same shell. Only a new shell or account removal
  // replaces the feed projections, so rebuilding these on each page is wasteful.
  if (!feedsChanged) return;
  runtimeIndex.feedRowsById = new Map();
  Object.entries(appData.feeds || {}).forEach(([view, rows]) => {
    (rows || []).forEach((row) => {
      if (row.type !== 'feed') return;
      runtimeIndex.feedRowsById.set(`${view}:${row.id}`, row);
    });
  });
}

function ensureRuntimeIndex() {
  if (runtimeIndex.source !== appData) rebuildRuntimeIndex();
}

function firstArticle() {
  const set = appData.articles?.[state.view] || appData.articles?.articles;
  const first = set?.items?.[0];
  if (first) return first;
  if (state.activeFeedId || state.activeCategoryId || state.activeAccountId !== null || state.showFavorites || state.showRadar) return undefined;
  return collectAllArticles()[0];
}

function collectAllArticles() {
  const seen = new Set();
  const out = [];
  const directAccountId = directSyncAccount()?.id || '';
  const keys = Object.keys(appData.articles || {});
  const orderedKeys = directAccountId && keys.includes(state.view)
    ? [state.view, ...keys.filter((key) => key !== state.view)]
    : keys;
  orderedKeys.forEach((key) => {
    (appData.articles[key].items || []).forEach((article) => {
      if (directAccountId) {
        const copies = Array.isArray(article.copies) ? article.copies : [];
        const feedIds = Array.isArray(article.feedIds) ? article.feedIds : [article.feedId];
        const belongsToDirectAccount = article.accountId === directAccountId
          || copies.some((copy) => copy.accountId === directAccountId)
          || feedIds.some((feedId) => rawFeed(feedId)?.accountId === directAccountId);
        if (!belongsToDirectAccount) return;
      }
      if (!seen.has(article.id)) {
        seen.add(article.id);
        out.push(article);
      }
    });
  });
  return out;
}

function collectArticleCopies(id) {
  ensureRuntimeIndex();
  return runtimeIndex.articleCopies.get(id) || [];
}

function badgeText(count) {
  return count > 99 ? '99+' : String(Math.max(0, count));
}

function countUnreadItems(items = []) {
  return items.filter((item) => {
    if (item.isBrief || String(item.id || '').startsWith('problem:')) return false;
    return !!item.unread;
  }).length;
}

function articleViewKeysForItem(item = {}) {
  const type = item.viewType || (item.isSocial ? 'x' : 'articles');
  const keys = ['all'];
  keys.push(type && type !== 'all' ? type : 'articles');
  return [...new Set(keys)];
}

function itemFeedIds(item = {}) {
  const ids = Array.isArray(item.feedIds) ? item.feedIds : [item.feedId];
  return [...new Set(ids.filter(Boolean))];
}

function entryHasTruncatedCopies(id) {
  ensureRuntimeIndex();
  return [
    ...(runtimeIndex.articleCopies.get(id) || []),
    runtimeIndex.mediaById.get(id)?.item,
    appData.content?.[id]
  ].filter(Boolean).some((item) => {
    const visibleCount = Array.isArray(item?.copies)
      ? item.copies.length
      : (Array.isArray(item?.duplicateIds) ? item.duplicateIds.length : 1);
    // A write changes just one account. A combined row spanning multiple
    // accounts needs the same re-query as a truncated copy group.
    const mixedAccounts = item.copies?.some((copy) => (copy.accountId || '') !== (item.copies[0].accountId || ''));
    return mixedAccounts || item?.hasMoreCopies === true || Number(item?.totalCopyCount) > visibleCount;
  });
}

async function reloadTruncatedCopyProjection({ silent = false } = {}) {
  try {
    await loadSnapshot({ keepSelection: true, silent: true });
    renderAll({ preserveReaderScroll: true, preserveContent: true, stableProjection: true });
    return true;
  } catch (error) {
    if (!silent) toast(errorText(error), 'error');
    return false;
  }
}

function refreshLocalFeedGroupCounts(view, changedRows) {
  const rows = appData.feeds?.[view] || [];
  let group = null;
  let sum = 0;
  const flush = () => {
    if (group && group.num !== sum) {
      group.num = sum;
      changedRows?.add(group);
    }
  };
  rows.forEach((row) => {
    if (row.type === 'group') {
      flush();
      group = row;
      sum = 0;
      return;
    }
    if (row.type === 'feed') sum += Number(row.num) || 0;
  });
  flush();
}

function updateLocalViewBadges() {
  ensureRuntimeIndex();
  (appData.views || []).forEach((view) => {
    if (runtimeIndex.unreadByView.has(view.key)) {
      view.unreadCount = runtimeIndex.unreadByView.get(view.key);
      view.badge = badgeText(view.unreadCount);
    }
  });
}

function refreshReadChrome() {
  updateLocalViewBadges();
  if ($('#viewTabs')) renderTabs({ stable: true });
  updateBriefActionButton($('#btnUnreadBrief'));
  updateBriefActionButton($('#btnUnreadBriefMedia'));
}

function reconcileReadProjection(changedRows) {
  // For a single read in an unfiltered list, the article row has been
  // patched already. The local tree shares its feed and group objects with
  // the index, so offscreen rows will also see these counts when mounted.
  const tree = $('#feedsBody');
  if (changedRows && tree && state.feedTreeSource === appData && state.feedTreeView === state.view
      && !tree.classList.contains('has-account-tree') && !settings().general?.hideRead
      && !isMedia(state.view) && !state.showNotes && !state.showRadar
      && state.listScopeKey === currentListScopeKey()) {
    for (const row of changedRows) {
      const id = CSS.escape(row.id);
      if (row.type === 'group') {
        const label = tree.querySelector(`[data-category-id="${id}"] .fg-num`);
        if (label) label.textContent = row.num;
        continue;
      }
      const item = tree.querySelector(`.feed-item[data-feed-id="${id}"]`);
      if (!item || item.classList.contains('feed-error')) continue;
      const label = item.querySelector('.feed-num, .feed-check') || document.createElement('span');
      label.className = row.read ? 'feed-check' : 'feed-num';
      label.textContent = row.read ? '✓' : row.num;
      if (!label.parentNode) item.appendChild(label);
    }
    return;
  }
  renderViewMeta();
  renderFeeds({ stable: true });
  if (!isMedia(state.view)) renderList({ stable: true });
}

function setLocalReadStates(ids, read, changedRows) {
  ensureRuntimeIndex();
  const nextRead = !!read;
  const delta = nextRead ? -1 : 1;
  const changed = [];
  const changedViews = new Set();
  for (const id of new Set(ids)) {
    const content = appData.content?.[id];
    const copies = runtimeIndex.articleCopies.get(id) || [];
    const media = runtimeIndex.mediaById.get(id);
    const source = copies[0] || media?.item || content;
    if (!source) continue;
    const wasRead = typeof source.unread === 'boolean' ? !source.unread : !!source.read;
    if (content) content.read = nextRead;
    for (const item of copies) {
      item.unread = !nextRead;
      if ('read' in item) item.read = nextRead;
    }
    if (media) {
      media.item.read = nextRead;
      media.item.unread = !nextRead;
    }
    if (wasRead === nextRead) continue;
    changed.push(id);
    if (source.isBrief || /^(brief|problem):/.test(id)) continue;
    const feedIds = itemFeedIds(source);
    // The same entry can be loaded in both All and a media grid. Apply a
    // single delta per view, regardless of how many projections are cached.
    for (const view of articleViewKeysForItem(media ? { viewType: media.view } : source)) {
      changedViews.add(view);
      const total = runtimeIndex.unreadByView.get(view) || 0;
      runtimeIndex.unreadByView.set(view, Math.max(0, total + delta));
      for (const feedId of feedIds) {
        const row = runtimeIndex.feedRowsById.get(`${view}:${feedId}`);
        if (!row) continue;
        row.num = Math.max(0, (Number(row.num) || 0) + delta);
        row.read = row.num === 0;
        if (view === state.view) changedRows?.add(row);
      }
    }
  }
  changedViews.forEach((view) => refreshLocalFeedGroupCounts(view, view === state.view ? changedRows : null));
  updateLocalViewBadges();
  return changed;
}

function currentListItems() {
  syncUnreadListScope();
  let items;
  if (state.showRadar) {
    items = currentRadarItems();
  } else if (state.showFavorites) {
    const favorites = api?.queryEntries ? appData.articles?.[state.view]?.items || [] : collectAllArticles();
    items = favorites.filter((article) => article.starred);
  } else {
    const set = appData.articles?.[state.view] || appData.articles?.articles;
    items = set?.items || [];
  }
  if (!state.showRadar && !state.showFavorites) items = withPendingRadarItem(items, state.view);
  if (state.activeFeedId) items = items.filter((article) => itemFeedIds(article).includes(state.activeFeedId));
  if (state.activeCategoryId) {
    const feedIds = activeCategoryFeedIds();
    items = items.filter((article) => itemFeedIds(article).some((feedId) => feedIds.has(feedId)));
  }
  const accountId = directSyncAccount()?.id || state.activeAccountId;
  if (accountId !== null) {
    const accountFeedIds = new Set((appData.feedsRaw || [])
      .filter((feed) => (feed.accountId || '') === accountId)
      .map((feed) => feed.id));
    items = items.filter((article) => itemFeedIds(article).some((feedId) => accountFeedIds.has(feedId)));
  }
  if (appliesUnreadFilter()) {
    items = items.filter((article) => article.unread || state.unreadRetainedReadIds.has(article.id) || String(article.id).startsWith('problem:'));
  }
  return items;
}

function articlePrefetchCandidates(afterId = '') {
  if (!api?.prefetchEntries || state.refreshing || isMedia(state.view) || state.showFavorites || state.showRadar) return [];
  if (!state.activeFeedId && !state.activeCategoryId && state.activeAccountId === null) return [];
  const items = currentListItems();
  const activeIndex = afterId ? items.findIndex((item) => item.id === afterId) : -1;
  const startIndex = activeIndex >= 0 ? activeIndex + 1 : 0;
  const perFeed = new Map();
  const candidates = [];
  const lowUsage = settings().general?.performanceMode === 'low';
  const perFeedLimit = lowUsage ? LOW_ARTICLE_PREFETCH_PER_FEED_LIMIT : ARTICLE_PREFETCH_PER_FEED_LIMIT;
  const totalLimit = lowUsage ? LOW_ARTICLE_PREFETCH_TOTAL_LIMIT : ARTICLE_PREFETCH_TOTAL_LIMIT;
  for (const item of items.slice(startIndex)) {
    if (!item?.unread || item.isBrief || String(item.id || '').startsWith('problem:')) continue;
    if (['pictures', 'videos'].includes(item.viewType)) continue;
    const content = appData.content?.[item.id];
    const needsFullTextFetch = content ? content.needsFullTextFetch : item.needsFullTextFetch;
    if (needsFullTextFetch === false || needsFullTextFetch === undefined) continue;
    const feedKey = item.feedId || itemFeedIds(item)[0] || item.id;
    const count = perFeed.get(feedKey) || 0;
    if (count >= perFeedLimit) continue;
    perFeed.set(feedKey, count + 1);
    candidates.push(item.id);
    if (candidates.length >= totalLimit) break;
  }
  return candidates;
}

function scheduleArticlePrefetch(afterId = '') {
  if (!api?.prefetchEntries) return;
  if (articlePrefetchTimer) clearTimeout(articlePrefetchTimer);
  articlePrefetchTimer = 0;
  const token = articlePrefetchToken += 1;
  api.prefetchEntries([]).catch(() => {});
  if (state.refreshing || isMedia(state.view) || state.showFavorites || state.showRadar || (!state.activeFeedId && !state.activeCategoryId && state.activeAccountId === null)) return;
  articlePrefetchTimer = setTimeout(async () => {
    articlePrefetchTimer = 0;
    const entryIds = articlePrefetchCandidates(afterId);
    if (!entryIds.length || token !== articlePrefetchToken) return;
    try {
      const lowUsage = settings().general?.performanceMode === 'low';
      const result = await api.prefetchEntries(entryIds, {
        concurrency: lowUsage ? LOW_ARTICLE_PREFETCH_CONCURRENCY : ARTICLE_PREFETCH_CONCURRENCY,
        limit: lowUsage ? LOW_ARTICLE_PREFETCH_TOTAL_LIMIT : ARTICLE_PREFETCH_TOTAL_LIMIT,
        timeoutMs: 12000
      });
      if (token !== articlePrefetchToken || !result?.warmed) return;
    } catch {
      // Speculative work must never interrupt reading or surface an error toast.
    }
  }, settings().general?.performanceMode === 'low' ? LOW_ARTICLE_PREFETCH_DELAY_MS : ARTICLE_PREFETCH_DELAY_MS);
}

function feedIdsForCategory(categoryId, view = state.view) {
  const ids = [];
  let collecting = false;
  for (const row of appData.feeds?.[view] || []) {
    if (row.type === 'group') {
      collecting = row.id === categoryId;
      continue;
    }
    if (collecting && row.type === 'feed') ids.push(row.id);
  }
  return ids;
}

function refreshScope({ forceGlobal = false } = {}) {
  const directAccount = directSyncAccount();
  if (directAccount) {
    return {
      type: 'account',
      name: directAccount.displayName || directAccount.username || t('syncAccounts.defaultName'),
      feedIds: (appData.feedsRaw || []).filter((feed) => feed.accountId === directAccount.id).map((feed) => feed.id),
      accountIds: [directAccount.id],
      label: t('actions.refreshCurrentAccount', { name: directAccount.displayName || directAccount.username || t('syncAccounts.defaultName') })
    };
  }
  if (!forceGlobal && !state.showFavorites && !state.showRadar && state.activeFeedId) {
    const feed = rawFeed(state.activeFeedId);
    const name = feed?.title || feed?.text || feed?.xmlUrl || t('feeds.unnamed');
    return {
      type: 'feed',
      name,
      feedIds: [state.activeFeedId],
      label: t('actions.refreshCurrentFeed', { name })
    };
  }
  if (!forceGlobal && !state.showFavorites && !state.showRadar && state.activeCategoryId) {
    const name = activeCategoryName();
    return {
      type: 'category',
      name,
      feedIds: feedIdsForCategory(state.activeCategoryId, state.view),
      label: t('actions.refreshCurrentCategory', { name })
    };
  }
  if (!forceGlobal && !state.showFavorites && !state.showRadar && state.activeAccountId !== null) {
    const account = accountTreeDescriptors().find((item) => item.id === state.activeAccountId);
    const name = account?.name || t('accounts.local');
    return {
      type: 'account',
      name,
      feedIds: (appData.feedsRaw || []).filter((feed) => (feed.accountId || '') === state.activeAccountId).map((feed) => feed.id),
      label: t('actions.refreshCurrentAccount', { name })
    };
  }
  return { type: 'all', name: '', feedIds: null, label: t('actions.refreshAllFeeds') };
}

function activeCategoryFeedIds() {
  return new Set(feedIdsForCategory(state.activeCategoryId, state.view));
}

function categoryCollapseKey(categoryId, view = state.view) {
  return `${view}:${categoryId}`;
}

function isCategoryCollapsed(categoryId, view = state.view) {
  return state.collapsedCategoryIds.has(categoryCollapseKey(categoryId, view));
}

function toggleCategoryCollapsed(categoryId, view = state.view) {
  const key = categoryCollapseKey(categoryId, view);
  if (state.collapsedCategoryIds.has(key)) state.collapsedCategoryIds.delete(key);
  else state.collapsedCategoryIds.add(key);
}

function categoryGroupIds(view = state.view) {
  return (appData.feeds?.[view] || [])
    .filter((row) => row.type === 'group' && row.id)
    .map((row) => row.id);
}

function applyCategoryDisplayMode(mode = settings().general?.categoryDisplayMode) {
  state.collapsedCategoryIds.clear();
  if (mode !== 'collapsed') return;
  Object.keys(appData.feeds || {}).forEach((view) => {
    categoryGroupIds(view).forEach((categoryId) => {
      state.collapsedCategoryIds.add(categoryCollapseKey(categoryId, view));
    });
  });
}

function updateCollapseCategoriesButton() {
  const button = $('#btnCollapseCategories');
  if (!button) return;
  const groups = categoryGroupIds();
  button.disabled = !groups.length || groups.every((categoryId) => isCategoryCollapsed(categoryId));
}

function collapseAllCategories() {
  categoryGroupIds().forEach((categoryId) => {
    state.collapsedCategoryIds.add(categoryCollapseKey(categoryId));
  });
  renderFeeds();
}

function activeCategoryName() {
  if (!state.activeCategoryId) return '';
  const row = (appData.feeds?.[state.view] || []).find((item) => item.type === 'group' && item.id === state.activeCategoryId);
  return categoryLabel(row?.name || (appData.categories || []).find((item) => item.id === state.activeCategoryId)?.name || '');
}

function articleMatchesActiveFeedScope(item) {
  if (!item) return false;
  const feedIds = itemFeedIds(item);
  if (state.activeFeedId) return feedIds.includes(state.activeFeedId);
  if (state.activeCategoryId) {
    const categoryFeedIds = activeCategoryFeedIds();
    return feedIds.some((feedId) => categoryFeedIds.has(feedId));
  }
  if (state.activeAccountId !== null) {
    return feedIds.some((feedId) => (rawFeed(feedId)?.accountId || '') === state.activeAccountId);
  }
  return true;
}

function feedIconHtml(feed) {
  const iconUrl = feed.iconUrl || '';
  if (/^data:image\//i.test(iconUrl)) {
    return `<span class="feed-fav has-icon" data-fallback="${esc(feed.fav)}"><img src="${esc(iconUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer"></span>`;
  }
  return `<span class="feed-fav">${esc(feed.fav)}</span>`;
}

function applyFeedIconChanged(change = {}) {
  if (!change.feedId || !/^data:image\//i.test(change.iconUrl || '')) return;
  const patch = (feed) => {
    if (feed?.id !== change.feedId) return false;
    feed.iconUrl = change.iconUrl;
    feed.iconSourceUrl = change.iconSourceUrl || feed.iconSourceUrl || '';
    feed.iconFetchedAt = change.iconFetchedAt || feed.iconFetchedAt || '';
    return true;
  };
  (appData.feedsRaw || []).forEach(patch);
  Object.values(appData.feeds || {}).forEach((rows) => rows.forEach(patch));

  const visibleFeed = (appData.feeds?.[state.view] || []).find((feed) => feed.id === change.feedId);
  if (!visibleFeed) return;
  document.querySelectorAll('#feedsBody .feed-item').forEach((item) => {
    if (item.dataset.feedId !== change.feedId) return;
    const current = item.querySelector('.feed-fav');
    if (!current) return;
    const template = document.createElement('template');
    template.innerHTML = feedIconHtml(visibleFeed);
    const replacement = template.content.firstElementChild;
    replacement?.querySelector('img')?.addEventListener('error', (event) => {
      const wrap = event.currentTarget.closest('.feed-fav');
      event.currentTarget.remove();
      wrap?.classList.add('icon-failed');
    }, { once: true });
    if (replacement) current.replaceWith(replacement);
  });
}

function currentRadarItems(view = state.view) {
  return withPendingRadarItem((appData.articles?.radar?.items || []).filter((item) => (item.view || 'articles') === view), view);
}

function pendingBriefId(view) {
  return `${PENDING_BRIEF_PREFIX}${view}`;
}

function pendingRadarItem(view = state.view) {
  if (!state.briefPending || state.briefPending.view !== view) return null;
  const analyzed = Math.min(state.briefPending.candidateCount || 0, Number(briefSettings().maxUnread) || 400);
  const unreadTotal = state.briefPending.unreadTotal || state.briefPending.candidateCount || analyzed;
  return {
    id: pendingBriefId(view),
    feedId: '',
    source: t('radar.source', { view: briefViewLabel(view) }),
    date: t('radar.generating'),
    title: t('radar.generatingTitle', { view: briefViewLabel(view) }),
    excerpt: t('radar.generatingExcerpt', { analyzed, total: unreadTotal }),
    unread: false,
    starred: false,
    isBrief: true,
    isGenerating: true,
    view,
    stats: { analyzed, unreadTotal, highlighted: 0, skipped: Math.max(0, unreadTotal - analyzed) }
  };
}

function withPendingRadarItem(items = [], view = state.view) {
  const pending = pendingRadarItem(view);
  if (!pending) return items;
  return [
    pending,
    ...items.filter((item) => !(item.isBrief && (item.view || 'articles') === view))
  ];
}

function unreadListScopeKey() {
  return [
    appliesUnreadFilter() ? 'unread' : 'all',
    state.view,
    state.showRadar ? 'radar' : (state.showFavorites ? 'favorites' : 'feeds'),
    state.activeAccountId === null ? 'global' : `account:${state.activeAccountId || 'local'}`,
    state.activeFeedId || '',
    state.activeCategoryId || ''
  ].join('|');
}

function syncUnreadListScope() {
  const key = unreadListScopeKey();
  if (key === state.unreadListScopeKey) return;
  state.unreadListScopeKey = key;
  state.unreadRetainedReadIds.clear();
}

function resetUnreadListRetention() {
  state.unreadListScopeKey = unreadListScopeKey();
  state.unreadRetainedReadIds.clear();
}

function retainReadsInCurrentUnreadList(ids = []) {
  if (!appliesUnreadFilter()) return;
  const requestedIds = new Set((ids || []).map((id) => String(id || '')).filter(Boolean));
  if (!requestedIds.size) return;
  const items = isMedia(state.view)
    ? visibleMediaItems(state.view === 'videos' ? (appData.videos || []) : (appData.pictures || []))
    : currentListItems();
  items.forEach((item) => {
    if (requestedIds.has(item.id)) state.unreadRetainedReadIds.add(item.id);
  });
}

function retainReadInCurrentUnreadList(id) {
  retainReadsInCurrentUnreadList([id]);
}

function updateUnreadButtonState(button) {
  if (!button) return;
  const unreadOnly = !!settings().general?.hideRead;
  const label = unreadOnly ? t('actions.showAll') : t('actions.unreadOnly');
  button.classList.toggle('on', unreadOnly);
  button.title = label;
  button.setAttribute('aria-label', label);
  button.dataset.tooltip = label;
}

function visibleMediaItems(items = []) {
  syncUnreadListScope();
  let visible = items;
  if (state.activeFeedId) visible = visible.filter((item) => itemFeedIds(item).includes(state.activeFeedId));
  if (state.activeCategoryId) {
    const feedIds = activeCategoryFeedIds();
    visible = visible.filter((item) => itemFeedIds(item).some((feedId) => feedIds.has(feedId)));
  }
  const accountId = directSyncAccount()?.id || state.activeAccountId;
  if (accountId !== null) {
    const accountFeedIds = new Set((appData.feedsRaw || [])
      .filter((feed) => (feed.accountId || '') === accountId)
      .map((feed) => feed.id));
    visible = visible.filter((item) => itemFeedIds(item).some((feedId) => accountFeedIds.has(feedId)));
  }
  return settings().general?.hideRead
    ? visible.filter((item) => item.unread !== false || state.unreadRetainedReadIds.has(item.id))
    : visible;
}

function briefViewLabel(view = state.view) {
  return t(BRIEF_VIEW_KEYS[view] || 'view.articles');
}

function briefScanText(stats = {}) {
  const analyzed = Number(stats.analyzed) || 0;
  const unreadTotal = Number(stats.unreadTotal) || analyzed;
  const count = unreadTotal > analyzed ? `${analyzed} / ${unreadTotal}` : String(analyzed);
  return t('radar.scan', { count });
}

function briefButtonTooltip(view = state.view) {
  if (view === 'articles') return t('radar.tooltip.articles');
  if (view === 'x') return t('radar.tooltip.x');
  if (view === 'all') return t('radar.tooltip.all');
  return t('radar.tooltip.media');
}

function updateBriefActionButton(button, view = state.view) {
  if (!button) return;
  const isBusy = !!state.briefGenerating;
  const noUnread = !isMedia(view) && countBriefCandidates(view) === 0;
  let title = briefButtonTooltip(view);
  if (noUnread) title = t('radar.noUnread');
  if (isBusy) title = t('radar.busy');
  // Keep the trigger focusable while generation runs so accepting the dialog
  // can restore focus to its opener. generateUnreadBrief() still rejects
  // duplicate activation through state.briefGenerating.
  button.disabled = false;
  button.classList.toggle('loading', isBusy);
  button.classList.toggle('no-unread', !isBusy && noUnread);
  button.setAttribute('aria-busy', isBusy ? 'true' : 'false');
  button.setAttribute('aria-disabled', isBusy ? 'true' : 'false');
  button.title = title;
  button.setAttribute('aria-label', title);
  button.dataset.tooltip = title;
}

function updateRefreshActionButton(button) {
  if (!button) return;
  const progress = state.refreshProgress || {};
  const isForeground = !!state.refreshing && refreshUsesForegroundPresentation(progress);
  const hasProgress = isForeground && Number(progress.total) > 0;
  const progressLabel = hasProgress
    ? refreshProgressLabel(progress)
    : t('actions.refreshingFeeds');
  const idleTitle = button.id === 'settingsRefreshAll'
    ? t('actions.refreshAll')
    : refreshScope().label;
  const title = isForeground ? progressLabel : idleTitle;
  button.disabled = isForeground;
  button.classList.toggle('refreshing', isForeground);
  button.setAttribute('aria-busy', isForeground ? 'true' : 'false');
  if (button.id === 'settingsRefreshAll' || button.id === 'btnRefreshMediaEmpty') {
    const idleLabel = button.id === 'settingsRefreshAll' ? t('actions.refreshAll') : idleTitle;
    button.textContent = isForeground ? progressLabel : idleLabel;
    button.setAttribute('aria-label', isForeground ? progressLabel : idleLabel);
    return;
  }
  button.title = title;
  button.setAttribute('aria-label', title);
  button.dataset.tooltip = title;
}

function updateRefreshStatus() {
  const status = $('#refreshStatus');
  if (!status) return;
  const progress = state.refreshProgress || {};
  if (!state.refreshing || !refreshUsesForegroundPresentation(progress)) {
    status.hidden = true;
    status.textContent = '';
    return;
  }
  status.hidden = false;
  status.textContent = Number(progress.total) > 0
    ? refreshProgressLabel(progress)
    : t('actions.refreshingFeeds');
}

function refreshUsesForegroundPresentation(progress = {}) {
  const sources = Array.isArray(progress.sources)
    ? progress.sources
    : [progress.source].filter(Boolean);
  return sources.includes('manual') || sources.includes('import');
}

function refreshProgressLabel(progress = {}) {
  const params = {
    completed: progress.completed || 0,
    total: progress.total || 0,
    active: progress.inFlight || 0
  };
  return params.active > 0
    ? t('actions.refreshProgressActive', params)
    : t('actions.refreshProgress', params);
}

function updateReadStateAvailability() {
  const disabled = false;
  const label = t('actions.markAllRead');
  const markAll = $('#btnMarkAllRead');
  if (markAll) {
    markAll.disabled = disabled;
    markAll.setAttribute('aria-disabled', disabled ? 'true' : 'false');
    markAll.dataset.tooltip = label;
    markAll.setAttribute('aria-label', label);
  }
  updateArticleToolbarState();
  const mediaMarkAll = $('#btnMarkAllReadMedia');
  if (mediaMarkAll) {
    mediaMarkAll.disabled = disabled;
    mediaMarkAll.setAttribute('aria-disabled', disabled ? 'true' : 'false');
    mediaMarkAll.dataset.tooltip = label;
    mediaMarkAll.setAttribute('aria-label', label);
  }
}

function updateRefreshButtons() {
  updateRefreshActionButton($('#btnRefresh'));
  updateRefreshActionButton($('#btnRefreshMedia'));
  updateRefreshActionButton($('#btnRefreshMediaEmpty'));
  updateRefreshActionButton($('#settingsRefreshAll'));
  updateRefreshStatus();
  updateReadStateAvailability();
}

async function applyRefreshProgress(progress = {}) {
  const wasRefreshing = state.refreshing;
  state.refreshProgress = progress;
  state.refreshing = !!progress.active;
  updateRefreshButtons();
  if (!wasRefreshing && state.refreshing) scheduleArticlePrefetch();
  if (!state.refreshing && ['startup', 'scheduled'].includes(progress.lastCompletedSource)) {
    // Automatic maintenance must not replace the renderer projection while the
    // user is reading or switching articles. Start the snapshot reload only
    // after the interaction window is idle, then reconcile it atomically.
    refreshSnapshotPending = true;
    scheduleRefreshReconcile();
  }
  if (wasRefreshing && !state.refreshing) scheduleArticlePrefetch(state.activeArticle);
}

// True when the user is mid-interaction, so background-refresh completion must
// not rebuild the list under them. Mirrors the main-process foreground-yield.
function userIsEngaged() {
  if (Date.now() - lastInteractionAt < 1500) return true;
  if (state.reading) return true;
  return false;
}

function scheduleRefreshReconcile() {
  refreshReconcilePending = true;
  if (refreshReconcileTimer) return;
  const reconcileWhenIdle = async () => {
    refreshReconcileTimer = 0;
    if (!refreshReconcilePending) return;
    if (userIsEngaged()) {
      refreshReconcileTimer = window.setTimeout(reconcileWhenIdle, 250);
      return;
    }
    refreshReconcilePending = false;
    if (refreshSnapshotPending) {
      refreshSnapshotPending = false;
      try {
        await flushSyncProjectionRefresh({ force: true });
      } catch (error) {
        refreshSnapshotPending = true;
        scheduleRefreshReconcile();
        console.error('Failed to reconcile automatic refresh snapshot', error);
      }
      return;
    }
    renderAll({ preserveReaderScroll: true, preserveContent: true, stableProjection: true });
  };
  refreshReconcileTimer = window.setTimeout(reconcileWhenIdle, 250);
}

function loadedBriefCandidateCount(view = state.view) {
  if (isMedia(view)) return 0;
  const set = appData.articles?.[view] || appData.articles?.articles;
  const items = set?.items || [];
  return items.filter((item) => {
    if (item.isBrief || String(item.id).startsWith('problem:') || !item.unread) return false;
    const type = item.viewType || 'articles';
    if (view === 'all') return type === 'articles' || type === 'x';
    if (view === 'articles') return type === 'articles';
    return type === view;
  }).length;
}

function unreadCountForView(view) {
  const runtimeCount = runtimeIndex.unreadByView.get(view);
  if (Number.isFinite(runtimeCount)) return runtimeCount;
  const snapshotCount = (appData.views || []).find((item) => item.key === view)?.unreadCount;
  return Number.isFinite(Number(snapshotCount)) ? Number(snapshotCount) : loadedBriefCandidateCount(view);
}

function briefUnreadCounts(view = state.view) {
  if (isMedia(view)) return { candidateCount: 0, unreadTotal: 0 };
  const unreadTotal = unreadCountForView(view);
  const candidateCount = view === 'all'
    ? Math.min(unreadTotal, unreadCountForView('articles') + unreadCountForView('x'))
    : unreadTotal;
  return { candidateCount, unreadTotal };
}

function countBriefCandidates(view = state.view) {
  return briefUnreadCounts(view).candidateCount;
}

function todayDateKey() {
  const date = new Date();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function todayBriefForView(view) {
  return (appData.briefs || []).find((brief) => brief.view === view && brief.dateKey === todayDateKey());
}

function sameListSetting(left = [], right = []) {
  const a = splitListSetting(listSettingText(left));
  const b = splitListSetting(listSettingText(right));
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function radarGenerationDialog({ view, existing, candidateCount, unreadTotal, maxUnread, brief, opener }) {
  return new Promise((resolve) => {
    document.querySelectorAll('.confirm-mask').forEach((node) => node.remove());
    const mask = document.createElement('div');
    mask.className = 'confirm-mask open';
    const overLimit = candidateCount > maxUnread ? `<p class="radar-dialog-warn">${esc(t('radar.dialog.overLimit', { count: maxUnread }))}</p>` : '';
    const existingLine = existing ? `<p class="radar-dialog-note">${esc(t('radar.dialog.existing', { title: existing.title || t('list.radar') }))}</p>` : '';
    const askMode = existing && brief.sameDayMode === 'ask';
    const focus = listSettingText(brief.focusTopics);
    const muted = listSettingText(brief.mutedTopics);
    const titleId = `radar-dialog-title-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    mask.innerHTML = `
      <section class="confirm-dialog radar-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="${titleId}" tabindex="-1">
        <h2 id="${titleId}">${esc(t('radar.dialog.title'))}</h2>
        ${overLimit}
        ${existingLine}
        <pre>${esc(t('radar.dialog.scope', { view: briefViewLabel(view) }))}
${esc(t('radar.dialog.analyze', { count: Math.min(candidateCount, maxUnread), total: unreadTotal }))}</pre>
        <div class="radar-pref-grid">
          <label>${esc(t('radar.dialog.focus'))}
            <textarea id="radarFocusInput" spellcheck="false" placeholder="${esc(t('radar.dialog.focusPlaceholder'))}">${esc(focus)}</textarea>
          </label>
          <label>${esc(t('radar.dialog.muted'))}
            <textarea id="radarMutedInput" spellcheck="false" placeholder="${esc(t('radar.dialog.mutedPlaceholder'))}">${esc(muted)}</textarea>
          </label>
        </div>
        <p class="radar-dialog-note">${esc(t('radar.dialog.note'))}</p>
        <div class="confirm-actions">
          <button class="usage-btn" data-confirm-cancel>${esc(t('common.cancel'))}</button>
          ${askMode ? `<button class="usage-btn" data-brief-save-mode="replaceLatest">${esc(t('radar.dialog.replace'))}</button>` : ''}
          <button class="usage-btn filled" data-brief-save-mode="${askMode ? 'newVersion' : ''}">${esc(askMode ? t('radar.dialog.keepNew') : t('radar.dialog.generate'))}</button>
        </div>
      </section>`;
    const values = (sameDayMode = '') => ({
      confirmed: true,
      sameDayMode,
      focusTopics: splitListSetting(mask.querySelector('#radarFocusInput')?.value || ''),
      mutedTopics: splitListSetting(mask.querySelector('#radarMutedInput')?.value || '')
    });
    let dialogSession;
    const close = (value) => {
      dialogSession?.deactivate();
      mask.remove();
      resolve(value);
    };
    mask.addEventListener('click', (event) => {
      if (event.target === mask) close({ confirmed: false });
    });
    mask.querySelector('[data-confirm-cancel]').addEventListener('click', () => close({ confirmed: false }));
    mask.querySelectorAll('[data-brief-save-mode]').forEach((button) => {
      button.addEventListener('click', () => close(values(button.dataset.briefSaveMode)));
    });
    document.body.appendChild(mask);
    dialogSession = activateDialog(mask, () => close({ confirmed: false }), '[data-confirm-cancel]', opener);
  });
}

async function confirmDailyBriefGeneration(view, candidateCount, unreadTotal, opener) {
  const brief = briefSettings();
  const maxUnread = Number(brief.maxUnread) || 400;
  const existing = todayBriefForView(view);
  const decision = await radarGenerationDialog({ view, existing, candidateCount, unreadTotal, maxUnread, brief, opener });
  if (!decision.confirmed) return decision;
  return {
    ...decision,
    sameDayMode: decision.sameDayMode || (brief.sameDayMode === 'replaceLatest' ? 'replaceLatest' : 'newVersion')
  };
}

const lookupIndexes = new WeakMap();

function lookupById(rows, id) {
  if (!rows?.length) return undefined;
  let index = lookupIndexes.get(rows);
  if (!index || index.length !== rows.length) {
    index = { length: rows.length, records: new Map(rows.map((row) => [row.id, row])) };
    lookupIndexes.set(rows, index);
  }
  return index.records.get(id);
}

function rawFeed(feedId) {
  return lookupById(appData.feedsRaw, feedId);
}

function prioritizeFeedIcon(feed) {
  const current = rawFeed(feed?.id) || feed;
  if (!current?.id || current.access || /^data:image\//i.test(current.iconUrl || '')) return;
  api?.prioritizeFeedIcon?.(current.id).catch(() => {});
}

function categoryNames(accountId) {
  const hasScope = arguments.length > 0;
  return [...new Set([
    ...(appData.categories || []).filter((category) => !hasScope || (category.accountId || '') === (accountId || '')).map((category) => category.name).filter(Boolean),
    ...(appData.feedsRaw || []).filter((feed) => !hasScope || (feed.accountId || '') === (accountId || '')).map((feed) => feed.categoryName).filter(Boolean)
  ])].sort((a, b) => categoryLabel(a).localeCompare(categoryLabel(b), currentLocale()));
}

function categoryById(categoryId) {
  return lookupById(appData.categories, categoryId);
}

function categorySummary(categoryId) {
  const feeds = (appData.feedsRaw || []).filter((feed) => feed.categoryId === categoryId);
  return {
    feeds,
    feedCount: feeds.length,
    articleCount: feeds.reduce((total, feed) => total + (Number(feed.itemCount) || 0), 0)
  };
}

async function reloadAfterCategoryChange({ categoryId = '', oldName = '', newName = '', focusView = '' } = {}) {
  if (oldName && state.feedCategoryFilter === oldName) state.feedCategoryFilter = newName || 'all';
  if (categoryId && !newName && state.activeCategoryId === categoryId) state.activeCategoryId = '';
  if (focusView) {
    state.view = focusView;
    state.activeCategoryId = categoryId;
    state.activeFeedId = '';
    state.showFavorites = false;
  state.showNotes = false;
    state.showRadar = false;
  }
  await loadSnapshot({ keepSelection: false, silent: true });
  renderAll();
  reconcileSettingsProjection({ nav: true, pane: true });
}

async function updateCategoryAndReload(category, patch, options = {}) {
  const result = await run(options.label || t('feeds.category.operation.update'), () => api.updateCategory(category.id, patch));
  await reloadAfterCategoryChange({
    categoryId: category.id,
    oldName: category.name,
    newName: patch.name || category.name,
    focusView: options.focusView || ''
  });
  return result;
}

function categoryRenameDialog(category, opener) {
  return new Promise((resolve) => {
    document.querySelectorAll('.confirm-mask').forEach((node) => node.remove());
    const mask = document.createElement('div');
    mask.className = 'confirm-mask open';
    mask.innerHTML = `
      <section class="confirm-dialog category-rename-dialog" role="dialog" aria-modal="true" aria-labelledby="categoryRenameTitle">
        <h2 id="categoryRenameTitle">${esc(t('feeds.category.renameTitle'))}</h2>
        <p>${esc(t('feeds.category.renameMessage', { name: categoryLabel(category.name) }))}</p>
        <label>${esc(t('feeds.category.name'))}<input class="set-input wide" data-category-rename-input value="${esc(category.name)}" maxlength="120"></label>
        <div class="confirm-actions">
          <button class="usage-btn" data-confirm-cancel>${esc(t('common.cancel'))}</button>
          <button class="usage-btn filled" data-confirm-ok>${esc(t('common.save'))}</button>
        </div>
      </section>`;
    let dialogSession;
    const close = (value) => {
      dialogSession?.deactivate();
      mask.remove();
      resolve(value);
    };
    mask.addEventListener('click', (event) => { if (event.target === mask) close(''); });
    mask.querySelector('[data-confirm-cancel]').addEventListener('click', () => close(''));
    mask.querySelector('[data-confirm-ok]').addEventListener('click', () => close(mask.querySelector('[data-category-rename-input]').value.trim()));
    mask.querySelector('[data-category-rename-input]').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') close(event.currentTarget.value.trim());
    });
    document.body.appendChild(mask);
    dialogSession = activateDialog(mask, () => close(''), '[data-category-rename-input]', opener);
  });
}

function categoryRemovalDialog(category, opener) {
  const summary = categorySummary(category.id);
  const isDefaultCategory = category.name === t('app.defaultCategory');
  return new Promise((resolve) => {
    document.querySelectorAll('.confirm-mask').forEach((node) => node.remove());
    const mask = document.createElement('div');
    mask.className = 'confirm-mask open';
    mask.innerHTML = `
      <section class="confirm-dialog category-remove-dialog" role="dialog" aria-modal="true" aria-labelledby="categoryRemoveTitle" aria-describedby="categoryRemoveMessage">
        <h2 id="categoryRemoveTitle">${esc(t('feeds.category.removeTitle'))}</h2>
        <p id="categoryRemoveMessage">${esc(t('feeds.category.removeMessage', { name: categoryLabel(category.name), feeds: summary.feedCount, articles: summary.articleCount }))}</p>
        <div class="category-remove-options">
          <button class="category-remove-option" data-category-remove="move-to-default" ${isDefaultCategory ? 'disabled' : ''}>
            <strong>${esc(t('feeds.category.moveDefault'))}</strong>
            <span>${esc(t(isDefaultCategory ? 'feeds.category.defaultMoveBlocked' : 'feeds.category.moveDefaultHint'))}</span>
          </button>
          <button class="category-remove-option danger" data-category-remove="unsubscribe-all">
            <strong>${esc(t('feeds.category.unsubscribeAll'))}</strong>
            <span>${esc(t('feeds.category.unsubscribeAllHint', { feeds: summary.feedCount, articles: summary.articleCount }))}</span>
          </button>
        </div>
        <div class="confirm-actions"><button class="usage-btn" data-confirm-cancel>${esc(t('common.cancel'))}</button></div>
      </section>`;
    let dialogSession;
    const close = (value) => {
      dialogSession?.deactivate();
      mask.remove();
      resolve(value);
    };
    mask.addEventListener('click', (event) => { if (event.target === mask) close(''); });
    mask.querySelector('[data-confirm-cancel]').addEventListener('click', () => close(''));
    mask.querySelectorAll('[data-category-remove]').forEach((button) => button.addEventListener('click', () => close(button.dataset.categoryRemove)));
    document.body.appendChild(mask);
    dialogSession = activateDialog(mask, () => close(''), '[data-confirm-cancel]', opener);
  });
}

async function renameCategory(category, opener) {
  const name = await categoryRenameDialog(category, opener);
  if (!name || name === category.name) return false;
  await updateCategoryAndReload(category, { name }, { label: t('feeds.category.operation.rename') });
  toast(t('feeds.category.renamed', { name: categoryLabel(name) }), 'success');
  return true;
}

async function removeCategoryWithChoice(category, opener) {
  const feedAction = await categoryRemovalDialog(category, opener);
  if (!feedAction) return false;
  const result = await run(t('feeds.category.operation.remove'), () => api.removeCategory(category.id, { feedAction }));
  await reloadAfterCategoryChange({ categoryId: category.id, oldName: category.name });
  toast(t(feedAction === 'unsubscribe-all' ? 'feeds.category.unsubscribed' : 'feeds.category.movedDefault', {
    feeds: result.removedFeeds || result.movedFeeds || 0
  }), 'success', 4200);
  return true;
}

function showCategoryContextMenu(categoryInput, x, y) {
  const category = categoryById(categoryInput.id) || categoryInput;
  const moveViewItems = feedViewOptions().map((view) => ({
    label: view.label,
    action: async () => {
      await updateCategoryAndReload(category, { type: view.value }, {
        label: t('feeds.category.operation.moveView'),
        focusView: view.value
      });
      toast(t('feeds.category.viewChanged', { name: categoryLabel(category.name), view: view.label }), 'success');
    }
  }));
  showContextMenu([
    { label: t('feeds.category.rename'), action: () => renameCategory(category) },
    { label: t('feeds.category.changeView'), submenu: moveViewItems },
    { separator: true },
    { label: t('feeds.category.remove'), danger: true, action: () => removeCategoryWithChoice(category) }
  ], x, y);
}

function categoryManagerDialog(opener) {
  return new Promise((resolve) => {
    document.querySelectorAll('.confirm-mask').forEach((node) => node.remove());
    const mask = document.createElement('div');
    mask.className = 'confirm-mask open category-manager-mask';
    let pageOffset = 0;
    let dialogSession;
    const close = (value = null) => {
      dialogSession?.deactivate();
      mask.remove();
      resolve(value);
    };
    const render = () => {
      const categories = [...(appData.categories || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      if (pageOffset >= categories.length) pageOffset = Math.max(0, categories.length - CATEGORY_MANAGER_BATCH_SIZE);
      const visible = categories.slice(pageOffset, pageOffset + CATEGORY_MANAGER_BATCH_SIZE);
      const remaining = Math.max(0, categories.length - pageOffset - visible.length);
      mask.innerHTML = `
        <section class="confirm-dialog category-manager-dialog" role="dialog" aria-modal="true" aria-labelledby="categoryManagerTitle">
          <div class="category-manager-head">
            <div><h2 id="categoryManagerTitle">${esc(t('feeds.category.managerTitle'))}</h2><p>${esc(t('feeds.category.managerHint'))}</p></div>
            <button class="icon-btn" data-category-manager-close aria-label="${esc(t('common.close'))}" title="${esc(t('common.close'))}">×</button>
          </div>
          <div class="category-manager-list">
            ${visible.map((category) => {
              const summary = categorySummary(category.id);
              const types = [...new Set(summary.feeds.map((feed) => feed.type || 'articles'))];
              const currentType = types.length === 1 ? types[0] : '';
              return `<div class="category-manager-row" data-category-manager-id="${esc(category.id)}">
                <div class="category-manager-copy"><strong>${esc(categoryLabel(category.name))}</strong><span>${esc(t('feeds.category.summary', { feeds: summary.feedCount, articles: summary.articleCount }))}</span></div>
                <select class="set-select category-manager-view" data-category-manager-view aria-label="${esc(t('feeds.category.changeViewFor', { name: categoryLabel(category.name) }))}">
                  <option value="" ${currentType ? '' : 'selected'} disabled>${esc(t('feeds.category.mixedView'))}</option>
                  ${feedViewOptions().map((view) => `<option value="${esc(view.value)}" ${view.value === currentType ? 'selected' : ''}>${esc(view.label)}</option>`).join('')}
                </select>
                <button class="usage-btn" data-category-manager-rename>${esc(t('feeds.category.rename'))}</button>
                <button class="usage-btn danger" data-category-manager-remove>${esc(t('feeds.category.remove'))}</button>
              </div>`;
            }).join('') || `<div class="feed-table-empty">${esc(t('feeds.category.empty'))}</div>`}
          </div>
          ${categories.length > CATEGORY_MANAGER_BATCH_SIZE ? `<div class="category-manager-pagination">
            <button class="usage-btn" data-category-manager-previous ${pageOffset ? '' : 'disabled'}>${esc(t('feeds.category.previous'))}</button>
            <span>${esc(t('feeds.category.pageRange', { start: pageOffset + 1, end: pageOffset + visible.length, total: categories.length }))}</span>
            <button class="usage-btn" data-category-manager-next ${remaining ? '' : 'disabled'}>${esc(t('feeds.category.next', { count: Math.min(CATEGORY_MANAGER_BATCH_SIZE, remaining) }))}</button>
          </div>` : ''}
          <div class="confirm-actions"><button class="usage-btn" data-confirm-cancel>${esc(t('common.close'))}</button></div>
        </section>`;
      mask.querySelectorAll('[data-category-manager-close], [data-confirm-cancel]').forEach((button) => button.addEventListener('click', () => close()));
      mask.querySelector('[data-category-manager-previous]')?.addEventListener('click', () => {
        pageOffset = Math.max(0, pageOffset - CATEGORY_MANAGER_BATCH_SIZE);
        render();
      });
      mask.querySelector('[data-category-manager-next]')?.addEventListener('click', () => {
        pageOffset += CATEGORY_MANAGER_BATCH_SIZE;
        render();
      });
      mask.querySelectorAll('[data-category-manager-id]').forEach((row) => {
        const category = categoryById(row.dataset.categoryManagerId);
        row.querySelector('[data-category-manager-rename]')?.addEventListener('click', () => close({ action: 'rename', category }));
        row.querySelector('[data-category-manager-remove]')?.addEventListener('click', () => close({ action: 'remove', category }));
        row.querySelector('[data-category-manager-view]')?.addEventListener('change', (event) => close({ action: 'view', category, type: event.currentTarget.value }));
      });
    };
    mask.addEventListener('click', (event) => { if (event.target === mask) close(); });
    render();
    document.body.appendChild(mask);
    dialogSession = activateDialog(mask, () => close(), '[data-category-manager-close]', opener);
  }).then(async (decision) => {
    if (!decision?.category) return;
    if (decision.action === 'rename') await renameCategory(decision.category, opener);
    if (decision.action === 'remove') await removeCategoryWithChoice(decision.category, opener);
    if (decision.action === 'view' && decision.type) {
      const view = feedViewOptions().find((item) => item.value === decision.type);
      await updateCategoryAndReload(decision.category, { type: decision.type }, { label: t('feeds.category.operation.moveView') });
      toast(t('feeds.category.viewChanged', { name: categoryLabel(decision.category.name), view: view?.label || decision.type }), 'success');
    }
  });
}

function feedViewLabel(value) {
  return viewLabel(value || 'articles');
}

async function updateFeedAndReload(feedId, patch, label = t('feeds.operation.update')) {
  await run(label, () => api.updateFeed(feedId, patch));
  await loadSnapshot({ keepSelection: false });
  renderAll();
}

function feedEditDialog(feedInput) {
  const feed = rawFeed(feedInput.id) || feedInput;
  return new Promise((resolve) => {
    document.querySelectorAll('.confirm-mask').forEach((node) => node.remove());
    const mask = document.createElement('div');
    mask.className = 'confirm-mask open';
    const categories = categoryNames();
    mask.innerHTML = `
      <section class="confirm-dialog feed-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="feedEditDialogTitle">
        <h2 id="feedEditDialogTitle">${esc(t('feeds.edit.title'))}</h2>
        <div class="feed-edit-grid">
          <label>${esc(t('feeds.edit.name'))}<input class="set-input wide" data-edit-feed-field="title" value="${esc(feed.title || feed.name || feed.text || '')}" placeholder="${esc(t('feeds.edit.namePlaceholder'))}"></label>
          <label>${esc(t('feeds.edit.category'))}<select class="set-select wide-select" data-edit-feed-field="category">
            ${categories.map((category) => `<option value="${esc(category)}" ${category === feed.categoryName ? 'selected' : ''}>${esc(categoryLabel(category))}</option>`).join('')}
          </select></label>
          <label>${esc(t('feeds.edit.view'))}<select class="set-select wide-select" data-edit-feed-field="type">
            ${feedViewOptions().map((view) => `<option value="${esc(view.value)}" ${view.value === (feed.type || feed.viewType || 'articles') ? 'selected' : ''}>${esc(view.label)}</option>`).join('')}
          </select></label>
          <label class="full rss-readonly-field">${esc(t('feeds.edit.rss'))}<span class="locked-field-note">${esc(t('feeds.edit.rssLocked'))}</span><input class="set-input wide rss-readonly" value="${esc(feedAccessUI.privateLink(feed) ? t('access.hidden') : feed.xmlUrl || '')}" readonly aria-readonly="true" title="${esc(t('feeds.edit.rssLocked'))}"></label>
        </div>
        <div class="confirm-actions">
          <button class="usage-btn" data-confirm-cancel>${esc(t('common.cancel'))}</button>
          <button class="usage-btn filled" data-confirm-ok>${esc(t('common.save'))}</button>
        </div>
      </section>`;
    let dialogSession;
    const close = (value) => {
      dialogSession?.deactivate();
      mask.remove();
      resolve(value);
    };
    mask.addEventListener('click', (event) => {
      if (event.target === mask) close(null);
    });
    mask.querySelector('[data-confirm-cancel]').addEventListener('click', () => close(null));
    mask.querySelector('[data-confirm-ok]').addEventListener('click', () => {
      const field = (name) => mask.querySelector(`[data-edit-feed-field="${name}"]`);
      const title = field('title')?.value.trim() || feed.title || feed.name || '';
      close({
        title,
        text: title,
        category: field('category')?.value || feed.categoryName,
        type: field('type')?.value || feed.type || feed.viewType || 'articles'
      });
    });
    document.body.appendChild(mask);
    dialogSession = activateDialog(mask, () => close(null), '[data-edit-feed-field="title"]');
  });
}

function renderTabs(options = {}) {
  const nav = $('#viewTabs');
  nav.setAttribute('role', 'tablist');
  const views = appData.views || [];
  if (options.stable) {
    const buttons = [...nav.querySelectorAll('.view-tab[data-view-key]')];
    if (buttons.length === views.length && buttons.every((button, index) => button.dataset.viewKey === views[index].key)) {
      views.forEach((view, index) => {
        const button = buttons[index];
        const active = view.key === state.view;
        const badge = button.querySelector('.vt-badge');
        if (badge) {
          if (badge.textContent !== (view.badge || '')) badge.textContent = view.badge || '';
          badge.classList.toggle('is-empty', !Number(view.unreadCount) && !Number.parseInt(view.badge, 10));
        }
        if (button.classList.contains('active') === active) return;
        button.classList.toggle('active', active);
        button.setAttribute('aria-selected', active ? 'true' : 'false');
        if (active) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
        button.tabIndex = active ? 0 : -1;
      });
      return;
    }
  }
  nav.innerHTML = '';
  views.forEach((view, index) => {
    const b = document.createElement('button');
    const label = viewLabel(view.key);
    b.className = `view-tab view-${view.key}` + (view.key === state.view ? ' active' : '');
    b.innerHTML = `${ICONS[view.key] || ''}<span class="vt-label" aria-hidden="true">${esc(label)}</span><span class="vt-badge${!Number(view.unreadCount) && !Number.parseInt(view.badge, 10) ? ' is-empty' : ''}">${esc(view.badge)}</span>`;
    b.dataset.tooltip = label;
    b.dataset.viewKey = view.key;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-selected', view.key === state.view ? 'true' : 'false');
    if (view.key === state.view) b.setAttribute('aria-current', 'page');
    b.tabIndex = view.key === state.view ? 0 : -1;
    b.addEventListener('click', () => switchView(view.key));
    b.addEventListener('keydown', async (event) => {
      const delta = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : (['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0);
      if (!delta && !['Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const nextIndex = event.key === 'Home'
        ? 0
        : (event.key === 'End' ? views.length - 1 : (index + delta + views.length) % views.length);
      const next = views[nextIndex];
      if (!next) return;
      await switchView(next.key);
      nav.querySelector(`[data-view-key="${CSS.escape(next.key)}"]`)?.focus();
    });
    nav.appendChild(b);
  });
}

// A scope change does not change the subscription tree. Keep the original
// buttons, image requests, keyboard focus and scroll position intact.
function updateFeedSelection() {
  const root = $('#feedsBody');
  if (!root || state.feedTreeSource !== appData || state.feedTreeView !== state.view) {
    renderFeeds();
    return;
  }
  for (const node of root.querySelectorAll('.feed-fav-entry, .feed-group, .feed-item, .feed-account')) {
    const { feedAction, categoryId, feedId, accountId } = node.dataset;
    let active = false;
    let button = node;
    if (feedAction) {
      active = feedAction === 'favorite' ? state.showFavorites : feedAction === 'notes' ? state.showNotes : state.showRadar;
      if (feedAction === 'favorite') {
        const badge = node.querySelector('.ffe-num');
        const count = favoriteCount();
        const label = count ? String(count) : '';
        if (badge && badge.textContent !== label) badge.textContent = label;
        const row = state.feedTreeRows.find((row) => row.kind === 'favorite');
        if (row) row.count = count;
      }
    } else if (categoryId) {
      active = categoryId === state.activeCategoryId;
      button = node.querySelector('.feed-group-select');
    } else if (accountId) {
      active = !state.showFavorites && !state.showRadar && !state.showNotes && !state.activeFeedId
        && !state.activeCategoryId && state.activeAccountId === (accountId === '__local__' ? '' : accountId);
      button = node.querySelector('.feed-account-select');
    } else {
      active = !!feedId && feedId === state.activeFeedId;
    }
    if (node.classList.contains('active') === active) continue;
    node.classList.toggle('active', active);
    button?.setAttribute('aria-current', active ? 'page' : 'false');
  }
}

function beginScopeChange(busy = true) {
  noteInteraction();
  state.viewSwitchGeneration = (state.viewSwitchGeneration || 0) + 1;
  $('#listBody')?.setAttribute('aria-busy', String(busy));
  return state.viewSwitchGeneration;
}

async function selectReaderScope({ accountId, categoryId = '', feedId = '', favorites = false }) {
  const generation = beginScopeChange();
  state.activeAccountId = accountId;
  state.activeCategoryId = categoryId;
  state.activeFeedId = feedId;
  state.showFavorites = favorites;
  state.showNotes = false;
  state.showRadar = false;
  resetUnreadListRetention();
  renderViewMeta();
  updateFeedSelection();
  try {
    const media = isMedia(state.view);
    if (media) await loadMediaListPage({ reset: true });
    else await loadArticleListPage({ reset: true });
    if (generation !== state.viewSwitchGeneration) return;
    if (media) {
      state.activeVideo = '';
      state.activePicture = '';
      renderContent();
    } else {
      const first = currentListItems()[0];
      renderList();
      if (first) openArticle(first.id, { passive: true });
      else {
        state.activeArticle = '';
        renderContent();
      }
    }
    updateRefreshButtons();
  } finally {
    if (generation === state.viewSwitchGeneration) $('#listBody')?.setAttribute('aria-busy', 'false');
  }
}

async function selectCategory(category) {
  if (!category?.id) return;
  return selectReaderScope({
    accountId: category.accountId || categoryById(category.id)?.accountId || '',
    categoryId: category.id
  });
}

function selectGlobalScope() {
  return selectReaderScope({ accountId: directSyncAccount()?.id || null });
}

function accountTreeDescriptors() {
  const byId = new Map();
  byId.set('', { id: '', name: t('accounts.local'), provider: 'local', enabled: true });
  for (const account of state.syncAccounts) {
    byId.set(account.id, {
      ...account,
      name: account.displayName || account.username || t('syncAccounts.defaultName')
    });
  }
  for (const feed of appData.feedsRaw || []) {
    if (feed.accountId && !byId.has(feed.accountId)) {
      byId.set(feed.accountId, { id: feed.accountId, name: t('syncAccounts.defaultName'), provider: feed.provider || 'freshrss', enabled: true });
    }
  }
  return [...byId.values()];
}

function directSyncAccount() {
  return state.syncAccounts.find((account) => (
    account.enabled !== false && account.showOnlyThisAccount === true
  )) || null;
}

function applyDirectAccountScope() {
  const account = directSyncAccount();
  if (!account) return false;
  const activeFeed = state.activeFeedId && rawFeed(state.activeFeedId);
  const activeCategory = state.activeCategoryId && categoryById(state.activeCategoryId);
  if ((activeFeed && activeFeed.accountId !== account.id) || (activeCategory && activeCategory.accountId !== account.id)) {
    state.activeFeedId = '';
    state.activeCategoryId = '';
  }
  state.activeAccountId = account.id;
  state.feedAccountFilter = account.id;
  state.addTargetAccountId = account.id;
  return true;
}

function accountTreeEnabled() {
  if (directSyncAccount()) return false;
  return state.syncAccounts.some((account) => account.enabled !== false)
    || (appData.feedsRaw || []).some((feed) => !!feed.accountId);
}

function filteredFeedTreeRows(rows = []) {
  if (!settings().general?.hideRead || !settings().appearance?.hideEmptyUnreadFeeds) return rows;
  const result = [];
  let group = null;
  let children = [];
  const flush = () => {
    if (group && children.length) result.push(group, ...children);
    else if (!group) result.push(...children);
    group = null;
    children = [];
  };
  for (const row of rows) {
    if (row.type === 'group') {
      flush();
      group = row;
      continue;
    }
    if ((Number(row.num) || 0) > 0 || ['error', 'stale'].includes(row.status)) children.push(row);
  }
  flush();
  return result;
}

function favoriteCount() {
  const counts = appData.favoriteCounts;
  if (!counts) return collectAllArticles().filter((article) => article.starred).length;
  const account = directSyncAccount();
  return account ? counts.byAccount[account.id] || 0 : counts.total;
}

function feedTreeRows() {
  const rows = [];
  if (!isMedia(state.view)) {
    rows.push({ kind: 'favorite', count: favoriteCount() });
    rows.push({ kind: 'notes' });
    rows.push({ kind: 'radar', count: currentRadarItems().length });
  }
  const directAccount = directSyncAccount();
  const viewRows = appData.feeds?.[state.view] || [];
  const scopedRows = filteredFeedTreeRows(directAccount
    ? viewRows.filter((row) => row.accountId === directAccount.id) : viewRows);
  if (!accountTreeEnabled()) {
    let collapsed = false;
    for (const feed of scopedRows) {
      if (feed.type === 'group') {
        collapsed = isCategoryCollapsed(feed.id);
        rows.push({ kind: 'group', feed, collapsed });
      } else if (!collapsed) {
        rows.push({ kind: 'feed', feed });
      }
    }
    return rows;
  }
  const visibleFeeds = new Map(scopedRows.filter((row) => row.type !== 'group').map((row) => [row.id, row]));
  const byAccount = new Map();
  for (const feed of (appData.feedsRaw || [])) {
    if (!visibleFeeds.has(feed.id)) continue;
    const accountId = feed.accountId || '';
    if (!byAccount.has(accountId)) byAccount.set(accountId, []);
    byAccount.get(accountId).push(feed);
  }
  const categoryOrder = new Map((appData.categories || []).map((category, index) => [category.id, index]));
  for (const account of accountTreeDescriptors()) {
    const accountFeeds = byAccount.get(account.id) || [];
    const accountCollapsed = state.collapsedAccountIds.has(account.id || '__local__');
    const count = accountFeeds.reduce((sum, feed) => sum + (Number(visibleFeeds.get(feed.id)?.num) || 0), 0);
    rows.push({ kind: 'account', account, count, collapsed: accountCollapsed });
    if (accountCollapsed) continue;
    const groups = new Map();
    for (const raw of accountFeeds) {
      const category = categoryById(raw.categoryId) || { id: raw.categoryId || `uncategorized:${account.id}`, name: raw.categoryName || t('app.defaultCategory'), accountId: account.id };
      if (!groups.has(category.id)) groups.set(category.id, { category: { ...category, accountId: account.id }, feeds: [] });
      groups.get(category.id).feeds.push({ ...visibleFeeds.get(raw.id), accountId: account.id });
    }
    const orderedGroups = [...groups.values()].sort((a, b) => (
      (categoryOrder.get(a.category.id) ?? Number.MAX_SAFE_INTEGER) - (categoryOrder.get(b.category.id) ?? Number.MAX_SAFE_INTEGER)
      || String(a.category.name).localeCompare(String(b.category.name))
    ));
    for (const group of orderedGroups) {
      const collapsed = isCategoryCollapsed(group.category.id);
      const num = group.feeds.reduce((sum, feed) => sum + (Number(feed.num) || 0), 0);
      rows.push({ kind: 'group', feed: { type: 'group', id: group.category.id, name: group.category.name, num, accountId: account.id }, collapsed });
      if (!collapsed) group.feeds.forEach((feed) => rows.push({ kind: 'feed', feed }));
    }
  }
  return rows;
}

function feedTreeRowMarkup(row) {
  if (row.kind === 'favorite' || row.kind === 'radar' || row.kind === 'notes') {
    const active = row.kind === 'notes' ? state.showNotes : (row.kind === 'favorite' ? state.showFavorites : state.showRadar);
    const icon = uiIcon(row.kind, 17);
    const label = t(row.kind === 'notes' ? 'notes.title' : (row.kind === 'favorite' ? 'list.saved' : 'list.radar'));
    return `<button type="button" class="feed-fav-entry${active ? ' active' : ''}" data-feed-action="${row.kind}" aria-current="${active ? 'page' : 'false'}"><span class="ffe-icon">${icon}</span><span>${esc(label)}</span><span class="ffe-num">${row.count || ''}</span></button>`;
  }
  if (row.kind === 'account') {
    const key = row.account.id || '__local__';
    const active = !state.showFavorites && !state.showRadar && !state.showNotes && !state.activeFeedId && !state.activeCategoryId && state.activeAccountId === row.account.id;
    const name = row.account.name || t('syncAccounts.defaultName');
    const toggleLabel = row.collapsed
      ? t('accounts.expand', { name })
      : t('accounts.collapse', { name });
    return `<div class="feed-account${active ? ' active' : ''}${row.collapsed ? ' collapsed' : ''}" data-account-id="${esc(key)}">
      <button type="button" class="feed-account-toggle" aria-label="${esc(toggleLabel)}" title="${esc(toggleLabel)}" aria-expanded="${row.collapsed ? 'false' : 'true'}"><span aria-hidden="true">${uiIcon('chevron', 13)}</span></button>
      <button type="button" class="feed-account-select" aria-label="${esc(t('accounts.openArticles', { name }))}" aria-current="${active ? 'page' : 'false'}"><span class="feed-account-icon" aria-hidden="true">${uiIcon(row.account.provider === 'local' ? 'local' : 'syncAccounts', 15)}</span><span class="feed-account-name">${esc(name)}</span>${row.account.enabled === false ? `<span class="feed-account-state">${esc(t('syncAccounts.status.disabled'))}</span>` : ''}<span class="feed-account-count">${row.count || ''}</span></button>
    </div>`;
  }
  const feed = row.feed;
  if (row.kind === 'group') {
    const active = feed.id === state.activeCategoryId;
    const name = categoryLabel(feed.name);
    const toggleLabel = row.collapsed
      ? t('feeds.category.expand', { name })
      : t('feeds.category.collapse', { name });
    return `<div class="feed-group${active ? ' active' : ''}${row.collapsed ? ' collapsed' : ''}" data-category-id="${esc(feed.id)}">
      <button type="button" class="feed-group-toggle" aria-label="${esc(toggleLabel)}" title="${esc(toggleLabel)}" aria-expanded="${row.collapsed ? 'false' : 'true'}"><span class="fg-chevron" aria-hidden="true">${uiIcon('chevron', 13)}</span></button>
      <button type="button" class="feed-group-select" aria-label="${esc(t('feeds.category.openArticles', { name }))}" aria-current="${active ? 'page' : 'false'}"><span class="fg-name">${esc(name)}</span><span class="fg-num">${feed.num ?? ''}</span></button>
    </div>`;
  }
  const active = feed.id === state.activeFeedId;
  const bad = ['error', 'stale'].includes(feed.status);
  const details = rawFeed(feed.id) || feed;
  const address = feedAccessUI.privateLink(details) ? t('access.hidden') : feed.xmlUrl || feed.name;
  const title = feed.error ? `${address}\n${feedErrorText(details)}` : address;
  const right = bad
    ? `<span class="feed-bad">${esc(feedAccessUI.requiresLogin(details) || details.errorCode === 'FEED_ACCESS_REVOKED'
      ? feedAccessUI.label(details) : t(feed.status === 'stale' ? 'feeds.status.stale' : 'feeds.status.abnormal'))}</span>`
    : (feed.read ? '<span class="feed-check">✓</span>' : (feed.num ? `<span class="feed-num">${feed.num}</span>` : ''));
  return `<button type="button" class="feed-item${active ? ' active' : ''}${bad ? ' feed-error' : ''}${feed.indent ? ' indented' : ''}" data-feed-id="${esc(feed.id)}" aria-current="${active ? 'page' : 'false'}" title="${esc(title)}">${feedIconHtml(feed)}<span class="feed-name">${esc(feed.name)}</span>${right}</button>`;
}

function feedTreeRowKey(row) {
  if (row.kind === 'favorite' || row.kind === 'radar' || row.kind === 'notes') return `action:${row.kind}`;
  if (row.kind === 'account') return `account:${row.account.id || '__local__'}`;
  if (row.kind === 'group') return `category:${row.feed.id}`;
  return `feed:${row.feed.id}`;
}

function feedTreeNodeKey(node) {
  if (node.dataset.feedAction) return `action:${node.dataset.feedAction}`;
  if (node.dataset.accountId) return `account:${node.dataset.accountId}`;
  if (node.dataset.categoryId) return `category:${node.dataset.categoryId}`;
  if (node.dataset.feedId) return `feed:${node.dataset.feedId}`;
  return '';
}

function createFeedTreeRow(row) {
  const template = document.createElement('template');
  template.innerHTML = feedTreeRowMarkup(row);
  return template.content.firstElementChild;
}

function reconcileFeedTreeRows(container, rows) {
  const existing = new Map([...container.children].map((node) => [feedTreeNodeKey(node), node]).filter(([key]) => key));
  let cursor = container.firstElementChild;
  for (const row of rows) {
    const key = feedTreeRowKey(row);
    const candidate = createFeedTreeRow(row);
    let node = existing.get(key);
    if (!node) {
      node = candidate;
    } else if (node.outerHTML !== candidate.outerHTML) {
      const replacesCursor = node === cursor;
      node.replaceWith(candidate);
      node = candidate;
      if (replacesCursor) cursor = node;
    }
    existing.delete(key);
    if (node !== cursor) container.insertBefore(node, cursor);
    cursor = node.nextElementSibling;
  }
  existing.forEach((node) => node.remove());
}

function selectFavoriteScope() {
  return selectReaderScope({ accountId: directSyncAccount()?.id || null, favorites: true });
}

function selectRadarScope() {
  beginScopeChange(false);
  state.activeAccountId = directSyncAccount()?.id || null;
  state.showRadar = true;
  state.showFavorites = false;
  state.showNotes = false;
  state.activeFeedId = '';
  state.activeCategoryId = '';
  const first = currentRadarItems()[0];
  if (first) state.activeArticle = first.id;
  renderViewMeta();
  renderFeeds();
  renderList();
  renderContent();
  scheduleArticlePrefetch();
}

async function selectFeedScope(feed) {
  if (!feed) return;
  prioritizeFeedIcon(feed);
  return selectReaderScope({ feedId: feed.id, accountId: rawFeed(feed.id)?.accountId || feed.accountId || '' });
}

async function jumpToArticleFeed(article = null) {
  const current = article
    || state.listVirtualItemById.get(state.activeArticle)
    || collectArticleCopies(state.activeArticle)[0]
    || appData.content?.[state.activeArticle];
  const feedId = current?.feedId || appData.content?.[state.activeArticle]?.feedId || '';
  const feed = rawFeed(feedId);
  if (!feed) return;
  const targetView = state.showFavorites
    ? resolveVisibleView(current?.viewType || feed.type)
    : (current?.viewType === 'x' ? resolveVisibleView('x') : state.view);
  return switchView(targetView, { feed, article: current });
}

function visibleFeedTreeItem(id, kind = 'feed') {
  return (appData.feeds?.[state.view] || []).find((item) => item.id === id && (kind === 'group' ? item.type === 'group' : item.type !== 'group'));
}

function wireFeedTreeDelegation(body) {
  if (body.dataset.feedTreeWired === 'true') return;
  body.dataset.feedTreeWired = 'true';
  body.addEventListener('error', (event) => {
    if (!event.target.matches?.('.feed-fav.has-icon img')) return;
    const wrap = event.target.closest('.feed-fav');
    event.target.remove();
    wrap?.classList.add('icon-failed');
  }, true);
  body.addEventListener('click', (event) => {
    const action = event.target.closest('[data-feed-action]')?.dataset.feedAction;
    if (action === 'notes') { selectNotesScope(); return; }
    if (action === 'favorite') {
      selectFavoriteScope().catch(() => {});
      return;
    }
    if (action === 'radar') {
      selectRadarScope();
      return;
    }
    const account = event.target.closest('.feed-account[data-account-id]');
    if (account) {
      const accountId = account.dataset.accountId === '__local__' ? '' : account.dataset.accountId;
      if (event.target.closest('.feed-account-toggle')) {
        const key = account.dataset.accountId;
        if (state.collapsedAccountIds.has(key)) state.collapsedAccountIds.delete(key);
        else state.collapsedAccountIds.add(key);
        renderFeeds();
      } else {
        selectAccountScope(accountId).catch(() => {});
      }
      return;
    }
    const group = event.target.closest('.feed-group[data-category-id]');
    if (group) {
      const feed = visibleFeedTreeItem(group.dataset.categoryId, 'group');
      if (!feed) return;
      if (event.target.closest('.feed-group-toggle')) {
        toggleCategoryCollapsed(feed.id);
        renderFeeds();
      } else {
        selectCategory(feed).catch(() => {});
      }
      return;
    }
    const item = event.target.closest('.feed-item[data-feed-id]');
    if (item) selectFeedScope(visibleFeedTreeItem(item.dataset.feedId)).catch(() => {});
  });
  body.addEventListener('contextmenu', (event) => {
    const group = event.target.closest('.feed-group[data-category-id]');
    if (group) {
      const feed = visibleFeedTreeItem(group.dataset.categoryId, 'group');
      if (feed) {
        event.preventDefault();
        showCategoryContextMenu(feed, event.clientX, event.clientY);
      }
      return;
    }
    const item = event.target.closest('.feed-item[data-feed-id]');
    const feed = item && visibleFeedTreeItem(item.dataset.feedId);
    if (feed) {
      event.preventDefault();
      showFeedContextMenu(feed, event.clientX, event.clientY);
    }
  });
}

function selectAccountScope(accountId) {
  return selectReaderScope({ accountId: accountId || '' });
}

function renderFeedTreeWindow(force = false, options = {}) {
  if (!state.feedTreeVirtualActive) return;
  const body = $('#feedsBody');
  const windowNode = body?.querySelector('.feed-tree-window');
  if (!body || !windowNode) return;
  const firstVisible = Math.floor(body.scrollTop / FEED_TREE_ROW_HEIGHT);
  const visibleCount = Math.ceil((body.clientHeight || 600) / FEED_TREE_ROW_HEIGHT);
  const chunk = Math.floor(firstVisible / FEED_TREE_CHUNK_SIZE);
  const start = Math.max(0, (chunk - FEED_TREE_OVERSCAN_CHUNKS) * FEED_TREE_CHUNK_SIZE);
  const end = Math.min(state.feedTreeRows.length, start + visibleCount + FEED_TREE_CHUNK_SIZE * (FEED_TREE_OVERSCAN_CHUNKS * 2 + 1));
  const range = `${start}:${end}`;
  if (!force && state.feedTreeRange === range) return;
  state.feedTreeRange = range;
  windowNode.style.transform = `translateY(${start * FEED_TREE_ROW_HEIGHT}px)`;
  const rows = state.feedTreeRows.slice(start, end);
  if (options.stable) reconcileFeedTreeRows(windowNode, rows);
  else windowNode.innerHTML = rows.map(feedTreeRowMarkup).join('');
}

function scheduleFeedTreeRender() {
  if (!state.feedTreeVirtualActive || state.feedTreeFrame) return;
  state.feedTreeFrame = requestAnimationFrame(() => {
    state.feedTreeFrame = 0;
    renderFeedTreeWindow();
  });
}

function renderFeeds(options = {}) {
  const body = $('#feedsBody');
  if (!body) return;
  wireFeedTreeDelegation(body);
  const wasVirtual = state.feedTreeVirtualActive;
  const scrollTop = body.scrollTop;
  state.feedTreeSource = appData;
  state.feedTreeView = state.view;
  state.feedTreeRows = feedTreeRows();
  body.classList.toggle('has-account-tree', accountTreeEnabled());
  state.feedTreeVirtualActive = state.feedTreeRows.length > FEED_TREE_VIRTUAL_THRESHOLD;
  state.feedTreeRange = '';
  body.classList.toggle('is-virtual', state.feedTreeVirtualActive);
  if (state.feedTreeVirtualActive) {
    if (!options.stable || !wasVirtual || !body.querySelector('.feed-tree-spacer') || !body.querySelector('.feed-tree-window')) {
      body.innerHTML = `<div class="feed-tree-spacer" style="height:${state.feedTreeRows.length * FEED_TREE_ROW_HEIGHT}px"></div><div class="feed-tree-window"></div>`;
    } else {
      body.querySelector('.feed-tree-spacer').style.height = `${state.feedTreeRows.length * FEED_TREE_ROW_HEIGHT}px`;
    }
    renderFeedTreeWindow(true, { stable: !!options.stable && wasVirtual });
  } else {
    if (options.stable && !wasVirtual) reconcileFeedTreeRows(body, state.feedTreeRows);
    else body.innerHTML = state.feedTreeRows.map(feedTreeRowMarkup).join('');
  }
  if (options.stable) body.scrollTop = Math.min(scrollTop, Math.max(0, body.scrollHeight - body.clientHeight));
  updateCollapseCategoriesButton();
  updateRefreshButtons();
  renderRemoteAccountStatus();
}

function renderRemoteAccountStatus() {
  const node = $('#remoteAccountStatus');
  if (!node) return;
  const account = directSyncAccount();
  node.hidden = !account;
  if (!account) {
    node.innerHTML = '';
    return;
  }
  const status = syncAccountStatusKey(account);
  const name = account.displayName || account.username || t('syncAccounts.defaultName');
  const label = t('accounts.remoteStatus', { name, status: t(`syncAccounts.status.${status}`) });
  node.innerHTML = `<span class="sync-account-dot ${esc(status)}" aria-hidden="true"></span><span class="remote-account-status-name">${esc(name)}</span>`;
  node.title = label;
  node.dataset.tooltip = label;
  node.setAttribute('aria-label', label);
}

function showFeedContextMenu(feed, x, y) {
  const categories = appData.categories || [];
  const fullFeed = rawFeed(feed.id) || feed;
  const openUrl = safeHttpUrl(fullFeed.htmlUrl || feed.htmlUrl || fullFeed.xmlUrl || feed.xmlUrl || '');
  const moveViewItems = feedViewOptions().map((view) => ({
    label: `${view.value === (fullFeed.type || feed.viewType || 'articles') ? '✓ ' : ''}${view.label}`,
    action: async () => {
      await updateFeedAndReload(feed.id, { type: view.value }, t('feeds.operation.moveView'));
      state.view = view.value;
      state.activeFeedId = feed.id;
      renderAll();
    }
  }));
  const moveCategoryItem = (category) => ({
    label: `${category.name === fullFeed.categoryName ? '✓ ' : ''}${categoryLabel(category.name)}`,
    action: async () => updateFeedAndReload(feed.id, { category: category.name }, t('feeds.operation.moveCategory'))
  });
  const items = [
    {
      label: t(state.refreshing && refreshUsesForegroundPresentation(state.refreshProgress)
        ? 'feeds.context.refreshing'
        : 'feeds.context.refresh'),
      disabled: state.refreshing && refreshUsesForegroundPresentation(state.refreshProgress),
      action: () => refreshSingleFeed(feed.id)
    },
    {
      label: t('feeds.context.copyRss'),
      disabled: feedAccessUI.privateLink(fullFeed),
      shortcut: 'C',
      action: async () => {
        if (api?.copyText) await api.copyText(fullFeed.xmlUrl || feed.xmlUrl || '');
        else await navigator.clipboard?.writeText(fullFeed.xmlUrl || feed.xmlUrl || '');
        toast(t('toast.rssCopied'));
      }
    },
    ...(!fullFeed.accountId ? [
      { label: feedAccessUI.label(fullFeed), action: () => feedAccessUI.open(fullFeed) },
      { label: feedAccessUI.historyLabel(fullFeed), disabled: state.refreshing || feedAccessUI.requiresLogin(fullFeed)
        || fullFeed.errorCode === 'FEED_ACCESS_REVOKED', action: () => feedAccessUI.history(fullFeed) }
    ] : []),
    { label: t('feeds.context.switchView'), submenu: moveViewItems },
    { separator: true },
    { label: t('actions.openExternal'), disabled: !openUrl, action: () => api?.openExternal(openUrl) },
    { label: t('feeds.context.markRead'), action: async () => markFeedEntriesRead(feed.id, true) },
    { label: t('feeds.context.markUnread'), action: async () => markFeedEntriesRead(feed.id, false) },
    { separator: true },
    ...(fullFeed.hasDiagnostic ? [{
      label: t('feeds.context.copyDiagnostic'),
      action: () => copyFeedDiagnostic(feed.id)
    }] : []),
    {
      label: t('feeds.context.edit'),
      shortcut: 'E',
      accelerator: 'e',
      action: async () => {
        const patch = await feedEditDialog(fullFeed);
        if (!patch) return;
        await updateFeedAndReload(feed.id, patch, t('feeds.context.edit'));
        toast(t('toast.feedSaved'), 'success', 3000);
      }
    },
    { label: t('feeds.context.unsubscribe'), danger: true, action: async () => deleteFeedById(feed.id) },
    { label: t('feeds.context.addToList'), disabled: feedAccessUI.privateLink(fullFeed), action: () => openModal(fullFeed.xmlUrl || feed.xmlUrl || '') },
    { label: t('feeds.context.moveCategory'), submenu: categories, submenuItem: moveCategoryItem },
    { separator: true },
    {
      label: t('feeds.context.copyId'),
      action: async () => {
        if (api?.copyText) await api.copyText(feed.id);
        toast(t('toast.feedIdCopied'));
      }
    }
  ];
  showContextMenu(items, x, y);
}

async function deleteFeedById(feedId) {
  const feed = rawFeed(feedId);
  if (!feed) return;
  const confirmed = await confirmDialog({
    title: t('feeds.dialog.unsubscribeTitle'),
    message: t('feeds.dialog.unsubscribeMessage', { name: feed.title || feed.text || feed.xmlUrl || 'feed' }),
    detail: t('feeds.dialog.deleteDetail'),
    confirmText: t('feeds.context.unsubscribe'),
    danger: true
  });
  if (!confirmed) return;
  await run(t('feeds.context.unsubscribe'), () => api.removeFeed(feedId));
  state.selectedFeedIds.delete(feedId);
  if (state.activeFeedId === feedId) state.activeFeedId = '';
  await loadSnapshot({ keepSelection: false });
  renderAll();
}

async function markFeedEntriesRead(feedId, read) {
  const result = api?.markFeedRead
    ? await run(t('feeds.operation.mark'), () => api.markFeedRead(feedId, read))
    : { updated: collectAllArticles().filter((article) => itemFeedIds(article).includes(feedId) && !article.isBrief).length };
  const projectedItems = isMedia(state.view)
    ? visibleMediaItems(state.view === 'videos' ? (appData.videos || []) : (appData.pictures || []))
    : currentListItems();
  const projectedIds = projectedItems.filter((item) => itemFeedIds(item).includes(feedId)).map((item) => item.id);
  if (read) retainReadsInCurrentUnreadList(projectedIds);
  else projectedIds.forEach((id) => state.unreadRetainedReadIds.delete(id));
  if (!api?.markFeedRead) {
    const targets = collectAllArticles().filter((article) => itemFeedIds(article).includes(feedId) && !article.isBrief);
    await markEntriesRead(targets.map((item) => item.id), read, { silent: true, render: false });
  }
  await loadSnapshot();
  renderAll({ preserveReaderScroll: true, preserveContent: true, stableProjection: true });
  toast(t(read ? 'toast.feedMarkedRead' : 'toast.feedMarkedUnread', { count: result.updated || 0 }));
}

function renderViewMeta() {
  const meta = appData.sectionMeta?.[state.view] || { title: t('view.articles'), count: '' };
  const title = $('#feedsTitle');
  if (title) {
    title.textContent = viewLabel(state.view) || meta.title;
    title.title = t('feeds.scope.openAll');
    title.setAttribute('aria-label', t('feeds.scope.openAll'));
    title.setAttribute('aria-description', meta.count || '');
    title.classList.toggle('active', !state.showFavorites && !state.showRadar && !state.showNotes && !state.activeFeedId && !state.activeCategoryId && state.activeAccountId === null);
  }
  $('#feedsCount').textContent = meta.count;
  updateBriefActionButton($('#btnUnreadBrief'));
}

function articleListProjectionSignature(article = {}) {
  return JSON.stringify([
    article.id || '',
    article.source || '',
    article.date || '',
    article.title || '',
    article.excerpt || '',
    article.thumb || '',
    !!article.unread,
    !!article.isBrief,
    !!article.isGenerating,
    article.id === state.activeArticle,
    state.showFavorites,
    appData.settings?.general?.language,
    !!settings().general?.dimRead,
    article.stats || null
  ]);
}

// Reuse the text nodes in a recycled row. The only other possible child
// of a source label is its leading unread dot.
function setArticleRowText(label, text) {
  const node = label.lastChild;
  if (node?.nodeType !== Node.TEXT_NODE) label.append(document.createTextNode(text));
  else if (node.data !== text) node.data = text;
}

function setArticleUnreadDot(source, visible) {
  const dot = source.firstElementChild;
  if (!visible) dot?.remove();
  else if (!dot) {
    const next = document.createElement('span');
    next.className = 'art-dot';
    source.prepend(next);
  }
}

let articleMainTemplate;
function createArticleMain() {
  if (!articleMainTemplate) {
    articleMainTemplate = document.createElement('div');
    articleMainTemplate.className = 'art-main';
    articleMainTemplate.innerHTML = '<div class="art-source"></div><div class="art-title"></div><div class="art-excerpt"></div>';
  }
  return articleMainTemplate.cloneNode(true);
}

function patchArticleLabels(main, article, showUnread) {
  const source = main.firstElementChild;
  const title = source.nextElementSibling;
  const excerpt = title.nextElementSibling;
  setArticleUnreadDot(source, showUnread);
  setArticleRowText(source, (article.source || '') + (article.date ? ' · ' + article.date : ''));
  setArticleRowText(title, article.title || '');
  setArticleRowText(excerpt, article.excerpt || '');

  // A brief and an ordinary article can share a virtual row.
  let stats = excerpt.nextElementSibling;
  if (!article.isBrief) {
    if (stats) {
      stats.remove();
      main.previousElementSibling?.remove();
    }
    return;
  }
  if (!stats) {
    const mark = document.createElement('div');
    mark.className = 'brief-list-mark';
    mark.textContent = 'AI';
    main.before(mark);
    stats = document.createElement('div');
    stats.className = 'brief-list-stats';
    stats.append(document.createElement('span'));
    main.append(stats);
  }
  setArticleRowText(stats.firstElementChild, briefScanText(article.stats || {}));
}

function patchArticleListItem(it, article) {
  const showReadState = !state.showFavorites;
  const isRead = showReadState && !article.unread;
  const selected = article.id === state.activeArticle;
  const thumb = article.isBrief ? '' : article.thumb;
  // Keep a decoded cover across label edits, but never let a pending
  // request for the previous article write to the new article's image.
  let image = it.lastElementChild?.tagName === 'IMG' ? it.lastElementChild : null;
  if (image && (!thumb || it.dataset.entryId !== article.id || image.dataset.src !== thumb)) {
    if (it.dataset.entryId) cancelProxiedImageTasksWithin(it);
    image.remove();
    image = null;
  }
  it.dataset.entryId = article.id;
  const className = [
    'art-item',
    article.isBrief ? 'brief-item' : '',
    article.isGenerating ? 'generating' : '',
    selected ? 'active' : '',
    isRead ? 'is-read' : '',
    isRead && settings().general?.dimRead ? 'read' : ''
  ].filter(Boolean).join(' ');
  if (it.className !== className) it.className = className;
  if (!it.hasAttribute('role')) it.setAttribute('role', 'option');
  if (it.getAttribute('aria-selected') !== String(selected)) it.setAttribute('aria-selected', String(selected));
  it.setAttribute('aria-label', t('accessibility.articleRow', {
    title: article.title || t('accessibility.untitledArticle'),
    source: article.source || '',
    state: t(showReadState ? (article.unread ? 'article.unread' : 'accessibility.read') : 'actions.star')
  }));
  const tabIndex = selected ? 0 : -1;
  if (!it.hasAttribute('tabindex') || it.tabIndex !== tabIndex) it.tabIndex = tabIndex;
  let main = image ? image.previousElementSibling : it.lastElementChild;
  if (!main) {
    main = createArticleMain();
    it.append(main);
  }
  patchArticleLabels(main, article, showReadState && article.unread);
  if (thumb && !image) {
    image = document.createElement('img');
    image.className = 'art-thumb';
    image.dataset.src = thumb;
    image.dataset.priority = 'scope';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.fetchPriority = 'high';
    image.width = 72;
    image.height = 56;
    it.append(image);
  }
  if (it.hidden) it.hidden = false;
  it.dataset.renderSignature = articleListProjectionSignature(article);
  return it;
}

function createArticleListItem(article) {
  return patchArticleListItem(document.createElement('div'), article);
}

function articleForRenderedItem(item) {
  return state.listVirtualItemById.get(item?.dataset?.entryId) || null;
}

function wireArticleListDelegation(body) {
  if (!body || body.dataset.articleDelegation === '1') return;
  body.dataset.articleDelegation = '1';
  body.addEventListener('click', (event) => {
    const row = event.target.closest('.art-item[data-entry-id]');
    if (row && body.contains(row)) openArticle(row.dataset.entryId);
  });
  body.addEventListener('dblclick', (event) => {
    const row = event.target.closest('.art-item[data-entry-id]');
    const article = articleForRenderedItem(row);
    if (!article || article.isBrief || String(article.id).startsWith('problem:')) return;
    event.preventDefault();
    openArticleExternal(article.id);
  });
  body.addEventListener('keydown', async (event) => {
    const row = event.target.closest('.art-item[data-entry-id]');
    if (!row || !body.contains(row)) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      await openArticle(row.dataset.entryId);
      findRenderedArticleItem(row.dataset.entryId)?.focus();
      return;
    }
    const delta = event.key === 'ArrowDown' ? 1 : (event.key === 'ArrowUp' ? -1 : 0);
    if (!delta && !['Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Home' || event.key === 'End') {
      const items = currentListItems();
      const next = items[event.key === 'Home' ? 0 : items.length - 1];
      if (next) await openArticle(next.id);
    } else {
      moveActive(delta);
    }
    ensureArticleVisibleInList(state.activeArticle);
    const nextRow = findRenderedArticleItem(state.activeArticle);
    if (nextRow) nextRow.focus();
    else requestAnimationFrame(() => findRenderedArticleItem(state.activeArticle)?.focus());
  });
  body.addEventListener('contextmenu', (event) => {
    const row = event.target.closest('.art-item[data-entry-id]');
    const article = articleForRenderedItem(row);
    if (!article) return;
    event.preventDefault();
    showArticleItemContextMenu(article, event.clientX, event.clientY);
  });
  body.addEventListener('pointerover', (event) => {
    if (settings().general?.markReadRule !== 'hover') return;
    const row = event.target.closest('.art-item[data-entry-id]');
    if (!row || row.contains(event.relatedTarget)) return;
    const article = articleForRenderedItem(row);
    if (!article || article.isBrief) return;
    clearTimeout(articleHoverTimer);
    articleHoverTimer = setTimeout(() => markRead(article.id, true), 500);
  });
  body.addEventListener('pointerout', (event) => {
    const row = event.target.closest('.art-item[data-entry-id]');
    if (!row || row.contains(event.relatedTarget)) return;
    clearTimeout(articleHoverTimer);
    articleHoverTimer = 0;
  });
}

async function loadListThumbnail(img, generation, signal) {
  if (!img || img.dataset.thumbnailLoading === String(generation)) return;
  const source = safeHttpUrl(img.dataset.src || '');
  const entryId = img.closest('[data-entry-id]')?.dataset.entryId || '';
  const loadToken = `${generation}:${entryId}:${source}`;
  if (!source || !entryId || generation !== backgroundImageGeneration || !document.contains(img)) return;
  img.dataset.thumbnailLoading = String(generation);
  img.dataset.thumbnailLoadToken = loadToken;
  const isCurrent = () => generation === backgroundImageGeneration
    && document.contains(img)
    && img.dataset.src === source
    && img.closest('[data-entry-id]')?.dataset.entryId === entryId
    && img.dataset.thumbnailLoadToken === loadToken;
  try {
    if (!isCurrent()) return;
    img.style.visibility = 'hidden';
    img.classList.remove('image-load-failed');
    img.removeAttribute('title');
    const streamUrl = protocolImageUrl(entryId, source, `scope:${generation}`, 'scope');
    const loaded = await loadProtocolThumbnailImage(
      img,
      streamUrl,
      () => img.dataset.thumbnailLoadToken === loadToken,
      isCurrent,
      `thumbnail:${entryId}:${source}`,
      signal
    );
    if (!loaded) return;
    img.dataset.proxyLoadedEntryId = entryId;
    img.dataset.proxyLoadedSource = source;
  } catch (error) {
    if (isCurrent()) {
      img.removeAttribute('src');
      img.style.removeProperty('visibility');
      img.classList.add('image-load-failed');
      img.title = t('img.error');
      img._tidingsDiagnostic = error?.diagnostic || '';
    }
  } finally {
    if (img.dataset.thumbnailLoading === String(generation)) delete img.dataset.thumbnailLoading;
    if (generation !== backgroundImageGeneration && document.contains(img) && !img.src) {
      scheduleListThumbnailLoads(0);
    }
  }
}

function scheduleListThumbnailLoads(delay = 120) {
  clearTimeout(listThumbnailTimer);
  const generation = backgroundImageGeneration;
  listThumbnailTimer = setTimeout(() => {
    listThumbnailTimer = 0;
    if (generation !== backgroundImageGeneration) return;
    document.querySelectorAll('#listBody .art-thumb[data-src]:not([src])').forEach((img) => {
      img.dataset.backgroundImageGeneration = String(generation);
      observeProxiedImage(img, (element, signal) => loadListThumbnail(element, generation, signal));
    });
  }, delay);
}

function syncBackgroundImageScope(scopeKey = currentListScopeKey()) {
  const nextKey = String(scopeKey || '');
  if (backgroundImageScopeKey === nextKey) return;
  backgroundImageScopeKey = nextKey;
  backgroundImageGeneration += 1;
  clearTimeout(listThumbnailTimer);
  releaseStaleProxiedImageTasks();
  api?.cancelImageRequests?.({
    lane: 'scope',
    activeGeneration: `scope:${backgroundImageGeneration}`
  }).catch(() => {});
}

function rememberListScroll(scopeKey, scrollTop) {
  if (!scopeKey) return;
  listScrollPositions.delete(scopeKey);
  listScrollPositions.set(scopeKey, Math.max(0, scrollTop || 0));
  while (listScrollPositions.size > LIST_SCROLL_CACHE_LIMIT) {
    listScrollPositions.delete(listScrollPositions.keys().next().value);
  }
}

function currentListScopeKey() {
  return [state.view, state.showRadar ? 'radar' : '', state.showFavorites ? 'favorites' : '', state.activeAccountId === null ? 'global' : `account:${state.activeAccountId || 'local'}`, state.activeFeedId, state.activeCategoryId, appliesUnreadFilter() ? 'unread' : 'all'].join(':');
}

function restoreListScroll(body, scopeKey) {
  body.scrollTop = listScrollPositions.get(scopeKey) || 0;
}

function renderArticleListItems(container, items) {
  const fragment = document.createDocumentFragment();
  items.forEach((article) => fragment.appendChild(createArticleListItem(article)));
  container.replaceChildren(fragment);
}

function reconcileArticleListItems(container, items) {
  const existing = new Map([...container.querySelectorAll(':scope > .art-item[data-entry-id]')]
    .map((item) => [item.dataset.entryId, item]));
  let cursor = container.firstElementChild;
  for (const article of items) {
    let item = existing.get(article.id);
    if (!item) {
      item = createArticleListItem(article);
    } else if (item.dataset.renderSignature !== articleListProjectionSignature(article)) {
      patchArticleListItem(item, article);
    }
    existing.delete(article.id);
    if (item !== cursor) container.insertBefore(item, cursor);
    cursor = item.nextElementSibling;
  }
  existing.forEach((item) => {
    cancelProxiedImageTasksWithin(item);
    item.remove();
  });
}

function captureListAnchor(body) {
  if (!body) return null;
  const bodyTop = body.getBoundingClientRect().top;
  const rows = [...body.querySelectorAll('.art-item[data-entry-id]')];
  const row = rows.find((item) => item.getBoundingClientRect().bottom > bodyTop) || rows[0];
  return row ? {
    id: row.dataset.entryId,
    offset: row.getBoundingClientRect().top - bodyTop,
    scrollTop: body.scrollTop
  } : { id: '', offset: 0, scrollTop: body.scrollTop };
}

function restoreListAnchor(body, anchor) {
  if (!body || !anchor) return;
  const item = findRenderedArticleItem(anchor.id);
  if (!item) {
    body.scrollTop = Math.min(anchor.scrollTop, Math.max(0, body.scrollHeight - body.clientHeight));
    return;
  }
  const bodyTop = body.getBoundingClientRect().top;
  body.scrollTop += item.getBoundingClientRect().top - bodyTop - anchor.offset;
}

function resizeVirtualPool(container, pool, size, tag) {
  // Unused flex rows still occupy scroll space if only marked as hidden.
  // Release their thumbnail observers as soon as the viewport shrinks.
  while (pool.length > size) {
    const item = pool.pop();
    cancelProxiedImageTasksWithin(item);
    item.remove();
  }
  while (pool.length < size) {
    const item = document.createElement(tag);
    pool.push(item);
    container.appendChild(item);
  }
}

// Preserve nodes that remain in view, including their in-flight thumbnail
// requests. Only recycle rows that crossed an edge of the virtual window.
function rotateVirtualPool(container, pool, delta, size) {
  if (!delta || Math.abs(delta) >= size || size !== pool.length) return;
  if (delta > 0) {
    const moved = pool.splice(0, delta);
    pool.push(...moved);
    container.append(...moved);
  } else {
    const moved = pool.splice(delta);
    pool.unshift(...moved);
    container.prepend(...moved);
  }
}

function renderVirtualListWindow(force = false) {
  if (!state.listVirtualActive) return;
  const body = $('#listBody');
  const windowEl = body?.querySelector('.list-virtual-window');
  const spacer = body?.querySelector('.list-virtual-spacer');
  if (!body || !windowEl || !spacer) return;
  const items = state.listVirtualItems || [];
  const clientHeight = body.clientHeight || 720;
  const poolSize = Math.min(items.length, Math.ceil(clientHeight / LIST_VIRTUAL_ROW_HEIGHT) + LIST_VIRTUAL_OVERSCAN * 2);
  const desiredStart = Math.max(0, Math.floor(body.scrollTop / LIST_VIRTUAL_ROW_HEIGHT) - LIST_VIRTUAL_OVERSCAN);
  const start = Math.min(desiredStart, Math.max(0, items.length - poolSize));
  const end = Math.min(items.length, start + poolSize);
  const range = `${start}:${end}`;
  if (!force && range === state.listVirtualRange) return;
  state.listVirtualRange = range;
  const previousStart = state.listVirtualStart;
  spacer.style.height = `${items.length * LIST_VIRTUAL_ROW_HEIGHT}px`;
  windowEl.style.transform = `translateY(${start * LIST_VIRTUAL_ROW_HEIGHT}px)`;
  resizeVirtualPool(windowEl, state.listVirtualPool, poolSize, 'div');
  if (!force) rotateVirtualPool(windowEl, state.listVirtualPool, start - previousStart, poolSize);
  state.listVirtualStart = start;
  state.listVirtualPool.forEach((row, slot) => {
    const article = items[start + slot];
    if (!article) {
      row.hidden = true;
      row.removeAttribute('data-entry-id');
      row.removeAttribute('role');
      row.removeAttribute('aria-selected');
      row.removeAttribute('aria-label');
      row.removeAttribute('tabindex');
      return;
    }
    if (row.dataset.entryId !== article.id || row.dataset.renderSignature !== articleListProjectionSignature(article)) {
      patchArticleListItem(row, article);
    }
  });
  scheduleListThumbnailLoads();
  scheduleVisibleFeedScopeSync(0);
}

function scheduleVirtualListRender() {
  if (!state.listVirtualActive || state.listVirtualFrame) return;
  state.listVirtualFrame = requestAnimationFrame(() => {
    state.listVirtualFrame = 0;
    // Read scroll geometry before rotating the row pool dirties layout.
    maybeLoadNextArticlePage();
    renderVirtualListWindow();
  });
}

function ensureArticleVisibleInList(id) {
  if (!state.listVirtualActive || !id || findRenderedArticleItem(id)) return;
  const index = (state.listVirtualItems || []).findIndex((item) => item.id === id);
  const body = $('#listBody');
  if (index < 0 || !body) return;
  body.scrollTop = Math.max(0, index * LIST_VIRTUAL_ROW_HEIGHT - LIST_VIRTUAL_OVERSCAN * LIST_VIRTUAL_ROW_HEIGHT);
  renderVirtualListWindow(true);
}

function renderList(options = {}) {
  syncNotesLayout();
  if (state.showNotes) { renderNotesPage(); return; }
  if (isMedia(state.view)) return;
  const body = $('#listBody');
  const set = appData.articles?.[state.view] || appData.articles?.articles || {};
  const categoryName = activeCategoryName();
  $('#listTitle').textContent = state.showRadar
    ? t('list.radar')
    : (state.showFavorites ? t('list.favorites') : (categoryName || set.listTitle || viewLabel(state.view)));
  updateUnreadButtonState($('#btnUnread'));
  updateBriefActionButton($('#btnUnreadBrief'));
  ['#btnUnreadBrief', '#btnUnread', '#btnMarkAllRead'].forEach((selector) => {
    const button = $(selector);
    if (button) button.hidden = !!state.showFavorites;
  });
  const items = currentListItems();
  const previousScopeKey = state.listScopeKey;
  if (previousScopeKey) rememberListScroll(previousScopeKey, body.scrollTop);
  const scopeKey = currentListScopeKey();
  const stable = !!options.stable && previousScopeKey === scopeKey;
  const anchor = stable ? captureListAnchor(body) : null;
  const wasVirtual = state.listVirtualActive;
  syncBackgroundImageScope(scopeKey);
  state.listScopeKey = scopeKey;
  state.listVirtualItemById = new Map(items.map((item) => [item.id, item]));
  wireArticleListDelegation(body);

  if (!items.length) {
    state.listVirtualItems = [];
    state.listVirtualActive = false;
    state.listVirtualRange = '';
    state.listVirtualPool = [];
    body.classList.remove('is-virtual');
    const selectedFeed = state.activeFeedId ? rawFeed(state.activeFeedId) : null;
    const targetView = feedMediaView(selectedFeed);
    if (selectedFeed && targetView && targetView !== state.view && Number(selectedFeed.itemCount || selectedFeed.unreadCount) > 0) {
      const destination = visibleDestinationForFeed(selectedFeed) || targetView;
      body.innerHTML = `
        <section class="list-empty-onboarding list-view-mismatch">
          <div class="list-empty-mark" aria-hidden="true">${ICONS[targetView] || ''}</div>
          <h2>${esc(t('list.viewMismatchTitle', { view: viewLabel(targetView) }))}</h2>
          <p>${esc(t('list.viewMismatchDesc', { current: viewLabel(state.view), view: viewLabel(targetView) }))}</p>
          <div class="list-empty-actions">
            <button class="usage-btn filled" id="btnOpenCorrectView" type="button">${esc(t('list.viewMismatchAction', { view: viewLabel(destination) }))}</button>
          </div>
        </section>`;
      $('#btnOpenCorrectView')?.addEventListener('click', async () => {
        const feedId = selectedFeed.id;
        if (!visibleDestinationForFeed(selectedFeed)) {
          const hiddenViews = (getSetting('appearance.hiddenViews') || []).filter((key) => key !== targetView);
          await saveSettings({ appearance: { hiddenViews } });
        }
        const nextFeed = rawFeed(feedId) || selectedFeed;
        const nextView = visibleDestinationForFeed(nextFeed) || targetView;
        await switchView(nextView, { feed: nextFeed });
      });
      return;
    }
    const firstRun = !state.showRadar
      && !state.showFavorites
      && !(appData.feedsRaw || []).length
      && !(appData.categories || []).length;
    if (firstRun) {
      const showStarter = !enabledSyncAccounts().length;
      const showChina = currentLocale() === 'zh-CN' || settings().network?.mainlandMode;
      body.innerHTML = `
        <section class="list-empty-onboarding">
          <div class="list-empty-mark" aria-hidden="true">${uiIcon('feeds', 30)}</div>
          <h2>${esc(t('list.emptyFirstRunTitle'))}</h2>
          <p>${esc(t(showStarter ? 'list.starterDesc' : 'list.emptyFirstRunDesc'))}</p>
          ${showChina ? `<button class="usage-btn filled starter-feeds" id="btnChinaFeeds" type="button">${esc(t('china.discover'))}</button>` : ''}
          ${showStarter ? `<button class="usage-btn${showChina ? '' : ' filled'} starter-feeds" id="btnStarterFeeds" type="button">${esc(t('list.starterFeeds'))}</button>` : ''}
          <div class="list-empty-actions">
            <button class="usage-btn${showStarter || showChina ? '' : ' filled'}" id="btnEmptyAddFeed" type="button">${esc(t('actions.addFeed'))}</button>
            <button class="usage-btn" id="btnEmptyImportOpml" type="button">${esc(t('list.emptyImportOpml'))}</button>
          </div>
        </section>`;
      updateOpmlImportControls();
      $('#btnStarterFeeds')?.addEventListener('click', () => importOpml('', { starter: true }).catch(() => {}));
      $('#btnEmptyAddFeed')?.addEventListener('click', () => openModal());
      $('#btnChinaFeeds')?.addEventListener('click', () => openModal('', true));
      $('#btnEmptyImportOpml')?.addEventListener('click', () => chooseOpmlTargetAndImport().catch(() => {}));
      return;
    }
    const emptyText = state.showRadar
      ? t('list.emptyRadar', { view: briefViewLabel(state.view) })
      : (state.showFavorites ? t('list.emptyFavorites') : t('list.emptyArticles'));
    body.innerHTML = `<div class="placeholder" style="height:220px">${esc(emptyText)}<br>${esc(api ? t('common.refreshOrImport') : t('common.prototypeData'))}</div>`;
    return;
  }

  if (items.length > LIST_VIRTUAL_THRESHOLD) {
    state.listVirtualItems = items;
    state.listVirtualActive = true;
    body.classList.add('is-virtual');
    if (!stable || !wasVirtual || !body.querySelector('.list-virtual-spacer') || !body.querySelector('.list-virtual-window')) {
      state.listVirtualRange = '';
      state.listVirtualPool = [];
      body.innerHTML = '<div class="list-virtual-spacer"></div><div class="list-virtual-window"></div>';
      restoreListScroll(body, scopeKey);
    } else {
      state.listVirtualRange = '';
      const anchorIndex = anchor?.id ? items.findIndex((item) => item.id === anchor.id) : -1;
      if (anchorIndex >= 0) body.scrollTop = Math.max(0, anchorIndex * LIST_VIRTUAL_ROW_HEIGHT - anchor.offset);
    }
    renderVirtualListWindow(true);
    if (stable && wasVirtual) restoreListAnchor(body, anchor);
    scheduleVisibleFeedScopeSync(0);
    return;
  }

  state.listVirtualItems = [];
  state.listVirtualActive = false;
  state.listVirtualRange = '';
  state.listVirtualPool = [];
  body.classList.remove('is-virtual');
  if (stable && !wasVirtual && [...body.children].every((item) => item.matches('.art-item[data-entry-id]'))) {
    reconcileArticleListItems(body, items);
    restoreListAnchor(body, anchor);
  } else {
    renderArticleListItems(body, items);
    restoreListScroll(body, scopeKey);
  }
  scheduleListThumbnailLoads(0);
  scheduleVisibleFeedScopeSync(0);
}

function findRenderedArticleItem(id) {
  return [...document.querySelectorAll('#listBody .art-item[data-entry-id]')]
    .find((item) => item.dataset.entryId === id);
}

function applyRenderedArticleReadState(item, read) {
  const showReadState = !state.showFavorites;
  item.classList.toggle('is-read', showReadState && !!read);
  item.classList.toggle('read', showReadState && !!read && !!settings().general?.dimRead);
  const article = articleForRenderedItem(item);
  if (article) {
    article.unread = !read;
    item.setAttribute('aria-label', t('accessibility.articleRow', {
      title: article.title || t('accessibility.untitledArticle'),
      source: article.source || '',
      state: t(showReadState ? (read ? 'accessibility.read' : 'article.unread') : 'actions.star')
    }));
  }
  const source = item.querySelector('.art-source');
  if (!source) return;
  setArticleUnreadDot(source, showReadState && !read);
  if (article) item.dataset.renderSignature = articleListProjectionSignature(article);
}

function updateRenderedArticleReadState(id, read) {
  const item = findRenderedArticleItem(id);
  if (!item) return;
  applyRenderedArticleReadState(item, read);
}

function updateRenderedArticleReadStates(ids, read) {
  const idSet = new Set((ids || []).filter(Boolean));
  if (!idSet.size) return;
  document.querySelectorAll('#listBody .art-item[data-entry-id]').forEach((item) => {
    if (idSet.has(item.dataset.entryId)) applyRenderedArticleReadState(item, read);
  });
}

function updateRenderedArticleSelection(previousId, nextId) {
  if (previousId && previousId !== nextId) {
    const previous = findRenderedArticleItem(previousId);
    previous?.classList.remove('active');
    previous?.setAttribute('aria-selected', 'false');
    if (previous) previous.tabIndex = -1;
    const previousArticle = articleForRenderedItem(previous);
    if (previous && previousArticle) previous.dataset.renderSignature = articleListProjectionSignature(previousArticle);
  }
  const next = findRenderedArticleItem(nextId);
  next?.classList.add('active');
  next?.setAttribute('aria-selected', 'true');
  if (next) next.tabIndex = 0;
  const nextArticle = articleForRenderedItem(next);
  if (next && nextArticle) next.dataset.renderSignature = articleListProjectionSignature(nextArticle);
}

function showArticleItemContextMenu(article, x, y) {
  const content = appData.content?.[article.id];
  const url = safeHttpUrl(content?.link || '');
  const readonly = !!article.isBrief || String(article.id).startsWith('problem:');
  const feed = rawFeed(article.feedId);
  const moveCategoryItem = feed ? (category) => ({
    label: `${category.name === feed.categoryName ? '✓ ' : ''}${categoryLabel(category.name)}`,
    action: async () => updateFeedAndReload(feed.id, { category: category.name }, t('feeds.operation.moveCategory'))
  }) : null;
  const sourceItems = feed ? [
    { separator: true },
    {
      label: t('feeds.context.edit'),
      shortcut: 'E',
      accelerator: 'e',
      action: async () => {
        const patch = await feedEditDialog(feed);
        if (!patch) return;
        await updateFeedAndReload(feed.id, patch, t('feeds.context.edit'));
        toast(t('toast.feedSaved'), 'success', 3000);
      }
    },
    { label: t('feeds.context.unsubscribe'), danger: true, action: async () => deleteFeedById(feed.id) },
    { label: t('feeds.context.addToList'), disabled: feedAccessUI.privateLink(feed), action: () => openModal(feed.xmlUrl || '') },
    { label: t('feeds.context.moveCategory'), submenu: appData.categories || [], submenuItem: moveCategoryItem }
  ] : [];
  showContextMenu([
    { label: article.starred ? t('actions.unstar') : t('actions.star'), shortcut: shortcutMenuHint('star'), disabled: readonly, action: () => toggleArticleStar(article.id) },
    { label: t('actions.openExternal'), shortcut: shortcutMenuHint('openExternal'), disabled: !url, action: () => openArticleExternal(article.id) },
    { label: article.unread ? t('article.markRead') : t('article.markUnread'), shortcut: shortcutMenuHint('toggleRead'), disabled: readonly, action: async () => markRead(article.id, article.unread) },
    { label: t('actions.jumpToFeed'), shortcut: shortcutMenuHint('jumpToFeed'), disabled: !feed, action: () => jumpToArticleFeed(article) },
    { label: t('article.markAboveRead'), action: () => markRelativeArticlesRead(article.id, 'above') },
    { label: t('article.markBelowRead'), action: () => markRelativeArticlesRead(article.id, 'below') },
    ...sourceItems,
    { separator: true },
    { label: t('article.copyId'), action: async () => { if (api?.copyText) await api.copyText(article.id); toast(t('toast.entryIdCopied')); } }
  ], x, y);
}

async function markRelativeArticlesRead(articleId, direction) {
  const items = currentListItems().filter((item) => !item.isBrief && !String(item.id).startsWith('problem:'));
  const index = items.findIndex((item) => item.id === articleId);
  if (index < 0) return;
  const targets = (direction === 'above' ? items.slice(0, index) : items.slice(index + 1))
    .filter((item) => item.unread)
    .map((item) => item.id);
  const result = await markEntriesRead(targets, true, { silent: true });
  toast(t('toast.markedArticlesRead', { count: result.updated || targets.length }));
}

function shouldEnrichArticle(id, options = {}) {
  const content = appData.content?.[id];
  const currentFullText = content?.fullTextStatus === 'full' && !content.needsFullTextRefresh;
  const force = !!options.force;
  const needsFetch = content?.needsFullTextFetch !== false
    || (!!options.userInitiated && content?.canRetryFullTextFetch === true);
  return !!api && !!content && !id.startsWith('problem:') && !id.startsWith('brief:') && (force || (!currentFullText && needsFetch));
}

function supportsThreadComments(content = {}) {
  try {
    const host = new URL(content.link || '').hostname.toLowerCase();
    return host.includes('v2ex.com') || host.includes('linux.do');
  } catch {
    return false;
  }
}

function shouldEnrichArticleComments(id, options = {}) {
  const content = appData.content?.[id];
  if (!api?.enrichEntryComments || !content || !content.isSocial || !supportsThreadComments(content) || id.startsWith('problem:') || id.startsWith('brief:')) return false;
  const attachment = content.attachments?.forumComments || null;
  const fresh = attachment && ['ok', 'empty'].includes(attachment.status) && content.needsForumCommentsRefresh !== true;
  return !!options.force || !fresh;
}

function markArticleEnriching(id, options = {}) {
  if (!shouldEnrichArticle(id, options) || state.enriching.has(id)) return false;
  state.enriching.add(id);
  return true;
}

function markArticleCommentsEnriching(id, options = {}) {
  if (!shouldEnrichArticleComments(id, options) || state.commentEnriching.has(id)) return false;
  state.commentEnriching.add(id);
  return true;
}

function openArticle(id, options = {}) {
  if (!options.preserveBriefReturn) state.briefReturnContext = null;
  if (!options.passive && String(id || '').startsWith('brief:')) state.radarHistoryOpen = false;
  const previousId = state.activeArticle;
  if (previousId !== id) state.readerScrollRestore = null;
  const generation = ++state.selectionGeneration;
  if (previousId !== id) closeArticleFind();
  state.activeArticle = id;
  state.translated = false;
  state.originalView = false;
  const pendingChat = state.assistantMessages.find((message) => message.streaming);
  if (pendingChat) api?.cancelChat?.(pendingChat.requestId).catch(() => {});
  state.assistantMessages = [];
  state.assistantBusy = false;
  $('#contentBody').scrollTop = 0;
  ensureArticleVisibleInList(id);
  updateRenderedArticleSelection(previousId, id);
  if (!options.contentRendered) renderContent();
  if (state.showNotes) return;
  // Coalesce rapid input in one frame. Start a missing detail read while the
  // browser paints the selection. Defer cached entries' follow-up work.
  const scheduleDetail = appData.content?.[id] ? afterPaint : nextFrame;
  scheduleDetail(async () => {
    if (state.activeArticle !== id || state.selectionGeneration !== generation) {
      return;
    }
    try {
      await loadEntryDetail(id, generation);
    } catch (error) {
      if (state.activeArticle === id && state.selectionGeneration === generation) toast(errorText(error), 'error');
      return;
    }
    if (state.activeArticle !== id || state.selectionGeneration !== generation) return;
    const enrichmentOptions = { userInitiated: !options.passive };
    const markedEnriching = markArticleEnriching(id, enrichmentOptions);
    const markedCommentsEnriching = markArticleCommentsEnriching(id);
    if (id.startsWith('brief:') && !options.passive) {
      const briefItem = collectArticleCopies(id)[0];
      if (briefItem?.unread || appData.content?.[id]?.read === false) {
        markRead(id, true, { silent: true, retainInUnreadList: true });
      }
    } else if (!options.passive && settings().general?.markReadRule === 'open') {
      markRead(id, true, { silent: true, retainInUnreadList: true });
    }
    enrichActiveArticle(id, { ...enrichmentOptions, alreadyEnriching: markedEnriching, generation });
    enrichActiveArticleComments(id, { alreadyEnriching: markedCommentsEnriching });
    scheduleArticlePrefetch(id);
  });
}

function articleFetchStatusMarkup(content) {
  return state.enriching.has(content.id)
    ? `<span data-full-text-status class="content-note">${esc(t('article.fetchingFull'))}</span>`
    : (content.fullTextStatus === 'full'
      ? `<span data-full-text-status class="content-note ok">${esc(t('article.fullTextReady'))}</span>`
      : (content.fullTextStatus === 'error' ? `<span data-full-text-status class="content-note warn">${esc(t('article.fullTextFailed', { error: fullTextErrorText(content.fullTextError) }))}</span>` : ''));
}

function sameReaderContent(previous, current) {
  if (previous === current) return true;
  if (!previous || !current) return false;
  for (const key of ['id', 'title', 'titleTrans', 'date', 'viewType', 'link', 'ai', 'canAi', 'bodyExpected',
    'audioUrl', 'audioMime', 'audioBytes', 'duration', 'imageUrl', 'translationStatus', 'translationDone', 'translationTotal']) {
    if (previous[key] !== current[key]) return false;
  }
  const a = previous.body || [];
  const b = current.body || [];
  if (a.length !== b.length) return false;
  // IPC creates new block objects. Compare their primitive fields without
  // serializing the entire article. Nested rich blocks redraw conservatively.
  return a.every((block, i) => {
    if (block === b[i]) return true;
    if (!block || !b[i]) return false;
    const keys = Object.keys(block);
    return keys.length === Object.keys(b[i]).length
      && keys.every((key) => Object.hasOwn(b[i], key) && block[key] === b[i][key]);
  });
}

function updateArticleFetchStatus(id, previous = appData.content?.[id]) {
  if (id !== state.activeArticle || isMedia(state.view) || state.showNotes) return;
  const content = appData.content?.[id];
  if (state.originalView) {
    updateArticleToolbarState(content);
    return;
  }
  const wrap = $('#contentBody .cb-wrap');
  const meta = wrap?.querySelector('.cb-meta');
  if (!content || !meta || wrap.dataset.entryId !== id || !sameReaderContent(previous, content)) {
    renderContentPreservingScroll();
    return;
  }
  // A failed or redundant extraction changes only the status. Preserve the
  // text selection, highlights, active media and any in-progress scroll.
  updateArticleToolbarState(content);
  meta.querySelector('[data-full-text-status]')?.remove();
  const markup = articleFetchStatusMarkup(content);
  if (markup) meta.querySelector('.cb-date')?.insertAdjacentHTML('afterend', markup);
}

async function enrichActiveArticle(id, options = {}) {
  const force = !!options.force;
  const alreadyEnriching = !!options.alreadyEnriching && state.enriching.has(id);
  if (!shouldEnrichArticle(id, options) || (!alreadyEnriching && state.enriching.has(id))) return;
  if (!alreadyEnriching) state.enriching.add(id);
  updateArticleFetchStatus(id);
  try {
    const updated = await api.enrichEntry(id, force ? { force: true, timeoutMs: 25000, attachments: false } : { attachments: false });
    const previous = appData.content?.[id];
    if (api.getEntryDetail) await articleDetails().load(updated?.id || id, api.getEntryDetail, { refresh: true });
    state.enriching.delete(id);
    // Reselecting the same entry can advance selectionGeneration while this shared task runs.
    updateArticleFetchStatus(id, previous);
    if (force && updated?.fullTextStatus === 'full') toast(t('article.fetched'), 'success');
    else if (force && updated?.fullTextStatus === 'error') toast(t('article.fullTextFailed', { error: fullTextErrorText(updated.fullTextError) }), 'error');
    else if (force) toast(t('article.keptFeedContent'), 'info');
  } catch (error) {
    state.enriching.delete(id);
    updateArticleFetchStatus(id);
    toast(t('article.fullTextFailed', { error: errorText(error) }), 'error');
  }
}

async function enrichActiveArticleComments(id, options = {}) {
  const force = !!options.force;
  const alreadyEnriching = !!options.alreadyEnriching && state.commentEnriching.has(id);
  if (!shouldEnrichArticleComments(id, options) || (!alreadyEnriching && state.commentEnriching.has(id))) return;
  if (!alreadyEnriching) state.commentEnriching.add(id);
  if (state.activeArticle === id) renderActiveArticleComments();
  try {
    const updated = await api.enrichEntryComments(id, force ? { force: true, timeoutMs: 12000 } : { timeoutMs: 10000 });
    const content = updated?.id ? appData.content?.[updated.id] : null;
    if (content) {
      content.attachments = updated.attachments || {};
      articleDetails().put(content);
    }
  } catch (error) {
    if (force) toast(errorText(error), 'error');
  } finally {
    state.commentEnriching.delete(id);
    if (state.activeArticle === id) renderActiveArticleComments();
  }
}

async function refreshActiveArticle() {
  if (!state.activeArticle || state.activeArticle.startsWith('brief:') || state.activeArticle.startsWith('problem:')) return;
  state.originalView = false;
  const id = state.activeArticle;
  await Promise.all([
    enrichActiveArticle(id, { force: true }),
    enrichActiveArticleComments(id, { force: true })
  ]);
}

async function markCurrentQueryRead(spec, targets) {
  if (!api?.markQueryRead || state.showRadar) return markEntriesRead(targets, true);
  // An empty feedIds array represents an unfiltered query in the service.
  if (state.activeCategoryId && !spec.feedIds.length) return;
  const markedMedia = isMedia(spec.view) ? {
    generation: state.viewSwitchGeneration, view: spec.view,
    key: JSON.stringify(spec), items: visibleMediaItems(appData[spec.view] || [])
  } : null;
  retainReadsInCurrentUnreadList(targets);
  const changed = setLocalReadStates(targets, true);
  updateRenderedArticleReadStates(changed, true);
  refreshReadChrome();
  reconcileReadProjection();
  try {
    await api.markQueryRead(spec, true);
  } catch (error) {
    setLocalReadStates(changed, false);
    changed.forEach((id) => state.unreadRetainedReadIds.delete(id));
    updateRenderedArticleReadStates(changed, false);
    refreshReadChrome();
    reconcileReadProjection();
    toast(errorText(error), 'error');
    return;
  }
  try {
    await loadSnapshot({ keepSelection: true, silent: true, markedMedia });
    const preservePlayer = markedMedia?.generation === state.viewSwitchGeneration
      && ((state.activeVideo && $('.video-watch')) || (state.activePicture && $('.pic-detail')));
    if (preservePlayer) {
      refreshReadChrome();
      reconcileReadProjection();
    } else {
      renderAll({ preserveReaderScroll: true, preserveContent: true, stableProjection: true });
    }
  } catch (error) {
    // The write already succeeded. Never undo it on a subsequent reload error.
    toast(errorText(error), 'error');
  }
}

async function markEntriesRead(ids, read = true, options = {}) {
  const entryIds = [...new Set((ids || []).map((id) => String(id || '')).filter(Boolean))];
  if (!entryIds.length) return { updated: 0 };
  const needsAuthoritativeReload = entryIds.some((id) => entryHasTruncatedCopies(id));
  if (!read) entryIds.forEach((id) => state.scrollReadEntryIds.delete(id));
  const retain = read && (options.retainInUnreadList || appliesUnreadFilter());
  if (retain) retainReadsInCurrentUnreadList(entryIds);
  else entryIds.forEach((id) => state.unreadRetainedReadIds.delete(id));

  const changed = setLocalReadStates(entryIds, read);
  updateRenderedArticleReadStates(entryIds, read);
  if (state.activeArticle && entryIds.includes(state.activeArticle)) updateArticleToolbarState(appData.content?.[state.activeArticle]);
  refreshReadChrome();
  reconcileReadProjection();

  if (!api) return { updated: entryIds.length };
  try {
    let result;
    if (api.markEntriesRead) {
      result = await api.markEntriesRead(entryIds, read);
    } else {
      await Promise.all(entryIds.map((id) => api.markRead(id, read)));
      result = { updated: entryIds.length };
    }
    if (needsAuthoritativeReload) await reloadTruncatedCopyProjection({ silent: options.silent });
    return result;
  } catch (error) {
    if (read) entryIds.forEach((id) => {
      state.scrollReadEntryIds.delete(id);
      state.unreadRetainedReadIds.delete(id);
    });
    setLocalReadStates(changed, !read);
    updateRenderedArticleReadStates(changed, !read);
    if (changed.includes(state.activeArticle)) updateArticleToolbarState(appData.content?.[state.activeArticle]);
    refreshReadChrome();
    reconcileReadProjection();
    if (!options.silent) toast(errorText(error), 'error');
    return { updated: 0, error };
  }
}

async function markRead(id, read = true, options = {}) {
  const needsAuthoritativeReload = entryHasTruncatedCopies(id);
  if (!read) state.scrollReadEntryIds.delete(id);
  const retain = read && (options.retainInUnreadList || appliesUnreadFilter());
  if (retain) retainReadInCurrentUnreadList(id);
  else state.unreadRetainedReadIds.delete(id);
  const changedRows = new Set();
  const changed = setLocalReadStates([id], read, changedRows);
  updateRenderedArticleReadState(id, read);
  if (state.activeArticle === id) updateArticleToolbarState(appData.content?.[id]);
  refreshReadChrome();
  reconcileReadProjection(changedRows);
  if (api) {
    try {
      const updated = await api.markRead(id, read);
      if (needsAuthoritativeReload) {
        await reloadTruncatedCopyProjection({ silent: options.silent });
        return;
      }
      if (updated?.id && appData.content?.[updated.id]) appData.content[updated.id].read = !!updated.read;
      updateRenderedArticleReadState(id, read);
      if (state.activeArticle === id) updateArticleToolbarState(appData.content?.[id]);
      refreshReadChrome();
    } catch (error) {
      if (read) {
        state.scrollReadEntryIds.delete(id);
        state.unreadRetainedReadIds.delete(id);
      }
      setLocalReadStates(changed, !read);
      if (changed.length) updateRenderedArticleReadState(id, !read);
      if (state.activeArticle === id) updateArticleToolbarState(appData.content?.[id]);
      refreshReadChrome();
      reconcileReadProjection();
      if (!options.silent) toast(errorText(error), 'error');
    }
  }
}

function renderArticleCommentsInto(root, content) {
  const comments = root?.querySelector?.('[data-article-comments]');
  if (!comments || !content) return;
  const syncing = comments.querySelector('.forum-comments-status em');
  if (state.commentEnriching.has(content.id) && syncing) {
    syncing.textContent = t('forum.syncing');
    return;
  }
  if (imageViewerController && comments.contains(imageViewerController.sourceImage)) {
    closeImageViewer({ restoreFocus: false });
  }
  cancelProxiedImageTasksWithin(comments);
  comments.innerHTML = renderForumComments(content);
  wireMarkdownLinks(comments);
  wireContentLinks(comments);
  wireArticleImages(comments);
  wireForumDiagnosticActions(comments);
}

function renderActiveArticleComments() {
  const content = appData.content?.[state.activeArticle];
  if (!content) return;
  renderArticleCommentsInto(document, content);
}

// Include a bounded plain-text lead in the initial markup. Rich HTML,
// syntax highlighting and media still run in cancellable chunks after paint.
function articleLeadCount(blocks) {
  let length = 0;
  let count = 0;
  for (const block of blocks) {
    if (count >= ARTICLE_BODY_CHUNK_SIZE || block.html || (block.t !== 'p' && !isHeadingBlock(block))) break;
    length += (block.zh || '').length + (block.en || '').length;
    if (length > 4096 || String(block.zh || '').includes('```')) break;
    count++;
  }
  return count;
}

function renderArticleBodyProgressively(root, content, blocks, options = {}) {
  const token = options.token;
  const container = root.querySelector('[data-article-body]');
  if (!container) return;
  let index = options.startIndex || 0;
  let imageStartIndex = 0;
  const isCurrent = () => token === state.contentRenderToken && state.activeArticle === content.id && document.contains(container);
  const finish = () => {
    if (!isCurrent()) return;
    if (!container.textContent.trim() && !container.querySelector('img, pre, table, blockquote')) {
      container.innerHTML = `<p>${esc(t('article.emptySummary'))}</p>`;
    }
    refreshReaderOutline();
    scheduleArticleFindRefresh({ preserveIndex: true });
    restoreReaderScrollAfterRender(content.id, token);
    refreshArticleNotes();
  };
  const appendChunk = () => {
    if (!isCurrent()) return;
    const chunk = blocks.slice(index, index + ARTICLE_BODY_CHUNK_SIZE);
    const html = renderBodyBlocks(chunk, {
      translated: options.translated,
      translating: options.translating,
      contentId: content.id,
      startIndex: index,
      imageStartIndex
    });
    imageStartIndex += chunk.filter((block) => block.t === 'img' && safeHttpUrl(block.src || '')).length;
    if (html) {
      const template = document.createElement('template');
      template.innerHTML = html;
      const fragment = template.content;
      const images = [...fragment.querySelectorAll('.article-image')];
      wireMarkdownLinks(fragment);
      wireContentLinks(fragment);
      container.appendChild(fragment);
      images.forEach(wireArticleImage);
    }
    index += ARTICLE_BODY_CHUNK_SIZE;
    if (index < blocks.length) nextFrame(appendChunk);
    else finish();
  };
  afterPaint(index < blocks.length ? appendChunk : finish);
}

function clearArticleFindHighlights() {
  articleFindState.highlighted = null;
  if (!window.CSS?.highlights) return;
  CSS.highlights.delete('article-find-match');
  CSS.highlights.delete('article-find-active');
}

function articleFindRoot() {
  if (isMedia(state.view) || state.originalView) return null;
  return $('#contentBody .cb-wrap');
}

function selectedContentText() {
  const selection = window.getSelection?.();
  const text = selection?.toString?.().trim() || '';
  if (!text || text.length > 80) return '';
  const root = articleFindRoot();
  if (!root || !selection.rangeCount) return '';
  const node = selection.getRangeAt(0).commonAncestorContainer;
  return root.contains(node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement) ? text : '';
}

function renderArticleFindBar() {
  let bar = $('#articleFind');
  if (!bar) {
    bar = document.createElement('form');
    bar.id = 'articleFind';
    bar.className = 'article-find';
    bar.setAttribute('role', 'search');
    $('#content')?.appendChild(bar);
  }
  bar.innerHTML = `
    <input class="article-find-input" type="search" autocomplete="off" spellcheck="false" value="${esc(articleFindState.query)}" placeholder="${esc(t('article.find.placeholder'))}" aria-label="${esc(t('article.find.placeholder'))}">
    <span class="article-find-count" data-article-find-count></span>
    <button type="button" class="article-find-btn" data-find-prev aria-label="${esc(t('article.find.previous'))}" title="${esc(t('article.find.previous'))}">↶</button>
    <button type="button" class="article-find-btn" data-find-next aria-label="${esc(t('article.find.next'))}" title="${esc(t('article.find.next'))}">↷</button>
    <button type="button" class="article-find-btn" data-find-close aria-label="${esc(t('common.close'))}" title="${esc(t('common.close'))}">×</button>`;
  const input = bar.querySelector('.article-find-input');
  bar.onsubmit = (event) => {
    event.preventDefault();
    if (!articleFindState.composed) moveArticleFind(1);
  };
  input.addEventListener('input', () => {
    articleFindState.query = input.value;
    if (!articleFindState.composed) scheduleArticleFindRefresh({ resetIndex: true, scroll: true });
  });
  input.addEventListener('compositionstart', () => { articleFindState.composed = true; });
  input.addEventListener('compositionend', () => {
    articleFindState.composed = false;
    articleFindState.query = input.value;
    scheduleArticleFindRefresh({ resetIndex: true, scroll: true });
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229 || articleFindState.composed) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeArticleFind();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      moveArticleFind(event.shiftKey ? -1 : 1);
    }
  });
  bar.querySelector('[data-find-prev]')?.addEventListener('click', () => moveArticleFind(-1));
  bar.querySelector('[data-find-next]')?.addEventListener('click', () => moveArticleFind(1));
  bar.querySelector('[data-find-close]')?.addEventListener('click', () => closeArticleFind());
  applyFastTooltips(bar);
  return bar;
}

function updateArticleFindCounter() {
  const counter = $('#articleFind [data-article-find-count]');
  if (!counter) return;
  if (!articleFindState.query.trim()) {
    counter.textContent = '';
  } else if (!articleFindState.matches.length) {
    counter.textContent = t('article.find.noResults');
  } else {
    counter.textContent = `${articleFindState.activeIndex + 1}/${articleFindState.matches.length}`;
  }
  $('#articleFind [data-find-prev]')?.toggleAttribute('disabled', !articleFindState.matches.length);
  $('#articleFind [data-find-next]')?.toggleAttribute('disabled', !articleFindState.matches.length);
}

function applyArticleFindHighlights() {
  const { matches, activeIndex, highlighted } = articleFindState;
  if (!matches.length || !window.CSS?.highlights || typeof Highlight !== 'function') {
    clearArticleFindHighlights();
    return;
  }
  if (matches !== highlighted?.matches || activeIndex < highlighted.start || activeIndex >= highlighted.end) {
    const limit = window.TIDINGS_ARTICLE_FIND.HIGHLIGHT_LIMIT;
    const start = Math.max(0, Math.min(activeIndex - limit / 2, matches.length - limit));
    const end = Math.min(matches.length, start + limit);
    const visible = new Highlight();
    for (let i = start; i < end; i++) {
      const range = matches.rangeAt(i);
      if (range) visible.add(range);
    }
    CSS.highlights.set('article-find-match', visible);
    articleFindState.highlighted = { matches, start, end };
  }
  const active = matches.rangeAt(activeIndex);
  if (active) CSS.highlights.set('article-find-active', new Highlight(active));
  else CSS.highlights.delete('article-find-active');
}

function scrollToArticleFindMatch() {
  const active = articleFindState.matches.rangeAt?.(articleFindState.activeIndex);
  if (!active) return;
  const rect = active.getBoundingClientRect();
  const body = $('#contentBody');
  if (!body || !rect.width && !rect.height) return;
  const bodyRect = body.getBoundingClientRect();
  const target = body.scrollTop + rect.top - bodyRect.top - Math.max(48, body.clientHeight * 0.22);
  body.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
}

async function nativeArticleFindFallback(direction = 1) {
  if (!api?.findInPage) return;
  try {
    const result = await api.findInPage(articleFindState.query, {
      findNext: true,
      forward: direction >= 0
    });
    if (!window.CSS?.highlights && result?.matches) {
      articleFindState.matches = { length: result.matches };
      articleFindState.activeIndex = Math.max(0, (result.activeMatchOrdinal || 1) - 1);
      updateArticleFindCounter();
    }
  } catch {}
}

function refreshArticleFind(options = {}) {
  if (!articleFindState.open) return;
  const previous = articleFindState.activeIndex;
  articleFindState.matches = window.TIDINGS_ARTICLE_FIND.collect(articleFindRoot(), articleFindState.query);
  if (!articleFindState.matches.length) {
    articleFindState.activeIndex = -1;
  } else if (options.resetIndex || previous < 0) {
    articleFindState.activeIndex = 0;
  } else {
    articleFindState.activeIndex = Math.min(previous, articleFindState.matches.length - 1);
  }
  applyArticleFindHighlights();
  updateArticleFindCounter();
  if (options.scroll && articleFindState.activeIndex >= 0) scrollToArticleFindMatch();
  if (!window.CSS?.highlights && articleFindState.query.trim()) nativeArticleFindFallback(1);
}

function scheduleArticleFindRefresh(options = {}) {
  if (!articleFindState.open) return;
  if (articleFindState.frame) cancelAnimationFrame(articleFindState.frame);
  articleFindState.frame = requestAnimationFrame(() => {
    articleFindState.frame = 0;
    refreshArticleFind(options);
  });
}

function moveArticleFind(direction = 1) {
  if (!articleFindState.matches.length) {
    nativeArticleFindFallback(direction);
    return;
  }
  const total = articleFindState.matches.length;
  articleFindState.activeIndex = (articleFindState.activeIndex + direction + total) % total;
  applyArticleFindHighlights();
  updateArticleFindCounter();
  scrollToArticleFindMatch();
}

function openArticleFind() {
  if (!state.activeArticle || isMedia(state.view) || state.originalView || $('#settingsModal')?.classList.contains('open')) return false;
  articleFindState.open = true;
  articleFindState.composed = false;
  articleFindState.query = selectedContentText() || articleFindState.query || '';
  const bar = renderArticleFindBar();
  bar.classList.add('open');
  const input = bar.querySelector('.article-find-input');
  input.focus();
  input.select();
  refreshArticleFind({ resetIndex: true, scroll: !!articleFindState.query });
  return true;
}

function closeArticleFind() {
  articleFindState.open = false;
  articleFindState.query = '';
  articleFindState.matches = [];
  articleFindState.activeIndex = -1;
  if (articleFindState.frame) cancelAnimationFrame(articleFindState.frame);
  articleFindState.frame = 0;
  clearArticleFindHighlights();
  const clearPromise = api?.clearFindInPage?.();
  if (clearPromise?.catch) clearPromise.catch(() => {});
  $('#articleFind')?.remove();
}

function ensureReaderRail() {
  let rail = $('#readerRail');
  if (rail?.lang === currentLocale()) return rail;
  rail?.remove();
  rail = document.createElement('aside');
  rail.lang = currentLocale();
  rail.id = 'readerRail';
  rail.className = 'reader-rail';
  rail.setAttribute('aria-label', t('article.sections'));
  rail.innerHTML = `
    <div class="reader-toc" data-reader-toc>
      <div class="reader-toc-bars" data-reader-toc-bars></div>
      <div class="reader-toc-popover" data-reader-toc-popover role="listbox" aria-label="${esc(t('article.sections'))}"></div>
    </div>
    <div class="reader-progress" aria-live="polite">
      <span class="reader-progress-ring" data-reader-progress-ring></span>
      <span class="reader-progress-percent" data-reader-progress-percent>0%</span>
    </div>
    <button type="button" class="reader-back-top" data-reader-back-top>${esc(t('article.backTop'))}</button>`;
  rail.addEventListener('click', (event) => {
    const tocTarget = event.target.closest('[data-toc-index]');
    if (tocTarget) {
      scrollToReaderHeading(Number(tocTarget.dataset.tocIndex));
      tocTarget.blur?.();
      if (document.activeElement?.closest?.('[data-reader-toc]')) document.activeElement.blur();
      return;
    }
    if (event.target.closest('[data-reader-back-top]')) {
      $('#contentBody')?.scrollTo({ top: 0, behavior: 'auto' });
    }
  });
  $('#content')?.appendChild(rail);
  return rail;
}

function hideReaderRail() {
  $('#readerRail')?.classList.remove('visible');
  $('#readerRail')?.classList.remove('compact', 'full');
  $('#contentBody')?.classList.remove('has-reader-rail', 'reader-rail-reserved');
  if (readerNavigationState.frame) cancelAnimationFrame(readerNavigationState.frame);
  if (readerNavigationState.layoutFrame) cancelAnimationFrame(readerNavigationState.layoutFrame);
  if (readerNavigationState.railFrame) cancelAnimationFrame(readerNavigationState.railFrame);
  readerNavigationState.frame = 0;
  readerNavigationState.layoutFrame = 0;
  readerNavigationState.railFrame = 0;
  readerNavigationState.headings = [];
  readerNavigationState.headingTops = [];
  readerNavigationState.activeIndex = -1;
  readerNavigationState.percent = -1;
  readerNavigationState.contentId = '';
  readerPanel?.refresh();
}

function applyReaderRailLayout() {
  const rail = $('#readerRail');
  const body = $('#contentBody');
  const article = body?.querySelector('.cb-wrap');
  if (!rail?.classList.contains('visible') || !body || !article) return;

  const preference = ['auto', 'compact', 'full'].includes(settings().appearance?.readerProgressMode)
    ? settings().appearance.readerProgressMode
    : 'auto';
  // Articles share a fixed maximum width and stable scrollbar gutter. Only
  // the pane dimensions and reading mode affect the available side margin.
  let full = false;
  let reserve = false;
  if (preference !== 'compact' && $('#readerPanel').hidden) {
    let metrics = readerNavigationState.railMetrics;
    if (!metrics || metrics.reading !== state.reading || !state.contentResizeObserver) {
      body.classList.remove('reader-rail-reserved');
      metrics = {
        reading: state.reading,
        clearance: body.getBoundingClientRect().right - article.getBoundingClientRect().right,
        width: body.clientWidth
      };
      readerNavigationState.railMetrics = metrics;
    }
    reserve = metrics.clearance < 84 && preference === 'full' && metrics.width >= (state.reading ? 920 : 800);
    full = metrics.clearance >= 84 || reserve;
  }
  body.classList.toggle('reader-rail-reserved', reserve);
  const mode = full ? 'full' : 'compact';
  rail.classList.toggle('compact', mode === 'compact');
  rail.classList.toggle('full', mode === 'full');
  if (rail.dataset.mode !== mode) rail.dataset.mode = mode;
}

function scheduleReaderRailLayout() {
  readerNavigationState.railMetrics = null;
  if (readerNavigationState.railFrame) return;
  readerNavigationState.railFrame = requestAnimationFrame(() => {
    readerNavigationState.railFrame = 0;
    applyReaderRailLayout();
    scheduleReaderHeadingTopRefresh();
  });
}

function headingText(heading) {
  return String(heading.textContent || '').replace(/\s+/g, ' ').trim();
}

function refreshReaderOutline() {
  const content = appData.content?.[state.activeArticle];
  if (!content || content.isBrief || isMedia(state.view) || state.originalView) {
    hideReaderRail();
    return;
  }
  const rail = ensureReaderRail();
  rail.classList.add('visible');
  $('#contentBody')?.classList.add('has-reader-rail');
  readerNavigationState.contentId = content.id;
  readerNavigationState.headings = [];
  for (const node of document.querySelectorAll('#contentBody [data-reader-heading]')) {
    const title = headingText(node);
    if (!title) continue;
    readerNavigationState.headings.push({
      node, title, index: readerNavigationState.headings.length,
      level: Number(node.dataset.headingLevel || node.tagName.slice(1)) || 2
    });
  }
  const headings = readerNavigationState.headings;
  const bars = rail.querySelector('[data-reader-toc-bars]');
  const popover = rail.querySelector('[data-reader-toc-popover]');
  if (bars && (headings.length || bars.childElementCount)) {
    bars.innerHTML = headings.map((heading) => `
      <button type="button" class="reader-toc-bar" data-toc-index="${heading.index}" aria-label="${esc(heading.title)}">
        <span class="reader-toc-bar-fill"></span>
      </button>`).join('');
  }
  if (popover && (headings.length || !popover.firstElementChild?.classList.contains('reader-toc-empty'))) {
    popover.innerHTML = headings.length
      ? headings.map((heading) => `
        <button type="button" class="reader-toc-row" data-toc-index="${heading.index}" style="--toc-indent:${6 + Math.max(0, heading.level - 1) * 12}px">
          <span class="reader-toc-title"><span class="reader-toc-number">${String(heading.index + 1).padStart(2, '0')}</span>${esc(heading.title)}</span>
          <span class="reader-toc-level">${esc(t('article.headingLevel', { level: heading.level }))}</span>
        </button>`).join('')
      : `<div class="reader-toc-empty">${esc(t('article.sectionsEmpty'))}</div>`;
  }
  for (const heading of headings) {
    heading.bar = bars?.children[heading.index];
    heading.row = popover?.children[heading.index];
  }
  readerNavigationState.activeIndex = -1;
  readerNavigationState.percent = -1;
  readerPanel?.refresh();
  applyReaderRailLayout();
  refreshReaderHeadingTops();
  scheduleReaderNavigationUpdate();
}

function refreshReaderHeadingTops() {
  const body = $('#contentBody');
  const { headings } = readerNavigationState;
  if (!body || !headings.length) {
    readerNavigationState.headingTops = [];
    return;
  }
  const offset = body.scrollTop - body.getBoundingClientRect().top;
  readerNavigationState.headingTops = headings.map(({ node }) => node.getBoundingClientRect().top + offset);
}

function scheduleReaderHeadingTopRefresh() {
  if (readerNavigationState.layoutFrame) return;
  readerNavigationState.layoutFrame = requestAnimationFrame(() => {
    readerNavigationState.layoutFrame = 0;
    refreshReaderHeadingTops();
    scheduleReaderNavigationUpdate();
  });
}

function scrollToReaderHeading(index) {
  const heading = readerNavigationState.headings[index];
  const body = $('#contentBody');
  if (!heading?.node.isConnected || !body) return;
  if (readerNavigationState.headingTops.length !== readerNavigationState.headings.length) refreshReaderHeadingTops();
  const top = readerNavigationState.headingTops[index];
  body.scrollTo({ top: Math.max(0, top - 18), behavior: 'auto' });
}

function activeHeadingIndexForLine(tops, activationLine) {
  let low = 0;
  let high = tops.length - 1;
  let activeIndex = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (activationLine >= tops[mid]) {
      activeIndex = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return activeIndex;
}

function updateReaderNavigation() {
  const body = $('#contentBody');
  const rail = $('#readerRail');
  if (!body || !rail?.classList.contains('visible') || readerNavigationState.contentId !== state.activeArticle) return;
  const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
  const percent = maxScroll > 0 ? Math.max(0, Math.min(100, Math.round((body.scrollTop / maxScroll) * 100))) : 100;
  if (percent !== readerNavigationState.percent) {
    readerNavigationState.percent = percent;
    readerPanel?.setProgress(percent);
    const percentEl = rail.querySelector('[data-reader-progress-percent]');
    const ring = rail.querySelector('[data-reader-progress-ring]');
    if (percentEl) percentEl.textContent = `${percent}%`;
    if (ring) ring.style.setProperty('--read-progress', `${percent * 3.6}deg`);
    if (ring) ring.style.setProperty('--read-progress-percent', `${percent}%`);
    rail.querySelector('[data-reader-back-top]')?.classList.toggle('visible', percent > 8);
  }

  const headings = readerNavigationState.headings;
  if (!headings.length) return;
  if (readerNavigationState.headingTops.length !== headings.length) refreshReaderHeadingTops();
  const activationLine = body.scrollTop + body.clientHeight / 3;
  const tops = readerNavigationState.headingTops;
  const reachedEnd = percent === 100;
  const activeIndex = reachedEnd
    ? headings.length - 1
    : activeHeadingIndexForLine(tops, activationLine);
  let sectionProgress = 0;
  if (reachedEnd) {
    sectionProgress = 1;
  } else if (activeIndex >= 0) {
    const currentTop = tops[activeIndex];
    const nextTop = tops[activeIndex + 1] ?? body.scrollHeight;
    const total = Math.max(1, nextTop - currentTop);
    sectionProgress = Math.max(0, Math.min(1, (activationLine - currentTop) / total));
  }
  const previous = readerNavigationState.activeIndex;
  // Only crossed sections change state. Within one section just move the
  // progress bar, without querying or mutating the rest of a long outline.
  if (previous !== activeIndex) {
    readerNavigationState.activeIndex = activeIndex;
    readerPanel?.highlight(activeIndex);
    const last = Math.max(previous, activeIndex);
    for (let i = Math.max(0, Math.min(previous, activeIndex)); i <= last; i++) {
      const { bar, row } = headings[i];
      for (const item of [bar, row]) {
        if (!item) continue;
        item.classList.toggle('active', i === activeIndex);
        item.classList.toggle('done', i < activeIndex);
        if (i === activeIndex) item.setAttribute('aria-current', 'location');
        else item.removeAttribute('aria-current');
      }
      if (i !== activeIndex) bar?.style.removeProperty('--section-progress');
    }
  }
  if (activeIndex >= 0) {
    headings[activeIndex].bar?.style.setProperty('--section-progress', String(sectionProgress));
  }
}

function scheduleReaderNavigationUpdate() {
  if (readerNavigationState.frame) return;
  readerNavigationState.frame = requestAnimationFrame(() => {
    readerNavigationState.frame = 0;
    updateReaderNavigation();
    maybeMarkActiveArticleReadFromScroll();
  });
}

function maybeMarkActiveArticleReadFromScroll() {
  const body = $('#contentBody');
  const id = state.activeArticle;
  if (!body || !id || settings().general?.markReadRule !== 'scroll') return;
  if (body.scrollTop <= 160 || state.scrollReadEntryIds.has(id)) return;
  const content = appData.content?.[id];
  if (content?.isBrief || content?.read) return;
  state.scrollReadEntryIds.add(id);
  markRead(id, true, { silent: true, retainInUnreadList: true });
}

async function fallbackOriginalViewToSystemBrowser(failure = {}) {
  let entryId = String(failure.entryId || '');
  const activeEntryId = String(state.activeArticle || '');
  const activeUrl = safeHttpUrl(appData.content?.[activeEntryId]?.link || '');
  const failureUrl = safeHttpUrl(failure.url || '');
  if (state.originalView && activeEntryId && failureUrl && failureUrl === activeUrl) entryId = activeEntryId;
  if (!entryId || !state.originalView || activeEntryId !== entryId) return;
  if (state.originalFallbackEntryId === entryId) return;
  const originalUrl = safeHttpUrl(appData.content?.[entryId]?.link || '');
  if (!originalUrl) return;
  state.originalFallbackEntryId = entryId;
  state.originalView = false;
  renderContent();
  api?.recordOriginalViewFailure?.(entryId, {
    reason: failure.reason || 'unknown',
    detail: failure.detail || ''
  }).catch(() => {});
  const opened = await api?.openExternal?.(originalUrl).catch(() => ({ opened: false }));
  toast(
    t(opened?.opened ? 'toast.webviewOpenedExternal' : 'toast.webviewUnavailable'),
    opened?.opened ? 'info' : 'error'
  );
}

async function originalWebviewHasUsableContent(webview) {
  if (!webview?.executeJavaScript) return false;
  try {
    const probe = webview.executeJavaScript(`(() => {
      const body = document.body;
      if (!body) return false;
      const text = String(body.innerText || '').replace(/\\s+/g, ' ').trim();
      const visual = Array.from(body.querySelectorAll('img, video, canvas, svg, iframe, form, input, button'))
        .some((node) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 1 && rect.height > 1
            && style.display !== 'none'
            && style.visibility !== 'hidden'
            && style.opacity !== '0';
        });
      return text.length >= 12 || visual;
    })()`);
    return await Promise.race([
      probe.then(Boolean, () => false),
      new Promise((resolve) => setTimeout(() => resolve(false), ORIGINAL_VIEW_CONTENT_CHECK_TIMEOUT_MS))
    ]);
  } catch {
    return false;
  }
}

function audioDurationSeconds(value = '') {
  if (Number.isFinite(Number(value)) && Number(value) >= 0) return Number(value);
  const parts = String(value || '').split(':').map(Number);
  if (!parts.length || parts.some((part) => !Number.isFinite(part) || part < 0)) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function formatAudioTime(value) {
  const seconds = Math.max(0, Math.floor(Number(value) || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
    : `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function audioStreamUrl(content = {}) {
  const source = safeHttpUrl(content.audioUrl || '');
  if (!content.id || !source) return '';
  return `tidings-media://stream/${encodeURIComponent(content.id)}?url=${encodeURIComponent(source)}`;
}

function renderAudioPlayer(content) {
  if (content.viewType !== 'audio' || !audioStreamUrl(content)) return '';
  const duration = audioDurationSeconds(content.duration);
  return `<section class="audio-detail-player" data-audio-player data-audio-entry="${esc(content.id)}" aria-label="${esc(t('audio.player'))}">
    <button class="audio-skip" type="button" data-audio-seek="-15" title="${esc(t('audio.back15'))}" aria-label="${esc(t('audio.back15'))}">${ICONS.audioBack15}</button>
    <button class="audio-primary" type="button" data-audio-toggle title="${esc(t('audio.play'))}" aria-label="${esc(t('audio.play'))}">▶</button>
    <button class="audio-skip" type="button" data-audio-seek="15" title="${esc(t('audio.forward15'))}" aria-label="${esc(t('audio.forward15'))}">${ICONS.audioForward15}</button>
    <input class="audio-progress" type="range" min="0" max="${duration || 1}" value="0" step="1" data-audio-progress aria-label="${esc(t('audio.progress'))}">
    <span class="audio-time"><span data-audio-current>0:00</span><span aria-hidden="true"> / </span><span data-audio-duration>${esc(formatAudioTime(duration))}</span></span>
    <button class="audio-detail-download" type="button" data-audio-download title="${esc(t('audio.download'))}" aria-label="${esc(t('audio.download'))}">⇩</button>
  </section>`;
}

function audioEngine() {
  return $('#audioEngine');
}

function renderAudioDock() {
  const dock = $('#audioDock');
  if (!dock) return;
  cancelProxiedImageTasksWithin(dock);
  if (!audioSession) {
    dock.hidden = true;
    dock.innerHTML = '';
    return;
  }
  const cover = safeHttpUrl(audioSession.imageUrl || '');
  dock.hidden = false;
  dock.innerHTML = `<div class="audio-dock-summary" data-audio-player data-audio-entry="${esc(audioSession.entryId)}">
    <div class="audio-dock-cover">
      <span class="audio-dock-cover-fallback" aria-hidden="true"><span class="audio-cover-wave"><span></span><span></span><span></span><span></span><span></span></span></span>
      ${cover ? `<img data-proxy-src="${esc(cover)}" data-entry-id="${esc(audioSession.entryId)}" data-proxy-kind="thumbnail" data-priority="high" alt="">` : ''}
    </div>
    <div class="audio-dock-copy"><strong title="${esc(audioSession.title)}">${esc(audioSession.title)}</strong><span><span data-audio-current>0:00</span> · <span data-audio-duration>${esc(formatAudioTime(audioDurationSeconds(audioSession.duration)))}</span></span></div>
    <button class="audio-primary audio-dock-play" type="button" data-audio-toggle aria-label="${esc(t('audio.play'))}">▶</button>
    <input class="audio-progress audio-dock-progress" type="range" min="0" max="${audioDurationSeconds(audioSession.duration) || 1}" value="0" step="1" data-audio-progress aria-label="${esc(t('audio.progress'))}">
  </div>
  <div class="audio-dock-advanced">
    <button class="audio-skip" type="button" data-audio-seek="-15" aria-label="${esc(t('audio.back15'))}">${ICONS.audioBack15}</button>
    <button class="audio-skip" type="button" data-audio-seek="15" aria-label="${esc(t('audio.forward15'))}">${ICONS.audioForward15}</button>
    <label><span>${esc(t('audio.speed'))}</span><select data-audio-rate aria-label="${esc(t('audio.speed'))}">${window.TIDINGS_PLAYBACK.RATES.map((rate) => `<option value="${rate}"${rate === (audioEngine()?.playbackRate || 1) ? ' selected' : ''}>${rate}×</option>`).join('')}</select></label>
    <button class="audio-mute" type="button" data-audio-mute aria-label="${esc(t('audio.mute'))}">${ICONS.audioVolume}</button>
    <input class="audio-volume" type="range" min="0" max="1" value="${audioEngine()?.volume ?? 1}" step="0.05" data-audio-volume aria-label="${esc(t('audio.volume'))}">
    <button type="button" data-audio-download aria-label="${esc(t('audio.download'))}">⇩</button>
    <button type="button" data-audio-original aria-label="${esc(t('audio.openOriginal'))}">↗</button>
    <button type="button" data-audio-close aria-label="${esc(t('audio.closePlayer'))}">×</button>
  </div>`;
  wireAudioControls(dock);
  wireMediaImages(dock);
  syncAudioControls();
}

function syncAudioControls() {
  const engine = audioEngine();
  if (!engine) return;
  const duration = Number.isFinite(engine.duration) ? engine.duration : audioDurationSeconds(audioSession?.duration);
  const current = Number.isFinite(engine.currentTime) ? engine.currentTime : 0;
  document.querySelectorAll('[data-audio-player]').forEach((player) => {
    const active = player.dataset.audioEntry === audioSession?.entryId;
    const playerDuration = active ? duration : audioDurationSeconds(appData.content?.[player.dataset.audioEntry]?.duration);
    const playerCurrent = active ? current : playbackHistory.position(player.dataset.episodeKey, playerDuration);
    player.querySelectorAll('[data-audio-toggle]').forEach((button) => {
      const playing = active && !engine.paused && !engine.ended;
      const icon = playing ? '❚❚' : '▶';
      const title = playing ? t('audio.pause') : (playerCurrent > 0
        ? t('audio.resume', { time: formatAudioTime(playerCurrent) }) : t('audio.play'));
      if (button.textContent !== icon) button.textContent = icon;
      if (button.title !== title) {
        button.title = title;
        button.setAttribute('aria-label', title);
      }
    });
    player.querySelectorAll('[data-audio-progress]').forEach((range) => {
      range.max = String(Math.max(1, playerDuration || 0));
      range.value = String(Math.min(playerDuration || 0, playerCurrent));
      range.style.setProperty('--audio-progress', `${playerDuration ? (playerCurrent / playerDuration) * 100 : 0}%`);
    });
    player.querySelectorAll('[data-audio-current]').forEach((node) => { node.textContent = formatAudioTime(playerCurrent); });
    player.querySelectorAll('[data-audio-duration]').forEach((node) => { node.textContent = formatAudioTime(playerDuration); });
  });
  document.querySelectorAll('[data-audio-rate]').forEach((select) => { select.value = String(engine.playbackRate || 1); });
  document.querySelectorAll('[data-audio-volume]').forEach((range) => { range.value = String(engine.volume); });
  document.querySelectorAll('[data-audio-mute]').forEach((button) => {
    const muted = engine.muted || engine.volume === 0;
    if (button.dataset.muted === String(muted)) return;
    button.dataset.muted = String(muted);
    button.innerHTML = muted ? ICONS.audioMuted : ICONS.audioVolume;
    button.setAttribute('aria-label', t(muted ? 'audio.unmute' : 'audio.mute'));
  });
}

function isCurrentEpisode(content) {
  return audioSession?.entryId === content?.id && audioSession?.audioUrl === content?.audioUrl;
}

function saveAudioProgress() {
  const engine = audioEngine();
  if (!audioSession?.initialized || !engine || engine.error) return;
  playbackHistory.save(audioSession.key, engine.ended ? 0 : engine.currentTime, engine.duration);
  audioSession.lastSavedAt = performance.now();
}

function initializeAudioPosition() {
  const session = audioSession;
  const engine = audioEngine();
  if (!session || session.initialized || session.key === null
      || engine.readyState < HTMLMediaElement.HAVE_METADATA) return;
  session.initialized = true;
  const position = session.seekTo ?? playbackHistory.position(session.key, engine.duration);
  if (position || session.offset) {
    const end = Number.isFinite(engine.duration) ? engine.duration : Infinity;
    engine.currentTime = Math.max(0, Math.min(end, position + session.offset));
  }
  syncAudioControls();
}

async function activateAudio(content, { play = true } = {}) {
  const engine = audioEngine();
  const streamUrl = audioStreamUrl(content);
  if (!engine || !streamUrl) return;
  if (!isCurrentEpisode(content)) {
    saveAudioProgress();
    engine.pause();
    const session = {
      entryId: content.id,
      id: content.id,
      title: content.title || viewLabel('audio'),
      link: content.link || '',
      imageUrl: content.imageUrl || '',
      audioUrl: content.audioUrl,
      duration: content.duration || '',
      initialized: false,
      key: null,
      seekTo: null,
      offset: 0,
      lastSavedAt: performance.now()
    };
    audioSession = session;
    engine.src = streamUrl;
    engine.load();
    engine.playbackRate = playbackHistory.rate;
    renderAudioDock();
    window.TIDINGS_PLAYBACK.episodeKey(session.id, session.audioUrl).then((key) => {
      if (audioSession !== session) return;
      session.key = key;
      initializeAudioPosition();
    });
  }
  const session = audioSession;
  if (play) {
    try { await engine.play(); } catch (error) {
      if (audioSession === session && error.name !== 'AbortError' && !engine.error) toast(t('audio.loadFailed'), 'error');
    }
  }
  syncAudioControls();
}

async function toggleAudio(content) {
  const engine = audioEngine();
  if (!isCurrentEpisode(content) || engine.paused) return activateAudio(content);
  engine.pause();
}

async function seekAudio(content, offsetSeconds, absolute = null) {
  if (!content) return;
  if (!isCurrentEpisode(content)) await activateAudio(content, { play: false });
  const engine = audioEngine();
  if (!engine || !isCurrentEpisode(content)) return;
  // One queued seek per episode instead of listeners which could apply an
  // old episode's offset to a subsequent source after a slow metadata load.
  if (!audioSession.initialized) {
    if (absolute !== null) {
      audioSession.seekTo = absolute;
      audioSession.offset = 0;
    }
    audioSession.offset += offsetSeconds;
    return;
  }
  const duration = Number.isFinite(engine.duration) ? engine.duration : audioDurationSeconds(content.duration);
  engine.currentTime = Math.max(0, Math.min(duration || Infinity, (absolute ?? engine.currentTime) + offsetSeconds));
  syncAudioControls();
}

async function downloadAudio(entryId = audioSession?.entryId) {
  if (!entryId || !api?.downloadAudio || audioDownloadBusy) return;
  audioDownloadBusy = true;
  try {
    const result = await run(t('audio.downloading'), () => api.downloadAudio(entryId));
    toast(t(result?.canceled ? 'audio.downloadCanceled' : 'audio.downloaded'), result?.canceled ? 'info' : 'success');
  } finally {
    audioDownloadBusy = false;
  }
}

function wireAudioControls(root) {
  const rootEntryId = root.matches?.('[data-audio-entry]')
    ? root.dataset.audioEntry
    : root.querySelector('[data-audio-entry]')?.dataset.audioEntry;
  const rootContent = appData.content?.[rootEntryId]
    || (audioSession?.entryId === rootEntryId ? audioSession : null);
  root.querySelectorAll('[data-audio-player]').forEach((player) => {
    const content = appData.content?.[player.dataset.audioEntry] || (audioSession?.entryId === player.dataset.audioEntry ? audioSession : null);
    if (content) {
      window.TIDINGS_PLAYBACK.episodeKey(content.id, content.audioUrl).then((key) => {
        if (!player.isConnected) return;
        player.dataset.episodeKey = key;
        syncAudioControls();
      });
    }
    player.querySelector('[data-audio-toggle]')?.addEventListener('click', () => content && toggleAudio(content));
    player.querySelectorAll('[data-audio-progress]').forEach((range) => range.addEventListener('input', () => {
      seekAudio(content, 0, Number(range.value) || 0).catch(() => toast(t('audio.loadFailed'), 'error'));
    }));
  });
  root.querySelectorAll('[data-audio-seek]').forEach((button) => button.addEventListener('click', () => {
    seekAudio(rootContent, Number(button.dataset.audioSeek)).catch(() => toast(t('audio.loadFailed'), 'error'));
  }));
  root.querySelectorAll('[data-audio-download]').forEach((button) => button.addEventListener('click', () => downloadAudio(root.querySelector('[data-audio-entry]')?.dataset.audioEntry || audioSession?.entryId)));
  root.querySelectorAll('[data-audio-rate]').forEach((select) => select.addEventListener('change', () => {
    playbackHistory.setRate(Number(select.value));
    audioEngine().defaultPlaybackRate = playbackHistory.rate;
    audioEngine().playbackRate = playbackHistory.rate;
  }));
  root.querySelectorAll('[data-audio-volume]').forEach((range) => range.addEventListener('input', () => {
    audioEngine().volume = Number(range.value);
    if (audioEngine().volume > 0) audioEngine().muted = false;
  }));
  root.querySelectorAll('[data-audio-mute]').forEach((button) => button.addEventListener('click', () => { audioEngine().muted = !audioEngine().muted; }));
  root.querySelector('[data-audio-original]')?.addEventListener('click', () => {
    const url = safeHttpUrl(audioSession?.link || '');
    if (url) api?.openExternal(url);
  });
  root.querySelector('[data-audio-close]')?.addEventListener('click', () => {
    const engine = audioEngine();
    saveAudioProgress();
    engine.pause();
    engine.removeAttribute('src');
    engine.load();
    audioSession = null;
    renderAudioDock();
    syncAudioControls();
  });
}

function wireAudioEngine() {
  const engine = audioEngine();
  if (!engine || engine.dataset.wired === '1') return;
  engine.dataset.wired = '1';
  engine.defaultPlaybackRate = playbackHistory.rate;
  engine.playbackRate = playbackHistory.rate;
  engine.addEventListener('loadedmetadata', initializeAudioPosition);
  engine.addEventListener('timeupdate', () => {
    if (!audioSession || engine.readyState < HTMLMediaElement.HAVE_METADATA) return;
    if (performance.now() - audioSession.lastSavedAt >= 10000) saveAudioProgress();
    const second = Math.floor(engine.currentTime);
    if (second === audioSession.lastSecond) return;
    audioSession.lastSecond = second;
    syncAudioControls();
  });
  for (const event of ['pause', 'seeked', 'ended']) engine.addEventListener(event, saveAudioProgress);
  window.addEventListener('pagehide', saveAudioProgress);
  ['loadedmetadata', 'durationchange', 'play', 'pause', 'ratechange', 'volumechange', 'ended'].forEach((eventName) => {
    engine.addEventListener(eventName, syncAudioControls);
  });
  engine.addEventListener('error', () => {
    if (audioSession && engine.error) toast(t('audio.loadFailed'), 'error');
  });
}

function renderContent() {
  if (typeof invalidateArticleNotes === 'function') invalidateArticleNotes();
  closeImageViewer({ restoreFocus: false });
  const body = $('#contentBody');
  const app = $('#app');
  const renderToken = ++state.contentRenderToken;
  if (state.readerScrollRestore && (
    state.readerScrollRestore.entryId !== state.activeArticle
    || isMedia(state.view)
    || state.originalView
  )) state.readerScrollRestore = null;
  syncBackgroundImageScope(currentListScopeKey());
  cancelProxiedImageTasksWithin(body);
  releaseStaleProxiedImageTasks();
  api?.cancelImageRequests?.({
    lane: 'article',
    activeGeneration: `article:${renderToken}`
  }).catch(() => {});
  scheduleListThumbnailLoads(0);
  if (state.briefReturnContext && state.briefReturnContext.entryId !== state.activeArticle) {
    state.briefReturnContext = null;
  }
  if (!state.showRadar) state.radarHistoryOpen = false;
  app?.classList.remove('brief-detail');
  app?.classList.remove('radar-history-open');
  readerPanel?.restoreLayout(!!state.activeArticle && !isMedia(state.view));
  body.classList.remove('original-mode');
  if (state.view !== 'videos') detachVideoPlayer();
  if (state.view === 'videos') {
    closeArticleFind();
    hideReaderRail();
    renderMediaHead(viewLabel('videos'));
    renderVideos(body);
    return;
  }
  if (state.view === 'pictures') {
    closeArticleFind();
    hideReaderRail();
    renderMediaHead(viewLabel('pictures'));
    renderPictures(body);
    return;
  }

  resetMediaVirtualState(body);
  restoreContentHead();
  const content = state.showNotes && noteUi.source?.entryId === state.activeArticle
    ? noteUi.source.article : appData.content?.[state.activeArticle];
  const pending = pendingRadarItem(state.view);
  if (pending && state.activeArticle === pending.id) {
    app?.classList.add('brief-detail');
    renderArticleToolbar(null);
    $('#contentActions')?.querySelectorAll('button').forEach((button) => { button.disabled = true; });
    $('#contentTitle').textContent = pending.title;
    $('#contentTitle').setAttribute('title', pending.title);
    renderBriefGeneratingState(state.view);
    renderAssistant();
    return;
  }
  if (!content) {
    renderArticleToolbar(null);
    const item = state.listVirtualItemById.get(state.activeArticle);
    const title = item?.title || '';
    $('#contentTitle').textContent = title;
    if (title) $('#contentTitle').setAttribute('title', title);
    else $('#contentTitle').removeAttribute('title');
    body.innerHTML = state.activeArticle
      ? `<div class="placeholder">${esc(t('common.loading'))}</div>`
      : `<div class="placeholder reader-empty">${uiIcon('book', 40)}<p>${esc(t('content.placeholder'))}</p></div>`;
    closeArticleFind();
    hideReaderRail();
    renderAssistant();
    return;
  }

  renderArticleToolbar(content);
  $('#contentTitle').textContent = content.title;
  $('#contentTitle').setAttribute('title', content.title || '');

  if (content.isBrief) {
    app?.classList.add('brief-detail');
    app?.classList.toggle('radar-history-open', state.radarHistoryOpen);
    closeArticleFind();
    hideReaderRail();
    renderBriefContent(body, content);
    renderAssistant();
    return;
  }

  if (state.originalView) {
    const originalUrl = safeHttpUrl(content.link);
    if (!originalUrl) {
      state.originalView = false;
      $('#btnOriginal')?.classList.remove('on');
      toast(t('toast.noOriginalView'), 'error');
    } else {
      closeArticleFind();
      hideReaderRail();
      body.classList.add('original-mode');
      const existingOriginalWebview = body.querySelector('webview.original-webview');
      if (existingOriginalWebview?.dataset.originalEntryId === content.id
          && existingOriginalWebview.dataset.originalUrl === originalUrl) {
        renderAssistant();
        return;
      }
      body.innerHTML = `
        <div class="original-reader">
          <div class="original-toolbar">
            <div><strong>${esc(t('article.originalTitle'))}</strong><span>${esc(originalUrl)}</span></div>
            <button class="usage-btn" id="btnBackReader">${esc(t('article.backReader'))}</button>
          </div>
          <div class="original-stage">
            <div class="original-loading" data-original-loading role="status">
              <span class="original-loading-spinner" aria-hidden="true"></span>
              <span>${esc(t('article.originalLoading'))}</span>
            </div>
            <webview class="original-webview" data-original-entry-id="${esc(content.id)}" data-original-url="${esc(originalUrl)}" partition="persist:tidings-original-view" src="${esc(originalUrl)}" allowpopups="false" webpreferences="contextIsolation=yes,nodeIntegration=no,sandbox=yes"></webview>
          </div>
        </div>`;
      const originalWebview = body.querySelector('webview.original-webview');
      const originalLoading = body.querySelector('[data-original-loading]');
      let originalViewSettled = false;
      let originalViewCheck = null;
      let originalLoadTimer = 0;
      const settleOriginalView = () => {
        if (originalViewSettled) return;
        originalViewSettled = true;
        clearTimeout(originalLoadTimer);
        originalLoading?.classList.add('hidden');
      };
      const markOriginalViewUsable = async () => {
        if (originalViewSettled) return true;
        if (!originalViewCheck) {
          originalViewCheck = originalWebviewHasUsableContent(originalWebview)
            .finally(() => { originalViewCheck = null; });
        }
        const usable = await originalViewCheck;
        if (!usable || originalViewSettled) return usable;
        settleOriginalView();
        return true;
      };
      const scheduleOriginalTimeout = (timeoutMs, detail) => {
        clearTimeout(originalLoadTimer);
        originalLoadTimer = setTimeout(() => {
          if (originalViewSettled) return;
          originalViewSettled = true;
          fallbackOriginalViewToSystemBrowser({ entryId: content.id, reason: 'timeout', detail });
        }, timeoutMs);
      };
      scheduleOriginalTimeout(ORIGINAL_VIEW_INITIAL_TIMEOUT_MS, 'initial');
      $('#btnBackReader')?.addEventListener('click', () => {
        originalViewSettled = true;
        clearTimeout(originalLoadTimer);
        state.originalView = false;
        renderContent();
      });
      originalWebview?.addEventListener('dom-ready', () => { markOriginalViewUsable(); });
      originalWebview?.addEventListener('did-finish-load', async () => {
        const usable = await markOriginalViewUsable();
        if (!usable && !originalViewSettled) {
          fallbackOriginalViewToSystemBrowser({ entryId: content.id, reason: 'blank', detail: 'finished-without-content' });
        }
      }, { once: true });
      originalWebview?.addEventListener('did-navigate', (event) => {
        const status = Number(event.httpResponseCode);
        if (status >= 200 && status < 300 && !originalViewSettled) {
          scheduleOriginalTimeout(ORIGINAL_VIEW_DOCUMENT_TIMEOUT_MS, 'document-2xx');
        }
      });
      originalWebview?.addEventListener('did-fail-load', (event) => {
        if (event.isMainFrame === false || event.errorCode === -3) return;
        fallbackOriginalViewToSystemBrowser({
          entryId: content.id,
          reason: 'load',
          detail: `${event.errorCode || ''}:${event.errorDescription || ''}`
        });
      });
      originalWebview?.addEventListener('render-process-gone', (event) => {
        fallbackOriginalViewToSystemBrowser({ entryId: content.id, reason: 'renderer', detail: event.reason || '' });
      });
      renderAssistant();
      return;
    }
  }

  const translated = state.translated;
  const translating = state.translating.has(content.id) || content.translationStatus === 'running';
  const titleTrans = content.titleTrans || (translated && translating ? t('article.translationPending') : '');
  const titleHtml = `<span class="cb-title-main">${esc(content.title)}</span>${translated && titleTrans
    ? `<span class="trans-line ${content.titleTrans ? '' : 'pending'}" data-trans-title>${esc(titleTrans)}</span>`
    : ''}`;

  const blocks = content.body || [];
  const startIndex = articleLeadCount(blocks);
  const leadHtml = startIndex ? renderBodyBlocks(blocks.slice(0, startIndex), {
    translated, translating, contentId: content.id
  }) : '';

  const summaryBusy = state.summaryDrafts.has(content.id);
  const aiBody = renderSummaryValue(content.id, content.ai, { buttonId: 'btnAiSummary', buttonClass: 'ai-link' });
  const aiCard = content.canAi === false ? '' : `
    <div class="ai-card">
      <div class="ai-head"><span>✦</span> ${esc(t('article.aiSummaryTitle'))}</div>
      <div class="ai-inner ${content.ai || summaryBusy ? 'has-content' : 'is-action'} ${summaryBusy ? 'is-loading' : ''}" data-summary-entry="${esc(content.id)}" data-summary-kind="article" aria-busy="${summaryBusy}"><div class="ai-badge ${summaryBusy ? 'is-loading' : ''}">AI</div>
        <div class="ai-text" data-summary-content>${aiBody}</div></div>
    </div>`;
  const fullTextNote = articleFetchStatusMarkup(content);
  const articleSource = content.source || state.listVirtualItemById.get(content.id)?.source;
  const translationNote = translated && (translating || content.translationStatus === 'partial')
    ? '<div class="content-note" data-translation-note></div>' : '';
  const briefReturn = state.briefReturnContext?.entryId === content.id
    ? `<button class="brief-return-button" id="btnReturnToBrief" type="button">${esc(t('brief.backToRadar'))}</button>`
    : '';

  body.innerHTML = `
    <div class="cb-wrap" data-entry-id="${esc(content.id)}">
      <div class="cb-title">${titleHtml}</div>
      <div class="cb-meta">${articleSource ? `<span class="cb-source">${esc(articleSource)}</span>` : ''}<span class="cb-date">${esc(content.date)}</span>${fullTextNote}${briefReturn}</div>
      ${translationNote}
      ${renderAudioPlayer(content)}
      ${aiCard}
      <div class="cb-body ${translated ? 'translated' : ''}" data-article-body>${blocks.length ? leadHtml : `<p>${esc(t(content.bodyExpected === false ? 'article.titleOnly' : 'article.emptySummary'))}</p>`}</div>
      <div data-article-comments>${renderForumComments(content)}</div>
    </div>`;

  if (translationNote) updateTranslationNote(body.querySelector('[data-translation-note]'), content, translating);
  const summary = $('#btnAiSummary');
  if (summary) summary.addEventListener('click', generateSummary);
  $('#btnReturnToBrief')?.addEventListener('click', returnToBrief);
  wireAudioControls(body);
  syncAudioControls();
  wireMarkdownLinks(body);
  wireContentLinks(body);
  wireArticleImages(body);
  wireForumDiagnosticActions(body);
  if (blocks.length) renderArticleBodyProgressively(body, content, blocks, { translated, translating, startIndex, token: renderToken });
  else {
    refreshReaderOutline();
    scheduleArticleFindRefresh({ preserveIndex: true });
    afterPaint(() => restoreReaderScrollAfterRender(content.id, renderToken));
  }
  renderAssistant();
}

function renderBodyBlocks(blocks = [], options = {}) {
  let imageIndex = Number(options.imageStartIndex) || 0;
  const eagerImageCount = options.eagerImageCount === undefined
    ? 2
    : Math.max(0, Number(options.eagerImageCount) || 0);
  const startIndex = Number(options.startIndex) || 0;
  return (blocks || []).map((block, offset) => {
    const blockIndex = startIndex + offset;
    const transText = block.en || (options.translated && options.translating && isTextBlock(block) ? t('article.translationPending') : '');
    const transLine = options.translated && transText ? `<span class="trans-line ${block.en ? '' : 'pending'}" data-trans-block="${blockIndex}">${esc(transText)}</span>` : '';
    const richHtml = block.html ? sanitizeRichHtml(block.html, { contentId: options.contentId }) : '';
    if (isEscapedImagePlaceholder(block.zh || block.html || richHtml)) return '';
    const richCodeText = richHtml ? codeTextFromRichHtml(richHtml) : '';
    if (richCodeText && ['p', 'html', 'pre'].includes(block.t)) return `${renderCodeBlock(richCodeText, block.lang || '')}${transLine}`;
    const fencedCode = ['p', 'quote', 'html'].includes(block.t) ? renderTextWithMarkdownCodeFences(block.zh || '', { lead: block.lead, transLine }) : '';
    if (fencedCode) return fencedCode;
    if (block.t === 'actions') {
      const links = (Array.isArray(block.items) ? block.items : []).map((item) => {
        const url = safeHttpUrl(item?.url || '');
        const labelKey = {
          pdf: 'article.actionViewPdf',
          publication: 'article.actionViewPublication',
          source: 'article.actionViewSource'
        }[item?.role];
        if (!url || !labelKey) return '';
        return `<a class="article-action-link" href="${esc(url)}">${esc(t(labelKey))}<span aria-hidden="true">↗</span></a>`;
      }).filter(Boolean);
      return links.length
        ? `<nav class="article-action-links" aria-label="${esc(t('article.relatedLinks'))}">${links.join('')}</nav>`
        : '';
    }
    if (block.t === 'img') {
      const src = safeHttpUrl(block.src || '');
      if (!src) return '';
      const currentTheme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
      if (block.theme && block.theme !== currentTheme) return '';
      const eager = imageIndex < eagerImageCount;
      const fetchPriority = eager ? 'high' : 'auto';
      const taskPriority = eager ? 'high' : 'foreground';
      const width = Number(block.width) > 0 ? Number(block.width) : 0;
      const height = Number(block.height) > 0 ? Number(block.height) : 0;
      const ratio = width && height ? `${width} / ${height}` : '16 / 9';
      imageIndex += 1;
      const referrer = safeHttpUrl(appData.content?.[options.contentId || state.activeArticle]?.link || '');
      return `<figure class="article-image-frame is-loading" style="aspect-ratio:${ratio}"><img class="article-image" data-src="${esc(src)}" data-entry-id="${esc(options.contentId || state.activeArticle)}" data-referrer="${esc(referrer)}" data-priority="${taskPriority}" crossorigin="anonymous" loading="${eager ? 'eager' : 'lazy'}" decoding="async" fetchpriority="${fetchPriority}"${width ? ` width="${width}"` : ''}${height ? ` height="${height}"` : ''} alt=""></figure>`;
    }
    if (block.t === 'quote') return `<blockquote>${richHtml || esc(block.zh)}${transLine}</blockquote>`;
    if (isHeadingBlock(block)) {
      const level = Math.max(1, Math.min(6, Number(String(block.t).slice(1)) || 2));
      return `<h${level} id="article-heading-${blockIndex}" data-reader-heading data-heading-level="${level}">${richHtml || esc(block.zh)}${transLine}</h${level}>`;
    }
    if (block.t === 'list') return `<div class="rich-list">${richHtml || `<p>${esc(block.zh)}</p>`}${transLine}</div>`;
    if (block.t === 'table') return `<div class="rich-table">${richHtml || `<p>${esc(block.zh)}</p>`}${transLine}</div>`;
    if (block.t === 'html') return `<div class="rich-block ${block.lead ? 'lead' : ''}">${richHtml || esc(block.zh)}${transLine}</div>`;
    if (block.t === 'pre') return `${renderCodeBlock(block.zh || codeTextFromRichHtml(richHtml) || '', block.lang || '')}${transLine}`;
    return `<p class="${block.lead ? 'lead' : ''}">${richHtml || esc(block.zh)}${transLine}</p>`;
  }).join('');
}

function renderForumComments(content) {
  const attachment = content.attachments?.forumComments || null;
  const comments = attachment?.comments || [];
  const status = attachment?.status || '';
  if (!content.isSocial) return '';
  const loading = state.commentEnriching.has(content.id);
  const diagnosticButton = status === 'failed' && (attachment?.errorCode || attachment?.error)
    ? `<button type="button" class="content-note-action" data-copy-entry-diagnostic data-entry-id="${esc(content.id)}" data-attachment-key="forumComments">${esc(t('error.copyDiagnostic'))}</button>`
    : '';
  if (!attachment && !loading) return '';
  if (comments.length) {
    const statusText = loading
      ? t('forum.syncing')
      : (status === 'failed' ? t('forum.syncFailed') : t('forum.inOrder'));
    return `
    <div class="forum-comments">
      <div class="forum-comments-head"><span>${esc(t('forum.comments'))} ${comments.length}</span><div class="forum-comments-status"><em>${esc(statusText)}</em>${diagnosticButton}</div></div>
      ${comments.map((comment, index) => `
        <article class="forum-comment">
          <div class="forum-comment-meta">
            <strong>#${esc(comment.floor || index + 1)} ${esc(comment.author || t('forum.anonymous'))}</strong>
            ${comment.publishedAt ? `<span>${esc(comment.publishedAt)}</span>` : ''}
          </div>
          <div class="forum-comment-body">${renderBodyBlocks(comment.body || [], { contentId: content.id, eagerImageCount: 0 }) || `<p>${esc(comment.text || '')}</p>`}</div>
        </article>`).join('')}
    </div>`;
  }
  if (loading) {
    return `<div class="forum-comments"><div class="forum-comments-head"><span>${esc(t('forum.comments'))}</span><em>${esc(t('forum.syncing'))}</em></div></div>`;
  }
  if (status === 'failed') {
    const failure = attachment.errorCode
      ? errorText({ code: attachment.errorCode, message: attachment.error || attachment.errorCode })
      : t('error.generic');
    return `<div class="forum-comments"><div class="forum-comments-head"><span>${esc(t('forum.comments'))}</span><em>${esc(t('forum.syncFailed'))}</em></div><div class="content-note warn"><span>${esc(t('forum.fetchFailed', { error: failure }))}</span>${diagnosticButton}</div></div>`;
  }
  if (!comments.length) {
    return `<div class="forum-comments"><div class="forum-comments-head"><span>${esc(t('forum.comments'))}</span><em>${esc(t('forum.noComments'))}</em></div></div>`;
  }
}

function renderBriefContent(body, content) {
  const linked = renderBriefMarkdown(content.markdown || '', content.references || [], content.id);
  const stats = content.stats || {};
  const prefs = content.preferencesSnapshot || {};
  const focus = listSettingText(prefs.focusTopics) || t('brief.defaultStrategy');
  const muted = listSettingText(prefs.mutedTopics) || t('brief.none');
  const historyCount = currentRadarItems(content.view || state.view).filter((item) => !item.isGenerating).length;
  body.innerHTML = `
    <div class="cb-wrap brief-wrap">
      <div class="brief-hero">
        <div class="brief-kicker">${esc(t('radar.source', { view: content.viewLabel || briefViewLabel(content.view || 'articles') }))}</div>
        <div class="brief-title">${esc(content.title)}</div>
        <div class="brief-meta">
          <span>${esc(content.date)}</span>
          <span>${esc(briefScanText(stats))}</span>
        </div>
        <div class="brief-actions">
          <button class="usage-btn filled" id="btnCopyBrief">${esc(t('brief.copyMarkdown'))}</button>
          <button class="usage-btn" id="btnRegenerateBrief">${esc(t('brief.regenerate'))}</button>
          <button class="brief-history-entry" id="btnBriefHistory" type="button" aria-controls="listBody" aria-expanded="${state.radarHistoryOpen ? 'true' : 'false'}">${esc(t('brief.history', { count: historyCount }))}</button>
        </div>
      </div>
      <div class="brief-overview">
        <strong>${esc(t('brief.prefSnapshot'))}</strong>
        <span>${esc(t('brief.focus', { value: focus }))}</span>
        <span>${esc(t('brief.muted', { value: muted }))}</span>
      </div>
      <div class="brief-markdown">${linked}</div>
    </div>`;
  body.querySelector('.brief-markdown .md-content > h2:first-child')?.remove();
  body.querySelectorAll('.brief-markdown .md-content > h3').forEach((heading) => {
    const label = heading.textContent.trim();
    if (/^(?:核心动向|Key Signals)$/i.test(label)) heading.classList.add('brief-signal-heading');
    else if (/^(?:重点主题|Key Themes)$/i.test(label)) heading.classList.add('brief-theme-heading');
    else if (/^(?:值得细看|Worth Reading|Worth a Closer Look)$/i.test(label)) heading.classList.add('brief-worth-heading');
    else if (/^(?:快速扫过|Quick Scan)$/i.test(label)) heading.classList.add('brief-quick-heading');
  });
  body.querySelectorAll('.brief-markdown .md-content > h4').forEach((heading) => {
    const label = heading.textContent.trim();
    if (/(?:风险|安全|漏洞|合规|Risk|Security|Vulnerabil|Compliance)/i.test(label)) heading.classList.add('brief-topic-risk');
    else if (/(?:技术|工程|模型|基础设施|Agent|Tool|Engineering|Model|Infrastructure)/i.test(label)) heading.classList.add('brief-topic-tech');
    else if (/(?:产品|研究|生态|市场|Product|Research|Ecosystem|Market)/i.test(label)) heading.classList.add('brief-topic-product');
  });
  body.querySelectorAll('[data-brief-ref]').forEach((button) => {
    button.addEventListener('click', async () => {
      try {
        await openBriefReferenceInReader(button.dataset.briefId, button.dataset.briefRef);
      } catch {
        toast(t('brief.referenceUnavailable'), 'error');
      }
    });
  });
  $('#btnCopyBrief')?.addEventListener('click', () => copyBriefMarkdown(content));
  $('#btnRegenerateBrief')?.addEventListener('click', () => regenerateBrief(content));
  $('#btnBriefHistory')?.addEventListener('click', () => {
    const nextOpen = !state.radarHistoryOpen;
    if (nextOpen && !state.showRadar) {
      state.showRadar = true;
      state.showFavorites = false;
  state.showNotes = false;
      state.activeFeedId = '';
      state.activeCategoryId = '';
      renderViewMeta();
      renderFeeds();
      renderList();
    }
    state.radarHistoryOpen = nextOpen;
    $('#app')?.classList.toggle('radar-history-open', state.radarHistoryOpen);
    if (nextOpen && state.listVirtualActive) renderVirtualListWindow(true);
    const button = $('#btnBriefHistory');
    button?.setAttribute('aria-expanded', state.radarHistoryOpen ? 'true' : 'false');
  });
  wireMarkdownLinks(body);
  applyFastTooltips(body);
}

async function openBriefReferenceInReader(briefId, referenceNumber) {
  const originContent = appData.content?.[briefId];
  const originScrollTop = $('#contentBody')?.scrollTop || 0;
  const target = await api?.openBriefReference(briefId, referenceNumber);
  const entryId = String(target?.entryId || '').trim();
  if (!entryId) throw new Error('BRIEF_REFERENCE_NOT_FOUND');

  state.view = target.view === 'x' ? 'x' : 'articles';
  state.showRadar = false;
  state.showFavorites = false;
  state.showNotes = false;
  state.activeFeedId = '';
  state.activeCategoryId = '';
  state.translated = false;
  state.originalView = false;
  resetUnreadListRetention();
  await loadArticleListPage({ reset: true });

  const section = appData.articles?.[state.view];
  if (!section) throw new Error('BRIEF_REFERENCE_NOT_FOUND');
  if (target.item) {
    section.items = [target.item, ...(section.items || []).filter((item) => item.id !== entryId)];
    if (settings().general?.hideRead && target.item.unread === false) state.unreadRetainedReadIds.add(entryId);
  }
  const detail = await articleDetails().load(entryId, api.getEntryDetail);
  if (!detail?.id) throw new Error('BRIEF_REFERENCE_NOT_FOUND');
  rebuildRuntimeIndex();
  state.briefReturnContext = {
    briefId,
    entryId,
    view: originContent?.view === 'x' ? 'x' : 'articles',
    scrollTop: originScrollTop,
    radarHistoryOpen: state.radarHistoryOpen
  };
  state.radarHistoryOpen = false;
  state.activeArticle = entryId;
  $('#app').classList.remove('media');
  renderAll();
  openArticle(entryId, { preserveBriefReturn: true });
}

async function returnToBrief() {
  const context = state.briefReturnContext;
  if (!context?.briefId || context.entryId !== state.activeArticle) return;
  state.briefReturnContext = null;
  state.view = context.view === 'x' ? 'x' : 'articles';
  state.showRadar = true;
  state.showFavorites = false;
  state.showNotes = false;
  state.activeFeedId = '';
  state.activeCategoryId = '';
  state.translated = false;
  state.originalView = false;
  state.radarHistoryOpen = !!context.radarHistoryOpen;
  resetUnreadListRetention();
  const brief = currentRadarItems(state.view).find((item) => item.id === context.briefId);
  if (!brief) {
    state.radarHistoryOpen = false;
    toast(t('brief.returnUnavailable'), 'error');
    renderAll();
    return;
  }
  if (!appData.content?.[context.briefId]) {
    const detail = await articleDetails().load(context.briefId, api.getEntryDetail);
    if (!detail?.id) {
      state.radarHistoryOpen = false;
      toast(t('brief.returnUnavailable'), 'error');
      renderAll();
      return;
    }
  }
  state.activeArticle = context.briefId;
  $('#app')?.classList.remove('media');
  renderAll();
  requestAnimationFrame(() => {
    const body = $('#contentBody');
    if (body && state.activeArticle === context.briefId) body.scrollTop = Math.max(0, context.scrollTop || 0);
  });
}

function briefReferenceSource(reference = {}) {
  const source = String(reference.source || '').trim();
  if (source) return source.slice(0, 32);
  try {
    return new URL(String(reference.link || '')).hostname.replace(/^www\./i, '').slice(0, 32);
  } catch {
    return t('brief.unknownSource');
  }
}

function renderBriefMarkdown(markdown = '', references = [], briefId = '') {
  let inCodeFence = false;
  const prepared = cleanBriefMarkdown(markdown).split('\n').map((line) => {
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      return line;
    }
    if (inCodeFence) return line;
    return line.split(/(`+[^`]*`+)/g).map((part, index) => {
      if (index % 2 === 1) return part;
      return part.replace(/\[(\d+)\](?!\()/g, (full, num) => {
        const ref = references.find((item) => String(item.ref) === String(num));
        return ref ? `TIDINGSREF${num}TOKEN` : full;
      });
    }).join('');
  }).join('\n');
  const html = renderMarkdown(prepared);
  const withReferences = html.replace(/TIDINGSREF(\d+)TOKEN/g, (full, num) => {
    const ref = references.find((item) => String(item.ref) === String(num));
    if (!ref) return full;
    const title = String(ref.title || briefReferenceSource(ref));
    const source = briefReferenceSource(ref);
    const openLabel = t('brief.openOriginalReference', { number: num, title });
    const canOpenOriginal = /^https?:\/\//i.test(String(ref.link || ''));
    const sourceLabel = `${openLabel} · ${source}`;
    return `<span class="brief-ref-actions"><button class="brief-ref-link" data-brief-ref="${esc(num)}" data-brief-id="${esc(briefId)}" title="${esc(sourceLabel)}" aria-label="${esc(sourceLabel)}"${canOpenOriginal ? '' : ' disabled'}>[${esc(num)}]</button></span>`;
  });
  return withReferences.replace(
    /(?:<span class="brief-ref-actions">[\s\S]*?<\/span>\s*){2,}/g,
    (cluster) => `<span class="brief-ref-cluster">${cluster.trim()}</span>`
  );
}

function removeMarkdownSection(markdown = '', titlePattern) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const kept = [];
  let skipping = false;
  let skipLevel = 0;
  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].replace(/[#\s]+$/g, '').trim();
      if (skipping && level <= skipLevel) skipping = false;
      if (!skipping && titlePattern.test(title)) {
        skipping = true;
        skipLevel = level;
        continue;
      }
    }
    if (!skipping) kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function cleanBriefMarkdown(markdown = '') {
  const withoutRedundantCitationWord = String(markdown || '')
    .replace(/\[((?:\d+\s*[,，、]\s*)+\d+)\]/g, (_full, group) => group
      .split(/\s*[,，、]\s*/)
      .filter(Boolean)
      .map((ref) => `[${ref}]`)
      .join(' '))
    .replace(/引用\s*(?=\[\d+\])/g, '')
    .replace(/\b(?:citation|reference)s?\s*(?=\[\d+\])/gi, '')
    .replace(/\]\s*[,，、]\s*\[(?=\d+\])/g, '] [')
    .replace(/\]\s*\[(?=\d+\])/g, '] [')
    .replace(/([。；])\s*(?:可直接核实的事实|事实|有边界的编辑判断|编辑判断|判断)\s*[:：]\s*/g, '$1')
    .replace(/^((?:[-*]|\d+[.)])\s+)(?:可直接核实的事实|事实|有边界的编辑判断|编辑判断|判断|引用)\s*[:：]\s*/gm, '$1')
    .replace(/^>\s*((?:[-*]|\d+[.)])\s+)/gm, '$1');
  const withoutOverview = removeMarkdownSection(withoutRedundantCitationWord, /^(一句话概览|One[- ]line Overview)$/i);
  const withoutCoverage = removeMarkdownSection(withoutOverview, /^(本次覆盖|Coverage)$/i);
  return removeMarkdownSection(withoutCoverage, /^(引用来源|Reference Sources)$/i);
}

function mediaViewTip(title) {
  if (title === viewLabel('videos')) return t('media.videoTip');
  return t('media.pictureTip');
}

function renderMediaHead(title) {
  const head = $('#contentHead');
  const unreadLabel = settings().general?.hideRead ? t('actions.showAll') : t('actions.unreadOnly');
  const tip = mediaViewTip(title);
  head.innerHTML = `
    <span class="mh-title-wrap"><span class="mh-title">${esc(title)}</span><button class="media-tip-btn" aria-label="${esc(t('media.classificationAria', { title }))}" data-tooltip="${esc(tip)}">i</button></span>
    <div class="list-actions">
      <button class="icon-btn lg" title="${esc(t('actions.refreshFeeds'))}" aria-label="${esc(t('actions.refreshFeeds'))}" data-tooltip="${esc(t('actions.refreshFeeds'))}" id="btnRefreshMedia"><svg viewBox="0 0 24 24" width="18" height="18"><path d="M20 11a8 8 0 1 0-.5 4" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/><path d="M20 4v5h-5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      <button class="icon-btn lg ai-brief-btn media-ai-brief-btn" title="${esc(briefButtonTooltip())}" aria-label="${esc(briefButtonTooltip())}" data-tooltip="${esc(briefButtonTooltip())}" id="btnUnreadBriefMedia"><span>AI</span></button>
      <button class="icon-btn lg" title="${esc(unreadLabel)}" aria-label="${esc(unreadLabel)}" data-tooltip="${esc(unreadLabel)}" id="btnUnreadMedia"><svg viewBox="0 0 24 24" width="18" height="18"><circle cx="12" cy="12" r="5.5" stroke="currentColor" stroke-width="2" fill="none"/></svg></button>
      <button class="icon-btn lg" title="${esc(t('actions.markAllRead'))}" aria-label="${esc(t('actions.markAllRead'))}" data-tooltip="${esc(t('actions.markAllRead'))}" id="btnMarkAllReadMedia"><svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 12.5l5 5L20 6.5" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
    </div>`;
  updateUnreadButtonState($('#btnUnreadMedia'));
  updateRefreshButtons();
  $('#btnRefreshMedia')?.addEventListener('click', refreshAll);
  $('#btnUnreadBriefMedia')?.addEventListener('click', generateUnreadBrief);
  $('#btnUnreadMedia')?.addEventListener('click', () => {
    resetUnreadListRetention();
    saveSettings({ general: { hideRead: !settings().general?.hideRead } });
  });
  $('#btnMarkAllReadMedia')?.addEventListener('click', async () => {
    if (!isMedia(state.view)) return;
    const ids = visibleMediaItems(appData[state.view] || []).filter((item) => item.unread).map((item) => item.id);
    await markCurrentQueryRead(mediaListQuerySpec(), ids);
  });
}

function restoreContentHead() {
  if (savedHead) {
    $('#contentHead').innerHTML = savedHead;
    savedHead = null;
  }
}

function resetMediaVirtualState(body) {
  state.mediaVirtualItems = [];
  state.mediaVirtualActive = false;
  state.mediaVirtualRange = '';
  state.mediaVirtualVisibleRange = '';
  state.mediaVirtualPool = [];
  state.mediaVirtualStart = -1;
  state.mediaVirtualLayout = '';
  body?.classList.remove('is-media-virtual');
}

function mediaVirtualMetrics(body, type, itemCount) {
  const gap = type === 'videos' ? 16 : 14;
  const availableWidth = Math.max(240, (body.clientWidth || 960) - 48);
  const columns = type === 'videos'
    ? Math.max(1, Math.floor((availableWidth + gap) / (230 + gap)))
    : Math.max(1, Math.min(4, Math.floor((availableWidth + gap) / (180 + gap))));
  const cardWidth = (availableWidth - gap * (columns - 1)) / columns;
  const rowHeight = type === 'videos'
    ? Math.ceil(cardWidth * 9 / 16 + 82)
    : Math.ceil(cardWidth * 3 / 4 + 70);
  return {
    type,
    columns,
    gap,
    rowHeight,
    paddingTop: 22,
    paddingBottom: 80,
    totalRows: Math.ceil(itemCount / columns)
  };
}

function mediaCardRenderKey(fields = []) {
  return fields.map((field) => String(field ?? '')).join('\u0001');
}

// A new thumbnail gets a new element so an older request cannot write to
// the recycled card. Changes to labels or read state keep the loaded image.
let mediaThumbnailTemplate;
function makeMediaThumbnail(id, source, alt) {
  if (!mediaThumbnailTemplate) {
    const image = document.createElement('img');
    image.loading = 'lazy';
    image.decoding = 'async';
    image.fetchPriority = 'high';
    image.dataset.proxyKind = 'thumbnail';
    image.dataset.priority = 'scope';
    mediaThumbnailTemplate = image;
  }
  const image = mediaThumbnailTemplate.cloneNode();
  image.dataset.proxySrc = source || '';
  image.dataset.entryId = id;
  image.alt = alt || '';
  return image;
}

function patchMediaLabel(card, item, renderKey) {
  if (!card.dataset.renderKey) {
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
  }
  card.dataset.renderKey = renderKey;
  card.setAttribute('aria-label', item.title);
  card.classList.toggle('unread', !!item.unread);
  const row = card.querySelector('.media-title-row');
  const dot = row.querySelector('.media-unread-dot');
  if (item.unread && !dot) {
    const badge = document.createElement('span');
    badge.className = 'media-unread-dot';
    badge.setAttribute('aria-label', t('article.unread'));
    row.prepend(badge);
  } else if (!item.unread) dot?.remove();
  row.lastElementChild.textContent = item.title;
}

function patchVideoCard(card, video) {
  const renderKey = mediaCardRenderKey([
    video.id,
    video.unread ? 1 : 0,
    video.title,
    video.author,
    video.time,
    video.dur,
    video.thumb
  ]);
  if (card.dataset.renderKey === renderKey) return;
  const image = card.querySelector('img');
  if (!image || image.dataset.entryId !== video.id || image.dataset.proxySrc !== (video.thumb || '')) {
    if (card.dataset.renderKey) cancelProxiedImageTasksWithin(card);
    if (!image) {
      card.className = 'video-card';
      card.innerHTML = '<div class="video-thumb"><span class="video-dur"></span></div>'
        + '<div class="video-meta"><div class="media-title-row"><div class="video-title"></div></div>'
        + '<div class="video-sub"><span class="vfav">▶</span><span></span></div></div>';
    }
    const thumbnail = makeMediaThumbnail(video.id, video.thumb, '');
    if (image) image.replaceWith(thumbnail);
    else card.querySelector('.video-thumb').prepend(thumbnail);
  }
  card.dataset.videoId = video.id;
  patchMediaLabel(card, video, renderKey);
  card.querySelector('.video-dur').textContent = video.dur || '▶';
  card.querySelector('.video-sub').lastElementChild.textContent = `${video.author || ''} · ${video.time || ''}`;
}

function patchPictureCard(card, picture) {
  const renderKey = mediaCardRenderKey([
    picture.id,
    picture.unread ? 1 : 0,
    picture.title,
    picture.author,
    picture.src
  ]);
  if (card.dataset.renderKey === renderKey) return;
  const image = card.querySelector('img');
  if (!image || image.dataset.entryId !== picture.id || image.dataset.proxySrc !== (picture.src || '')) {
    if (card.dataset.renderKey) cancelProxiedImageTasksWithin(card);
    if (!image) {
      card.className = 'pic-card';
      card.innerHTML = '<div class="pic-meta"><div class="media-title-row"><div class="pic-title"></div></div>'
        + '<div class="pic-author"></div></div>';
    }
    const thumbnail = makeMediaThumbnail(picture.id, picture.src, picture.title);
    if (image) image.replaceWith(thumbnail);
    else card.prepend(thumbnail);
  } else image.alt = picture.title || '';
  card.dataset.pictureId = picture.id;
  patchMediaLabel(card, picture, renderKey);
  card.querySelector('.pic-author').textContent = picture.author || '';
}

async function loadMediaImage(element, signal) {
  if (!element || element.dataset.proxyLoading === '1' || element.dataset.proxyLoaded === '1') return;
  const source = safeHttpUrl(element.dataset.proxySrc || element.dataset.proxyBackground || element.dataset.proxyPoster || '');
  const entryId = element.dataset.entryId || '';
  if (!source || !entryId || !api?.fetchImage) return;
  const kind = element.dataset.proxyKind || (element.tagName === 'IMG' ? 'thumbnail' : 'cover');
  const sourceAttribute = element.dataset.proxySrc !== undefined
    ? 'proxySrc'
    : (element.dataset.proxyBackground !== undefined ? 'proxyBackground' : 'proxyPoster');
  const cacheKey = `${kind}:${source}`;
  const cache = imageDataUrlCache;
  const foreground = isForegroundImage(element);
  const generation = backgroundImageGeneration;
  const requestScope = foreground
    ? `article:${state.contentRenderToken}`
    : `scope:${generation}`;
  const loadToken = `${generation}:${entryId}:${source}`;
  const isCurrent = () => document.contains(element)
    && (foreground || generation === backgroundImageGeneration)
    && (kind !== 'thumbnail' || (
      element.dataset.entryId === entryId
      && element.dataset[sourceAttribute] === source
      && element.dataset.proxyLoadToken === loadToken
    ));
  element.dataset.proxyLoading = '1';
  if (kind === 'thumbnail') element.dataset.proxyLoadToken = loadToken;
  try {
    if (kind === 'thumbnail') {
      const streamUrl = protocolImageUrl(entryId, source, `scope:${generation}`, 'scope');
      const loaded = await loadProtocolThumbnailImage(
        element,
        streamUrl,
        () => element.dataset.proxyLoadToken === loadToken,
        isCurrent,
        `thumbnail:${entryId}:${source}`,
        signal
      );
      if (!loaded) return;
      element.dataset.proxyLoadedEntryId = entryId;
      element.dataset.proxyLoadedSource = source;
      element.dataset.proxyLoaded = '1';
      delete element.dataset.proxyFailed;
      element.classList.remove('image-load-failed');
      element.removeAttribute('title');
      return;
    }
    let dataUrl = cache.get(cacheKey);
    if (!dataUrl) {
      let finalError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const result = await api.fetchImage(source, {
            entryId,
            timeoutMs: 12000,
            maxBytes: 8 * 1024 * 1024,
            requestId: `${requestScope}:${imageRequestSequence += 1}`
          });
          dataUrl = result?.dataUrl || '';
          if (!dataUrl) throw new Error('MEDIA_PROXY_FAILED');
          break;
        } catch (error) {
          finalError = error;
          if (attempt > 0 || !isTransientImageError(error) || !isCurrent()) break;
          await new Promise((resolve) => window.setTimeout(resolve, ARTICLE_IMAGE_RETRY_DELAY_MS));
        }
      }
      if (!dataUrl) throw finalError || new Error('MEDIA_PROXY_FAILED');
      cache.set(cacheKey, dataUrl);
    }
    if (!document.contains(element)) return;
    if (element.dataset.proxyPoster !== undefined) {
      element.poster = dataUrl;
    } else if (element.dataset.proxyBackground !== undefined) {
      element.style.backgroundImage = `url("${dataUrl}")`;
    } else {
      element.src = dataUrl;
    }
    element.dataset.proxyLoaded = '1';
    delete element.dataset.proxyFailed;
    element.classList.remove('image-load-failed');
    element.removeAttribute('title');
  } catch (error) {
    if (document.contains(element)) {
      if (kind === 'thumbnail') {
        element.removeAttribute('src');
        element.style.removeProperty('visibility');
      }
      element.dataset.proxyFailed = '1';
      element.classList.add('image-load-failed');
      element.title = t('img.error');
      element._tidingsDiagnostic = error?.diagnostic || '';
    }
  } finally {
    delete element.dataset.proxyLoading;
  }
}

function wireMediaImages(root = document) {
  root.querySelectorAll?.('[data-proxy-src], [data-proxy-background], [data-proxy-poster]').forEach((element) => {
    if (element.dataset.proxyWired === '1') return;
    element.dataset.proxyWired = '1';
    element.addEventListener('click', (event) => {
      if (element.dataset.proxyFailed !== '1') return;
      event.preventDefault();
      event.stopPropagation();
      delete element.dataset.proxyFailed;
      delete element.dataset.proxyLoaded;
      enqueueProxiedImage(element, loadMediaImage);
    });
    observeProxiedImage(element, loadMediaImage);
  });
}

function renderMediaVirtualWindow(force = false) {
  if (!state.mediaVirtualActive || !isMedia(state.view)) return;
  const body = $('#contentBody');
  const windowEl = body?.querySelector('.media-virtual-window');
  const spacer = body?.querySelector('.media-virtual-spacer');
  if (!body || !windowEl || !spacer) return;
  const items = state.mediaVirtualItems;
  const type = state.view;
  const metrics = mediaVirtualMetrics(body, type, items.length);
  const scrollTop = body.scrollTop;
  const viewportHeight = Math.max(1, body.clientHeight);
  const totalHeight = metrics.paddingTop + metrics.totalRows * metrics.rowHeight + metrics.paddingBottom;
  const nearEnd = scrollTop + viewportHeight >= totalHeight - metrics.rowHeight * 3;
  const firstVisibleRow = Math.max(0, Math.floor((scrollTop - metrics.paddingTop) / metrics.rowHeight));
  // A partially scrolled row and both overscan margins must fit even at 4K.
  const poolRows = Math.ceil(viewportHeight / metrics.rowHeight) + 1 + MEDIA_VIRTUAL_OVERSCAN_ROWS * 2;
  const poolSize = Math.min(items.length, Math.max(MEDIA_VIRTUAL_POOL_SIZE, poolRows * metrics.columns));
  const maxStart = Math.max(0, Math.ceil((items.length - poolSize) / metrics.columns) * metrics.columns);
  const layout = `${type}:${metrics.columns}:${metrics.rowHeight}`;
  const visibleStart = Math.max(0, (firstVisibleRow - MEDIA_VIRTUAL_OVERSCAN_ROWS) * metrics.columns);
  const visibleEndRow = Math.ceil(
    (scrollTop + viewportHeight - metrics.paddingTop) / metrics.rowHeight
  ) + MEDIA_VIRTUAL_OVERSCAN_ROWS;
  const visibleEnd = Math.min(items.length, Math.max(0, visibleEndRow) * metrics.columns);
  const visibleRange = `${visibleStart}:${visibleEnd}`;
  const currentStart = state.mediaVirtualStart;
  const currentEnd = Math.min(items.length, currentStart + poolSize);
  const canKeepWindow = !force
    && state.mediaVirtualLayout === layout
    && currentStart >= 0
    && visibleStart >= currentStart
    && visibleEnd <= currentEnd;
  const start = canKeepWindow
    ? currentStart
    : Math.min(Math.floor(visibleStart / metrics.columns) * metrics.columns, maxStart);
  const end = Math.min(items.length, start + poolSize);
  const range = `${layout}:${start}:${end}:${poolSize}`;
  state.mediaVirtualStart = start;
  state.mediaVirtualLayout = layout;
  const visibleRangeChanged = visibleRange !== state.mediaVirtualVisibleRange;
  state.mediaVirtualVisibleRange = visibleRange;
  if (!force && range === state.mediaVirtualRange) {
    if (visibleRangeChanged) scheduleVisibleFeedScopeSync(0);
    return nearEnd;
  }
  state.mediaVirtualRange = range;
  spacer.style.height = `${totalHeight}px`;
  windowEl.style.setProperty('--media-columns', String(metrics.columns));
  windowEl.style.setProperty('--media-gap', `${metrics.gap}px`);
  windowEl.style.setProperty('--media-row-height', `${metrics.rowHeight}px`);
  windowEl.style.transform = `translateY(${metrics.paddingTop + Math.floor(start / metrics.columns) * metrics.rowHeight}px)`;
  if (!force && currentStart >= 0) {
    rotateVirtualPool(windowEl, state.mediaVirtualPool, start - currentStart, poolSize);
  }
  resizeVirtualPool(windowEl, state.mediaVirtualPool, poolSize, type === 'videos' ? 'article' : 'div');
  state.mediaVirtualPool.forEach((card, slot) => {
    const item = items[start + slot];
    if (!item || start + slot >= end) {
      if (!card.hidden) {
        cancelProxiedImageTasksWithin(card);
        card.hidden = true;
        card.replaceChildren();
        delete card.dataset.renderKey;
        delete card.dataset.videoId;
        delete card.dataset.pictureId;
      }
      return;
    }
    if (card.hidden) card.hidden = false;
    if (type === 'videos') patchVideoCard(card, item);
    else patchPictureCard(card, item);
  });
  wireMediaImages(windowEl);
  scheduleVisibleFeedScopeSync(0);
  // On a very large display a whole page may fit without a scroll event.
  if (force && totalHeight <= viewportHeight && state.mediaListPage.nextCursor != null) scheduleMediaVirtualRender();
  return nearEnd;
}

async function maybeLoadNextMediaPage() {
  if (!state.mediaVirtualActive || state.mediaListPage.loading || state.mediaListPage.nextCursor === null) return;
  const view = state.view;
  await loadMediaListPage();
  if (state.view !== view || !state.mediaVirtualActive) return;
  state.mediaVirtualItems = visibleMediaItems(view === 'videos' ? (appData.videos || []) : (appData.pictures || []));
  state.mediaVirtualRange = '';
  renderMediaVirtualWindow(true);
}

function scheduleMediaVirtualRender() {
  if (!state.mediaVirtualActive || state.mediaVirtualFrame) return;
  state.mediaVirtualFrame = requestAnimationFrame(() => {
    state.mediaVirtualFrame = 0;
    if (renderMediaVirtualWindow()) maybeLoadNextMediaPage().catch(() => {});
  });
}

function wireMediaGridDelegation(body) {
  if (!body || body.dataset.mediaDelegation === '1') return;
  body.dataset.mediaDelegation = '1';
  body.addEventListener('click', (event) => {
    if (!isMedia(state.view) || event.target.closest('.media-open, .video-watch, .pic-detail')) return;
    if (state.view === 'videos') {
      const card = event.target.closest('.video-card[data-video-id]');
      if (!card || !body.contains(card)) return;
      state.videoListScrollTop = body.scrollTop;
      state.activeVideo = card.dataset.videoId;
      markRead(state.activeVideo, true, { silent: true, retainInUnreadList: true }).then(() => renderFeeds());
      renderVideos(body);
      return;
    }
    const card = event.target.closest('.pic-card[data-picture-id]');
    if (!card || !body.contains(card)) return;
    state.activePicture = card.dataset.pictureId;
    markRead(state.activePicture, true, { silent: true, retainInUnreadList: true }).then(() => renderFeeds());
    renderPictures(body);
  });
  body.addEventListener('keydown', (event) => {
    if (!isMedia(state.view) || (event.key !== 'Enter' && event.key !== ' ')) return;
    const card = event.target.closest('.video-card[data-video-id], .pic-card[data-picture-id]');
    if (!card || event.target !== card || !body.contains(card)) return;
    event.preventDefault();
    event.stopPropagation();
    card.click();
  });
}

function renderMediaGrid(body, items, type) {
  wireMediaGridDelegation(body);
  if (items.length <= MEDIA_VIRTUAL_THRESHOLD) {
    resetMediaVirtualState(body);
    const videos = type === 'videos';
    const grid = document.createElement('div');
    grid.className = videos ? 'video-grid' : 'pic-grid';
    for (const item of items) {
      const card = document.createElement(videos ? 'article' : 'div');
      if (videos) patchVideoCard(card, item);
      else patchPictureCard(card, item);
      grid.appendChild(card);
    }
    body.replaceChildren(grid);
    wireMediaImages(grid);
    scheduleVisibleFeedScopeSync(0);
    return;
  }
  state.mediaVirtualItems = items;
  state.mediaVirtualActive = true;
  state.mediaVirtualRange = '';
  state.mediaVirtualVisibleRange = '';
  state.mediaVirtualPool = [];
  state.mediaVirtualStart = -1;
  state.mediaVirtualLayout = '';
  body.classList.add('is-media-virtual');
  body.innerHTML = `<div class="media-virtual-spacer"></div><div class="media-virtual-window ${type === 'videos' ? 'video-grid' : 'pic-grid'}"></div>`;
  renderMediaVirtualWindow(true);
}

function detachVideoPlayer() {
  state.detachPlayerResize?.();
  state.detachPlayerResize = null;
}

function renderVideos(body) {
  detachVideoPlayer();
  const videos = visibleMediaItems(appData.videos || []);
  if (!videos.length) {
    clearVisibleFeedScope();
    resetMediaVirtualState(body);
    body.innerHTML = renderMediaProblems('videos', t('media.emptyVideos'));
    wireMediaEmptyState(body, 'videos');
    return;
  }
  const active = videos.find((video) => video.id === state.activeVideo);
  if (active) {
    clearVisibleFeedScope();
    resetMediaVirtualState(body);
    body.innerHTML = renderVideoWatch(active);
    body.scrollTop = 0;
    wireMediaImages(body);
    bindVideoPlayerActions(body);
    body.querySelector('#videoClose')?.addEventListener('click', () => {
      state.activeVideo = '';
      state.videoRestoreScrollTop = state.videoListScrollTop;
      renderVideos(body);
    });
    return;
  }

  renderMediaGrid(body, videos, 'videos');
  if (state.videoRestoreScrollTop !== null) {
    const scrollTop = state.videoRestoreScrollTop;
    state.videoRestoreScrollTop = null;
    requestAnimationFrame(() => { body.scrollTop = scrollTop; });
  }
}

function bindVideoPlayerActions(body) {
  body.querySelectorAll('.player-cover').forEach((cover) => cover.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const videoId = button.closest('.video-watch')?.dataset.videoId;
    if (videoId) {
      await markRead(videoId, true, { silent: true, retainInUnreadList: true });
      renderFeeds();
    }
    const embedUrl = button.dataset.embedUrl;
    const url = button.dataset.openUrl;
    if (embedUrl) {
      const separator = embedUrl.includes('?') ? '&' : '?';
      const src = /autoplay=/.test(embedUrl) ? embedUrl : `${embedUrl}${separator}autoplay=1`;
      mountPlayerWebview(button, src);
      return;
    }
    if (url) api?.openExternal(url);
  }));
  body.querySelectorAll('.player-frame video').forEach((video) => video.addEventListener('play', async (event) => {
    const videoId = event.currentTarget.closest('.video-watch')?.dataset.videoId;
    if (!videoId) return;
    await markRead(videoId, true, { silent: true, retainInUnreadList: true });
    renderFeeds();
  }, { once: true }));
  body.querySelectorAll('.media-open').forEach((button) => button.addEventListener('click', (event) => {
    event.stopPropagation();
    api?.openExternal(event.currentTarget.dataset.url);
  }));
}

function renderVideoWatch(video) {
  return `
    <section class="video-watch" data-video-id="${esc(video.id)}">
      <div class="video-watch-head">
        <button class="video-watch-close" id="videoClose" title="${esc(t('video.close'))}" aria-label="${esc(t('video.close'))}">✕</button>
      </div>
      <div class="video-watch-stage">${renderVideoFrame(video)}</div>
      <div class="video-watch-meta">
        <div class="video-watch-copy">
          <h2>${esc(video.title)}</h2>
          <p><span class="vfav">▶</span>${esc(video.author)} · ${esc(video.time)}</p>
        </div>
        <div class="video-watch-side">
          <div class="video-expanded-actions">
            <button class="usage-btn media-open" data-url="${esc(video.url)}">${esc(t('video.openOriginal'))}</button>
          </div>
          ${video.subtitles?.length
            ? `<details open><summary>${esc(t('video.subtitles'))}</summary><pre class="subtitle-box">${esc(video.subtitles[0].text)}</pre></details>`
            : `<div class="subtitle-empty">${esc(t('video.noSubtitles'))}</div>`}
        </div>
      </div>
    </section>`;
}

function renderVideoFrame(video) {
  const directVideo = /\.(mp4|webm|ogg|ogv|m4v)(\?|#|$)/i.test(video.url || '');
  const frame = video.embedUrl
    ? `<button class="player-cover" data-embed-url="${esc(video.embedUrl)}" data-entry-id="${esc(video.id)}" data-proxy-background="${esc(video.thumb)}" data-priority="high" data-title="${esc(video.title)}" title="${esc(t('video.play'))}"><span>▶</span></button>`
    : (directVideo
      ? `<video controls preload="metadata" src="${esc(mediaProxyUrl(video))}" data-entry-id="${esc(video.id)}" data-proxy-poster="${esc(video.thumb || '')}" data-priority="high"></video>`
      : `<button class="player-cover player-cover-only" data-open-url="${esc(video.url || '')}" data-entry-id="${esc(video.id)}" data-proxy-background="${esc(video.thumb || '')}" data-priority="high" title="${esc(t('video.openOriginal'))}"><span>▶</span></button>`);
  return `<div class="video-inline-player"><div class="player-frame">${frame}</div></div>`;
}

function mediaProxyUrl(video = {}) {
  const source = safeHttpUrl(video.url || '');
  if (!source || !video.id) return '';
  return `tidings-media://stream/${encodeURIComponent(video.id)}?url=${encodeURIComponent(source)}`;
}

function syncPlayerWebviewSize(webview) {
  const frame = webview.closest('.player-frame');
  if (!frame) return;
  const rect = frame.getBoundingClientRect();
  const width = Math.max(320, Math.round(rect.width));
  const height = Math.max(180, Math.round(rect.height));
  webview.setAttribute('width', String(width));
  webview.setAttribute('height', String(height));
  webview.style.display = 'inline-flex';
  webview.style.width = `${width}px`;
  webview.style.height = `${height}px`;
}

function webviewValidationErrorKey(code = '') {
  if (code === 'WEBVIEW_TARGET_BLOCKED') return 'toast.webviewBlocked';
  if (code === 'WEBVIEW_TARGET_MISMATCH') return 'toast.webviewTargetMismatch';
  return 'toast.webviewValidationUnavailable';
}

async function mountPlayerWebview(button, src) {
  const entryId = button.closest('.video-watch')?.dataset.videoId || '';
  const validation = api?.validateWebviewTarget
    ? await api.validateWebviewTarget(entryId, 'embed', src).catch(() => ({ allowed: false }))
    : { allowed: false };
  if (!button.isConnected || state.activeVideo !== entryId) return;
  if (!validation?.allowed) {
    toast(t(webviewValidationErrorKey(validation?.code)), 'error');
    return;
  }
  const frame = button.closest('.player-frame');
  const rect = frame?.getBoundingClientRect();
  const width = Math.max(320, Math.round(rect?.width || 960));
  const height = Math.max(180, Math.round(rect?.height || 540));
  button.outerHTML = `<webview class="player-webview" src="${esc(src)}" width="${width}" height="${height}" style="display:inline-flex;width:${width}px;height:${height}px;" allowpopups="false" webpreferences="contextIsolation=yes,nodeIntegration=no,sandbox=yes"></webview>`;
  const webview = frame?.querySelector('webview.player-webview');
  if (!webview) return;
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(() => syncPlayerWebviewSize(webview));
    const observedFrame = frame || webview.closest('.player-frame');
    if (observedFrame) observer.observe(observedFrame);
    state.detachPlayerResize = () => observer.disconnect();
  } else {
    const resize = () => syncPlayerWebviewSize(webview);
    window.addEventListener('resize', resize);
    state.detachPlayerResize = () => window.removeEventListener('resize', resize);
  }
}

function renderPictures(body) {
  const pictures = visibleMediaItems(appData.pictures || []);
  const active = pictures.find((picture) => picture.id === state.activePicture);
  if (!pictures.length) {
    clearVisibleFeedScope();
    resetMediaVirtualState(body);
    body.innerHTML = renderMediaProblems('pictures', t('media.emptyPictures'));
    wireMediaEmptyState(body, 'pictures');
    return;
  }
  if (active) {
    clearVisibleFeedScope();
    resetMediaVirtualState(body);
    body.innerHTML = `
    <section class="pic-detail">
      <div class="pic-detail-head">
        <button class="usage-btn" id="btnPictureBack">${esc(t('picture.back'))}</button>
        <div class="pic-detail-title"><strong>${esc(active.title)}</strong><span>${esc(active.author)}</span></div>
        <div class="pic-detail-actions">
          <button class="icon-btn ${active.starred ? 'starred' : ''}" id="btnPictureStar" aria-pressed="${!!active.starred}" title="${esc(t('actions.star'))}" aria-label="${esc(t('actions.star'))}">${active.starred ? '★' : '☆'}</button>
          <button class="usage-btn media-open" data-url="${esc(active.link || active.src)}">${esc(t('picture.openOriginal'))}</button>
        </div>
      </div>
      <img class="pic-detail-image" data-proxy-src="${esc(active.src)}" data-entry-id="${esc(active.id)}" data-proxy-kind="full" data-priority="high" alt="${esc(active.title)}" decoding="async" fetchpriority="high">
    </section>`;
    body.querySelector('#btnPictureBack')?.addEventListener('click', () => {
      state.activePicture = '';
      renderPictures(body);
    });
    body.querySelector('#btnPictureStar')?.addEventListener('click', () => togglePictureStar(active.id));
    body.querySelector('.pic-detail .media-open')?.addEventListener('click', (event) => api?.openExternal(event.currentTarget.dataset.url));
    wireMediaImages(body);
    return;
  }
  renderMediaGrid(body, pictures, 'pictures');
}

async function togglePictureStar(id) {
  const picture = runtimeIndex.mediaById.get(id)?.item;
  if (!picture) return;
  const previous = !!picture.starred;
  const needsAuthoritativeReload = entryHasTruncatedCopies(id);
  setLocalStar(id, !previous);
  if (api) {
    try {
      const updated = await run(t('actions.star'), () => api.toggleStar(id));
      if (needsAuthoritativeReload) {
        await reloadTruncatedCopyProjection();
        return;
      }
      setLocalStar(id, updated?.starred ?? !previous);
    } catch {
      setLocalStar(id, previous);
    }
  }
}

function mediaFailedFeeds(type) {
  const keywords = type === 'videos'
    ? ['youtube', 'bilibili', 'video']
    : ['image', 'photo', 'apod', 'unsplash', '1x', 'freezystock'];
  return (appData.feedsRaw || []).filter((feed) => {
    if (state.activeFeedId && feed.id !== state.activeFeedId) return false;
    if (state.activeCategoryId && feed.categoryId !== state.activeCategoryId) return false;
    const haystack = `${feed.title || ''} ${feed.xmlUrl || ''}`.toLowerCase();
    const relevant = (feed.type || 'articles') === type || keywords.some((word) => haystack.includes(word));
    return feed.status === 'error' && relevant;
  });
}

function renderMediaProblems(type, emptyText) {
  const failed = mediaFailedFeeds(type);
  const hasFeeds = (appData.feedsRaw || []).length > 0;
  const description = hasFeeds
    ? t(type === 'videos' ? 'media.emptyVideosDesc' : 'media.emptyPicturesDesc')
    : t('media.emptyNoFeedsDesc');
  const primaryAction = hasFeeds
    ? `<button class="usage-btn filled media-empty-primary" id="btnRefreshMediaEmpty" type="button">${esc(t('actions.refreshFeeds'))}</button>`
    : `<button class="usage-btn filled media-empty-primary" id="btnAddMediaEmpty" type="button">${esc(t('actions.addFeed'))}</button>`;
  const failedNotice = failed.length ? `
    <details class="media-empty-notice">
      <summary><span class="media-empty-notice-dot" aria-hidden="true"></span><span>${esc(t('media.failedSummary', { count: failed.length }))}</span><em>${esc(t('media.failedExpand'))}</em></summary>
      <div class="media-empty-notice-body">
        <p>${esc(t('media.failedHint'))}</p>
        <div class="media-empty-feed-list">${failed.map((feed) => `
          <div class="media-empty-feed-row"><span>${esc(feed.title || feed.text || feed.xmlUrl)}</span><em>${esc(t('feeds.status.abnormal'))}</em></div>`).join('')}</div>
        <button class="usage-btn media-empty-manage" data-media-manage-failed type="button">${esc(t('media.manageFailed'))}</button>
      </div>
    </details>` : '';
  return `
    <section class="media-empty-state" data-media-empty-type="${esc(type)}">
      <div class="media-empty-visual" aria-hidden="true">
        <svg viewBox="0 0 64 64"><rect x="10" y="13" width="44" height="38" rx="9"/><circle cx="24" cy="26" r="4"/><path d="m15 45 12-11 8 7 6-5 8 9"/></svg>
      </div>
      <h2>${esc(emptyText)}</h2>
      <p class="media-empty-description">${esc(description)}</p>
      <div class="media-empty-actions">${primaryAction}</div>
      ${failedNotice}
    </section>`;
}

function wireMediaEmptyState(body, type) {
  body.querySelector('#btnRefreshMediaEmpty')?.addEventListener('click', refreshAll);
  body.querySelector('#btnAddMediaEmpty')?.addEventListener('click', openModal);
  body.querySelector('[data-media-manage-failed]')?.addEventListener('click', () => {
    state.settingsTab = 'feeds';
    state.feedSearch = '';
    state.feedCategoryFilter = 'all';
    state.feedViewFilter = 'all';
    state.selectedFeedIds = new Set(mediaFailedFeeds(type).map((feed) => feed.id));
    openSettings();
  });
  updateRefreshActionButton(body.querySelector('#btnRefreshMediaEmpty'));
}

async function switchView(view, destination = null) {
  const generation = beginScopeChange();
  if (state.reading && isMedia(view)) readerPanel.restoreLayout(false);
  if (isMedia(view) && !savedHead) savedHead = $('#contentHead').innerHTML;
  if (isMedia(view)) clearVisibleFeedScope();
  state.view = view;
  state.showFavorites = false;
  state.showNotes = false;
  state.showRadar = false;
  // Choose the final scope before starting any IPC. A new navigation can
  // then supersede the entire jump, even during a cross-view search.
  state.activeFeedId = destination?.feed?.id || '';
  if (state.activeFeedId) {
    state.activeAccountId = destination.feed.accountId || '';
    prioritizeFeedIcon(destination.feed);
  }
  state.activeCategoryId = '';
  resetUnreadListRetention();
  state.translated = false;
  state.originalView = false;
  state.activePicture = '';
  if (view !== 'videos' || destination) state.activeVideo = '';
  $('#app').classList.toggle('media', isMedia(view));
  renderTabs({ stable: true });
  renderViewMeta();
  try {
    // Start IPC while the tab feedback is being painted. Keep the old list
    // in place until the new one is ready and still belongs to this action.
    await Promise.all([
      new Promise((resolve) => nextFrame(resolve)),
      isMedia(view) ? loadMediaListPage({ reset: true }) : loadArticleListPage({ reset: true })
    ]);
    if (generation !== state.viewSwitchGeneration) return;
    const target = !isMedia(view) && destination?.article;
    const section = appData.articles?.[view];
    if (target?.id && section && !section.items.some((item) => item.id === target.id)) {
      // A deep result may be read or older than page one. Keep its summary
      // without fetching intervening pages or copying a full article body.
      if (appliesUnreadFilter()) state.unreadRetainedReadIds.add(target.id);
      const unread = target.unread ?? !target.read;
      section.items.unshift({
        id: target.id, feedId: state.activeFeedId, feedIds: target.feedIds || [state.activeFeedId],
        title: target.title, source: target.source || target.sourceTitle, date: target.date,
        unread, read: !unread, starred: !!target.starred, viewType: target.viewType || view
      });
      rebuildRuntimeIndex();
    }
    const items = isMedia(view) ? [] : currentListItems();
    const first = (target && items.find((item) => item.id === target.id))
      || items.find((item) => !item.isBrief) || items[0];
    renderFeeds();
    renderList();
    if (first) openArticle(first.id, { passive: true });
    else {
      if (!isMedia(view)) state.activeArticle = '';
      renderContent();
    }
  } finally {
    if (generation === state.viewSwitchGeneration) $('#listBody')?.setAttribute('aria-busy', 'false');
  }
}

function toggleReading(withDirectory = false) {
  const changedArticle = readerPanel.toggleReading(withDirectory === true);
  updateReadingModeTooltip();
  suppressFastTooltips();
  if (changedArticle && state.activeArticle && !state.showNotes) {
    ensureArticleVisibleInList(state.activeArticle);
    findRenderedArticleItem(state.activeArticle)?.scrollIntoView({ block: 'nearest' });
  }
  if (!state.reading && refreshReconcilePending) scheduleRefreshReconcile();
}

function readingModeLabel(exit = false, aria = false) {
  const action = t(exit ? 'actions.exitReadMode' : 'actions.readMode');
  const shortcut = shortcutText(shortcutSpec('readingMode'));
  if (!shortcut) return action;
  return aria
    ? t('settings.shortcuts.ariaHint', { action, shortcut })
    : `${action} · ${shortcut}`;
}

function updateReadingModeTooltip() {
  const button = $('#btnReadMode');
  if (button) {
    const label = readingModeLabel(state.reading);
    button.dataset.tooltip = label;
    button.setAttribute('aria-label', readingModeLabel(state.reading, true));
  }
  const exit = $('#readExit');
  if (exit) {
    exit.dataset.tooltip = readingModeLabel(true);
    exit.setAttribute('aria-label', readingModeLabel(true, true));
  }
}

function needsTranslation(content) {
  if (!content) return false;
  if (content.title && !content.titleTrans) return true;
  return (content.body || []).some((block) => isTextBlock(block) && !block.en);
}

function setTranslationLine(line, text, pending = false) {
  if (!line) return false;
  const clean = String(text || '').trim();
  if (!clean && !pending) {
    line.remove();
    return true;
  }
  line.textContent = clean || t('article.translationPending');
  line.classList.toggle('pending', pending && !clean);
  return true;
}

function updateTranslationNote(note, content, translating) {
  note.classList.toggle('warn', !translating);
  if (translating) {
    note.textContent = t('article.translationProgress', {
      done: content.translationDone || 0, total: content.translationTotal || '...'
    });
    return;
  }
  note.textContent = t('article.translationPartial');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'content-note-action';
  retry.textContent = t('article.translationRetry');
  retry.addEventListener('click', async () => {
    if (!getSetting('ai.translateEnabled')) return toast(t('toast.translationOff'), 'error');
    if (!requireAiSceneProvider('translate') || !await ensureAiProviderConsent('translate')) return;
    if (state.activeArticle !== content.id || !state.translated || state.translating.has(content.id)) return;
    startArticleTranslation(content.id);
    renderContentPreservingScroll();
  });
  note.append(retry);
}

function patchActiveTranslationProgress(entryId, progress = null) {
  if (!state.translated || state.activeArticle !== entryId) return false;
  const content = appData.content?.[entryId];
  const body = $('#contentBody');
  const wrap = body?.querySelector('.cb-wrap');
  const articleBody = body?.querySelector('[data-article-body]');
  if (!content || !wrap || !articleBody) return false;

  const translating = state.translating.has(entryId) || content.translationStatus === 'running';
  let note = wrap.querySelector('[data-translation-note]');
  if (translating || content.translationStatus === 'partial') {
    if (!note) {
      note = document.createElement('div');
      note.className = 'content-note';
      note.dataset.translationNote = '';
      wrap.insertBefore(note, wrap.querySelector('.ai-card') || wrap.querySelector('.cb-title') || null);
    }
    updateTranslationNote(note, content, translating);
  } else {
    note?.remove();
  }

  if (progress?.phase === 'item' && progress.kind === 'paragraph' && Number.isInteger(progress.index)) {
    const line = articleBody.querySelector(`[data-trans-block="${progress.index}"]`);
    setTranslationLine(line, content.body?.[progress.index]?.en, false);
    scheduleReaderHeadingTopRefresh();
    return true;
  }

  const title = wrap.querySelector('.cb-title');
  let titleLine = title?.querySelector('[data-trans-title]');
  if (!titleLine && title && (content.titleTrans || translating)) {
    titleLine = document.createElement('span');
    titleLine.className = 'trans-line';
    titleLine.dataset.transTitle = '';
    title.append(titleLine);
  }
  setTranslationLine(titleLine, content.titleTrans, translating && !content.titleTrans);

  articleBody.querySelectorAll('[data-trans-block]').forEach((line) => {
    const text = content.body?.[Number(line.dataset.transBlock)]?.en;
    setTranslationLine(line, text, translating && !text);
  });
  scheduleReaderHeadingTopRefresh();
  return true;
}

function renderContentPreservingScroll() {
  const body = $('#contentBody');
  const articleId = state.activeArticle;
  const scrollTop = body?.scrollTop || 0;
  renderContent();
  afterPaint(() => {
    if (state.activeArticle === articleId && body) body.scrollTop = Math.min(scrollTop, Math.max(0, body.scrollHeight - body.clientHeight));
  });
}

function applyTranslationProgress(progress) {
  if (progress.phase === 'done') {
    state.translating.delete(progress.entryId);
    if (progress.usage && appData.settings?.ai) {
      appData.settings.ai.tokenUsed = (Number(appData.settings.ai.tokenUsed) || 0) + Number(progress.usage);
      invalidateSettings({ pane: true });
    }
  }
  const content = appData.content?.[progress.entryId];
  if (!content) return;
  if (progress.translation) {
    content.titleTrans = progress.translation.title || content.titleTrans || '';
    content.translationStatus = progress.translation.status || progress.phase;
    content.translationTotal = progress.translation.total || progress.total || 0;
    content.translationDone = progress.translation.done || progress.done || 0;
    (progress.translation.paragraphs || []).forEach((text, index) => {
      if (text && content.body?.[index]) content.body[index].en = text;
    });
  }
  if (progress.kind === 'title' && progress.text) content.titleTrans = progress.text;
  if (progress.kind === 'paragraph' && Number.isInteger(progress.index) && progress.text && content.body?.[progress.index]) {
    content.body[progress.index].en = progress.text;
  }
  content.translationStatus = progress.phase === 'done' ? progress.translation?.status || 'done' : 'running';
  content.translationTotal = progress.total ?? content.translationTotal ?? 0;
  content.translationDone = progress.done ?? content.translationDone ?? 0;
  if (progress.phase === 'done') articleDetails().put(content);
  if (state.activeArticle === progress.entryId && state.translated) {
    if (!patchActiveTranslationProgress(progress.entryId, progress)) renderContentPreservingScroll();
  }
}

function startArticleTranslation(entryId) {
  if (!api || state.translating.has(entryId)) return;
  state.translating.add(entryId);
  const content = appData.content?.[entryId];
  if (content) {
    content.translationStatus = 'running';
    content.translationDone = 0;
    content.translationTotal = 0;
  }
  toast(t('toast.translationRunning'));
  api.translate(entryId)
    .then((translation) => {
      if (state.translating.has(entryId)) applyTranslationProgress({ entryId, phase: 'done', translation });
    })
    .catch((error) => {
      state.translating.delete(entryId);
      toast(t('error.operationFailed', { label: t('actions.translate'), error: errorText(error) }), 'error');
      const content = appData.content?.[entryId];
      if (content) content.translationStatus = 'error';
      if (state.activeArticle === entryId && state.translated) {
        if (!patchActiveTranslationProgress(entryId)) renderContentPreservingScroll();
      }
    });
}

async function toggleTranslate() {
  if (!getSetting('ai.translateEnabled')) return toast(t('toast.translationOff'), 'error');
  const content = appData.content?.[state.activeArticle];
  if (!content) return;
  if (state.translated) {
    state.translated = false;
    $('#btnTranslate')?.classList.remove('on');
    renderContentPreservingScroll();
    renderAssistant();
    return;
  }
  if (needsTranslation(content) && !requireAiSceneProvider('translate')) return;
  if (needsTranslation(content) && !await ensureAiProviderConsent('translate')) return;
  if (content.id !== state.activeArticle) return;
  state.translated = true;
  $('#btnTranslate')?.classList.add('on');
  if (needsTranslation(content)) startArticleTranslation(content.id);
  renderContentPreservingScroll();
  renderAssistant();
}

async function toggleOriginalView() {
  const content = appData.content?.[state.activeArticle];
  if (!content) return;
  if (!safeHttpUrl(content.link)) return toast(t('toast.noOriginalView'), 'error');
  if (!state.originalView && api?.validateWebviewTarget) {
    const validation = await api.validateWebviewTarget(content.id, 'original', content.link)
      .catch(() => ({ allowed: false, code: 'WEBVIEW_VALIDATION_UNAVAILABLE' }));
    if (!validation?.allowed && validation?.code !== 'WEBVIEW_VALIDATION_UNAVAILABLE') {
      return toast(t(webviewValidationErrorKey(validation?.code)), 'error');
    }
  }
  if (!state.originalView) state.originalFallbackEntryId = '';
  state.originalView = !state.originalView;
  renderContent();
}

function renderSummaryValue(entryId, persistedContent = '', options = {}) {
  const busy = state.summaryDrafts.has(entryId);
  const draft = busy ? state.summaryDrafts.get(entryId) || '' : '';
  if (!busy) {
    return persistedContent
      ? renderMarkdown(persistedContent)
      : `<button class="${esc(options.buttonClass || 'ai-link')}" id="${esc(options.buttonId || 'btnAiSummary')}">${esc(t('assistant.generateSummary'))}</button>`;
  }
  if (!draft) {
    return `<button class="${esc(options.buttonClass || 'ai-link')} is-loading" type="button" disabled aria-busy="true">${esc(t('toast.generateSummary'))}</button>`;
  }
  return `${renderMarkdown(draft)}<span class="typing-caret summary-caret" aria-hidden="true"></span>`;
}

function patchSummaryPresentation(entryId) {
  const content = appData.content?.[entryId];
  if (!content) return;
  const busy = state.summaryDrafts.has(entryId);
  const regions = [
    $('#contentBody')?.querySelector('[data-summary-kind="article"]'),
    $('#assistantRoot')?.querySelector('[data-summary-kind="assistant"]')
  ].filter((region) => region?.dataset.summaryEntry === entryId);
  for (const region of regions) {
    if (region.dataset.summaryKind === 'article') {
      region.classList.toggle('has-content', Boolean(content.ai) || busy);
      region.classList.toggle('is-action', !content.ai && !busy);
    }
    region.classList.toggle('is-loading', busy);
    region.setAttribute('aria-busy', String(busy));
    region.querySelector('.ai-badge')?.classList.toggle('is-loading', busy);
    const target = region.querySelector('[data-summary-content]');
    if (!target) continue;
    const assistant = region.dataset.summaryKind === 'assistant';
    target.innerHTML = renderSummaryValue(entryId, content.ai, {
      buttonId: assistant ? 'assistantSummary' : 'btnAiSummary',
      buttonClass: assistant ? 'assistant-action' : 'ai-link'
    });
    wireMarkdownLinks(target);
  }
}

function applySummaryStreamProgress(progress) {
  const entryId = String(progress?.entryId || '');
  if (!entryId || state.summaryRequestIds.get(entryId) !== progress.requestId) return;
  if (progress.phase === 'delta' && progress.token) {
    state.summaryDrafts.set(entryId, `${state.summaryDrafts.get(entryId) || ''}${progress.token}`);
  } else if (progress.phase === 'done' && progress.content) {
    state.summaryDrafts.set(entryId, progress.content);
  }
  patchSummaryPresentation(entryId);
}

async function generateSummary() {
  const entryId = state.activeArticle;
  if (!entryId) return;
  if (state.summaryTasks.has(entryId)) return state.summaryTasks.get(entryId);
  let task;
  task = generateSummaryNow(entryId).finally(() => {
    if (state.summaryTasks.get(entryId) === task) state.summaryTasks.delete(entryId);
  });
  state.summaryTasks.set(entryId, task);
  return task;
}

async function generateSummaryNow(entryId) {
  const content = appData.content?.[entryId];
  if (content?.canAi === false) return;
  if (!api) return toast(t('toast.prototypeNoAi'), 'error');
  if (!getSetting('ai.summaryEnabled')) return toast(t('toast.summaryOff'), 'error');
  if (!requireAiSceneProvider('summary')) return;
  if (!await ensureAiProviderConsent('summary')) return;
  const requestId = `summary:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  state.summaryRequestIds.set(entryId, requestId);
  state.summaryDrafts.set(entryId, '');
  patchSummaryPresentation(entryId);
  try {
    const result = await run(t('ai.scene.summary.title'), () => api.summarizeStream
      ? api.summarizeStream(requestId, entryId)
      : api.summarize(entryId));
    const current = appData.content?.[entryId];
    if (current && result?.content) {
      current.ai = result.content;
      articleDetails().put(current);
    }
    if (result?.usage && appData.settings?.ai) {
      appData.settings.ai.tokenUsed = (Number(appData.settings.ai.tokenUsed) || 0) + Number(result.usage);
    }
    return result;
  } finally {
    if (state.summaryRequestIds.get(entryId) === requestId) {
      state.summaryRequestIds.delete(entryId);
      state.summaryDrafts.delete(entryId);
    }
    patchSummaryPresentation(entryId);
  }
}

function assistantRoot() {
  let root = $('#assistantRoot');
  if (!root) {
    root = document.createElement('div');
    root.id = 'assistantRoot';
    document.body.appendChild(root);
  }
  return root;
}

function renderAssistant() {
  const root = assistantRoot();
  const previousInput = root.querySelector('#assistantInput');
  const sameEntry = root.dataset.entryId === state.activeArticle;
  const draft = sameEntry ? previousInput?.value || '' : '';
  const draftSelection = sameEntry && document.activeElement === previousInput
    ? [previousInput.selectionStart, previousInput.selectionEnd] : null;
  root.dataset.entryId = state.activeArticle || '';
  const content = appData.content?.[state.activeArticle];
  const isArticle = content && content.canAi !== false && !isMedia(state.view) && !String(content.id).startsWith('problem:');
  if (!isArticle) {
    root.innerHTML = '';
    return;
  }
  if (!state.assistantOpen) {
    const ball = root.querySelector('#assistantBall');
    if (ball && ball.getAttribute('aria-label') === t('assistant.ballAria')) return;
    root.innerHTML = `<button class="assistant-ball" id="assistantBall" aria-label="${esc(t('assistant.ballAria'))}"><span class="assistant-ball-label">AI</span><span class="assistant-ball-tip">${esc(t('assistant.ballTip'))}</span></button>`;
    $('#assistantBall').addEventListener('click', () => {
      state.assistantOpen = true;
      renderAssistant();
    });
    return;
  }

  const summaryBusy = state.summaryDrafts.has(content.id);
  const summary = getSetting('ai.summaryEnabled')
    ? `<div class="assistant-summary" data-summary-content>${renderSummaryValue(content.id, content.ai, { buttonId: 'assistantSummary', buttonClass: 'assistant-action' })}</div>`
    : `<div class="assistant-empty">${esc(t('assistant.summaryOff'))}</div>`;
  const messages = state.assistantMessages.map((message) => `
    <div class="assistant-msg ${message.role}"${message.requestId ? ` data-chat-request="${esc(message.requestId)}"` : ''}>
      <div class="assistant-avatar">${message.role === 'user' ? esc(t('assistant.user')) : 'AI'}</div>
      <div class="assistant-bubble">${renderMarkdown(message.text)}${message.streaming ? '<span class="typing-caret"></span>' : ''}</div>
    </div>`).join('');

  root.innerHTML = `
    <section class="assistant-panel" aria-label="${esc(t('assistant.panelAria'))}">
      <header class="assistant-head">
        <div><strong>${esc(t('assistant.newChat'))}</strong><span>${esc(t('assistant.currentEntry'))}</span></div>
        <div class="assistant-head-actions">
          <button class="icon-btn" id="assistantClose" title="${esc(t('assistant.close'))}" aria-label="${esc(t('assistant.close'))}">✕</button>
        </div>
      </header>
      <div class="assistant-body">
        <div class="assistant-hero">
          <div class="assistant-mark">✦</div>
          <h2>${esc(t('assistant.heroTitle'))}</h2>
          <p>${esc(t('assistant.heroCopy'))}</p>
        </div>
        <div class="assistant-summary-card ${summaryBusy ? 'is-loading' : ''}" data-summary-entry="${esc(content.id)}" data-summary-kind="assistant" aria-busy="${summaryBusy}">
          <div class="assistant-card-title">✦ ${esc(t('assistant.summaryTitle'))}</div>
          ${summary}
        </div>
        <div class="assistant-context">${esc(t('assistant.current'))} · ${esc(content.title)}</div>
        <div class="assistant-log" id="assistantLog">${messages || `<div class="assistant-empty">${esc(t('assistant.empty'))}</div>`}</div>
      </div>
      <footer class="assistant-compose">
        <textarea id="assistantInput" placeholder="${esc(t('assistant.placeholder'))}"></textarea>
        <button id="assistantSend" aria-label="${esc(t('assistant.send'))}" ${state.assistantBusy || !getSetting('ai.chatEnabled') ? 'disabled' : ''}>➤</button>
      </footer>
    </section>`;

  $('#assistantInput').value = draft;
  if (draftSelection) {
    $('#assistantInput').focus({ preventScroll: true });
    $('#assistantInput').setSelectionRange(...draftSelection);
  }
  $('#assistantClose').addEventListener('click', () => {
    const pending = state.assistantMessages.find((message) => message.streaming);
    if (pending) api.cancelChat(pending.requestId).catch(() => {});
    state.assistantOpen = false;
    renderAssistant();
  });
  $('#assistantSummary')?.addEventListener('click', generateSummary);
  $('#assistantSend').addEventListener('click', sendAssistantChat);
  $('#assistantInput').addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendAssistantChat();
    }
  });
  wireMarkdownLinks(root);
  const body = root.querySelector('.assistant-body');
  if (body && state.assistantMessages.length) requestAnimationFrame(() => {
    body.scrollTop = body.scrollHeight;
  });
}

async function sendAssistantChat() {
  if (state.assistantBusy) return;
  if (!getSetting('ai.chatEnabled')) return toast(t('toast.chatOff'), 'error');
  const entryId = state.activeArticle;
  const input = $('#assistantInput');
  const question = input.value.trim();
  if (!question) return;
  if (!requireAiSceneProvider('chat')) return;
  if (!await ensureAiProviderConsent('chat')) return;
  if (state.activeArticle !== entryId || state.assistantBusy || !state.assistantOpen) return;
  const requestId = `chat:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  state.assistantMessages.push({ role: 'user', text: question });
  state.assistantMessages.push({ role: 'assistant', text: '', streaming: true, requestId });
  input.value = '';
  state.assistantBusy = true;
  renderAssistant();
  try {
    if (api.chatStream) {
      const result = await run(t('ai.scene.chat.title'), () => api.chatStream(requestId, entryId, question));
      const message = state.assistantMessages.find((item) => item.requestId === requestId);
      if (message) {
        message.text = result.answer || message.text;
        message.streaming = false;
      }
    } else {
      const result = await run(t('ai.scene.chat.title'), () => api.chat(entryId, question));
      const message = state.assistantMessages.find((item) => item.requestId === requestId);
      if (message) {
        message.text = result.answer;
        message.streaming = false;
      }
    }
  } catch (error) {
    const message = state.assistantMessages.find((item) => item.requestId === requestId);
    if (message) {
      message.text = errorText(error);
      message.streaming = false;
    }
  } finally {
    const message = state.assistantMessages.find((item) => item.requestId === requestId);
    if (message) {
      state.assistantBusy = state.assistantMessages.some((item) => item.streaming);
      patchAssistantMessage(message);
    }
  }
}

function patchAssistantMessage(message) {
  if (!state.assistantOpen) return;
  const bubble = document.querySelector(`[data-chat-request="${CSS.escape(message.requestId)}"] .assistant-bubble`);
  if (!bubble) return;
  const body = bubble.closest('.assistant-body');
  const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 48;
  bubble.innerHTML = renderMarkdown(message.text) + (message.streaming ? '<span class="typing-caret"></span>' : '');
  wireMarkdownLinks(bubble);
  const send = $('#assistantSend');
  if (send) send.disabled = state.assistantBusy || !getSetting('ai.chatEnabled');
  if (atBottom) body.scrollTop = body.scrollHeight;
}

function applyChatStreamProgress(progress) {
  if (!progress?.requestId) return;
  const message = state.assistantMessages.find((item) => item.requestId === progress.requestId);
  if (!message) return;
  if (progress.phase === 'delta') {
    message.text = progress.content || `${message.text || ''}${progress.token || ''}`;
    message.streaming = true;
  } else if (progress.phase === 'done') {
    message.text = progress.answer || message.text;
    message.streaming = false;
    state.assistantBusy = false;
  } else if (progress.phase === 'error') {
    message.text = errorText({ message: progress.error, code: progress.code });
    message.streaming = false;
    state.assistantBusy = false;
  }
  patchAssistantMessage(message);
}

function wireContentHead() {
  $('#contentActions')?.querySelectorAll('[data-article-action]').forEach((button) => {
    button.onclick = () => runArticleToolbarAction(button.dataset.articleAction);
  });
  $('#btnMore')?.addEventListener('click', showArticleMoreMenu);
}

async function runArticleToolbarAction(actionId) {
  const content = appData.content?.[state.activeArticle];
  if (!content && !['readMode'].includes(actionId)) return;
  if (actionId === 'translate') return toggleTranslate();
  if (actionId === 'original') return toggleOriginalView();
  if (actionId === 'refresh') return refreshActiveArticle();
  if (actionId === 'openExternal') return openArticleExternal();
  if (actionId === 'star') return toggleStar();
  if (actionId === 'readMode') return toggleReading();
  if (actionId === 'copyLink') return copyArticleLink();
  if (actionId === 'copyTitleLink') return copyArticleTitleAndLink();
  if (actionId === 'markRead') {
    await markRead(state.activeArticle, content.read ? false : true);
    return;
  }
  if (actionId === 'exportMarkdown') return exportActive('markdown');
  if (actionId === 'exportPdf') return exportActive('pdf');
  if (actionId === 'exportObsidian') return exportActive('obsidian');
}

async function copyBriefMarkdown(content) {
  if (!api?.copyText) return;
  await run(t('brief.copyMarkdown'), () => api.copyText(cleanBriefMarkdown(content.markdown || '')));
  toast(t('toast.briefCopied'), 'success');
}

async function regenerateBrief(content) {
  const view = content.view || state.view;
  if (BRIEF_VIEW_KEYS[view]) state.view = view;
  await generateUnreadBrief();
}

async function generateUnreadBrief() {
  const dialogOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (!api) return;
  if (state.briefGenerating) return;
  if (isMedia(state.view)) {
    toast(t('media.unsupportedRadar'), 'error', 5000);
    return;
  }
  const sourceView = state.view;
  const { candidateCount, unreadTotal } = briefUnreadCounts(sourceView);
  if (!candidateCount) {
    toast(t('toast.noRadarUnread', { view: briefViewLabel(sourceView) }), 'error', 5000);
    return;
  }
  if (!requireAiSceneProvider('brief')) return;
  if (!await ensureAiProviderConsent('brief')) return;
  const decision = await confirmDailyBriefGeneration(sourceView, candidateCount, unreadTotal, dialogOpener);
  if (!decision.confirmed) return;
  const currentBrief = briefSettings();
  if (!sameListSetting(currentBrief.focusTopics, decision.focusTopics) || !sameListSetting(currentBrief.mutedTopics, decision.mutedTopics)) {
    await saveSettings({ brief: { focusTopics: decision.focusTopics, mutedTopics: decision.mutedTopics } });
  }
  state.briefPending = { view: sourceView, candidateCount, unreadTotal, startedAt: Date.now() };
  state.activeFeedId = '';
  state.activeCategoryId = '';
  state.showFavorites = false;
  state.showNotes = false;
  state.showRadar = false;
  state.activeArticle = pendingBriefId(sourceView);
  setUnreadBriefBusy(true);
  renderFeeds();
  renderList();
  renderBriefGeneratingState(sourceView);
  toast(t('toast.radarRunning'), 'info', 5000);
  try {
    const result = await run(t('radar.dialog.title'), () => api.generateUnreadBrief({ view: sourceView, sameDayMode: decision.sameDayMode }));
    await loadSnapshot({ keepSelection: false });
    state.view = sourceView;
    state.briefPending = null;
    state.activeArticle = result.brief.id;
    renderAll();
    toast(t('toast.radarDone'), 'success', 4000);
  } catch {
    state.briefPending = null;
    renderAll();
    // run() already surfaced the full error to the user.
  } finally {
    setUnreadBriefBusy(false);
  }
}

function renderBriefGeneratingState(view) {
  const body = $('#contentBody');
  if (!body) return;
  const stages = view === 'x'
    ? [t('radar.stage.x.1'), t('radar.stage.x.2'), t('radar.stage.x.3')]
    : [t('radar.stage.articles.1'), t('radar.stage.articles.2'), t('radar.stage.articles.3')];
  body.classList.remove('original-mode');
  body.innerHTML = `
    <div class="brief-loading">
      <div class="brief-loading-head">
        <div class="brief-loading-mark">AI</div>
        <h2>${esc(t('radar.generatingTitle', { view: briefViewLabel(view) }))}</h2>
      </div>
      ${stages.map((stage, index) => `<p><span>${index + 1}</span>${esc(stage)}</p>`).join('')}
    </div>`;
}

function setUnreadBriefBusy(isBusy) {
  state.briefGenerating = !!isBusy;
  updateBriefActionButton($('#btnUnreadBrief'));
}

async function exportActive(format) {
  if (!api || !state.activeArticle) return;
  if (format === 'obsidian' && (!getSetting('integrations.obsidian.enabled') || !getSetting('integrations.obsidian.path'))) {
    state.settingsTab = 'integrations';
    openSettings();
    toast(t('toast.exportNeedObsidian'), 'error');
    return;
  }
  const needsObsidianSummary = format === 'obsidian'
    && getSetting('integrations.obsidian.aiDescription')
    && !appData.content?.[state.activeArticle]?.aiSummary;
  if (needsObsidianSummary) {
    if (!requireAiSceneProvider('summary')) return;
    if (!await ensureAiProviderConsent('summary')) return;
    toast(t('toast.exportObsidianProcessing'), 'info', 120000);
  }
  const result = await run(t('nav.export'), () => api.exportEntry(state.activeArticle, format));
  if (result?.canceled) {
    toast(t('toast.exportCanceled'));
    return;
  }
  const label = { markdown: 'Markdown', pdf: 'PDF', obsidian: 'Obsidian' }[format] || format;
  toast(t('toast.exportDone', { label, path: result.filePath }), 'info', 5000);
}

async function copyArticleLink() {
  const content = appData.content?.[state.activeArticle];
  const url = safeHttpUrl(content?.link || '');
  if (!url) {
    toast(t('toast.noOriginalLink'), 'error');
    return;
  }
  if (api?.copyText) await api.copyText(url);
  else await navigator.clipboard?.writeText(url);
  toast(t('toast.copiedLink'));
}

async function copyArticleTitleAndLink() {
  const content = appData.content?.[state.activeArticle];
  const url = safeHttpUrl(content?.link || '');
  if (!url) {
    toast(t('toast.noOriginalLink'), 'error');
    return;
  }
  const text = `${content.title}\n${url}`;
  if (api?.copyText) await api.copyText(text);
  else await navigator.clipboard?.writeText(text);
  toast(t('toast.copiedTitleLink'));
}

async function openArticleExternal(entryId = state.activeArticle) {
  let content = appData.content?.[entryId];
  if (!content && entryId && api?.getEntryDetail) content = await loadEntryDetail(entryId, state.selectionGeneration);
  const url = safeHttpUrl(content?.link || '');
  if (!url) {
    toast(t('toast.noOpenLink'), 'error');
    return;
  }
  api?.openExternal(url);
}

function articleMenuItem(actionId, content) {
  const label = articleActionLabel(actionId, content);
  const url = safeHttpUrl(content?.link || '');
  const disabledByUrl = ['copyLink', 'copyTitleLink', 'openExternal'].includes(actionId) && !url;
  const disabledByContent = !content || content.isBrief;
  return {
    label,
    disabled: disabledByContent || disabledByUrl,
    action: () => runArticleToolbarAction(actionId)
  };
}

function showArticleMoreMenu(event) {
  const content = appData.content?.[state.activeArticle];
  if (!content || content.isBrief) return;
  const rect = event.currentTarget.getBoundingClientRect();
  const layout = normalizeArticleToolbarLayout();
  const overflow = layout.quick.filter((actionId) => {
    const button = document.getElementById(ARTICLE_TOOLBAR_META[actionId].buttonId);
    return button && !button.hidden && !button.getClientRects().length;
  });
  const moreItems = [...overflow, ...layout.more].map((actionId) => articleMenuItem(actionId, content));
  showContextMenu([
    { section: t('article.actions') },
    ...moreItems,
    { separator: true },
    { label: t('toolbar.customize'), action: openToolbarCustomizer }
  ], rect.left, rect.bottom + 6);
}

function openToolbarCustomizer() {
  closeContextMenu();
  document.querySelectorAll('.confirm-mask').forEach((node) => node.remove());
  const layout = normalizeArticleToolbarLayout();
  const mask = document.createElement('div');
  mask.className = 'confirm-mask open';
  const renderItem = (actionId) => {
    const meta = ARTICLE_TOOLBAR_META[actionId];
    const label = meta.labelKey ? t(meta.labelKey) : actionId;
    return `<div class="toolbar-custom-item" draggable="true" data-toolbar-action="${esc(actionId)}">
      <span class="toolbar-custom-icon">${meta.icon}</span>
      <span>${esc(label.replace(' · ⌘↵', ''))}</span>
    </div>`;
  };
  mask.innerHTML = `
    <section class="confirm-dialog toolbar-custom-dialog" role="dialog" aria-modal="true" aria-labelledby="toolbarCustomizeTitle">
      <button class="dialog-x" data-toolbar-close aria-label="${esc(t('common.close'))}">×</button>
      <h2 id="toolbarCustomizeTitle">${esc(t('toolbar.customize'))}</h2>
      <p>${esc(t('toolbar.customizeDesc'))}</p>
      <div class="toolbar-custom-groups">
        <div>
          <div class="toolbar-custom-head"><strong>${esc(t('toolbar.quick'))}</strong><span>${esc(t('toolbar.quickDesc'))}</span></div>
          <div class="toolbar-dropzone" data-toolbar-zone="quick">${layout.quick.map(renderItem).join('')}</div>
        </div>
        <div>
          <div class="toolbar-custom-head"><strong>${esc(t('toolbar.more'))}</strong><span>${esc(t('toolbar.moreDesc'))}</span></div>
          <div class="toolbar-dropzone" data-toolbar-zone="more">${layout.more.map(renderItem).join('')}</div>
        </div>
      </div>
      <div class="confirm-actions toolbar-custom-actions">
        <button class="usage-btn" data-toolbar-reset>${esc(t('toolbar.reset'))}</button>
        <span></span>
        <button class="usage-btn" data-toolbar-cancel>${esc(t('common.cancel'))}</button>
        <button class="usage-btn filled" data-toolbar-save>${esc(t('common.save'))}</button>
      </div>
    </section>`;
  let dialogSession;
  const close = () => {
    dialogSession?.deactivate();
    mask.remove();
  };
  const readZone = (zone) => [...mask.querySelectorAll(`[data-toolbar-zone="${zone}"] [data-toolbar-action]`)].map((item) => item.dataset.toolbarAction);
  let dragged = null;
  mask.addEventListener('dragstart', (event) => {
    const item = event.target.closest('[data-toolbar-action]');
    if (!item) return;
    dragged = item;
    item.classList.add('dragging');
    event.dataTransfer.effectAllowed = 'move';
  });
  mask.addEventListener('dragend', () => {
    dragged?.classList.remove('dragging');
    dragged = null;
  });
  mask.querySelectorAll('.toolbar-dropzone').forEach((zone) => {
    zone.addEventListener('dragover', (event) => {
      event.preventDefault();
      const target = event.target.closest('[data-toolbar-action]');
      if (!dragged || target === dragged) return;
      if (target && target.parentElement === zone) {
        const rect = target.getBoundingClientRect();
        zone.insertBefore(dragged, event.clientY < rect.top + rect.height / 2 ? target : target.nextSibling);
      } else if (!target) {
        zone.appendChild(dragged);
      }
    });
    zone.addEventListener('drop', (event) => {
      event.preventDefault();
      if (dragged && !zone.contains(dragged)) zone.appendChild(dragged);
    });
  });
  mask.addEventListener('click', async (event) => {
    if (event.target === mask || event.target.closest('[data-toolbar-close], [data-toolbar-cancel]')) {
      close();
      return;
    }
    if (event.target.closest('[data-toolbar-reset]')) {
      mask.querySelector('[data-toolbar-zone="quick"]').innerHTML = ARTICLE_TOOLBAR_DEFAULT_QUICK.map(renderItem).join('');
      mask.querySelector('[data-toolbar-zone="more"]').innerHTML = ARTICLE_TOOLBAR_DEFAULT_MORE.map(renderItem).join('');
      return;
    }
    if (event.target.closest('[data-toolbar-save]')) {
      const quick = readZone('quick');
      const more = readZone('more').filter((item) => !quick.includes(item));
      await saveSettings({ toolbar: { articleQuick: quick, articleMore: more } });
      close();
      toast(t('toast.toolbarSaved'));
    }
  });
  document.body.appendChild(mask);
  dialogSession = activateDialog(mask, close, '[data-toolbar-close]');
}

function openViewCustomizer() {
  document.querySelectorAll('.confirm-mask').forEach((node) => node.remove());
  const configuredOrder = Array.isArray(getSetting('appearance.viewOrder')) ? getSetting('appearance.viewOrder') : VIEW_KEYS;
  const order = [...new Set([...configuredOrder, ...VIEW_KEYS])].filter((key) => VIEW_KEYS.includes(key));
  const hidden = new Set(Array.isArray(getSetting('appearance.hiddenViews')) ? getSetting('appearance.hiddenViews') : []);
  const mask = document.createElement('div');
  mask.className = 'confirm-mask open';
  const renderItem = (key, zone) => {
    const label = viewLabel(key);
    const toggleKey = zone === 'shown' ? 'settings.appearance.views.hide' : 'settings.appearance.views.show';
    return `<div class="toolbar-custom-item view-custom-item" draggable="true" data-view-action="${esc(key)}">
      <span class="toolbar-custom-icon">${ICONS[key] || ''}</span>
      <span>${esc(label)}</span>
      <span class="view-custom-controls">
        <button type="button" data-view-move="-1" aria-label="${esc(t('settings.appearance.views.moveUp', { view: label }))}">↑</button>
        <button type="button" data-view-move="1" aria-label="${esc(t('settings.appearance.views.moveDown', { view: label }))}">↓</button>
        <button type="button" data-view-toggle aria-label="${esc(t(toggleKey, { view: label }))}">${zone === 'shown' ? '−' : '+'}</button>
      </span>
    </div>`;
  };
  mask.innerHTML = `<section class="confirm-dialog toolbar-custom-dialog view-custom-dialog" role="dialog" aria-modal="true" aria-labelledby="viewCustomizeTitle">
    <button class="dialog-x" data-view-close aria-label="${esc(t('common.close'))}">×</button>
    <h2 id="viewCustomizeTitle">${esc(t('settings.appearance.views.dialogTitle'))}</h2>
    <p>${esc(t('settings.appearance.views.dialogDesc'))}</p>
    <div class="toolbar-custom-groups">
      <div><div class="toolbar-custom-head"><strong>${esc(t('settings.appearance.views.shown'))}</strong></div><div class="toolbar-dropzone" data-view-zone="shown">${order.filter((key) => !hidden.has(key)).map((key) => renderItem(key, 'shown')).join('')}</div></div>
      <div><div class="toolbar-custom-head"><strong>${esc(t('settings.appearance.views.hidden'))}</strong></div><div class="toolbar-dropzone" data-view-zone="hidden">${order.filter((key) => hidden.has(key)).map((key) => renderItem(key, 'hidden')).join('')}</div></div>
    </div>
    <div class="confirm-actions toolbar-custom-actions"><span></span><span></span><button class="usage-btn" data-view-cancel>${esc(t('common.cancel'))}</button><button class="usage-btn filled" data-view-save>${esc(t('common.save'))}</button></div>
  </section>`;
  let dialogSession;
  let dragged = null;
  const close = () => { dialogSession?.deactivate(); mask.remove(); };
  const zoneItems = (zone) => [...mask.querySelectorAll(`[data-view-zone="${zone}"] [data-view-action]`)];
  const refreshToggle = (item) => {
    const zone = item.closest('[data-view-zone]')?.dataset.viewZone;
    const label = viewLabel(item.dataset.viewAction);
    const button = item.querySelector('[data-view-toggle]');
    button.textContent = zone === 'shown' ? '−' : '+';
    button.setAttribute('aria-label', t(zone === 'shown' ? 'settings.appearance.views.hide' : 'settings.appearance.views.show', { view: label }));
  };
  mask.addEventListener('dragstart', (event) => {
    dragged = event.target.closest('[data-view-action]');
    if (!dragged) return;
    dragged.classList.add('dragging');
    event.dataTransfer.effectAllowed = 'move';
  });
  mask.addEventListener('dragend', () => { dragged?.classList.remove('dragging'); dragged = null; });
  mask.querySelectorAll('[data-view-zone]').forEach((zone) => zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    const target = event.target.closest('[data-view-action]');
    if (!dragged || target === dragged) return;
    if (target && target.parentElement === zone) {
      const rect = target.getBoundingClientRect();
      zone.insertBefore(dragged, event.clientY < rect.top + rect.height / 2 ? target : target.nextSibling);
    } else if (!target) zone.appendChild(dragged);
    refreshToggle(dragged);
  }));
  mask.addEventListener('click', async (event) => {
    if (event.target === mask || event.target.closest('[data-view-close], [data-view-cancel]')) return close();
    const item = event.target.closest('[data-view-action]');
    if (item && event.target.closest('[data-view-move]')) {
      const sibling = Number(event.target.closest('[data-view-move]').dataset.viewMove) < 0 ? item.previousElementSibling : item.nextElementSibling;
      if (sibling) item.parentElement.insertBefore(item, Number(event.target.closest('[data-view-move]').dataset.viewMove) < 0 ? sibling : sibling.nextSibling);
      return item.querySelector('[data-view-move]')?.focus();
    }
    if (item && event.target.closest('[data-view-toggle]')) {
      const currentZone = item.closest('[data-view-zone]').dataset.viewZone;
      if (currentZone === 'shown' && zoneItems('shown').length <= 1) {
        toast(t('settings.appearance.views.atLeastOne'), 'error');
        return;
      }
      mask.querySelector(`[data-view-zone="${currentZone === 'shown' ? 'hidden' : 'shown'}"]`).appendChild(item);
      refreshToggle(item);
      item.querySelector('[data-view-toggle]')?.focus();
      return;
    }
    if (event.target.closest('[data-view-save]')) {
      const shown = zoneItems('shown').map((node) => node.dataset.viewAction);
      if (!shown.length) return toast(t('settings.appearance.views.atLeastOne'), 'error');
      const hiddenViews = zoneItems('hidden').map((node) => node.dataset.viewAction);
      await saveSettings({ appearance: { viewOrder: [...shown, ...hiddenViews], hiddenViews } });
      close();
      toast(t('settings.appearance.views.saved'), 'success');
    }
  });
  document.body.appendChild(mask);
  dialogSession = activateDialog(mask, close, '[data-view-close]');
}

async function toggleStar() {
  const id = state.activeArticle;
  await toggleArticleStar(id);
}

function starSource(id) {
  ensureRuntimeIndex();
  return runtimeIndex.articleCopies.get(id)?.[0] || runtimeIndex.mediaById.get(id)?.item || appData.content?.[id];
}

function setLocalStar(id, starred) {
  const source = starSource(id);
  if (!source) return;
  const previous = !!source.starred;
  for (const article of collectArticleCopies(id)) article.starred = starred;
  const media = runtimeIndex.mediaById.get(id)?.item;
  if (media) media.starred = starred;
  const content = appData.content?.[id];
  if (content) content.starred = starred;
  if (previous !== starred && appData.favoriteCounts) {
    const counts = appData.favoriteCounts;
    const accountId = source.accountId || source.copies?.find((copy) => copy.id === id)?.accountId
      || rawFeed(source.feedId)?.accountId || '';
    const delta = starred ? 1 : -1;
    counts.total = Math.max(0, counts.total + delta);
    counts.byAccount[accountId] = Math.max(0, (counts.byAccount[accountId] || 0) + delta);
  }
  if (state.activePicture === id && state.view === 'pictures') {
    const button = $('#btnPictureStar');
    if (button) {
      button.classList.toggle('starred', starred);
      button.textContent = starred ? '★' : '☆';
      button.setAttribute('aria-pressed', String(starred));
    }
  } else if (state.activeArticle === id && !isMedia(state.view)) {
    updateArticleToolbarState(content);
  }
  if (previous === starred) return;
  updateFeedSelection();
  if (state.showFavorites) renderList({ stable: true });
}

async function toggleArticleStar(id) {
  const source = starSource(id);
  if (!source || source.isBrief) return;
  const previous = !!source.starred;
  const needsAuthoritativeReload = entryHasTruncatedCopies(id);
  setLocalStar(id, !previous);
  if (api) {
    try {
      const updated = await run(t('actions.star'), () => api.toggleStar(id));
      if (needsAuthoritativeReload) {
        await reloadTruncatedCopyProjection();
        return;
      }
      setLocalStar(id, updated?.starred ?? !previous);
    } catch {
      setLocalStar(id, previous);
    }
  }
}

const directory = window.createChinaDirectory({ $, t, esc, locale: currentLocale, subscribedFeeds: () => appData.feedsRaw || [] });
let addModalSession = null;
let settingsModalSession = null;
let settingsNavDirty = true;
let settingsPaneDirty = true;
let settingsWarmHandle = 0;
let settingsWarmKind = '';
let settingsWarmPromise = null;
let settingsInvalidationVersion = 0;
let settingsLayoutReady = false;
let settingsOpenRequested = false;
let settingsRenderedTab = '';
let settingsPaneReconcileTimer = 0;

function settingsPaneHasUnsavedEdits() {
  return $('#settingsPane')?.dataset?.unsavedEdits === '1';
}

function markSettingsPaneUnsaved() {
  const pane = $('#settingsPane');
  if (pane) pane.dataset.unsavedEdits = '1';
}

function clearSettingsPaneUnsaved() {
  const pane = $('#settingsPane');
  if (pane) delete pane.dataset.unsavedEdits;
}

function patchSettingsLiveStatus() {
  updateRefreshButtons();
  if (state.settingsTab !== 'syncAccounts') return;
  const account = activeSyncAccount();
  if (!account || state.activeSyncAccountId === SYNC_ACCOUNT_DRAFT_ID) return;
  const status = $('#settingsPane .sync-account-status');
  const dot = status?.querySelector('.sync-account-dot');
  const label = status?.querySelector('span:last-child');
  const lastError = syncAccountErrorText(account);
  if (!status || !dot || !label) return;
  const statusKey = syncAccountStatusKey(account);
  status.classList.toggle('error', !!lastError);
  dot.className = `sync-account-dot ${statusKey}`;
  label.textContent = state.syncAccountBusy === 'syncing'
    ? t('syncAccounts.syncing')
    : (state.syncAccountBusy === 'saving' ? t('syncAccounts.saving') : syncAccountStatusText(account));
}

function settingsPaneReconcileDeferred() {
  const modal = $('#settingsModal');
  if (!modal?.classList.contains('open')) return false;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  const inSettings = active.closest('#settingsModal');
  if (!inSettings) return false;
  if (active.isContentEditable) return true;
  const tag = active.tagName;
  if (tag === 'INPUT' && active.type === 'checkbox') return false;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!active.closest('[role="textbox"]');
}

function scheduleSettingsPaneReconcile() {
  if (settingsPaneReconcileTimer) return;
  const retry = () => {
    settingsPaneReconcileTimer = 0;
    if (!$('#settingsModal')?.classList.contains('open')) return;
    if (settingsPaneHasUnsavedEdits()) {
      patchSettingsLiveStatus();
      return;
    }
    if (settingsPaneReconcileDeferred()) {
      settingsPaneReconcileTimer = window.setTimeout(retry, 250);
      return;
    }
    prepareSettings();
  };
  settingsPaneReconcileTimer = window.setTimeout(retry, 250);
}

function reconcileSettingsProjection({ nav = false, pane = true } = {}) {
  invalidateSettings({ nav, pane });
  if (!$('#settingsModal')?.classList.contains('open')) return;
  if (settingsPaneHasUnsavedEdits()) {
    patchSettingsLiveStatus();
    return;
  }
  if (settingsPaneReconcileDeferred()) {
    scheduleSettingsPaneReconcile();
    return;
  }
  prepareSettings();
}

function openModal(prefill = '', catalog = false) {
  const modal = $('#addModal');
  modal.classList.add('open');
  const input = $('#addInput');
  if (typeof prefill === 'string') input.value = prefill;
  const directAccountId = directSyncAccount()?.id || '';
  state.addTargetAccountId = directAccountId || (enabledSyncAccounts().some((account) => account.id === state.activeAccountId)
    ? state.activeAccountId
    : '');
  const initialControl = directory.show(catalog, state.addTargetAccountId, { reset: true });
  renderAddDestination();
  if (!state.syncAccountsLoaded && !state.syncAccountsLoading) {
    loadSyncAccounts({ silent: true }).catch(() => {});
  }
  renderAddProgress();
  addModalSession = activateDialog(modal, closeModal, initialControl);
}
function closeModal() {
  const modal = $('#addModal');
  if (!modal?.classList.contains('open')) return;
  addModalSession?.deactivate();
  addModalSession = null;
  modal.classList.remove('open');
  state.addProgressRequestId = '';
  state.addProgress = [];
  state.addProgressSummary = null;
  state.addTargetAccountId = '';
  state.addDestinationRenderLimit = 10;
  directory.show(false, '', { reset: true });
  renderAddProgress();
}

function addTargetsFromText(value = '') {
  return window.TIDINGS_FEED_INPUT.splitTargets(value);
}

function enabledSyncAccounts() {
  return state.syncAccounts.filter((account) => account.enabled !== false && account.provider === 'freshrss');
}

function renderAddDestination() {
  const select = $('#addDestination');
  const hint = $('#addDestinationHint');
  if (!select || !hint) return;
  const accounts = enabledSyncAccounts();
  const directAccount = directSyncAccount();
  const container = select.closest('.add-destination');
  if (container) {
    container.hidden = accounts.length === 0 || !!directAccount;
    container.style.display = accounts.length === 0 || directAccount ? 'none' : '';
  }
  const visibleAccounts = accounts.slice(0, state.addDestinationRenderLimit);
  const moreCount = accounts.length - visibleAccounts.length;
  if (directAccount) state.addTargetAccountId = directAccount.id;
  else if (state.addTargetAccountId && !accounts.some((account) => account.id === state.addTargetAccountId)) state.addTargetAccountId = '';
  select.innerHTML = [
    `<option value="">${esc(t('add.destination.local'))}</option>`,
    ...visibleAccounts.map((account) => `<option value="${esc(account.id)}">${esc(t('add.destination.freshRss', { name: account.displayName || account.username || t('syncAccounts.defaultName') }))}</option>`),
    ...(moreCount > 0 ? [`<option value="__more_sync_accounts__">${esc(t('add.destination.showMore', { count: moreCount }))}</option>`] : [])
  ].join('');
  select.value = state.addTargetAccountId;
  select.disabled = state.syncAccountsLoading || directory.busy;
  select.setAttribute('aria-busy', String(state.syncAccountsLoading));
  hint.textContent = accounts.length ? t('add.destination.hint') : t('add.destination.noAccount');
  $('#addPrivate').hidden = !!state.addTargetAccountId;
  directory.sync(state.addTargetAccountId);
}

function renderAddProgress() {
  const box = $('#addProgress');
  if (!box) return;
  if (!state.addProgress.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  if (state.addProgress.length === 1) {
    const item = state.addProgress[0];
    const status = item.status || 'pending';
    const type = FEED_VIEW_OPTIONS.some((option) => option.value === item.feedType) ? item.feedType : '';
    const sourceType = type ? t(`add.sourceType.${type}`) : '';
    const icon = ICONS[type || 'articles'];
    const label = status === 'ok'
      ? t('add.progress.ok')
      : (status === 'duplicate'
          ? t('add.progress.duplicate')
          : (status === 'error' ? t('add.progress.error') : (status === 'running' ? t('add.progress.running') : t('add.progress.pending'))));
    const complete = (status === 'ok' || status === 'duplicate') && type;
    const title = complete
      ? t('add.detectedTitle', { type: sourceType })
      : (status === 'error' ? t('add.detectFailedTitle') : t('add.detectingTitle'));
    const description = complete
      ? t('add.detectedDestination', { view: viewLabel(type) })
      : (status === 'error'
          ? (item.error || t('add.detectFailedDescription'))
          : t('add.detectingDescription'));
    box.className = `add-progress add-progress-single ${status}${type ? ` type-${type}` : ''}`;
    box.innerHTML = `<div class="add-progress-card" data-add-progress-index="0" aria-live="polite">
      <div class="add-progress-visual">
        <span class="add-progress-orbit" aria-hidden="true"></span>
        <span class="add-progress-icon" aria-hidden="true">${icon}</span>
      </div>
      <div class="add-progress-copy">
        <div class="add-progress-card-head"><strong>${esc(title)}</strong><span class="add-progress-badge">${esc(label)}</span></div>
        <p>${esc(description)}</p>
        <span class="add-progress-card-url" title="${esc(item.input || '')}">${esc(item.input || '')}</span>
      </div>
    </div>`;
    return;
  }
  box.className = 'add-progress';
  box.innerHTML = state.addProgress.map((item, index) => {
    const status = item.status || 'pending';
    const label = status === 'ok'
      ? t('add.progress.ok')
      : (status === 'duplicate'
          ? t('add.progress.duplicate')
          : (status === 'error' ? t('add.progress.error') : (status === 'running' ? t('add.progress.running') : t('add.progress.pending'))));
    const detail = item.detail || item.error || item.xmlUrl || '';
    return `<div class="add-progress-row ${status}" data-add-progress-index="${index}">
      <div class="add-progress-state">${label}</div>
      <div class="add-progress-url">${esc(item.input || '')}</div>
      ${detail ? `<div class="add-progress-detail">${esc(detail)}</div>` : ''}
    </div>`;
  }).join('');
}

function applyAddFeedsProgress(progress) {
  if (!progress?.requestId || progress.requestId !== state.addProgressRequestId) return;
  if (progress.phase === 'start') {
    state.addProgressSummary = null;
    state.addProgress = (progress.targets || []).map((input) => ({ input, status: 'pending' }));
    renderAddProgress();
    return;
  }
  if (progress.phase === 'item-start' && state.addProgress[progress.index]) {
    state.addProgress[progress.index].status = 'running';
    renderAddProgress();
    return;
  }
  if (progress.phase === 'item-done' && state.addProgress[progress.index]) {
    const ok = !!progress.result?.ok;
    const disposition = progress.disposition || (ok ? 'added' : 'abnormal');
    const errorCode = progress.result?.errorCode || progress.feed?.errorCode || '';
    const rawError = progress.result?.error || progress.feed?.error || errorCode;
    const platform = !state.addTargetAccountId && window.TIDINGS_FEED_INPUT.platformUrl(progress.input);
    const explanation = rawError ? errorText({ code: errorCode, message: rawError, details: rawError }) : '';
    state.addProgress[progress.index] = {
      input: progress.input,
      status: disposition === 'duplicate' ? 'duplicate' : (ok ? 'ok' : 'error'),
      feedType: progress.feed?.type || '',
      xmlUrl: progress.feed?.xmlUrl || progress.result?.xmlUrl || '',
      detail: ok ? (progress.feed?.title || progress.result?.title || t('toast.refreshSuccess')) : '',
      error: platform && !ok ? `${explanation} ${t('china.platformFailed')}` : explanation
    };
    renderAddProgress();
    return;
  }
  if (progress.phase === 'done') {
    state.addProgressSummary = progress;
  }
}

function rssHubFallbackForItem(item = {}) {
  return item.rssHubFallback || item.result?.rssHubFallback || item.feed?.rssHubFallback || null;
}

function rssHubFallbackError(result = {}) {
  const payload = result?.result || result || {};
  const code = payload.errorCode || payload.code || result?.errorCode || result?.code || '';
  const message = payload.error || payload.message || result?.error || result?.message || code;
  return errorText({ code, message, details: message });
}

async function handleRssHubFallbacks(items = []) {
  let replacedCount = 0;
  for (const [resultIndex, item] of items.entries()) {
    const fallback = rssHubFallbackForItem(item);
    if (!fallback?.status) continue;
    const docsUrl = fallback.docsUrl || 'https://docs.rsshub.app/guide/instances';
    if (fallback.status === 'unavailable') {
      toast(t('rsshub.fallback.unavailable'), 'error', 10000, {
        label: t('rsshub.fallback.openInstances'),
        onClick: () => safeHttpUrl(docsUrl) && api?.openExternal?.(docsUrl)
      });
      continue;
    }
    if (fallback.status !== 'available') continue;
    const feedId = item.feed?.id || item.result?.feedId || item.feedId || '';
    const originalUrl = item.feed?.xmlUrl || item.result?.xmlUrl || item.input || '';
    const candidateUrl = fallback.candidateUrl || '';
    const candidateHost = fallback.candidateHost || (() => {
      try { return new URL(candidateUrl).host; } catch { return candidateUrl; }
    })();
    const confirmed = await confirmDialog({
      title: t('rsshub.fallback.title'),
      message: t('rsshub.fallback.message', { originalUrl, candidateHost }),
      detail: t('rsshub.fallback.detail', { candidateUrl }),
      detailLabel: t('rsshub.fallback.candidateLabel'),
      confirmText: t('rsshub.fallback.replace')
    });
    if (!confirmed) {
      toast(t('rsshub.fallback.keptOriginal'), 'info', 5000);
      continue;
    }
    try {
      if (!api?.replaceRssHubFeed || !feedId || !candidateUrl) {
        throw Object.assign(new Error('RSSHUB_FALLBACK_INVALID'), { code: 'RSSHUB_FALLBACK_INVALID' });
      }
      const replaced = await api.replaceRssHubFeed(feedId, candidateUrl);
      if (!replaced?.ok) {
        throw Object.assign(new Error(replaced?.result?.error || replaced?.error || 'RSSHUB_FALLBACK_REPLACE_FAILED'), {
          code: replaced?.result?.errorCode || replaced?.errorCode || 'RSSHUB_FALLBACK_REPLACE_FAILED',
          details: replaced?.result?.error || replaced?.error || ''
        });
      }
      await loadSnapshot({ keepSelection: false, silent: true });
      renderAll();
      const progressIndex = Number.isInteger(item.index) ? item.index : resultIndex;
      if (state.addProgress[progressIndex]) {
        state.addProgress[progressIndex] = {
          ...state.addProgress[progressIndex],
          status: 'ok',
          xmlUrl: candidateUrl,
          detail: t('rsshub.fallback.progressReplaced', { candidateHost }),
          error: ''
        };
        renderAddProgress();
      }
      replacedCount += 1;
      toast(t('rsshub.fallback.replaced', { candidateHost }), 'success', 6000);
    } catch (error) {
      toast(t('rsshub.fallback.replaceFailed', { error: rssHubFallbackError(error) }), 'error', 10000);
    }
  }
  return { replacedCount };
}
function cancelSettingsWarm() {
  if (settingsWarmHandle) {
    if (settingsWarmKind === 'idle' && window.cancelIdleCallback) window.cancelIdleCallback(settingsWarmHandle);
    else clearTimeout(settingsWarmHandle);
  }
  settingsWarmHandle = 0;
  settingsWarmKind = '';
}

function showPreparedSettings() {
  const modal = $('#settingsModal');
  if (!modal || settingsNavDirty || settingsPaneDirty || !settingsLayoutReady || modal.classList.contains('open')) return;
  modal.removeAttribute('inert');
  modal.setAttribute('aria-hidden', 'false');
  modal.classList.add('open');
  settingsModalSession = activateDialog(modal, closeSettings, '#settingsClose');
}

function prepareSettings() {
  if (settingsNavDirty) renderSettingsNav();
  if (settingsPaneDirty) renderSettingsPane();
}

function invalidateSettingsTabIfNeeded() {
  if (settingsRenderedTab === state.settingsTab) return;
  settingsInvalidationVersion += 1;
  settingsLayoutReady = false;
  settingsNavDirty = true;
  settingsPaneDirty = true;
}

function prepareSettingsLayout() {
  if (settingsWarmPromise) return settingsWarmPromise;
  const modal = $('#settingsModal');
  if (!modal) return Promise.resolve(false);
  invalidateSettingsTabIfNeeded();
  const version = settingsInvalidationVersion;
  modal.classList.add('prepared');
  if (!modal.classList.contains('open')) {
    modal.setAttribute('inert', '');
    modal.setAttribute('aria-hidden', 'true');
  }
  prepareSettings();
  void modal.offsetWidth;
  settingsWarmPromise = new Promise((resolve) => {
    requestAnimationFrame(() => {
      invalidateSettingsTabIfNeeded();
      settingsWarmPromise = null;
      if (version !== settingsInvalidationVersion || settingsNavDirty || settingsPaneDirty) {
        scheduleSettingsWarm({ urgent: settingsOpenRequested });
        resolve(false);
        return;
      }
      settingsLayoutReady = true;
      if (settingsOpenRequested) showPreparedSettings();
      resolve(true);
    });
  });
  return settingsWarmPromise;
}

function scheduleSettingsWarm({ urgent = false } = {}) {
  if (settingsWarmPromise) return;
  if (settingsWarmHandle && (!urgent || settingsWarmKind === 'timeout')) return;
  if (urgent) cancelSettingsWarm();
  const run = () => {
    settingsWarmHandle = 0;
    settingsWarmKind = '';
    prepareSettingsLayout();
  };
  if (!urgent && window.requestIdleCallback) {
    settingsWarmKind = 'idle';
    settingsWarmHandle = window.requestIdleCallback(run, { timeout: 1000 });
  } else {
    settingsWarmKind = 'timeout';
    settingsWarmHandle = window.setTimeout(run, 0);
  }
}

function invalidateSettings({ nav = false, pane = true } = {}) {
  settingsInvalidationVersion += 1;
  settingsLayoutReady = false;
  settingsNavDirty ||= nav;
  settingsPaneDirty ||= pane;
  if (!$('#settingsModal')?.classList.contains('open')) scheduleSettingsWarm();
}

function openSettings() {
  settingsOpenRequested = true;
  invalidateSettingsTabIfNeeded();
  if (settingsNavDirty || settingsPaneDirty || !settingsLayoutReady) {
    scheduleSettingsWarm({ urgent: true });
    return;
  }
  showPreparedSettings();
}
function closeSettings() {
  settingsSearch?.reset();
  settingsOpenRequested = false;
  if (settingsPaneReconcileTimer) {
    clearTimeout(settingsPaneReconcileTimer);
    settingsPaneReconcileTimer = 0;
  }
  const modal = $('#settingsModal');
  if (!modal?.classList.contains('open')) return;
  settingsModalSession?.deactivate();
  settingsModalSession = null;
  clearSettingsPaneUnsaved();
  modal.classList.remove('open');
  modal.setAttribute('inert', '');
  modal.setAttribute('aria-hidden', 'true');
  if (settingsNavDirty || settingsPaneDirty || !settingsLayoutReady) scheduleSettingsWarm();
}

const disabledAttr = (disabled) => (disabled ? ' disabled aria-disabled="true"' : '');
const readonlyAttr = (readonly) => (readonly ? ' readonly aria-readonly="true"' : '');
const switchHtml = (on, path, { disabled = false, label = '', id = '' } = {}) => `<label class="switch ${disabled ? 'disabled' : ''}"><input type="checkbox"${id ? ` id="${esc(id)}"` : ''}${path ? ` data-setting="${esc(path)}"` : ''} ${on ? 'checked' : ''}${label ? ` aria-label="${esc(label)}"` : ''}${disabledAttr(disabled)}><span class="track"></span><span class="thumb"></span></label>`;
const selectHtml = (path, value, options, { disabled = false } = {}) => `<select class="set-select" data-setting="${path}"${disabledAttr(disabled)}>${options.map((item) => `<option value="${esc(item.value)}" ${item.value === value ? 'selected' : ''}>${esc(item.label)}</option>`).join('')}</select>`;
const inputHtml = (path, value, type = 'text', placeholder = '', { disabled = false, readonly = false } = {}) => `<input class="set-input wide" data-setting="${path}" type="${type}" value="${esc(value || '')}" placeholder="${esc(placeholder)}"${disabledAttr(disabled)}${readonlyAttr(readonly)}>`;
const directoryInputHtml = (settingPath, value, placeholder, purpose, { disabled = false } = {}) => `
  <div class="directory-input">
    ${inputHtml(settingPath, value, 'text', placeholder, { disabled, readonly: disabled })}
    <button class="usage-btn directory-picker-btn" type="button" data-directory-setting="${esc(settingPath)}" data-directory-purpose="${esc(purpose)}"${disabledAttr(disabled)}>${esc(t('export.chooseFolder'))}</button>
  </div>`;
const numberInputHtml = (path, value, { min, max, step = 1, disabled = false, readonly = false } = {}) => `<input class="set-input wide" data-setting="${path}" type="number" value="${esc(value || '')}" ${Number.isFinite(min) ? `min="${min}"` : ''} ${Number.isFinite(max) ? `max="${max}"` : ''} step="${step}"${disabledAttr(disabled)}${readonlyAttr(readonly)}>`;

function renderSettingsNav() {
  const nav = $('#settingsNav');
  nav.innerHTML = '';
  nav.setAttribute('aria-label', t('accessibility.settingsNavigation'));
  const items = settingsNavItems();
  items.forEach((item, index) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'set-nav-item' + (item.key === state.settingsTab ? ' active' : '');
    row.dataset.settingsTab = item.key;
    row.setAttribute('aria-current', item.key === state.settingsTab ? 'page' : 'false');
    row.innerHTML = `<span class="sni-icon">${uiIcon(item.key)}</span><span>${esc(item.label)}</span>`;
    const selectTab = () => {
      if (item.key === state.settingsTab) return;
      state.settingsTab = item.key;
      renderSettingsNav();
      renderSettingsPane();
      nav.querySelector(`[data-settings-tab="${CSS.escape(item.key)}"]`)?.focus({ preventScroll: true });
    };
    row.addEventListener('click', selectTab);
    row.addEventListener('keydown', (event) => {
      const delta = event.key === 'ArrowDown' ? 1 : (event.key === 'ArrowUp' ? -1 : 0);
      if (!delta && !['Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const nextIndex = event.key === 'Home'
        ? 0
        : (event.key === 'End' ? items.length - 1 : (index + delta + items.length) % items.length);
      const next = items[nextIndex];
      if (!next) return;
      state.settingsTab = next.key;
      renderSettingsNav();
      renderSettingsPane();
      nav.querySelector(`[data-settings-tab="${CSS.escape(next.key)}"]`)?.focus();
    });
    nav.appendChild(row);
  });
  settingsNavDirty = false;
}

function renderSettingsPane() {
  const pane = $('#settingsPane');
  if (state.settingsTab !== settingsRenderedTab) pane.scrollTop = 0;
  clearSettingsPaneUnsaved();
  pane.innerHTML = SETTINGS_PANES[state.settingsTab] ? SETTINGS_PANES[state.settingsTab]() : `<div class="placeholder">${esc(t('settings.comingSoon'))}</div>`;
  wireSettingsPane();
  updateRefreshButtons();
  if (state.settingsTab === 'syncAccounts' && !state.syncAccountsLoaded && !state.syncAccountsLoading) {
    queueMicrotask(() => loadSyncAccounts().catch(() => {}));
  }
  settingsRenderedTab = state.settingsTab;
  settingsPaneDirty = false;
}

function renderProviderChoice(scene) {
  const sceneProviders = aiSceneProviders();
  const selectedId = sceneProviders[scene.key];
  const provider = aiProviders().find((item) => item.id === selectedId);
  const configured = isAiProviderConfigured(provider);
  return `
    <div class="ai-feature-provider">
      <label>${esc(t('ai.provider.useProvider'))}</label>
      <select class="set-select ai-feature-select" data-ai-scene="${esc(scene.key)}" aria-label="${esc(scene.label + ' · ' + t('ai.provider.useProvider'))}"${disabledAttr(!aiProviders().length)}>${providerSelectOptions(selectedId) || `<option>${esc(t('ai.provider.emptyTitle'))}</option>`}</select>
      <span class="${configured ? '' : 'warn'}">${esc((configured ? provider.model : t('ai.provider.incomplete')))}</span>
    </div>`;
}

function renderAiFeatureCard(scene) {
  const enabled = getSetting(scene.setting) !== false;
  const extra = scene.key === 'translate'
    ? `<div class="ai-feature-extra">
        <label>${esc(t('ai.translatePreference.title'))}</label>
        ${selectHtml('ai.translatePreference', getSetting('ai.translatePreference'), [{ value: 'bilingual', label: t('ai.translatePreference.bilingual') }, { value: 'translated', label: t('ai.translatePreference.translated') }])}
      </div>`
    : '';
  return `
    <div class="ai-feature-card ${enabled ? 'enabled' : 'disabled'}">
      <div class="ai-feature-top">
        <span class="sr-icon">${uiIcon(scene.icon)}</span>
        <div class="sr-main"><div class="sr-title">${esc(scene.label)}</div><div class="sr-desc">${esc(scene.desc)}</div></div>
        ${switchHtml(enabled, scene.setting)}
      </div>
      ${enabled ? `${renderProviderChoice(scene)}${extra}` : ''}
    </div>`;
}

function briefListInput(path, value, placeholder) {
  return `<input class="set-input wide" data-brief-list="${path}" value="${esc(listSettingText(value))}" placeholder="${esc(placeholder)}">`;
}

function briefSettingRow(icon, title, desc, control) {
  return `
    <div class="brief-setting-row">
      <span class="sr-icon">${uiIcon(icon)}</span>
      <div class="sr-main"><div class="sr-title">${esc(title)}</div><div class="sr-desc">${esc(desc)}</div></div>
      <div class="brief-setting-control">${control}</div>
    </div>`;
}

function openRadarCustomPromptDialog(opener) {
  const mask = document.createElement('div');
  mask.className = 'confirm-mask open';
  mask.innerHTML = `
    <section class="confirm-dialog radar-custom-dialog" role="dialog" aria-modal="true" aria-labelledby="radarCustomTitle" tabindex="-1">
      <h2 id="radarCustomTitle">${esc(t('ai.radarPrefs.custom.title'))}</h2>
      <p id="radarCustomHelp">${esc(t('ai.radarPrefs.custom.help'))}</p>
      <textarea id="radarCustomPromptInput" class="radar-custom-editor" maxlength="4000" aria-label="${esc(t('ai.radarPrefs.custom.title'))}" aria-describedby="radarCustomHelp" placeholder="${esc(t('ai.radarPrefs.custom.placeholder'))}">${esc(briefSettings().customPrompt || '')}</textarea>
      <div class="radar-custom-meta"><button class="usage-btn" data-custom-example type="button">${esc(t('ai.radarPrefs.custom.example'))}</button><span data-custom-count aria-live="polite"></span></div>
      <div class="confirm-actions"><button class="usage-btn" data-confirm-cancel type="button">${esc(t('common.cancel'))}</button><button class="usage-btn filled" data-custom-save type="button">${esc(t('common.save'))}</button></div>
    </section>`;
  const input = mask.querySelector('textarea');
  const save = mask.querySelector('[data-custom-save]');
  const updateCount = () => { mask.querySelector('[data-custom-count]').textContent = `${input.value.length} / 4,000`; };
  input.addEventListener('input', updateCount);
  mask.querySelector('[data-custom-example]').addEventListener('click', () => {
    input.value = t('ai.radarPrefs.custom.placeholder');
    updateCount();
    input.focus();
  });
  let session;
  let saving = false;
  const close = () => {
    if (saving) return;
    session?.deactivate();
    mask.remove();
    requestAnimationFrame(() => $('#editRadarCustomPrompt')?.focus());
  };
  mask.querySelector('[data-confirm-cancel]').addEventListener('click', close);
  mask.addEventListener('click', (event) => { if (event.target === mask) close(); });
  save.addEventListener('click', async () => {
    saving = true;
    save.disabled = true;
    try {
      await saveSettings({ brief: { customPrompt: input.value } });
      saving = false;
      close();
    } catch (error) {
      saving = false;
      save.disabled = false;
      toast(errorText(error), 'error');
    }
  });
  document.body.appendChild(mask);
  updateCount();
  session = activateDialog(mask, close, input, opener);
}

function renderBriefPreferenceSettings() {
  const brief = briefSettings();
  const autoGenerateEnabled = brief.autoGenerateEnabled !== false;
  return `
    <div class="set-section-title">${esc(t('ai.radarPrefs.title'))}</div>
    <div class="brief-settings-grid">
      ${briefSettingRow('radar', t('ai.radarPrefs.autoGenerate.title'), t('ai.radarPrefs.autoGenerate.desc'), switchHtml(autoGenerateEnabled, 'brief.autoGenerateEnabled', { label: t('ai.radarPrefs.autoGenerate.title') }))}
      ${briefSettingRow('clock', t('ai.radarPrefs.dailyTime.title'), t('ai.radarPrefs.dailyTime.desc'), `<input class="set-input wide brief-time-input" data-setting="brief.dailyTime" type="time" value="${esc(brief.dailyTime || '09:00')}" aria-label="${esc(t('ai.radarPrefs.dailyTime.title'))}"${disabledAttr(!autoGenerateEnabled)}>`)}
      ${briefSettingRow('list', t('ai.radarPrefs.detail.title'), t('ai.radarPrefs.detail.desc'), selectHtml('brief.style', brief.style || 'editorial', [
        { value: 'editorial', label: t('ai.radarPrefs.detail.editorial') },
        { value: 'minimal', label: t('ai.radarPrefs.detail.minimal') },
        { value: 'deep', label: t('ai.radarPrefs.detail.deep') },
        { value: 'custom', label: t('ai.radarPrefs.detail.custom') }
      ]))}
      ${brief.style === 'custom' ? briefSettingRow('notes', t('ai.radarPrefs.custom.title'), t('ai.radarPrefs.custom.desc'), `<div class="brief-custom-config"><div class="brief-custom-preview">${esc(brief.customPrompt || t('ai.radarPrefs.custom.empty'))}</div><button class="usage-btn" id="editRadarCustomPrompt" type="button">${esc(t('ai.radarPrefs.custom.edit'))}</button></div>`) : ''}
      ${briefSettingRow('plus', t('ai.radarPrefs.focus.title'), t('ai.radarPrefs.focus.desc'), briefListInput('brief.focusTopics', brief.focusTopics, t('radar.dialog.focusPlaceholder')))}
      ${briefSettingRow('minus', t('ai.radarPrefs.muted.title'), t('ai.radarPrefs.muted.desc'), briefListInput('brief.mutedTopics', brief.mutedTopics, t('radar.dialog.mutedPlaceholder')))}
      ${briefSettingRow('feeds', t('ai.radarPrefs.maxUnread.title'), t('ai.radarPrefs.maxUnread.desc'), numberInputHtml('brief.maxUnread', brief.maxUnread || 400, { min: 10, max: 1000, step: 10 }))}
      ${briefSettingRow('layout', t('ai.radarPrefs.maxTopics.title'), t('ai.radarPrefs.maxTopics.desc'), inputHtml('brief.maxTopics', brief.maxTopics || 5, 'number'))}
      ${briefSettingRow('book', t('ai.radarPrefs.maxDeepItems.title'), t('ai.radarPrefs.maxDeepItems.desc'), inputHtml('brief.maxDeepItems', brief.maxDeepItems || 24, 'number'))}
      ${briefSettingRow('message', t('ai.radarPrefs.comments.title'), t('ai.radarPrefs.comments.desc'), switchHtml(brief.forumCommentEnhancement !== false, 'brief.forumCommentEnhancement'))}
      ${briefSettingRow('list', t('ai.radarPrefs.commentCandidates.title'), t('ai.radarPrefs.commentCandidates.desc'), inputHtml('brief.forumCommentCandidateLimit', brief.forumCommentCandidateLimit || 8, 'number'))}
      ${briefSettingRow('calendar', t('ai.radarPrefs.sameDay.title'), t('ai.radarPrefs.sameDay.desc'), selectHtml('brief.sameDayMode', brief.sameDayMode || 'newVersion', [
        { value: 'newVersion', label: t('radar.dialog.keepNew') },
        { value: 'replaceLatest', label: t('radar.dialog.replace') },
        { value: 'ask', label: t('ai.radarPrefs.sameDay.ask') }
      ]))}
    </div>`;
}

function renderAiFeatureSettings() {
  const providerGuide = hasConfiguredAiProvider()
    ? ''
    : `<div class="set-tip ai-provider-guide">
        <span class="set-tip-mark">!</span>
        <div class="set-tip-copy"><strong>${esc(t('ai.providerGuide.title'))}</strong><span>${esc(t('ai.providerGuide.desc'))}</span></div>
        <button class="usage-btn" data-open-ai-providers>${esc(t('ai.providerGuide.action'))}</button>
      </div>`;
  return `
    <div class="set-section-title">${esc(t('ai.features.title'))}</div>
    ${providerGuide}
    <div class="ai-feature-list">
      ${aiSceneDefs().map((scene) => renderAiFeatureCard(scene)).join('')}
    </div>
    ${renderBriefPreferenceSettings()}
    <div class="set-section-title">${esc(t('ai.usage.title'))}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('language')}</span><div class="sr-main"><div class="sr-title">${esc(t('ai.outputLanguage.title'))}</div><div class="sr-desc">${esc(t('ai.outputLanguage.desc'))}</div></div>${selectHtml('ai.outputLanguage', getSetting('ai.outputLanguage'), aiOutputLanguageOptions())}</div>
    <div class="set-usage">
      <div class="usage-box"><div class="usage-label">${esc(t('ai.usage.used'))}</div><div class="usage-value" id="usageVal">${aiSettings().tokenUsed || 0} / ${aiSettings().tokenLimit || '∞'}</div></div>
      <div class="usage-box"><div class="usage-label">${esc(t('ai.usage.limit'))}</div>${inputHtml('ai.tokenLimit', aiSettings().tokenLimit || 0, 'number')}</div>
    </div>`;
}

function providerEnabledSwitch(provider) {
  const title = provider.enabled === false ? t('ai.provider.enable') : t('ai.provider.disable');
  return `
    <label class="provider-list-switch" data-provider-toggle="${esc(provider.id)}" title="${esc(title)}">
      <input type="checkbox" data-provider-enabled="${esc(provider.id)}" ${provider.enabled === false ? '' : 'checked'}>
      <span class="track"></span><span class="thumb"></span>
    </label>`;
}

function apiKeyField(active) {
  const revealed = active.draft ? (state.revealedAiProviderKeys[active.id] || '') : '';
  const showing = !!revealed;
  const local = AI_ENDPOINT_POLICY?.classifyAiEndpoint(active.endpoint || '')?.isLocal;
  const placeholder = active.apiKey
    ? maskSecretDisplay(active.apiKey)
    : t(local ? 'ai.provider.apiKeyOptionalLocal' : 'ai.provider.apiKeyPlaceholder');
  return `
    <label class="full ai-key-field">${esc(t('ai.provider.apiKey'))}
      <div class="ai-key-input-wrap">
        <input class="set-input wide" data-ai-provider-field="apiKey" type="${showing ? 'text' : 'password'}" value="${esc(revealed)}" placeholder="${esc(showing ? '' : placeholder)}">
        ${active.draft ? `<button class="ai-key-eye" type="button" data-ai-key-toggle title="${esc(showing ? t('ai.provider.hideKey') : t('ai.provider.showKey'))}" aria-label="${esc(showing ? t('ai.provider.hideKey') : t('ai.provider.showKey'))}">
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M2.5 12s3.4-6 9.5-6 9.5 6 9.5 6-3.4 6-9.5 6-9.5-6-9.5-6Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.8" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>
        </button>` : ''}
      </div>
    </label>`;
}

function aiTestResultHtml() {
  return '<div class="ai-test-result" id="aiTestResult" aria-live="polite"></div>';
}

function credentialStorageNoticeHtml() {
  const status = aiSettings().credentialStorageStatus;
  if (!['session', 'unavailable'].includes(status)) return '';
  const copyKey = status === 'session'
    ? 'ai.provider.credentialSessionOnly'
    : 'ai.provider.credentialUnavailable';
  return `<div class="credential-storage-note ${status}" role="status"><span aria-hidden="true">ⓘ</span><p>${esc(t(platformKey(copyKey)))}</p></div>`;
}

function setAiTestResult(type, message) {
  const resultEl = $('#aiTestResult');
  if (!resultEl) return;
  resultEl.className = `ai-test-result ${type}`;
  resultEl.innerHTML = message ? `<strong>${esc(type === 'success' ? t('ai.test.success') : (type === 'loading' ? t('ai.test.loading') : t('ai.test.error')))}</strong><span>${esc(message)}</span>` : '';
}

function renderAiProviderSettings() {
  const providers = visibleAiProviders();
  const active = activeAiProvider();
  const preset = providerTypePreset(active?.provider);
  const presetCopy = providerTypeCopy(preset);
  const activeName = providerFormName(active || {});
  const consentCount = Object.keys(settings().privacy?.aiProviderConsents || {}).length;
  return `
    <div class="set-section-title">${esc(t('nav.aiProviders'))}</div>
    <div class="ai-provider-workspace">
      <aside class="ai-provider-list">
        <button class="ai-provider-add" id="btnAiProviderAdd">+ ${esc(t('ai.provider.add'))}</button>
        ${providers.map((provider) => `
          <div class="ai-provider-card ${provider.id === active.id ? 'active' : ''} ${provider.enabled === false ? 'off' : ''}" data-ai-provider-select="${esc(provider.id)}" role="button" tabindex="0">
            ${providerIconHtml(provider, 'list')}
            <span class="provider-main"><strong><span class="provider-name-text">${esc(providerDisplayName(provider))}</span>${provider.draft ? `<small>${esc(t('ai.provider.draft'))}</small>` : ''}</strong><em>${esc(provider.model || t('ai.provider.noModel'))}</em></span>
            ${providerEnabledSwitch(provider)}
          </div>`).join('')}
      </aside>
      <section class="ai-provider-detail">
        ${state.providerCatalogOpen ? renderProviderCatalog() : (active ? `
        <div class="provider-type-callout" id="providerTypeTip">${esc(presetCopy.hint)}</div>
        <div class="provider-form-grid">
          <label class="full">${esc(t('ai.provider.name'))}<input class="set-input wide" data-ai-provider-field="name" value="${esc(activeName)}" placeholder="${esc(t('ai.provider.namePlaceholder'))}"></label>
          <label class="full">${esc(t('ai.provider.type'))}<select class="set-select wide-select" data-ai-provider-field="provider">${providerTypeOptions(active.provider)}</select></label>
          <label>${esc(t('ai.provider.temperature'))}<input class="set-input wide" data-ai-provider-field="temperature" type="number" min="0" max="2" step="0.1" value="${esc(active.temperature ?? '')}" placeholder="${esc(t('ai.provider.temperatureDefault'))}" title="${esc(t('ai.provider.temperatureDefault'))}"></label>
          <label class="full">${esc(t('ai.provider.model'))}<input class="set-input wide" data-ai-provider-field="model" value="${esc(active.model)}" placeholder="${esc(preset.model || t('ai.provider.modelPlaceholder'))}"></label>
          <label class="full">${esc(t('ai.provider.baseUrl'))}<input class="set-input wide" data-ai-provider-field="endpoint" type="url" value="${esc(active.endpoint)}" placeholder="${esc(preset.endpoint || 'https://api.example.com/v1')}"></label>
          ${apiKeyField(active)}
        </div>
        <details class="ai-advanced" open>
          <summary>${esc(t('ai.provider.advanced'))}</summary>
          <label>${esc(t('ai.provider.customParams'))}</label>
          <textarea id="aiProviderOptions" spellcheck="false" placeholder='${esc(t('ai.provider.customParamsPlaceholder'))}'>${esc(active.providerOptionsText ?? jsonText(active.providerOptions))}</textarea>
        </details>
        <div class="set-card-foot provider-actions">
          <button class="usage-btn filled provider-save-action" id="btnAiProviderSave">${esc(t('ai.provider.save'))}</button>
          <button class="usage-btn brand-outline-action provider-test-action" id="btnAiProviderTest">${esc(t('ai.provider.test'))}</button>
          <span class="provider-action-spacer"></span>
          <button class="usage-btn provider-copy-action" id="btnAiProviderCopy">${esc(t('ai.provider.copyDraft'))}</button>
          <button class="usage-btn danger provider-delete-action" id="btnAiProviderDelete">${esc(t('common.delete'))}</button>
        </div>
        ${credentialStorageNoticeHtml()}
        ${aiTestResultHtml()}
        <div class="ai-consent-settings">
          <div><strong>${esc(t('ai.consent.manageTitle'))}</strong><p>${esc(t(consentCount ? platformKey('ai.consent.manageGranted') : 'ai.consent.manageEmpty', { count: consentCount }))}</p></div>
          <button class="usage-btn danger" id="btnRevokeAiConsent"${disabledAttr(!consentCount)}>${esc(t('ai.consent.revoke'))}</button>
        </div>
        ` : `<div class="ai-provider-empty"><span>AI</span><strong>${esc(t('ai.provider.emptyTitle'))}</strong><p>${esc(t('ai.provider.emptyDesc'))}</p></div>`)}
      </section>
    </div>`;
}

function exportSettingRow(icon, title, desc, control, status = '') {
  return `
    <div class="export-setting-row">
      <span class="sr-icon">${uiIcon(icon)}</span>
      <div class="sr-main"><div class="sr-title">${esc(title)}</div><div class="sr-desc">${esc(desc)}</div>${status ? `<span class="sr-status">${esc(status)}</span>` : ''}</div>
      <div class="export-setting-control">${control}</div>
    </div>`;
}

function renderIntegrationSettings() {
  const obsidian = getSetting('integrations.obsidian') || {};
  const configured = !!obsidian.path;
  return `
    <div class="set-section-title integrations-title"><span>${esc(t('nav.integrations'))}</span></div>
    <p class="integrations-intro">${esc(t('integrations.intro'))}</p>
    <section class="integration-card ${obsidian.enabled ? 'enabled' : ''}">
      <div class="integration-card-head">
        <span class="integration-logo">◈</span>
        <div><h2>Obsidian</h2><p>${esc(t('integrations.obsidian.desc'))}</p></div>
        <span class="integration-status ${configured ? 'configured' : ''}">${esc(t(configured ? 'integrations.configured' : 'integrations.notConfigured'))}</span>
      </div>
      <div class="integration-setting-list">
        ${exportSettingRow('check', t('integrations.obsidian.enabled.title'), t('integrations.obsidian.enabled.desc'), switchHtml(!!obsidian.enabled, 'integrations.obsidian.enabled'))}
        ${exportSettingRow('folder', t('integrations.obsidian.path.title'), t('integrations.obsidian.path.desc'), directoryInputHtml('integrations.obsidian.path', obsidian.path, t(platformKey('integrations.obsidian.path.placeholder')), 'obsidian'))}
        ${exportSettingRow('ai', t('integrations.obsidian.aiDescription.title'), t('integrations.obsidian.aiDescription.desc'), switchHtml(!!obsidian.aiDescription, 'integrations.obsidian.aiDescription', { disabled: !obsidian.enabled }))}
      </div>
    </section>
    <p class="integrations-future">${esc(t('integrations.future'))}</p>`;
}

const SYNC_ACCOUNT_DRAFT_ID = '__new_sync_account__';

function activeSyncAccount() {
  if (state.activeSyncAccountId === SYNC_ACCOUNT_DRAFT_ID) return state.syncAccountDraft;
  return state.syncAccounts.find((account) => account.id === state.activeSyncAccountId)
    || state.syncAccounts[0]
    || null;
}

function syncAccountStatusKey(account = {}) {
  if (account.enabled === false) return 'disabled';
  if (account.status === 'error' || account.lastErrorCode) return 'error';
  if (account.status === 'ok' || account.lastSyncAt || account.lastSyncedAt) return 'ok';
  return account.status === 'syncing' ? 'syncing' : 'idle';
}

function syncAccountStatusText(account = {}) {
  const status = t(`syncAccounts.status.${syncAccountStatusKey(account)}`);
  const lastSyncAt = account.lastSyncAt || account.lastSyncedAt || '';
  const synced = lastSyncAt
    ? t('syncAccounts.lastSyncAt', { date: formatSyncDateTime(lastSyncAt) })
    : t('syncAccounts.neverSynced');
  const queued = Number(account.queuedMutations) > 0
    ? t('syncAccounts.queuedMutations', { count: Number(account.queuedMutations) })
    : '';
  return [status, synced, queued].filter(Boolean).join(' · ');
}

function syncAccountErrorText(account = {}) {
  if (!account.lastError && !account.lastErrorCode) return '';
  return errorText({
    code: account.lastErrorCode || 'SYNC_FAILED',
    message: account.lastError || account.lastErrorCode || 'SYNC_FAILED',
    details: account.lastError || ''
  });
}

function renderSyncAccountCard(account, active, busy) {
  const status = syncAccountStatusKey(account);
  const name = account.displayName || account.username || t('syncAccounts.defaultName');
  return `
    <article class="sync-account-card ${active ? 'active' : ''} ${account.enabled === false ? 'off' : ''}">
      <button class="sync-account-select" type="button" data-sync-account-select="${esc(account.id)}" aria-pressed="${active ? 'true' : 'false'}">
        <span class="sync-account-logo" aria-hidden="true">${uiIcon('syncAccounts')}</span>
        <span class="sync-account-card-copy"><strong>${esc(name)}</strong><small>${esc(account.username || account.serverUrl)}</small></span>
        <span class="sync-account-dot ${esc(status)}" aria-label="${esc(t(`syncAccounts.status.${status}`))}"></span>
      </button>
      <label class="sync-account-list-switch" title="${esc(t(account.enabled === false ? 'syncAccounts.enable' : 'syncAccounts.disable'))}">
        <input type="checkbox" data-sync-account-enabled="${esc(account.id)}" ${account.enabled === false ? '' : 'checked'}${disabledAttr(busy)} aria-label="${esc(t(account.enabled === false ? 'syncAccounts.enableAccount' : 'syncAccounts.disableAccount', { name }))}">
        <span class="track"></span><span class="thumb"></span>
      </label>
    </article>`;
}

function renderSyncAccountSettings() {
  const busy = !!state.syncAccountBusy;
  const active = activeSyncAccount();
  if (active && state.activeSyncAccountId !== SYNC_ACCOUNT_DRAFT_ID && state.activeSyncAccountId !== active.id) {
    state.activeSyncAccountId = active.id;
  }
  const visibleAccounts = state.syncAccounts.slice(0, state.syncAccountRenderLimit);
  const moreCount = Math.max(0, state.syncAccounts.length - visibleAccounts.length);
  const list = visibleAccounts.map((account) => renderSyncAccountCard(account, active?.id === account.id, busy)).join('');
  const loadState = state.syncAccountsLoading
    ? `<div class="sync-account-loading" role="status" aria-live="polite">${esc(t('syncAccounts.loading'))}</div>`
    : (state.syncAccountsLoadError
        ? `<div class="sync-account-loading error" role="alert" aria-live="assertive" aria-atomic="true">${esc(state.syncAccountsLoadError)}<button class="usage-btn" type="button" id="btnSyncAccountsRetry">${esc(t('syncAccounts.retry'))}</button></div>`
        : '');
  const empty = !state.syncAccountsLoading && !state.syncAccountsLoadError && !active
    ? `<div class="sync-account-empty"><span aria-hidden="true">${uiIcon('syncAccounts')}</span><strong>${esc(t('syncAccounts.emptyTitle'))}</strong><p>${esc(t('syncAccounts.emptyDesc'))}</p></div>`
    : '';
  const detail = active ? renderSyncAccountDetail(active, busy) : empty;
  return `
    <div class="set-section-title sync-accounts-title"><span>${esc(t('nav.syncAccounts'))}</span><span class="sync-account-count">${esc(t(state.syncAccounts.length === 1 ? 'syncAccounts.countOne' : 'syncAccounts.count', { count: state.syncAccounts.length }))}</span></div>
    <p class="sync-accounts-intro">${esc(t('syncAccounts.intro'))}</p>
    ${state.syncAccounts.length ? syncCredentialStorageNoticeHtml() : ''}
    ${loadState}
    <div class="sync-account-workspace">
      <aside class="sync-account-list" aria-label="${esc(t('syncAccounts.accountList'))}">
        <button class="sync-account-add" id="btnSyncAccountAdd" type="button"${disabledAttr(busy)}>+ ${esc(t('syncAccounts.add'))}</button>
        ${list}
        ${moreCount ? `<button class="sync-account-more" id="btnSyncAccountMore" type="button">${esc(t('syncAccounts.showMore', { count: moreCount }))}</button>` : ''}
      </aside>
      <section class="sync-account-detail" aria-label="${esc(t('syncAccounts.accountDetails'))}">${detail}</section>
    </div>`;
}

function syncCredentialStorageNoticeHtml() {
  const status = state.syncCredentialStorageStatus || aiSettings().credentialStorageStatus;
  if (!['session', 'unavailable'].includes(status)) return '';
  const copyKey = status === 'session'
    ? 'syncAccounts.credentialSessionOnly'
    : 'syncAccounts.credentialUnavailable';
  return `<div class="credential-storage-note ${status}" role="status"><span aria-hidden="true">ⓘ</span><p>${esc(t(platformKey(copyKey)))}</p></div>`;
}

function renderSyncAccountDetail(account, busy) {
  const draft = state.activeSyncAccountId === SYNC_ACCOUNT_DRAFT_ID;
  const passwordRequired = draft || account.hasCredentials === false;
  const accountBusy = state.syncAccountBusy;
  const status = draft ? t('syncAccounts.status.draft') : syncAccountStatusText(account);
  const lastError = draft ? '' : syncAccountErrorText(account);
  const name = account.displayName || account.username || t('syncAccounts.defaultName');
  const showOnlyMode = draft ? '' : exportSettingRow(
    'eye',
    t('syncAccounts.showOnly.title'),
    t('syncAccounts.showOnly.desc'),
    switchHtml(!!account.showOnlyThisAccount, '', {
      disabled: busy || account.enabled === false,
      id: 'syncAccountShowOnly'
    })
  );
  return `
    <form id="syncAccountForm" class="sync-account-form" novalidate>
      <div class="sync-account-detail-head">
        <div><span class="sync-account-provider">FreshRSS</span><h2>${esc(draft ? t('syncAccounts.newTitle') : name)}</h2></div>
        ${draft ? '' : `<label class="switch"><input type="checkbox" id="syncAccountEnabled" ${account.enabled === false ? '' : 'checked'}${disabledAttr(busy)} aria-label="${esc(t('syncAccounts.enabledField'))}"><span class="track"></span><span class="thumb"></span></label>`}
      </div>
      <div class="sync-account-status ${lastError ? 'error' : ''}" ${lastError ? 'role="alert" aria-live="assertive"' : 'role="status" aria-live="polite"'} aria-atomic="true">
        <span class="sync-account-dot ${esc(draft ? 'draft' : syncAccountStatusKey(account))}" aria-hidden="true"></span>
        <span>${esc(accountBusy === 'syncing' ? t('syncAccounts.syncing') : (accountBusy === 'saving' ? t('syncAccounts.saving') : status))}</span>
      </div>
      ${lastError ? `<p class="sync-account-error">${esc(lastError)}</p>` : ''}
      <div class="sync-account-form-grid">
        <label class="full">${esc(t('syncAccounts.displayName'))}<input class="set-input wide" data-sync-account-field="displayName" value="${esc(account.displayName || '')}" placeholder="${esc(t('syncAccounts.displayNamePlaceholder'))}" required${disabledAttr(busy)}></label>
        <label class="full">${esc(t('syncAccounts.serverUrl'))}<input class="set-input wide" data-sync-account-field="serverUrl" type="url" inputmode="url" value="${esc(account.serverUrl || '')}" placeholder="https://rss.example.com" autocomplete="url" required${disabledAttr(busy)}></label>
        <label>${esc(t('syncAccounts.username'))}<input class="set-input wide" data-sync-account-field="username" value="${esc(account.username || '')}" autocomplete="username" required${disabledAttr(busy)}></label>
        <label>${esc(t('syncAccounts.apiPassword'))}<input class="set-input wide" data-sync-account-field="password" type="password" value="" placeholder="${esc(passwordRequired ? t('syncAccounts.apiPasswordPlaceholder') : t('syncAccounts.apiPasswordKeepPlaceholder'))}" autocomplete="new-password" ${passwordRequired ? 'required' : ''}${disabledAttr(busy)}></label>
      </div>
      <p class="sync-account-security-note">${esc(t(platformKey('syncAccounts.passwordSecurity')))}</p>
      ${showOnlyMode}
      <div class="sync-account-actions">
          <button class="usage-btn filled" id="btnSyncAccountSave" type="submit"${disabledAttr(busy)}>${esc(t(draft ? 'syncAccounts.connectAndSave' : 'syncAccounts.saveChanges'))}</button>
        ${draft ? '' : `<button class="usage-btn brand-outline-action" id="btnSyncAccountNow" type="button"${disabledAttr(busy || account.enabled === false)}>${esc(t(accountBusy === 'syncing' ? 'syncAccounts.syncing' : 'syncAccounts.syncNow'))}</button><button class="usage-btn danger" id="btnSyncAccountDelete" type="button"${disabledAttr(busy)}>${esc(t('syncAccounts.delete'))}</button>`}
      </div>
    </form>`;
}

function syncAccountInput() {
  const rawValue = (name) => String(document.querySelector(`[data-sync-account-field="${name}"]`)?.value || '');
  const value = (name) => rawValue(name).trim();
  const input = {
    provider: 'freshrss',
    displayName: value('displayName'),
    serverUrl: value('serverUrl'),
    username: value('username'),
    enabled: $('#syncAccountEnabled')?.checked ?? true,
    showOnlyThisAccount: $('#syncAccountShowOnly')?.checked ?? false
  };
  const password = rawValue('password');
  if (password) input.password = password;
  return input;
}

function validateSyncAccountInput(input, draft) {
  if (!input.displayName) return t('syncAccounts.validation.displayName');
  if (!input.serverUrl) return t('syncAccounts.validation.serverUrl');
  try {
    const url = new URL(input.serverUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('invalid');
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const loopbackHttp = url.protocol === 'http:' && (hostname === 'localhost'
      || hostname.endsWith('.localhost')
      || hostname === '::1'
      || /^127(?:\.\d{1,3}){3}$/.test(hostname));
    if (url.protocol !== 'https:' && !loopbackHttp) throw new Error('insecure');
  } catch {
    return t('syncAccounts.validation.serverUrl');
  }
  if (!input.username) return t('syncAccounts.validation.username');
  if (draft && !input.password) return t('syncAccounts.validation.password');
  return '';
}

async function loadSyncAccounts({ focusId = '', silent = false } = {}) {
  if (state.syncAccountsLoading) return;
  state.syncAccountsLoading = true;
  state.syncAccountsLoadError = '';
  if (!silent && $('#settingsModal')?.classList.contains('open') && state.settingsTab === 'syncAccounts') renderSettingsPane();
  try {
    if (!api?.listSyncAccounts) throw Object.assign(new Error('SYNC_ACCOUNTS_UNAVAILABLE'), { code: 'SYNC_ACCOUNTS_UNAVAILABLE' });
    const result = await api.listSyncAccounts();
    state.syncAccounts = Array.isArray(result) ? result : (Array.isArray(result?.accounts) ? result.accounts : []);
    if (applyDirectAccountScope() && api?.queryEntries) {
      state.articleListPage = { key: '', nextCursor: null, loading: false };
      state.mediaListPage = { key: '', nextCursor: null, loading: false };
      if (isMedia(state.view)) await loadMediaListPage({ reset: true });
      else await loadArticleListPage({ reset: true });
      state.activeArticle = currentListItems()[0]?.id || '';
    }
    const selected = focusId || state.activeSyncAccountId;
    const preserveDraft = selected === SYNC_ACCOUNT_DRAFT_ID && !!state.syncAccountDraft;
    state.activeSyncAccountId = preserveDraft
      ? SYNC_ACCOUNT_DRAFT_ID
      : (state.syncAccounts.some((account) => account.id === selected) ? selected : (state.syncAccounts[0]?.id || ''));
    if (!preserveDraft) state.syncAccountDraft = null;
    state.syncAccountsLoaded = true;
  } catch (error) {
    state.syncAccountsLoaded = true;
    state.syncAccountsLoadError = errorText(error);
  } finally {
    state.syncAccountsLoading = false;
    reconcileSettingsProjection();
    if ($('#addModal')?.classList.contains('open')) renderAddDestination();
    renderFeeds();
  }
}

function addSyncAccountDraft() {
  state.activeSyncAccountId = SYNC_ACCOUNT_DRAFT_ID;
  state.syncAccountDraft = { id: SYNC_ACCOUNT_DRAFT_ID, provider: 'freshrss', displayName: '', serverUrl: '', username: '', enabled: true, status: 'idle' };
  renderSettingsPane();
  document.querySelector('[data-sync-account-field="displayName"]')?.focus();
}

function updateSyncAccountDraftFromForm() {
  if (state.activeSyncAccountId !== SYNC_ACCOUNT_DRAFT_ID || !state.syncAccountDraft) return;
  const input = syncAccountInput();
  delete input.password;
  state.syncAccountDraft = { ...state.syncAccountDraft, ...input };
}

async function saveSyncAccount() {
  const draft = state.activeSyncAccountId === SYNC_ACCOUNT_DRAFT_ID;
  const current = activeSyncAccount();
  if (!current || state.syncAccountBusy) return;
  const input = syncAccountInput();
  const validationError = validateSyncAccountInput(input, draft || current.hasCredentials === false);
  if (validationError) {
    toast(validationError, 'error');
    const missingField = !input.displayName ? 'displayName' : (!input.serverUrl ? 'serverUrl' : (!input.username ? 'username' : 'password'));
    document.querySelector(`[data-sync-account-field="${missingField}"]`)?.focus();
    return;
  }
  state.syncAccountBusy = 'saving';
  let savedSuccessfully = false;
  renderSettingsPane();
  try {
    const saved = await run(t(draft ? 'syncAccounts.connectAndSave' : 'syncAccounts.saveChanges'), () => (
      draft ? api.addSyncAccount(input) : api.updateSyncAccount(current.id, input)
    ));
    await loadSyncAccounts({ focusId: saved?.id || current.id, silent: true });
    if (draft && saved?.id) await requestSyncProjectionRefresh([saved]);
    if (draft && !saved?.id) {
      const match = state.syncAccounts.find((account) => account.serverUrl === input.serverUrl && account.username === input.username);
      if (match) state.activeSyncAccountId = match.id;
    }
    if (saved?.credentialStorageStatus) state.syncCredentialStorageStatus = saved.credentialStorageStatus;
    const sessionOnly = saved?.credentialStorageStatus === 'session';
    toast(t(sessionOnly ? 'syncAccounts.savedSessionOnly' : (draft ? 'syncAccounts.connected' : 'syncAccounts.saved')), 'success');
    savedSuccessfully = true;
  } finally {
    state.syncAccountBusy = '';
    if ($('#settingsModal')?.classList.contains('open') && state.settingsTab === 'syncAccounts') {
      reconcileSettingsProjection();
      if (!savedSuccessfully) {
        for (const [name, value] of Object.entries(input)) {
          const field = document.querySelector(`[data-sync-account-field="${name}"]`);
          if (field) field.value = value;
        }
      }
    }
  }
}

async function setSyncAccountEnabled(accountId, enabled) {
  if (!accountId || state.syncAccountBusy) return;
  state.syncAccountBusy = 'saving';
  renderSettingsPane();
  try {
    await run(t(enabled ? 'syncAccounts.enable' : 'syncAccounts.disable'), () => api.updateSyncAccount(accountId, { enabled }));
    await loadSyncAccounts({ focusId: accountId, silent: true });
    toast(t(enabled ? 'syncAccounts.enabled' : 'syncAccounts.disabled'), 'success');
  } finally {
    state.syncAccountBusy = '';
    reconcileSettingsProjection();
  }
}

async function syncAccountNow() {
  const account = activeSyncAccount();
  if (!account?.id || state.activeSyncAccountId === SYNC_ACCOUNT_DRAFT_ID || state.syncAccountBusy) return;
  state.syncAccountBusy = 'syncing';
  renderSettingsPane();
  try {
    const result = await run(t('syncAccounts.syncNow'), () => api.syncAccountNow(account.id));
    await requestSyncProjectionRefresh(result?.account ? [result.account] : []);
    await loadSyncAccounts({ focusId: account.id, silent: true });
    toast(t('syncAccounts.syncComplete'), 'success');
  } finally {
    state.syncAccountBusy = '';
    reconcileSettingsProjection();
  }
}

function purgeDeletedSyncAccount(accountId) {
  if (!accountId) return;
  const allFeeds = appData.feedsRaw || [];
  const feedById = new Map(allFeeds.map((feed) => [feed.id, feed]));
  const removedFeedIds = new Set(allFeeds
    .filter((feed) => feed.accountId === accountId)
    .map((feed) => feed.id));
  const removedCategoryIds = new Set((appData.categories || [])
    .filter((category) => category.accountId === accountId)
    .map((category) => category.id));
  const removedEntryIds = new Set();
  const projectedItems = [
    ...Object.values(appData.articles || {}).flatMap((section) => section?.items || []),
    ...(appData.videos || []),
    ...(appData.pictures || []),
    ...state.listVirtualItems,
    ...state.mediaVirtualItems,
    ...Object.values(appData.content || {})
  ];
  for (const item of projectedItems) {
    for (const copy of Array.isArray(item?.copies) ? item.copies : []) {
      if (copy?.id && (copy.accountId === accountId || removedFeedIds.has(copy.feedId))) removedEntryIds.add(copy.id);
    }
  }
  const projectSurvivingItem = (item = {}) => {
    const copies = Array.isArray(item.copies) ? item.copies.filter((copy) => copy?.id && copy?.feedId) : [];
    if (copies.length) {
      const survivingCopies = copies.filter((copy) => copy.accountId !== accountId && !removedFeedIds.has(copy.feedId));
      if (!survivingCopies.length) return null;
      const representative = survivingCopies.find((copy) => copy.id === item.id)
        || survivingCopies.find((copy) => copy.feedId === item.feedId)
        || survivingCopies[0];
      const next = {
        ...item,
        id: representative.id,
        feedId: representative.feedId,
        feedIds: [...new Set(survivingCopies.map((copy) => copy.feedId))],
        duplicateIds: [...new Set(survivingCopies.map((copy) => copy.id))],
        copies: survivingCopies
      };
      const survivingFeed = feedById.get(representative.feedId);
      const survivingAccountId = representative.accountId || survivingFeed?.accountId || '';
      if (survivingAccountId) {
        next.accountId = survivingAccountId;
        next.provider = survivingFeed?.provider || next.provider;
      } else {
        delete next.accountId;
        delete next.provider;
        delete next.remoteId;
      }
      return next;
    }
    const feedIds = itemFeedIds(item);
    if (!feedIds.length) {
      return item.accountId === accountId || removedEntryIds.has(item.id) ? null : item;
    }
    const survivingIndexes = feedIds
      .map((feedId, index) => (removedFeedIds.has(feedId) ? -1 : index))
      .filter((index) => index >= 0);
    if (!survivingIndexes.length) return null;
    const duplicateIds = Array.isArray(item.duplicateIds) ? item.duplicateIds : [];
    const next = {
      ...item,
      feedIds: survivingIndexes.map((index) => feedIds[index])
    };
    if (duplicateIds.length) {
      next.duplicateIds = duplicateIds.filter((entryId) => !removedEntryIds.has(entryId));
    }
    if (removedFeedIds.has(item.feedId) || !next.feedIds.includes(item.feedId)) {
      next.feedId = next.feedIds[0];
    }
    if (removedEntryIds.has(item.id)) {
      next.id = next.duplicateIds?.[0] || item.id;
    }
    const survivingFeed = feedById.get(next.feedId);
    if (survivingFeed?.accountId) {
      next.accountId = survivingFeed.accountId;
      next.provider = survivingFeed.provider || next.provider;
    } else {
      delete next.accountId;
      delete next.provider;
      delete next.remoteId;
    }
    return next;
  };
  const projectList = (items = []) => items.map(projectSurvivingItem).filter(Boolean);

  state.syncAccounts = state.syncAccounts.filter((account) => account.id !== accountId);
  if (state.activeSyncAccountId === accountId) state.activeSyncAccountId = state.syncAccounts[0]?.id || '';
  state.syncAccountDraft = state.activeSyncAccountId === SYNC_ACCOUNT_DRAFT_ID ? state.syncAccountDraft : null;
  state.activeAccountId = null;
  state.activeFeedId = '';
  state.activeCategoryId = '';
  state.activeArticle = '';
  state.activeVideo = '';
  state.activePicture = '';
  state.addTargetAccountId = '';
  state.feedAccountFilter = 'all';
  state.feedCategoryFilter = 'all';
  state.selectedFeedIds = new Set([...state.selectedFeedIds].filter((feedId) => !removedFeedIds.has(feedId)));
  state.collapsedAccountIds.delete(accountId);
  state.listVirtualItems = projectList(state.listVirtualItems);
  state.listVirtualItemById = new Map(state.listVirtualItems.map((item) => [item.id, item]));
  state.mediaVirtualItems = projectList(state.mediaVirtualItems);
  state.listScopeKey = '';
  state.articleListPage = { key: '', nextCursor: null, loading: false };
  state.mediaListPage = { key: '', nextCursor: null, loading: false };
  resetUnreadListRetention();

  appData.feedsRaw = (appData.feedsRaw || []).filter((feed) => feed.accountId !== accountId);
  appData.categories = (appData.categories || []).filter((category) => category.accountId !== accountId);
  for (const [view, rows] of Object.entries(appData.feeds || {})) {
    appData.feeds[view] = (rows || []).filter((row) => row.accountId !== accountId
      && !removedFeedIds.has(row.id)
      && !removedCategoryIds.has(row.id)
      && !removedCategoryIds.has(row.categoryId));
  }
  for (const section of Object.values(appData.articles || {})) {
    if (section?.items) section.items = projectList(section.items);
  }
  appData.videos = projectList(appData.videos || []);
  appData.pictures = projectList(appData.pictures || []);
  if (appData.content) {
    const survivingContent = {};
    for (const [entryId, content] of Object.entries(appData.content)) {
      const projected = projectSurvivingItem({ id: entryId, ...content });
      if (projected) survivingContent[projected.id || entryId] = projected;
    }
    appData.content = survivingContent;
  }
  rebuildRuntimeIndex();
}

async function deleteSyncAccount(opener) {
  const account = activeSyncAccount();
  if (!account?.id || state.activeSyncAccountId === SYNC_ACCOUNT_DRAFT_ID || state.syncAccountBusy) return;
  const confirmed = await confirmDialog({
    title: t('syncAccounts.deleteTitle'),
    message: t('syncAccounts.deleteConfirm', { name: account.displayName || account.username }),
    detail: t(platformKey('syncAccounts.deleteDetail')),
    confirmText: t('syncAccounts.delete'),
    danger: true
  });
  if (!confirmed) {
    opener?.focus();
    return;
  }
  state.syncAccountBusy = 'deleting';
  renderSettingsPane();
  try {
    await run(t('syncAccounts.delete'), () => api.removeSyncAccount(account.id));
    purgeDeletedSyncAccount(account.id);
    renderAll();
    await loadSnapshot({ keepSelection: false, silent: true }).catch(() => {});
    purgeDeletedSyncAccount(account.id);
    await loadSyncAccounts({ silent: true });
    purgeDeletedSyncAccount(account.id);
    if (api?.queryEntries) {
      if (isMedia(state.view)) await loadMediaListPage({ reset: true });
      else await loadArticleListPage({ reset: true });
      state.activeArticle = currentListItems()[0]?.id || '';
    }
    renderAll();
    toast(t('syncAccounts.deleted'), 'success');
  } finally {
    state.syncAccountBusy = '';
    reconcileSettingsProjection();
  }
}

function renderDataSettings() {
  const limit = getSetting('data.radarHistoryLimit') || 50;
  const cacheLimit = getSetting('data.cacheLimitMb') || 800;
  const cacheBytes = appData.dataStats?.cacheBytes || 0;
  const exportControl = `
    <label class="config-secret-check"><input type="checkbox" id="configIncludeSecrets" ${state.configIncludeSecrets ? 'checked' : ''}> <span>${esc(t('data.config.includeSecrets'))}</span></label>
    <button class="usage-btn" id="btnExportConfig">${esc(t('data.config.exportAction'))}</button>`;
  const importControl = `
    <label class="config-secret-check"><input type="checkbox" id="configImportSecrets" ${state.configImportSecrets ? 'checked' : ''}> <span>${esc(t('data.config.importSecrets'))}</span></label>
    <button class="usage-btn" id="btnImportConfig">${esc(t('data.config.importAction'))}</button>`;
  const logsControl = `<button class="usage-btn" id="btnToggleLogs"${disabledAttr(state.logsLoading)}>${esc(t(state.logsLoading ? 'data.logs.loading' : (state.logsOpen ? 'data.logs.hide' : 'data.logs.view')))}</button><button class="usage-btn" id="btnShowLogsFolder">${esc(t(platformKey('data.logs.showFolder')))}</button>`;
  const logsMeta = state.logsRecent
    ? t('data.logs.meta', { count: state.logsRecent.fileCount || 0, days: state.logsRecent.retentionDays || 3 })
    : '';
  const logsViewer = state.logsOpen
    ? `<section class="data-log-viewer" aria-label="${esc(t('data.logs.title'))}"><div class="data-log-meta">${esc(logsMeta)}</div><pre>${esc(state.logsRecent?.text || t('data.logs.empty'))}</pre></section>`
    : '';
  return `
    <div class="set-section-title">${esc(t('nav.data'))}</div>
    <div class="export-setting-list">
      ${exportSettingRow('download', t('data.config.exportTitle'), t('data.config.exportDesc'), exportControl)}
      ${exportSettingRow('upload', t('data.config.importTitle'), t('data.config.importDesc'), importControl)}
      ${exportSettingRow('trash', t('data.clearCache.title'), t('data.clearCache.desc', { size: formatBytes(cacheBytes) }), `<button class="usage-btn" id="btnClearCache">${esc(t('data.clearCache.action'))}</button>`)}
      ${exportSettingRow('data', t('data.cacheLimit.title'), t('data.cacheLimit.desc'), numberInputHtml('data.cacheLimitMb', cacheLimit, { min: 50, max: 5120, step: 50 }))}
      ${exportSettingRow('ai', t('data.radarHistory.title'), t('data.radarHistory.desc'), numberInputHtml('data.radarHistoryLimit', limit, { min: 1, max: 500, step: 1 }))}
      ${exportSettingRow('document', t('data.logs.title'), t('data.logs.desc'), logsControl)}
      ${logsViewer}
    </div>`;
}

function formatSyncDateTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(currentLocale(), {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
  }).format(date);
}

function mainlandSettings() {
  const enabled = getSetting('network.mainlandMode') === true;
  const base = getSetting('network.rsshubBase') || 'https://rss.wudifeixue.com';
  return `<section class="mainland-settings">
    <div class="set-row">
      <span class="sr-icon">${uiIcon('globe')}</span>
      <div class="sr-main"><div class="sr-title">${esc(t('china.mode'))}</div>
        <div class="sr-desc">${esc(t('china.modeDesc', { base }))}</div>
      </div>
      ${switchHtml(enabled, 'network.mainlandMode', { label: t('china.mode') })}
    </div>
    <details ${enabled ? 'open' : ''}>
      <summary>${esc(t('china.hubSettings'))}</summary>
      <form id="mainlandForm">
        <label for="mainlandBase">${esc(t('china.hubLabel'))}</label>
        <div class="mainland-controls">
          <input id="mainlandBase" type="url" value="${esc(base)}" required maxlength="512" spellcheck="false" class="set-input" aria-describedby="hubHelp">
          <button type="submit" class="usage-btn">${esc(t('china.saveBase'))}</button>
        </div>
        <p id="hubHelp">${esc(t('china.hubHelp'))}</p>
        ${enabled ? `<div class="mainland-controls">
          <button type="button" id="testMainlandNetwork" class="usage-btn">${esc(t('china.test'))}</button>
          <span>${esc(t('china.testHelp'))}</span>
        </div>` : ''}
        <output id="mainlandResult" role="status"></output>
      </form>
    </details>
  </section>`;
}

function readingTypePanel() {
  const options = (prefix, values) => values.map((value) => ({ value, label: t(`reading.${prefix}.${value}`) }));
  const sizes = Array.from({ length: 12 }, (_, i) => ({ value: String(i + 13), label: `${i + 13} ${t('reading.pixels')}` }));
  return `<section class="reading-type-panel" aria-label="${esc(t('reading.title'))}">
    <div class="reading-type-fields">
      <label>${esc(t('reading.font'))}${selectHtml('appearance.readingFont', getSetting('appearance.readingFont') || 'system', options('font', ['system', 'sans', 'serif', 'kai']))}</label>
      <label>${esc(t('reading.size'))}${selectHtml('appearance.readingSize', String(getSetting('appearance.readingSize') || 15), sizes)}</label>
      <label>${esc(t('reading.spacing'))}${selectHtml('appearance.readingSpacing', getSetting('appearance.readingSpacing') || 'regular', options('spacing', ['compact', 'regular', 'relaxed']))}</label>
    </div>
    <div class="reading-type-preview">${esc(t('reading.preview'))}</div>
  </section>`;
}

const windowsUpdatePanel = window.createWindowsUpdatePanel({
  $, t, esc, api, locale: currentLocale, getSetting, selectHtml, toast,
  openAbout: () => {
    state.settingsTab = 'about';
    invalidateSettings({ nav: true, pane: true });
    if ($('#settingsModal.open')) prepareSettings();
    else openSettings();
  }
});

const SETTINGS_PANES = {
  general: () => {
    const autoLaunchDesc = t('settings.general.autoLaunch.desc');
    return `
    <div class="set-section-title">${esc(t('nav.general'))}</div>
    ${mainlandSettings()}
    <div class="set-row"><span class="sr-icon">${uiIcon('search')}</span><div class="sr-main"><div class="sr-title">${esc(t('search.pinyin'))}</div><div class="sr-desc">${esc(t('search.pinyinDesc'))}</div></div>${switchHtml(getSetting('general.pinyinSearch') !== false, 'general.pinyinSearch', { label: t('search.pinyin') })}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('launch')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.general.autoLaunch.title'))}</div><div class="sr-desc">${esc(autoLaunchDesc)}</div></div>${switchHtml(!!getSetting('general.autoLaunch'), 'general.autoLaunch')}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('language')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.general.language.title'))}</div><div class="sr-desc">${esc(t('settings.general.language.desc'))}</div></div>${selectHtml('general.language', getSetting('general.language'), localeOptions())}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('folder')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.general.categoryDisplay.title'))}</div><div class="sr-desc">${esc(t('settings.general.categoryDisplay.desc'))}</div></div>${selectHtml('general.categoryDisplayMode', getSetting('general.categoryDisplayMode') || 'collapsed', [{ value: 'collapsed', label: t('settings.general.categoryDisplay.collapsed') }, { value: 'expanded', label: t('settings.general.categoryDisplay.expanded') }])}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('syncAccounts')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.general.refresh.title'))}</div><div class="sr-desc">${esc(t('settings.general.refresh.desc'))}</div></div>${numberInputHtml('general.refreshIntervalMinutes', getSetting('general.refreshIntervalMinutes') || 30, { min: 5, max: 525600 })}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('performance')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.general.performance.title'))}</div><div class="sr-desc">${esc(t('settings.general.performance.desc'))}</div></div>${selectHtml('general.performanceMode', getSetting('general.performanceMode') || 'low', [{ value: 'low', label: t('settings.general.performance.low') }, { value: 'balanced', label: t('settings.general.performance.balanced') }, { value: 'performance', label: t('settings.general.performance.performance') }])}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('calendar')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.general.initialUnread.title'))}</div><div class="sr-desc">${esc(t('settings.general.initialUnread.desc'))}</div></div>${selectHtml('general.initialUnreadWindowDays', String(getSetting('general.initialUnreadWindowDays') || 7), [1, 3, 7, 14, 30, 90].map((days) => ({ value: String(days), label: t('settings.general.initialUnread.days', { days }) })))}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('check')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.general.markRead.title'))}</div><div class="sr-desc">${esc(t('settings.general.markRead.desc'))}</div></div>${selectHtml('general.markReadRule', getSetting('general.markReadRule'), [{ value: 'scroll', label: t('settings.general.markRead.scroll') }, { value: 'hover', label: t('settings.general.markRead.hover') }, { value: 'open', label: t('settings.general.markRead.open') }])}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('eye')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.general.dimRead.title'))}</div><div class="sr-desc">${esc(t('settings.general.dimRead.desc'))}</div></div>${switchHtml(!!getSetting('general.dimRead'), 'general.dimRead')}</div>`;
  },

  appearance: () => {
    const dockUnread = !!getSetting('appearance.dockUnread');
    const mode = ['compact', 'exact', 'dot'].includes(getSetting('appearance.unreadDisplayMode'))
      ? getSetting('appearance.unreadDisplayMode')
      : 'compact';
    return `
    <div class="set-section-title">${esc(t('nav.appearance'))}</div>
    ${readingTypePanel()}
    ${platformInfo().dockBadge ? `<div class="set-row"><span class="sr-icon">${uiIcon('feeds')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.appearance.dockUnread.title'))}</div><div class="sr-desc">${esc(t('settings.appearance.dockUnread.desc'))}</div></div>${switchHtml(dockUnread, 'appearance.dockUnread')}</div>
    <div class="set-row unread-display-mode-row"><span class="sr-icon">${uiIcon('list')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.appearance.unreadDisplayMode.title'))}</div><div class="sr-desc">${esc(t('settings.appearance.unreadDisplayMode.desc'))}</div></div>${selectHtml('appearance.unreadDisplayMode', mode, [{ value: 'compact', label: t('settings.appearance.unreadDisplayMode.compact') }, { value: 'exact', label: t('settings.appearance.unreadDisplayMode.exact') }, { value: 'dot', label: t('settings.appearance.unreadDisplayMode.dot') }], { disabled: !dockUnread })}</div>` : ''}
    <div class="set-row"><span class="sr-icon">${uiIcon('layout')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.appearance.views.title'))}</div><div class="sr-desc">${esc(t('settings.appearance.views.desc'))}</div></div><button class="usage-btn" type="button" id="btnCustomizeViews">${esc(t('settings.appearance.views.action'))}</button></div>
    <div class="set-row"><span class="sr-icon">${uiIcon('appearance')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.appearance.theme.title'))}</div><div class="sr-desc">${esc(t('settings.appearance.theme.desc'))}</div></div>${selectHtml('appearance.theme', getSetting('appearance.theme') || 'system', [{ value: 'system', label: t('settings.theme.system') }, { value: 'light', label: t('settings.theme.light') }, { value: 'dark', label: t('settings.theme.dark') }])}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('hide')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.appearance.hideEmptyUnreadFeeds.title'))}</div><div class="sr-desc">${esc(t('settings.appearance.hideEmptyUnreadFeeds.desc'))}</div></div>${switchHtml(!!getSetting('appearance.hideEmptyUnreadFeeds'), 'appearance.hideEmptyUnreadFeeds')}</div>
    <div class="set-row"><span class="sr-icon">${uiIcon('clock')}</span><div class="sr-main"><div class="sr-title">${esc(t('settings.appearance.readerProgress.title'))}</div><div class="sr-desc">${esc(t('settings.appearance.readerProgress.desc'))}</div></div>${selectHtml('appearance.readerProgressMode', getSetting('appearance.readerProgressMode') || 'auto', [{ value: 'auto', label: t('settings.appearance.readerProgress.auto') }, { value: 'compact', label: t('settings.appearance.readerProgress.compact') }, { value: 'full', label: t('settings.appearance.readerProgress.full') }])}</div>`;
  },

  integrations: () => renderIntegrationSettings(),
  syncAccounts: () => renderSyncAccountSettings(),
  ai: () => renderAiFeatureSettings(),
  aiProviders: () => renderAiProviderSettings(),
  data: () => renderDataSettings(),

  shortcut: () => renderShortcutSettings(),

  feeds: () => renderFeedManager(),

  about: () => `
    <div class="set-section-title">${esc(t('nav.about'))}</div>
    <div class="set-card about-card">
      <div class="about-identity">
        <div class="about-logo">${uiIcon('feeds', 32)}</div>
        <div class="about-app-name">${esc(platformInfo().isWindows ? 'TidingsPro' : t('settings.about.appName'))}</div>
        <div class="set-model-meta">${esc(t('settings.about.version'))} ${esc(settings().about?.version || '1.0.0')} · ${esc(t('settings.about.subtitle'))}</div>
        <p>${esc(t(platformKey('settings.about.copy')))}</p>
      </div>
    </div>
    ${windowsUpdatePanel.html()}`
};

function shortcutLabel(key) {
  return {
    next: t('settings.shortcuts.next'),
    previous: t('settings.shortcuts.previous'),
    open: t('settings.shortcuts.open'),
    toggleRead: t('settings.shortcuts.toggleRead'),
    star: t('settings.shortcuts.star'),
    openExternal: t('settings.shortcuts.openExternal'),
    jumpToFeed: t('settings.shortcuts.jumpToFeed'),
    globalSearch: t('settings.shortcuts.globalSearch'),
    translate: t('settings.shortcuts.translate'),
    readingMode: t('settings.shortcuts.readingMode'),
    refresh: t('settings.shortcuts.refresh'),
    settings: t('settings.shortcuts.settings')
  }[key] || key;
}

function shortcutSpec(key) {
  return settings().shortcuts?.[key] || DEFAULT_SHORTCUTS[key] || '';
}

function shortcutPreviewHtml(spec) {
  const chords = SHORTCUTS.parseSpec(spec);
  return chords.map((chord, index) => `
    ${index ? `<span class="shortcut-or">${esc(t('settings.shortcuts.or'))}</span>` : ''}
    <span class="shortcut-chord">${SHORTCUTS.displayParts(chord, IS_MAC).map((part) => `<kbd>${esc(part)}</kbd>`).join('<span class="shortcut-plus">+</span>')}</span>`).join('');
}

function shortcutText(spec) {
  return SHORTCUTS.parseSpec(spec)
    .map((chord) => SHORTCUTS.displayParts(chord, IS_MAC).join('+'))
    .join(` ${t('settings.shortcuts.or')} `);
}

function shortcutIsDefault(key) {
  return SHORTCUTS.normalizeSpec(shortcutSpec(key)) === SHORTCUTS.normalizeSpec(DEFAULT_SHORTCUTS[key]);
}

function shortcutMenuHint(key) {
  return shortcutText(shortcutSpec(key));
}

function renderShortcutSettings() {
  return `
    <div class="shortcut-settings-head">
      <div><div class="set-section-title">${esc(t('nav.shortcut'))}</div><p>${esc(t('settings.shortcuts.desc'))}</p></div>
      <button class="usage-btn" id="shortcutResetAll" type="button">${esc(t('settings.shortcuts.resetAll'))}</button>
    </div>
    <div class="shortcut-tip"><span aria-hidden="true">${uiIcon('shortcut')}</span><p><strong>${esc(t('settings.shortcuts.tipTitle'))}</strong>${esc(t('settings.shortcuts.tipDesc'))}</p></div>
    <div class="shortcut-list">${SHORTCUT_ACTION_KEYS.map((key) => {
      const spec = shortcutSpec(key);
      const recording = state.shortcutRecordingKey === key;
      return `<div class="shortcut-row ${recording ? 'recording' : ''}" data-shortcut-row="${esc(key)}">
        <div class="shortcut-copy"><strong>${esc(shortcutLabel(key))}</strong><span>${esc(t(shortcutIsDefault(key) ? 'settings.shortcuts.builtIn' : 'settings.shortcuts.custom'))}</span></div>
        <div class="shortcut-preview" aria-label="${esc(shortcutText(spec))}">${shortcutPreviewHtml(spec)}</div>
        <div class="shortcut-controls">
          <button class="usage-btn shortcut-record" data-shortcut-record="${esc(key)}" type="button">${esc(t(recording ? 'settings.shortcuts.recording' : 'settings.shortcuts.change'))}</button>
          <button class="shortcut-reset" data-shortcut-reset="${esc(key)}" type="button" ${shortcutIsDefault(key) ? 'disabled' : ''}>${esc(t('settings.shortcuts.reset'))}</button>
        </div>
      </div>`;
    }).join('')}</div>`;
}

const feedSearchText = new WeakMap();

function feedManagerSearchText(feed) {
  const key = `${feed.title || ''} ${feed.xmlUrl || ''} ${feed.categoryName || ''} ${categoryLabel(feed.categoryName) || ''} ${(feed.tags || []).join(' ')}`;
  let cached = feedSearchText.get(feed);
  if (!cached || cached.key !== key) {
    cached = { key, normalized: key.normalize('NFKC').toLocaleLowerCase() };
    feedSearchText.set(feed, cached);
  }
  return cached.normalized;
}

function feedManagerRows(feeds = appData.feedsRaw || []) {
  const query = state.feedSearch.normalize('NFKC').trim().toLocaleLowerCase();
  const directAccountId = directSyncAccount()?.id || '';
  const rows = feeds.filter((feed) => {
    if (directAccountId && feed.accountId !== directAccountId) return false;
    if (state.feedAccountFilter === '__local__' && feed.accountId) return false;
    if (!['all', '__local__'].includes(state.feedAccountFilter) && (feed.accountId || '') !== state.feedAccountFilter) return false;
    if (state.feedCategoryFilter !== 'all' && feed.categoryName !== state.feedCategoryFilter) return false;
    if (state.feedViewFilter !== 'all' && (feed.type || 'articles') !== state.feedViewFilter) return false;
    if (!query) return true;
    return feedManagerSearchText(feed).includes(query);
  });
  if (state.feedSort) {
    const direction = state.feedSortDirection === 'desc' ? -1 : 1;
    rows.sort((a, b) => {
      let result = 0;
      if (state.feedSort === 'category') result = categoryLabel(a.categoryName || '').localeCompare(categoryLabel(b.categoryName || ''), currentLocale());
      else if (state.feedSort === 'view') result = String(a.type || 'articles').localeCompare(String(b.type || 'articles'));
      else if (state.feedSort === 'latest') result = new Date(a.latestAt || 0) - new Date(b.latestAt || 0);
      else if (state.feedSort === 'status') result = String(a.status || '').localeCompare(String(b.status || ''));
      else result = String(a.title || '').localeCompare(String(b.title || ''));
      return result === 0
        ? String(a.title || '').localeCompare(String(b.title || '')) * direction
        : result * direction;
    });
  }
  return rows;
}

function renderFeedManager() {
  const directAccountId = directSyncAccount()?.id || '';
  const feeds = (appData.feedsRaw || []).filter((feed) => !directAccountId || feed.accountId === directAccountId);
  const categories = directAccountId ? categoryNames(directAccountId) : categoryNames();
  const accountOptions = accountTreeDescriptors();
  const rows = feedManagerRows(feeds);
  const renderedRows = rows.slice(0, Math.max(FEED_MANAGER_BATCH_SIZE, state.feedRenderLimit));
  const visibleIds = new Set(rows.map((feed) => feed.id));
  state.selectedFeedIds = new Set([...state.selectedFeedIds].filter((feedId) => visibleIds.has(feedId)));
  const selectedRows = rows.filter((feed) => state.selectedFeedIds.has(feed.id));
  const selectedCount = selectedRows.length;
  const selectedAccountIds = new Set(selectedRows.map((feed) => feed.accountId || ''));
  const categoriesByAccount = new Map();
  function accountCategories(accountId) {
    if (!categoriesByAccount.has(accountId)) categoriesByAccount.set(accountId, categoryNames(accountId));
    return categoriesByAccount.get(accountId);
  }
  const bulkCategories = selectedAccountIds.size === 1 ? accountCategories([...selectedAccountIds][0]) : [];
  const allSelected = visibleIds.size > 0 && selectedCount === visibleIds.size;
  const abnormalRows = rows.filter((feed) => ['error', 'stale'].includes(feed.status));
  const sortHeader = (key, label) => {
    const active = state.feedSort === key;
    const arrow = active ? (state.feedSortDirection === 'desc' ? ' ↓' : ' ↑') : '';
    return `<button class="feed-head-sort ${active ? 'active' : ''}" data-feed-sort="${key}" data-sort-state="${active ? esc(state.feedSortDirection) : 'none'}">${esc(label)}${arrow}</button>`;
  };
  return `
    <div class="feed-manager-header">
      <div class="feed-manager-heading">
        <div class="set-section-title">${esc(t('nav.feeds'))}</div>
        <p>${esc(t('feeds.manager.tip'))}</p>
      </div>
      <div class="feed-manager-actions">
        <button class="usage-btn" id="settingsManageCategories">${esc(t('feeds.category.manage'))}</button>
        <button class="usage-btn" id="settingsImportOpml" aria-busy="${state.opmlImporting}" ${state.opmlImporting ? 'disabled' : ''}>${esc(t(state.opmlImporting ? 'add.importingOpml' : 'feeds.manager.import'))}</button>
        <button class="usage-btn" id="settingsExportOpml">${esc(t('feeds.manager.export'))}</button>
        <button class="usage-btn feed-refresh-action" id="settingsRefreshAll">${esc(t('actions.refreshAll'))}</button>
      </div>
    </div>
    <div class="feed-filter-bar">
      <div class="feed-filter-search-row">
        <span class="feed-search-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m16 16 4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></span>
        <input class="feed-search" id="feedSearchInput" aria-label="${esc(t('feeds.manager.search'))}" placeholder="${esc(t('feeds.manager.search'))}" value="${esc(state.feedSearch)}">
      </div>
      <div class="feed-filter-main ${accountTreeEnabled() ? 'has-account-filter' : ''}">
        <label class="feed-select-all">
          <input id="feedSelectAll" type="checkbox" data-partial="${selectedCount > 0 && !allSelected}" ${allSelected ? 'checked' : ''} ${visibleIds.size ? '' : 'disabled'}>
          <span>${esc(t('feeds.manager.selectAll'))}</span>
          <em>${esc(t('feeds.manager.currentTotal', { visible: rows.length, total: feeds.length }))}</em>
        </label>
        <button class="usage-btn feed-select-abnormal ${abnormalRows.length ? 'has-abnormal' : ''}" id="feedSelectAbnormal" type="button" ${abnormalRows.length ? '' : 'disabled'}>${esc(t('feeds.manager.selectAbnormal'))}<span>${esc(t('feeds.manager.abnormalCount', { count: abnormalRows.length }))}</span></button>
        ${accountTreeEnabled() ? `<select class="feed-filter-select" id="feedAccountFilter" aria-label="${esc(t('feeds.manager.filterAccountAria'))}">
          <option value="all" ${state.feedAccountFilter === 'all' ? 'selected' : ''}>${esc(t('feeds.manager.allAccounts'))}</option>
          ${accountOptions.map((account) => `<option value="${esc(account.id || '__local__')}" ${state.feedAccountFilter === (account.id || '__local__') ? 'selected' : ''}>${esc(account.name)}</option>`).join('')}
        </select>` : ''}
        <select class="feed-filter-select" id="feedCategoryFilter" aria-label="${esc(t('feeds.manager.filterCategoryAria'))}">
          <option value="all" ${state.feedCategoryFilter === 'all' ? 'selected' : ''}>${esc(t('feeds.manager.allCategories'))}</option>
          ${categories.map((categoryName) => `<option value="${esc(categoryName)}" ${state.feedCategoryFilter === categoryName ? 'selected' : ''}>${esc(categoryLabel(categoryName))}</option>`).join('')}
        </select>
        <select class="feed-filter-select" id="feedViewFilter" aria-label="${esc(t('feeds.manager.filterViewAria'))}">
          <option value="all" ${state.feedViewFilter === 'all' ? 'selected' : ''}>${esc(t('feeds.manager.allViews'))}</option>
          ${feedViewOptions().map((view) => `<option value="${esc(view.value)}" ${state.feedViewFilter === view.value ? 'selected' : ''}>${esc(view.label)}</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="feed-table">
      <div class="feed-table-row head">
        <span></span>
        <span>${sortHeader('name', t('feeds.manager.title'))}</span>
        <span>${sortHeader('category', t('feeds.manager.category'))}</span>
        <span>${sortHeader('view', t('feeds.manager.view'))}</span>
        <span>${sortHeader('latest', t('feeds.manager.latest'))}</span>
        <span>${sortHeader('status', t('feeds.manager.status'))}</span>
        <span class="feed-actions-head">${esc(t('feeds.manager.actions'))}</span>
      </div>
      ${rows.length ? renderedRows.map((feed) => {
        const statusKind = feed.status === 'error' ? 'warn' : (feed.status === 'stale' ? 'stale' : (feed.status === 'ok' ? 'ok' : 'idle'));
        const statusLabel = feed.status === 'error'
          ? t('feeds.status.abnormal')
          : (feed.status === 'stale' ? t('feeds.status.stale') : (feed.status === 'ok' ? t('feeds.status.ok') : t('feeds.status.idle')));
        return `
        <div class="feed-table-row ${['error', 'stale'].includes(feed.status) ? 'bad' : ''} ${state.selectedFeedIds.has(feed.id) ? 'selected' : ''}" data-feed-id="${esc(feed.id)}" data-save-state="idle">
          <label class="feed-row-check"><input type="checkbox" data-feed-select value="${esc(feed.id)}" ${state.selectedFeedIds.has(feed.id) ? 'checked' : ''}></label>
          <div class="feed-title-cell">
            <strong>${esc(feed.title || feed.text)}</strong>
            <em>${esc(feedAccessUI.privateLink(feed) ? t('access.hidden') : feed.xmlUrl)}</em>
            ${!feed.accountId ? `<button class="feed-access-link" type="button" data-feed-access="${esc(feed.id)}">${esc(feedAccessUI.label(feed))}</button>` : ''}
            ${accountTreeEnabled() ? `<span class="feed-account-badge">${esc(feed.accountId ? (state.syncAccounts.find((account) => account.id === feed.accountId)?.displayName || t('syncAccounts.defaultName')) : t('accounts.local'))}</span>` : ''}
            ${feed.error ? `<i>${esc(feedErrorText(feed))}</i>` : ''}
          </div>
          <select class="feed-category-select" data-feed-field="category">
            ${accountCategories(feed.accountId || '').map((categoryName) => `<option value="${esc(categoryName)}" ${categoryName === feed.categoryName ? 'selected' : ''}>${esc(categoryLabel(categoryName))}</option>`).join('')}
          </select>
          <select class="feed-view-select" data-feed-field="type">
            ${feedViewOptions().map((view) => `<option value="${esc(view.value)}" ${view.value === (feed.type || 'articles') ? 'selected' : ''}>${esc(view.label)}</option>`).join('')}
          </select>
          <time class="feed-latest" datetime="${esc(feed.latestAt || '')}" title="${esc(feed.latestLabel || t('feeds.status.missing'))}">${esc(feed.latestLabel || t('feeds.status.missing'))}</time>
          <span class="feed-status-stack"><span class="feed-status ${statusKind}"><i aria-hidden="true"></i><span>${esc(statusLabel)}</span></span><span class="feed-sync-state" aria-live="polite"></span></span>
          <span class="feed-row-actions">${feed.hasDiagnostic ? `<button class="icon-btn feed-diagnostic-action" data-feed-copy-diagnostic aria-label="${esc(t('feeds.context.copyDiagnostic'))}" title="${esc(t('feeds.context.copyDiagnostic'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 7V5h10v12h-2M6 8h9v11H6z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg></button>` : ''}<button class="icon-btn feed-delete-action" data-feed-delete aria-label="${esc(t('common.delete'))}" title="${esc(t('common.delete'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 9v8m4-8v8m4-8v8M5 6h14m-9-3h4l1 3H9l1-3Zm-3 3 1 14h8l1-14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></button></span>
        </div>`;
      }).join('') : `<div class="feed-table-empty">${esc(t('feeds.manager.empty'))}</div>`}
      ${renderedRows.length < rows.length ? `<div class="feed-load-more"><span>${esc(t('feeds.manager.renderedCount', { visible: renderedRows.length, total: rows.length }))}</span><button class="usage-btn" id="feedLoadMore" type="button">${esc(t('feeds.manager.loadMore', { count: Math.min(FEED_MANAGER_BATCH_SIZE, rows.length - renderedRows.length) }))}</button></div>` : ''}
    </div>
    ${selectedCount ? `<div class="feed-selection-bar" role="toolbar" aria-label="${esc(t('feeds.manager.bulkAria'))}">
      <strong>${esc(t('feeds.manager.selected', { count: selectedCount }))}</strong>
      <select class="selection-select" data-feed-bulk-category aria-label="${esc(t('feeds.manager.moveCategory'))}" ${bulkCategories.length ? '' : 'disabled'}>
        <option value="">${esc(selectedAccountIds.size > 1 ? t('feeds.manager.mixedAccounts') : t('feeds.manager.moveCategory'))}</option>
        ${bulkCategories.map((categoryName) => `<option value="${esc(categoryName)}">${esc(categoryLabel(categoryName))}</option>`).join('')}
      </select>
      <select class="selection-select" data-feed-bulk-view aria-label="${esc(t('feeds.manager.moveView'))}">
        <option value="">${esc(t('feeds.manager.moveView'))}</option>
        ${feedViewOptions().map((view) => `<option value="${esc(view.value)}">${esc(view.label)}</option>`).join('')}
      </select>
      ${selectedRows.length && selectedRows.every((feed) => !feed.accountId) && enabledSyncAccounts().length ? `<select class="selection-select migration-target-select" data-feed-migration-target aria-label="${esc(t('migration.target'))}" ${state.feedMigrationBusy ? 'disabled' : ''}>
        <option value="">${esc(t('migration.chooseTarget'))}</option>
        ${enabledSyncAccounts().map((account) => `<option value="${esc(account.id)}">${esc(account.displayName || account.username || t('syncAccounts.defaultName'))}</option>`).join('')}
      </select>` : ''}
      <button class="selection-link" data-feed-clear-selection>${esc(t('feeds.manager.clear'))}</button>
      <span class="selection-divider"></span>
      <button class="selection-danger" data-feed-bulk-delete>${esc(t('feeds.manager.bulkDelete'))}</button>
    </div>` : ''}`;
}

function repairedSceneProviders(providers, preferred = {}) {
  const fallback = providers.find((provider) => provider.enabled !== false)?.id || providers[0]?.id || '';
  return AI_SCENES.reduce((acc, scene) => {
    const id = preferred[scene.key];
    const provider = providers.find((item) => item.id === id);
    acc[scene.key] = provider && provider.enabled !== false ? id : fallback;
    return acc;
  }, {});
}

function applyProviderTypePreset(select) {
  const preset = providerTypePreset(select?.value);
  const copy = providerTypeCopy(preset);
  const field = (name) => document.querySelector(`[data-ai-provider-field="${name}"]`);
  const endpoint = field('endpoint');
  const model = field('model');
  const tip = $('#providerTypeTip');
  if (tip) tip.textContent = copy.hint;
  if (endpoint && (!endpoint.value.trim() || KNOWN_PROVIDER_ENDPOINTS.has(endpoint.value.trim()))) {
    endpoint.value = preset.endpoint || '';
  }
  if (model && (!model.value.trim() || KNOWN_PROVIDER_MODELS.has(model.value.trim()))) {
    model.value = preset.model || '';
  }
}

function addAiProvider() {
  syncActiveAiProviderDraftFromForm();
  state.providerCatalogOpen = true;
  state.providerCatalogGroup = 'featured';
  state.providerCatalogQuery = '';
  renderSettingsPane();
}

function createAiProviderDraft(value) {
  const preset = providerTypePreset(value);
  const id = `provider:draft:${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
  const draft = {
    id,
    name: '',
    provider: preset.value,
    enabled: true,
    endpoint: preset.endpoint || '',
    apiKey: '',
    model: preset.model || '',
    temperature: null,
    providerOptions: {},
    draft: true
  };
  state.draftAiProviders.push(draft);
  state.activeAiProviderId = id;
  state.providerCatalogOpen = false;
  renderSettingsPane();
  toast(t('ai.provider.draftCreated'), 'success', 5000);
}

function readAiProviderForm() {
  const current = activeAiProvider();
  const field = (name) => document.querySelector(`[data-ai-provider-field="${name}"]`);
  const temperature = field('temperature')?.valueAsNumber;
  let providerOptions = {};
  try {
    providerOptions = JSON.parse($('#aiProviderOptions')?.value || '{}');
    if (!providerOptions || typeof providerOptions !== 'object' || Array.isArray(providerOptions)) {
      const error = new Error('AI_PROVIDER_OPTIONS_INVALID');
      error.code = 'AI_PROVIDER_OPTIONS_INVALID';
      throw error;
    }
  } catch (error) {
    if (error?.code === 'AI_PROVIDER_OPTIONS_INVALID') throw error;
    const invalid = new Error('AI_PROVIDER_OPTIONS_INVALID');
    invalid.code = 'AI_PROVIDER_OPTIONS_INVALID';
    throw invalid;
  }
  return {
    ...current,
    name: field('name')?.value.trim() || '',
    provider: providerType(field('provider')?.value),
    enabled: current.enabled !== false,
    endpoint: field('endpoint')?.value.trim() || '',
    apiKey: field('apiKey')?.value.trim() || current.apiKey || '',
    model: field('model')?.value.trim() || '',
    temperature: Number.isFinite(temperature) ? temperature : null,
    providerOptions
  };
}

function syncActiveAiProviderDraftFromForm() {
  const index = state.draftAiProviders.findIndex((item) => item.id === state.activeAiProviderId);
  if (index < 0) return;
  const current = state.draftAiProviders[index];
  const field = (name) => document.querySelector(`[data-ai-provider-field="${name}"]`);
  const temperature = field('temperature')?.valueAsNumber ?? current.temperature;
  const providerOptionsText = $('#aiProviderOptions')?.value ?? current.providerOptionsText ?? jsonText(current.providerOptions);
  let providerOptions = current.providerOptions || {};
  try {
    const parsed = JSON.parse(providerOptionsText || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) providerOptions = parsed;
  } catch {
    // Preserve invalid draft text so switching cards never mutates or discards another draft.
  }
  state.draftAiProviders[index] = {
    ...current,
    name: field('name')?.value.trim() ?? current.name,
    provider: providerType(field('provider')?.value || current.provider),
    endpoint: field('endpoint')?.value.trim() ?? current.endpoint,
    apiKey: field('apiKey')?.value.trim() || current.apiKey || '',
    model: field('model')?.value.trim() ?? current.model,
    temperature: Number.isFinite(temperature) ? temperature : null,
    providerOptions,
    providerOptionsText
  };
}

async function toggleAiProviderEnabled(event) {
  event.stopPropagation();
  const id = event.currentTarget.dataset.providerEnabled;
  const enabled = event.currentTarget.checked;
  const draftIndex = state.draftAiProviders.findIndex((item) => item.id === id);
  if (draftIndex >= 0) {
    syncActiveAiProviderDraftFromForm();
    state.draftAiProviders[draftIndex] = { ...state.draftAiProviders[draftIndex], enabled };
    renderSettingsPane();
    toast(t(enabled ? 'ai.provider.draftEnabled' : 'ai.provider.draftDisabled'));
    return;
  }
  const providers = aiProviders().map((provider) => provider.id === id ? { ...provider, enabled } : provider);
  const provider = providers.find((item) => item.id === id);
  await saveSettings({
    ai: {
      providers,
      activeProviderId: aiSettings().activeProviderId || activeAiProvider()?.id || id,
      sceneProviders: repairedSceneProviders(providers, aiSettings().sceneProviders || {})
    }
  });
  toast(t(enabled ? 'ai.provider.enabled' : 'ai.provider.disabled', { name: providerDisplayName(provider) }), enabled ? 'success' : 'info');
}

function providersWithDraft(updated) {
  const savedProviders = aiProviders();
  const exists = savedProviders.some((provider) => provider.id === updated.id);
  const clean = { ...updated };
  delete clean.draft;
  delete clean.providerOptionsText;
  return exists
    ? savedProviders.map((provider) => provider.id === updated.id ? clean : provider)
    : [...savedProviders, clean];
}

function copyProviderVisibleOptions(value) {
  if (Array.isArray(value)) return value.map((item) => copyProviderVisibleOptions(item));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    if (typeof item === 'string' && item.includes('••••')) return [];
    return [[key, copyProviderVisibleOptions(item)]];
  }));
}

async function toggleAiProviderKeyVisibility() {
  const current = activeAiProvider();
  if (!current?.draft) return;
  if (state.revealedAiProviderKeys[current.id]) {
    delete state.revealedAiProviderKeys[current.id];
    renderSettingsPane();
    return;
  }
  if (!current.apiKey) {
    toast(t('ai.provider.noDraftKey'), 'error');
    return;
  }
  state.revealedAiProviderKeys[current.id] = current.apiKey;
  renderSettingsPane();
}

async function copyAiProviderDraft() {
  syncActiveAiProviderDraftFromForm();
  const source = activeAiProvider();
  const apiKey = source.draft && !String(source.apiKey || '').includes('••••') ? (source.apiKey || '') : '';
  const id = `provider:draft:${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
  const draft = {
    ...source,
    id,
    name: t('ai.provider.copyName', { name: providerDisplayName(source) }),
    enabled: source.enabled !== false,
    apiKey,
    headers: source.draft
      ? JSON.parse(JSON.stringify(source.headers || {}))
      : copyProviderVisibleOptions(source.headers || {}),
    providerOptions: source.draft
      ? JSON.parse(JSON.stringify(source.providerOptions || {}))
      : copyProviderVisibleOptions(source.providerOptions || {}),
    draft: true
  };
  state.draftAiProviders.push(draft);
  state.activeAiProviderId = id;
  renderSettingsPane();
  toast(t('ai.provider.draftCreated'), 'success', 5000);
}

async function saveAiProvider(testAfterSave = false) {
  let updated;
  try {
    updated = readAiProviderForm();
  } catch (error) {
    toast(errorText(error), 'error');
    return;
  }
  const providers = providersWithDraft(updated);
  const endpointRisk = AI_ENDPOINT_POLICY?.classifyAiEndpoint(updated.endpoint);
  const currentHttpConsents = settings().privacy?.aiInsecureHttpConsents || {};
  const hasHttpConsent = endpointRisk?.requiresHttpConfirmation
    && currentHttpConsents[endpointRisk.origin]?.version === INSECURE_HTTP_CONSENT_VERSION;
  if (endpointRisk?.requiresHttpConfirmation && !hasHttpConsent) {
    const confirmed = await confirmDialog({
      title: t('ai.provider.httpRiskTitle'),
      message: t('ai.provider.httpRiskMessage'),
      detail: endpointRisk.origin,
      detailLabel: t('ai.provider.httpRiskEndpoint'),
      confirmText: t('ai.provider.httpRiskConfirm'),
      danger: true
    });
    if (!confirmed) return;
  }
  const publicHttpOrigins = new Set(providers.map((provider) => (
    AI_ENDPOINT_POLICY?.classifyAiEndpoint(provider.endpoint || '')
  )).filter((result) => result?.requiresHttpConfirmation).map((result) => result.origin));
  const aiInsecureHttpConsents = Object.fromEntries([...publicHttpOrigins].flatMap((origin) => {
    const existing = currentHttpConsents[origin];
    if (existing?.version === INSECURE_HTTP_CONSENT_VERSION) return [[origin, existing]];
    if (origin !== endpointRisk?.origin) return [];
    return [[origin, { version: INSECURE_HTTP_CONSENT_VERSION, acceptedAt: new Date().toISOString() }]];
  }));
  const sceneProviders = repairedSceneProviders(providers, aiSettings().sceneProviders || {});
  const patch = {
    privacy: { aiInsecureHttpConsents },
    ai: {
      providers,
      activeProviderId: updated.id,
      sceneProviders,
      provider: updated.provider,
      endpoint: updated.endpoint,
      apiKey: updated.apiKey,
      model: updated.model
    }
  };
  const wasDraft = state.draftAiProviders.some((item) => item.id === updated.id);
  delete state.revealedAiProviderKeys[updated.id];
  const savedSettings = await saveSettings(patch);
  const credentialStorageStatus = savedSettings?.ai?.credentialStorageStatus || aiSettings().credentialStorageStatus;
  if (wasDraft) {
    state.draftAiProviders = state.draftAiProviders.filter((item) => item.id !== updated.id);
  }
  clearSettingsPaneUnsaved();
  reconcileSettingsProjection({ nav: true, pane: true });
  if (!testAfterSave) {
    toast(t(credentialStorageStatus === 'session' ? 'ai.provider.savedSessionOnly' : 'ai.provider.saved'));
    return updated;
  }
  return updated;
}

async function testAiProvider() {
  const updated = await saveAiProvider(true);
  if (!updated) return;
  if (!await ensureAiProviderConsent('test')) return;
  const button = $('#btnAiProviderTest');
  if (button) {
    button.disabled = true;
    button.classList.add('testing');
    button.textContent = t('ai.provider.testing');
  }
  setAiTestResult('loading', t('ai.provider.testLoadingMessage'));
  try {
    const result = await api.testAi();
    const message = result.message || t('ai.provider.testOkMessage');
    setAiTestResult('success', message);
    toast(t('ai.provider.testPassed', { message }), 'success', 5000);
  } catch (error) {
    const message = errorText(error);
    setAiTestResult('error', message);
    toast(t('ai.provider.testFailed', { message }), 'error', 9000);
  } finally {
    if (button?.isConnected) {
      button.disabled = false;
      button.classList.remove('testing');
      button.textContent = t('ai.provider.test');
    }
  }
}

async function revokeAiProviderConsents() {
  if (!api?.revokeAiProviderConsent) return;
  await api.revokeAiProviderConsent('');
  await loadSnapshot({ silent: true });
  reconcileSettingsProjection({ nav: true, pane: true });
  toast(t('ai.consent.revoked'), 'success', 5000);
}

async function deleteAiProvider() {
  const current = activeAiProvider();
  if (current.draft) {
    state.draftAiProviders = state.draftAiProviders.filter((item) => item.id !== current.id);
    state.activeAiProviderId = state.draftAiProviders.at(-1)?.id || aiSettings().activeProviderId || aiProviders()[0]?.id || '';
    renderSettingsPane();
    toast(t('toast.providerDraftDeleted'));
    return;
  }
  const providers = aiProviders();
  const nextProviders = providers.filter((provider) => provider.id !== current.id);
  state.activeAiProviderId = nextProviders[0]?.id || '';
  await saveSettings({
    ai: {
      providers: nextProviders,
      activeProviderId: nextProviders[0]?.id || '',
      sceneProviders: repairedSceneProviders(nextProviders, aiSettings().sceneProviders || {})
    }
  });
  toast(t('toast.providerDeleted'));
}

async function chooseDirectoryForSetting(button) {
  if (!api?.chooseDirectory) return toast(t('export.folderPickerUnavailable'), 'error', 4000);
  const settingPath = button.dataset.directorySetting;
  if (!settingPath) return;
  const input = document.querySelector(`[data-setting="${settingPath}"]`);
  const defaultPath = input?.value || getSetting(settingPath) || '';
  const result = await run(t('export.chooseFolder'), () => api.chooseDirectory({
    purpose: button.dataset.directoryPurpose || 'defaultExport',
    defaultPath
  }));
  if (result?.canceled || !result?.path) return;
  if (input) input.value = result.path;
  await saveSettings(patchFromPath(settingPath, result.path));
}

function beginShortcutRecording(key) {
  state.shortcutRecordingKey = key;
  renderSettingsPane();
  requestAnimationFrame(() => document.querySelector(`[data-shortcut-record="${key}"]`)?.focus());
}

function cancelShortcutRecording() {
  state.shortcutRecordingKey = '';
  renderSettingsPane();
}

async function recordShortcut(event, key) {
  if (state.shortcutRecordingKey !== key || event.repeat || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === 'Escape') {
    cancelShortcutRecording();
    return;
  }
  const chord = SHORTCUTS.chordFromEvent(event);
  if (!chord) return;
  if (SHORTCUTS.isReservedChord(chord)) {
    toast(t('settings.shortcuts.reserved'), 'error', 5000);
    return;
  }
  const conflict = SHORTCUTS.findConflict(settings().shortcuts || DEFAULT_SHORTCUTS, key, chord);
  if (conflict) {
    toast(t('settings.shortcuts.conflict', { action: shortcutLabel(conflict) }), 'error', 5000);
    return;
  }
  state.shortcutRecordingKey = '';
  await saveSettings({ shortcuts: { [key]: chord } });
  toast(t('settings.shortcuts.saved'), 'success', 3000);
}

async function resetShortcut(key) {
  state.shortcutRecordingKey = '';
  await saveSettings({ shortcuts: { [key]: DEFAULT_SHORTCUTS[key] } });
}

async function resetAllShortcuts() {
  state.shortcutRecordingKey = '';
  await saveSettings({ shortcuts: { ...DEFAULT_SHORTCUTS } });
  toast(t('settings.shortcuts.resetDone'), 'success', 3000);
}

function wireSettingsPane() {
  for (const control of $('#settingsPane').querySelectorAll('[data-setting]:not([aria-label]):not([aria-labelledby])')) {
    if (control.closest('label:not(.switch)')) continue;
    const label = control.closest('.set-row, .export-setting-row, .brief-setting-row, .ai-feature-top')?.querySelector('.sr-title')?.textContent;
    if (label) control.setAttribute('aria-label', label.trim());
  }
  if (state.settingsTab === 'about') windowsUpdatePanel.wire();
  const hub = $('#mainlandBase');
  const testNetwork = $('#testMainlandNetwork');
  const hubChanged = () => hub.value.trim() !== getSetting('network.rsshubBase');
  hub?.addEventListener('input', () => {
    if (hubChanged()) markSettingsPaneUnsaved();
    else clearSettingsPaneUnsaved();
    if (testNetwork) testNetwork.disabled = hubChanged();
    $('#mainlandResult').textContent = '';
  });
  async function saveMainlandAddress(enabling = false) {
    try {
      clearSettingsPaneUnsaved();
      await saveSettings({ network: { rsshubBase: hub.value.trim(), ...(enabling ? { mainlandMode: true } : {}) } });
      toast(t('china.savedBase'), 'success');
      const result = $('#mainlandResult');
      if (result) result.textContent = t('china.savedBase');
    } catch (error) {
      if (!hub.isConnected) return;
      markSettingsPaneUnsaved();
      $('#mainlandResult').textContent = errorText(error);
      hub.closest('details').open = true;
      hub.focus();
    }
  }
  $('#mainlandForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    await saveMainlandAddress();
  });
  testNetwork?.addEventListener('click', async () => {
    const result = $('#mainlandResult');
    result.textContent = t('china.testing');
    testNetwork.disabled = true;
    try {
      const { direct, hub: status } = await api.checkMainlandNetwork();
      result.textContent = t('china.testResult', { direct: t(`china.probe.${direct}`), hub: t(`china.probe.${status}`) });
    } catch (error) {
      result.textContent = errorText(error);
    } finally {
      testNetwork.disabled = hubChanged();
    }
  });
  $('#editRadarCustomPrompt')?.addEventListener('click', (event) => openRadarCustomPromptDialog(event.currentTarget));
  $('#btnCustomizeViews')?.addEventListener('click', openViewCustomizer);
  document.querySelectorAll('[data-shortcut-record]').forEach((button) => {
    const key = button.dataset.shortcutRecord;
    button.addEventListener('click', () => beginShortcutRecording(key));
    if (state.shortcutRecordingKey === key) button.addEventListener('keydown', (event) => recordShortcut(event, key));
  });
  document.querySelectorAll('[data-shortcut-reset]').forEach((button) => button.addEventListener('click', () => resetShortcut(button.dataset.shortcutReset)));
  $('#shortcutResetAll')?.addEventListener('click', resetAllShortcuts);
  document.querySelectorAll('[data-setting]').forEach((control) => {
    if (control.type === 'checkbox' && !control.hasAttribute('aria-label')) {
      const label = control.closest('.set-row, .export-setting-row, .brief-setting-row, .ai-feature-top')?.querySelector('.sr-title')?.textContent;
      if (label) control.setAttribute('aria-label', label);
    }
    control.addEventListener('change', async () => {
      let value = control.type === 'checkbox' ? control.checked : (control.type === 'number' ? Number(control.value) : control.value);
      if (control.dataset.setting === 'general.refreshIntervalMinutes') {
        value = Number.isFinite(value)
          ? Math.max(5, Math.min(525600, Math.round(value)))
          : 30;
        control.value = String(value);
      }
      if (control.dataset.setting === 'ai.apiKey' && !value) return;
      if (control.dataset.setting === 'network.mainlandMode' && value && hub && hubChanged()) {
        // Never enable the previously saved operator while a different
        // address is visible in the custom instance field.
        control.checked = false;
        await saveMainlandAddress(true);
        return;
      }
      if (control.dataset.setting === 'windowsUpdates.mode' && value === 'install') {
        const confirmed = await confirmDialog({
          title: t('updates.autoTitle'), message: t('updates.autoConfirm'), confirmText: t('updates.enable')
        });
        if (!confirmed) {
          control.value = getSetting('windowsUpdates.mode') || 'manual';
          return;
        }
      }
      const focusedSwitch = control.type === 'checkbox' && document.activeElement === control;
      await saveSettings(patchFromPath(control.dataset.setting, value));
      if (focusedSwitch && !control.isConnected && document.activeElement === document.body) {
        $(`[data-setting="${CSS.escape(control.dataset.setting)}"]`)?.focus({ preventScroll: true });
      }
      if (control.dataset.setting === 'brief.style' && state.settingsTab === 'ai') {
        renderSettingsPane();
        $('#settingsPane [data-setting="brief.style"]')?.focus();
      }
    });
  });
  document.querySelectorAll('[data-directory-setting]').forEach((button) => {
    button.addEventListener('click', () => chooseDirectoryForSetting(button));
  });
  document.querySelectorAll('[data-brief-list]').forEach((control) => {
    control.addEventListener('change', async () => {
      await saveSettings(patchFromPath(control.dataset.briefList, splitListSetting(control.value)));
    });
  });
  document.querySelectorAll('[data-ai-provider-select]').forEach((card) => {
    const selectProvider = (event) => {
      if (event.target.closest('[data-provider-toggle]')) return;
      syncActiveAiProviderDraftFromForm();
      state.activeAiProviderId = card.dataset.aiProviderSelect;
      renderSettingsPane();
    };
    card.addEventListener('click', selectProvider);
    card.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      selectProvider(event);
    });
  });
  document.querySelectorAll('[data-provider-enabled]').forEach((control) => control.addEventListener('change', toggleAiProviderEnabled));
  document.querySelectorAll('[data-ai-scene]').forEach((select) => select.addEventListener('change', async () => {
    await saveSettings({ ai: { sceneProviders: { [select.dataset.aiScene]: select.value } } });
  }));
  document.querySelectorAll('[data-open-ai-providers]').forEach((button) => button.addEventListener('click', switchToAiProviderSettings));
  document.querySelector('[data-ai-provider-field="provider"]')?.addEventListener('change', (event) => {
    markSettingsPaneUnsaved();
    applyProviderTypePreset(event.currentTarget);
    syncActiveAiProviderDraftFromForm();
  });
  document.querySelectorAll('[data-ai-provider-field]').forEach((field) => field.addEventListener('input', () => {
    markSettingsPaneUnsaved();
    syncActiveAiProviderDraftFromForm();
  }));
  $('#aiProviderOptions')?.addEventListener('input', () => {
    markSettingsPaneUnsaved();
    syncActiveAiProviderDraftFromForm();
  });
  document.querySelector('[data-ai-key-toggle]')?.addEventListener('click', toggleAiProviderKeyVisibility);
  $('#btnAiProviderAdd')?.addEventListener('click', addAiProvider);
  $('#btnProviderCatalogCancel')?.addEventListener('click', () => {
    state.providerCatalogOpen = false;
    renderSettingsPane();
  });
  $('#providerCatalogSearch')?.addEventListener('input', (event) => {
    state.providerCatalogQuery = event.currentTarget.value;
    renderSettingsPane();
    const input = $('#providerCatalogSearch');
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  });
  document.querySelectorAll('[data-provider-group]').forEach((button) => button.addEventListener('click', () => {
    state.providerCatalogGroup = button.dataset.providerGroup;
    state.providerCatalogQuery = '';
    renderSettingsPane();
  }));
  document.querySelectorAll('[data-provider-preset]').forEach((button) => button.addEventListener('click', () => createAiProviderDraft(button.dataset.providerPreset)));
  $('#btnAiProviderSave')?.addEventListener('click', () => saveAiProvider(false));
  $('#btnAiProviderCopy')?.addEventListener('click', copyAiProviderDraft);
  $('#btnAiProviderTest')?.addEventListener('click', testAiProvider);
  $('#btnRevokeAiConsent')?.addEventListener('click', revokeAiProviderConsents);
  $('#btnAiProviderDelete')?.addEventListener('click', deleteAiProvider);
  document.querySelectorAll('[data-sync-account-select]').forEach((button) => button.addEventListener('click', () => {
    updateSyncAccountDraftFromForm();
    state.activeSyncAccountId = button.dataset.syncAccountSelect;
    state.syncAccountDraft = null;
    renderSettingsPane();
    document.querySelector('[data-sync-account-field="displayName"]')?.focus();
  }));
  document.querySelectorAll('[data-sync-account-enabled]').forEach((control) => control.addEventListener('change', () => {
    setSyncAccountEnabled(control.dataset.syncAccountEnabled, control.checked).catch(() => {});
  }));
  document.querySelectorAll('[data-sync-account-field]').forEach((field) => field.addEventListener('input', () => {
    markSettingsPaneUnsaved();
    updateSyncAccountDraftFromForm();
  }));
  $('#btnSyncAccountAdd')?.addEventListener('click', addSyncAccountDraft);
  $('#btnSyncAccountMore')?.addEventListener('click', () => {
    state.syncAccountRenderLimit += 10;
    renderSettingsPane();
  });
  $('#btnSyncAccountsRetry')?.addEventListener('click', () => {
    state.syncAccountsLoaded = false;
    loadSyncAccounts().catch(() => {});
  });
  $('#syncAccountForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    saveSyncAccount().catch(() => {});
  });
  $('#syncAccountEnabled')?.addEventListener('change', (event) => {
    const account = activeSyncAccount();
    if (account?.id) setSyncAccountEnabled(account.id, event.currentTarget.checked).catch(() => {});
  });
  $('#btnSyncAccountNow')?.addEventListener('click', () => syncAccountNow().catch(() => {}));
  $('#btnSyncAccountDelete')?.addEventListener('click', (event) => deleteSyncAccount(event.currentTarget).catch(() => {}));
  $('#settingsManageCategories')?.addEventListener('click', (event) => categoryManagerDialog(event.currentTarget));
  $('#settingsImportOpml')?.addEventListener('click', () => chooseOpmlTargetAndImport().catch(() => {}));
  $('#settingsExportOpml')?.addEventListener('click', exportOpml);
  $('#settingsRefreshAll')?.addEventListener('click', () => refreshAll({ forceGlobal: true }));
  $('#btnClearCache')?.addEventListener('click', clearCache);
  $('#btnToggleLogs')?.addEventListener('click', toggleRecentLogs);
  $('#btnShowLogsFolder')?.addEventListener('click', showLogsInFolder);
  $('#configIncludeSecrets')?.addEventListener('change', (event) => {
    state.configIncludeSecrets = event.currentTarget.checked;
    renderSettingsPane();
  });
  $('#configImportSecrets')?.addEventListener('change', (event) => {
    state.configImportSecrets = event.currentTarget.checked;
    renderSettingsPane();
  });
  $('#btnExportConfig')?.addEventListener('click', exportConfig);
  $('#btnImportConfig')?.addEventListener('click', importConfig);
  document.querySelectorAll('[data-feed-access]').forEach(button => button.addEventListener('click', () => {
    feedAccessUI.open(rawFeed(button.dataset.feedAccess));
  }));
  const feedSearchInput = $('#feedSearchInput');
  const renderFeedSearchResults = () => {
    const { selectionStart, selectionEnd } = feedSearchInput;
    state.feedRenderLimit = FEED_MANAGER_BATCH_SIZE;
    renderSettingsPane();
    const input = $('#feedSearchInput');
    input?.focus({ preventScroll: true });
    input?.setSelectionRange(selectionStart, selectionEnd);
  };
  feedSearchInput?.addEventListener('compositionstart', () => {
    state.feedSearchComposing = true;
  });
  feedSearchInput?.addEventListener('compositionend', (event) => {
    state.feedSearchComposing = false;
    state.feedSearch = event.currentTarget.value;
    renderFeedSearchResults();
  });
  feedSearchInput?.addEventListener('input', (event) => {
    state.feedSearch = event.currentTarget.value;
    if (!state.feedSearchComposing) renderFeedSearchResults();
  });
  $('#feedCategoryFilter')?.addEventListener('change', (event) => {
    state.feedCategoryFilter = event.target.value;
    state.feedRenderLimit = FEED_MANAGER_BATCH_SIZE;
    renderSettingsPane();
  });
  $('#feedAccountFilter')?.addEventListener('change', (event) => {
    state.feedAccountFilter = event.target.value;
    state.feedRenderLimit = FEED_MANAGER_BATCH_SIZE;
    renderSettingsPane();
  });
  $('#feedViewFilter')?.addEventListener('change', (event) => {
    state.feedViewFilter = event.target.value;
    state.feedRenderLimit = FEED_MANAGER_BATCH_SIZE;
    renderSettingsPane();
  });
  document.querySelectorAll('[data-feed-sort]').forEach((button) => button.addEventListener('click', () => {
    const key = button.dataset.feedSort;
    if (state.feedSort !== key) {
      state.feedSort = key;
      state.feedSortDirection = 'asc';
    } else if (state.feedSortDirection === 'asc') {
      state.feedSortDirection = 'desc';
    } else {
      state.feedSort = '';
      state.feedSortDirection = 'asc';
    }
    state.feedRenderLimit = FEED_MANAGER_BATCH_SIZE;
    renderSettingsPane();
  }));
  $('#feedSelectAll')?.addEventListener('change', (event) => {
    const visibleIds = feedManagerRows().map((feed) => feed.id);
    if (event.currentTarget.checked) {
      visibleIds.forEach((feedId) => state.selectedFeedIds.add(feedId));
    } else {
      visibleIds.forEach((feedId) => state.selectedFeedIds.delete(feedId));
    }
    renderSettingsPane();
  });
  $('#feedSelectAbnormal')?.addEventListener('click', () => {
    const abnormalIds = feedManagerRows().filter((feed) => ['error', 'stale'].includes(feed.status)).map((feed) => feed.id);
    abnormalIds.forEach((feedId) => state.selectedFeedIds.add(feedId));
    renderSettingsPane();
  });
  const selectAll = $('#feedSelectAll');
  if (selectAll) selectAll.indeterminate = selectAll.dataset.partial === 'true';
  $('#feedLoadMore')?.addEventListener('click', () => {
    state.feedRenderLimit += FEED_MANAGER_BATCH_SIZE;
    renderSettingsPane();
  });
  document.querySelectorAll('[data-feed-select]').forEach((control) => control.addEventListener('change', (event) => {
    const feedId = event.currentTarget.value;
    const feed = rawFeed(feedId);
    if (event.currentTarget.checked) state.selectedFeedIds.add(feedId);
    else state.selectedFeedIds.delete(feedId);
    renderSettingsPane();
  }));
  document.querySelector('[data-feed-clear-selection]')?.addEventListener('click', () => {
    state.selectedFeedIds.clear();
    renderSettingsPane();
  });
  document.querySelector('[data-feed-bulk-category]')?.addEventListener('change', async (event) => {
    const category = event.currentTarget.value;
    if (!category) return;
    await updateSelectedFeeds({ category }, t('feeds.operation.moveCategory'));
  });
  document.querySelector('[data-feed-bulk-view]')?.addEventListener('change', async (event) => {
    const type = event.currentTarget.value;
    if (!type) return;
    await updateSelectedFeeds({ type }, t('feeds.operation.moveView'));
  });
  document.querySelector('[data-feed-bulk-delete]')?.addEventListener('click', deleteSelectedFeeds);
  document.querySelector('[data-feed-migration-target]')?.addEventListener('change', (event) => {
    const targetAccountId = event.currentTarget.value;
    if (targetAccountId) migrateSelectedFeeds(targetAccountId).catch(() => {});
  });
  document.querySelectorAll('[data-feed-field]').forEach((control) => control.addEventListener('change', saveFeedField));
  document.querySelectorAll('[data-feed-delete]').forEach((button) => button.addEventListener('click', deleteFeedRow));
  document.querySelectorAll('[data-feed-copy-diagnostic]').forEach((button) => button.addEventListener('click', (event) => {
    const feedId = event.currentTarget.closest('[data-feed-id]')?.dataset.feedId || '';
    copyFeedDiagnostic(feedId);
  }));
}

async function saveFeedField(event) {
  const row = event.currentTarget.closest('[data-feed-id]');
  const feedId = row?.dataset.feedId;
  if (!feedId) return;
  const field = event.currentTarget.dataset.feedField;
  const value = event.currentTarget.value;
  const patch = field === 'category' ? { category: value } : { type: value };
  const setStatus = (status, label) => {
    const currentRow = document.querySelector(`.feed-table-row[data-feed-id="${CSS.escape(feedId)}"]`);
    if (!currentRow) return;
    currentRow.dataset.saveState = status;
    const syncState = currentRow.querySelector('.feed-sync-state');
    if (syncState) syncState.textContent = label;
  };
  setStatus('saving', t('feeds.manager.syncSaving'));
  const previous = state.feedSaveQueues.get(feedId) || Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    try {
      await run(t('feeds.operation.update'), () => api.updateFeed(feedId, patch));
      await loadSnapshot();
      renderAll();
      if (state.feedSaveQueues.get(feedId) === task) {
        setStatus('saved', t('feeds.manager.syncSaved'));
        setTimeout(() => {
          const currentRow = document.querySelector(`.feed-table-row[data-feed-id="${CSS.escape(feedId)}"]`);
          if (currentRow?.dataset.saveState === 'saved') setStatus('idle', '');
        }, 1800);
      } else {
        setStatus('saving', t('feeds.manager.syncSaving'));
      }
    } catch {
      setStatus(
        state.feedSaveQueues.get(feedId) === task ? 'error' : 'saving',
        t(state.feedSaveQueues.get(feedId) === task ? 'feeds.manager.syncError' : 'feeds.manager.syncSaving')
      );
    }
  });
  state.feedSaveQueues.set(feedId, task);
  await task;
  if (state.feedSaveQueues.get(feedId) === task) state.feedSaveQueues.delete(feedId);
}

async function deleteFeedRow(event) {
  const row = event.currentTarget.closest('[data-feed-id]');
  const feedId = row?.dataset.feedId;
  if (!feedId) return;
  await deleteFeedById(feedId);
  reconcileSettingsProjection({ nav: true, pane: true });
}

async function deleteSelectedFeeds() {
  const existingFeeds = appData.feedsRaw || [];
  const feedsById = new Map(existingFeeds.map((feed) => [feed.id, feed]));
  const ids = [...state.selectedFeedIds].filter((feedId) => feedsById.has(feedId));
  if (!ids.length) return;
  const names = ids.map((feedId) => feedsById.get(feedId)?.title || feedsById.get(feedId)?.text || feedId);
  const preview = names.slice(0, 6).join('\n');
  const suffix = names.length > 6 ? `\n${t('feeds.dialog.bulkSuffix', { count: names.length - 6 })}` : '';
  const confirmed = await confirmDialog({
    title: t('feeds.dialog.bulkDeleteTitle'),
    message: t('feeds.dialog.bulkDeleteMessage', { count: ids.length }),
    detail: `${preview}${suffix}\n\n${t('feeds.dialog.bulkDeleteDetail')}`,
    confirmText: t('common.delete'),
    danger: true
  });
  if (!confirmed) return;
  const result = await run(t('feeds.manager.bulkDelete'), () => api.removeFeeds(ids));
  state.selectedFeedIds.clear();
  await loadSnapshot({ keepSelection: false });
  reconcileSettingsProjection({ nav: true, pane: true });
  renderAll();
  toast(t('toast.deletedFeeds', { count: result?.removed || ids.length }), 'success', 5000);
}

async function updateSelectedFeeds(patch, label) {
  const ids = [...state.selectedFeedIds].filter((feedId) => rawFeed(feedId));
  if (!ids.length) return;
  try {
    await run(label, () => api.moveFeeds(ids, patch));
  } catch {
    // run() has already displayed the error. Keep the selection for retry.
    reconcileSettingsProjection({ pane: true });
    return;
  }
  await loadSnapshot();
  reconcileSettingsProjection({ nav: true, pane: true });
  renderAll();
  const target = patch.type ? feedViewLabel(patch.type) : categoryLabel(patch.category);
  toast(t('toast.bulkMoveDone', { label, count: ids.length, target }), 'success', 4000);
}

function migrationDispositionKey(item = {}) {
  const value = String(item.disposition || item.status || '').toLowerCase();
  if (['existing', 'duplicate', 'matched'].includes(value)) return 'existing';
  if (['failed', 'error'].includes(value) || item.ok === false) return 'failed';
  if (['migrated', 'success', 'ok'].includes(value) || item.ok === true) return 'migrated';
  return 'upload';
}

function feedMigrationDialog({ mode, accountName, summary = {}, items = [] }) {
  return new Promise((resolve) => {
    document.querySelectorAll('.feed-migration-mask').forEach((node) => node.remove());
    const preview = mode === 'preview';
    const mask = document.createElement('div');
    mask.className = 'confirm-mask feed-migration-mask open';
    const failedItems = items.filter((item) => migrationDispositionKey(item) === 'failed');
    const titleId = `migration-title-${Date.now()}`;
    mask.innerHTML = `
      <section class="confirm-dialog feed-migration-dialog" role="dialog" aria-modal="true" aria-labelledby="${titleId}">
        <h2 id="${titleId}">${esc(t(preview ? 'migration.previewTitle' : 'migration.resultTitle'))}</h2>
        <p>${esc(t(preview ? 'migration.previewMessage' : 'migration.resultMessage', { name: accountName }))}</p>
        <div class="migration-summary" role="list">
          <span role="listitem"><strong>${Number(summary.total ?? items.length) || 0}</strong>${esc(t('migration.summary.total'))}</span>
          <span role="listitem"><strong>${Number(summary.upload ?? summary.migrated ?? 0) || 0}</strong>${esc(t(preview ? 'migration.summary.upload' : 'migration.summary.migrated'))}</span>
          <span role="listitem"><strong>${Number(summary.existing ?? summary.duplicates ?? 0) || 0}</strong>${esc(t('migration.summary.existing'))}</span>
          <span role="listitem" class="${Number(summary.localEntriesAtRisk || 0) ? 'warning' : ''}"><strong>${Number(summary.localEntriesAtRisk || 0) || 0}</strong>${esc(t('migration.summary.history'))}</span>
        </div>
        ${preview ? `<div class="migration-warning">${esc(t('migration.optionAWarning'))}</div>` : ''}
        <div class="migration-items" role="list" aria-label="${esc(t('migration.items'))}">
          ${items.map((item) => {
            const disposition = migrationDispositionKey(item);
            const title = item.title || item.xmlUrl || item.localFeedId || item.feedId || t('accessibility.untitledArticle');
            const category = item.category || item.categoryName || '';
            const error = item.error || item.message || item.errorCode || '';
            return `<div class="migration-item ${esc(disposition)}" role="listitem" data-migration-feed-id="${esc(item.localFeedId || item.feedId || '')}">
              <span class="migration-item-state">${esc(t(`migration.disposition.${disposition}`))}</span>
              <span class="migration-item-copy"><strong>${esc(title)}</strong>${category ? `<em>${esc(t('migration.category', { category: categoryLabel(category) }))}</em>` : ''}${error ? `<i title="${esc(error)}">${esc(error)}</i>` : ''}</span>
            </div>`;
          }).join('')}
        </div>
        <div class="confirm-actions">
          <button class="usage-btn" data-migration-close>${esc(preview ? t('common.cancel') : t('common.close'))}</button>
          ${preview ? `<button class="usage-btn danger filled" data-migration-confirm>${esc(t('migration.confirm'))}</button>` : ''}
          ${!preview && failedItems.length ? `<button class="usage-btn filled" data-migration-retry>${esc(t('migration.retryFailed', { count: failedItems.length }))}</button>` : ''}
        </div>
      </section>`;
    let dialogSession;
    const close = (value) => {
      dialogSession?.deactivate();
      mask.remove();
      resolve(value);
    };
    mask.addEventListener('click', (event) => { if (event.target === mask) close({ confirmed: false }); });
    mask.querySelector('[data-migration-close]').addEventListener('click', () => close({ confirmed: false }));
    mask.querySelector('[data-migration-confirm]')?.addEventListener('click', () => close({ confirmed: true }));
    mask.querySelector('[data-migration-retry]')?.addEventListener('click', () => close({ retry: true, failedItems }));
    document.body.appendChild(mask);
    dialogSession = activateDialog(mask, () => close({ confirmed: false }), '[data-migration-close]');
  });
}

async function migrateSelectedFeeds(targetAccountId, feedIds = null) {
  if (state.feedMigrationBusy || !api?.previewFeedMigration || !api?.migrateFeedsToSyncAccount) return;
  const ids = (feedIds || [...state.selectedFeedIds])
    .filter((feedId) => { const feed = rawFeed(feedId); return feed && !feed.accountId; });
  if (!ids.length) return;
  const account = enabledSyncAccounts().find((item) => item.id === targetAccountId);
  if (!account) return;
  state.feedMigrationBusy = true;
  renderSettingsPane();
  let retryIds = [];
  try {
    const preview = await run(t('migration.previewAction'), () => api.previewFeedMigration({ feedIds: ids, targetAccountId }));
    const decision = await feedMigrationDialog({
      mode: 'preview',
      accountName: account.displayName || account.username || t('syncAccounts.defaultName'),
      summary: preview?.summary,
      items: preview?.items || []
    });
    if (!decision.confirmed) return;
    const activeLocalEntryId = state.activeArticle;
    captureReaderScrollForRender();
    const result = await run(t('migration.action'), () => api.migrateFeedsToSyncAccount({
      feedIds: ids,
      targetAccountId,
      confirmationToken: preview?.confirmationToken
    }));
    const resultItems = result?.items || [];
    const entryMappings = resultItems.flatMap((item) => Array.isArray(item?.stats?.entryMappings) ? item.stats.entryMappings : []);
    const activeEntryMapping = entryMappings.find((mapping) => mapping.localEntryId === activeLocalEntryId && mapping.remoteEntryId);
    state.activeFeedId = '';
    state.activeCategoryId = '';
    state.activeAccountId = targetAccountId;
    if (activeEntryMapping) {
      state.activeArticle = activeEntryMapping.remoteEntryId;
      if (state.readerScrollRestore?.entryId === activeLocalEntryId) {
        state.readerScrollRestore.entryId = activeEntryMapping.remoteEntryId;
      }
    } else {
      state.readerScrollRestore = null;
    }
    await loadSnapshot({ keepSelection: !!activeEntryMapping });
    const resultDecision = await feedMigrationDialog({
      mode: 'result',
      accountName: account.displayName || account.username || t('syncAccounts.defaultName'),
      summary: result?.summary,
      items: resultItems
    });
    state.selectedFeedIds.clear();
    renderAll();
    reconcileSettingsProjection({ nav: true, pane: true });
    if (resultDecision.retry) {
      retryIds = resultDecision.failedItems.map((item) => item.localFeedId || item.feedId).filter(Boolean);
    } else {
      const failed = resultItems.filter((item) => migrationDispositionKey(item) === 'failed').length;
      toast(t(failed ? 'migration.completedWithFailures' : 'migration.completed', { count: Number(result?.summary?.migrated ?? result?.summary?.total ?? ids.length) || 0, failed }), failed ? 'error' : 'success', 6000);
    }
  } finally {
    state.feedMigrationBusy = false;
    reconcileSettingsProjection();
  }
  if (retryIds.length) await migrateSelectedFeeds(targetAccountId, retryIds);
}

async function saveSettings(patch) {
  if (!api) return;
  const updatedSettings = await run(t('toast.savedSettings'), () => api.updateSettings(patch));
  await loadSnapshot();
  if (Object.keys(patch).length === 1 && patch.windowsUpdates) {
    windowsUpdatePanel.paint();
    return updatedSettings;
  }
  if (Object.keys(patch).length === 1 && patch.appearance
    && Object.keys(patch.appearance).every((key) => ['readingFont', 'readingSize', 'readingSpacing'].includes(key))) {
    applyTheme();
    return updatedSettings;
  }
  if (Object.prototype.hasOwnProperty.call(patch?.general || {}, 'categoryDisplayMode')) {
    applyCategoryDisplayMode(patch.general.categoryDisplayMode);
  }
  renderAll();
  reconcileSettingsProjection({ nav: true, pane: true });
  return updatedSettings;
}

async function clearCache() {
  if (!api?.clearCache) return;
  const result = await run(t('data.clearCache.title'), () => api.clearCache());
  await loadSnapshot();
  renderAll();
  reconcileSettingsProjection({ nav: true, pane: true });
  toast(t('toast.cacheCleared', { count: result.entries || 0 }), 'success', 5000);
}

async function toggleRecentLogs() {
  if (state.logsOpen) {
    state.logsOpen = false;
    renderSettingsPane();
    return;
  }
  if (!api?.getRecentLogs) return;
  state.logsLoading = true;
  renderSettingsPane();
  try {
    state.logsRecent = await run(t('data.logs.title'), () => api.getRecentLogs({ maxBytes: 48 * 1024 }));
    state.logsOpen = true;
  } finally {
    state.logsLoading = false;
    reconcileSettingsProjection();
  }
}

async function showLogsInFolder() {
  if (!api?.showLogsInFolder) return;
  await run(t('data.logs.showFolder'), () => api.showLogsInFolder());
}

async function addSubscription() {
  if (directory.busy) return;
  const input = $('#addInput');
  const catalog = directory.active;
  const targets = catalog ? directory.urls() : addTargetsFromText(input.value);
  if (!targets.length) return;
  if (!catalog && targets.some(window.TIDINGS_FEED_INPUT.looksPrivate)) {
    if (targets.length !== 1 || state.addTargetAccountId) return toast(t('access.usePrivate'), 'error');
    input.value = '';
    return feedAccessUI.open(null, targets[0]);
  }
  const value = targets.join('\n');
  const directAccountId = directSyncAccount()?.id || '';
  const accountId = directAccountId || (enabledSyncAccounts().some((account) => account.id === state.addTargetAccountId)
    ? state.addTargetAccountId
    : '');
  state.addProgressRequestId = `add-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  state.addProgress = targets.map((target) => ({ input: target, status: 'pending' }));
  state.addProgressSummary = null;
  renderAddProgress();
  directory.setBusy(true);
  renderAddDestination();
  try {
    const result = api.addFeeds
      ? await run(t('actions.addFeed'), () => api.addFeeds(state.addProgressRequestId, {
          ...(catalog ? { urls: targets, catalog: 'china' } : { text: value }),
          ...(accountId ? { accountId } : { category: t('app.defaultCategory') })
        }))
      : await run(t('actions.addFeed'), async () => {
        const results = await Promise.all(targets.map(async (target, index) => {
          state.addProgress[index].status = 'running';
          renderAddProgress();
          const item = await api.addFeed({ xmlUrl: target, title: target, text: target, category: t('app.defaultCategory'), ...(accountId ? { accountId } : {}) });
          const disposition = item.disposition || (item.result?.ok ? 'added' : 'abnormal');
          const errorCode = item.result?.errorCode || item.feed?.errorCode || '';
          const rawError = item.result?.error || item.feed?.error || errorCode;
          state.addProgress[index] = {
            input: target,
            status: disposition === 'duplicate' ? 'duplicate' : (item.result?.ok ? 'ok' : 'error'),
            feedType: item.feed?.type || '',
            xmlUrl: item.feed?.xmlUrl || '',
            detail: item.result?.ok ? item.feed?.title || '' : '',
            error: rawError ? errorText({ code: errorCode, message: rawError, details: rawError }) : ''
          };
          renderAddProgress();
          return { index, input: target, ...item };
        }));
        const added = results.filter((item) => item.disposition === 'added').length;
        const duplicates = results.filter((item) => item.disposition === 'duplicate').length;
        const abnormal = results.length - added - duplicates;
        return { total: results.length, added, duplicates, abnormal, ok: added, failed: abnormal, results };
      });
    const singleResult = targets.length === 1 ? result?.results?.[0] : null;
    const singleFeedType = singleResult?.feed?.type || '';
    if (singleResult && singleResult.disposition !== 'abnormal' && state.addProgress[0]) {
      state.addProgress[0] = { ...state.addProgress[0], feedType: singleFeedType };
      renderAddProgress();
    }
    const recognitionDwell = singleFeedType && singleResult?.disposition !== 'abnormal'
      ? new Promise((resolve) => setTimeout(resolve, 650))
      : Promise.resolve();
    await loadSnapshot({ keepSelection: false });
    await recognitionDwell;
    const addedFeed = singleResult?.disposition !== 'abnormal'
      ? (rawFeed(singleResult?.feed?.id || singleResult?.result?.feedId) || singleResult?.feed)
      : null;
    const targetView = feedMediaView(addedFeed);
    const destination = visibleDestinationForFeed(addedFeed);
    if (targetView && destination) {
      await switchView(destination, { feed: addedFeed });
    } else if (targetView) {
      state.activeFeedId = addedFeed.id;
      state.activeCategoryId = '';
      state.activeAccountId = addedFeed.accountId || '';
      await loadArticleListPage({ reset: true });
      renderAll();
    } else {
      renderAll();
    }
    const total = result?.total || targets.length;
    const added = result?.added ?? result?.ok ?? 0;
    const duplicates = result?.duplicates ?? 0;
    const abnormal = result?.abnormal ?? result?.failed ?? Math.max(0, total - added - duplicates);
    toast(t('toast.addComplete', { added, duplicates, abnormal }), abnormal ? 'error' : (duplicates ? 'info' : 'success'), 6000);
    const fallbackResult = await handleRssHubFallbacks(Array.isArray(result?.results) ? result.results : []);
    if (total === 1 && (abnormal === 0 || fallbackResult.replacedCount === 1)) closeModal();
    else if (catalog) $('#addProgress')?.scrollIntoView({ block: 'nearest' });
  } finally {
    directory.setBusy(false);
    renderAddDestination();
  }
}

function destinationDialog({ title, message, confirmText, initialAccountId = '' }) {
  return new Promise((resolve) => {
    document.querySelectorAll('.destination-mask').forEach((node) => node.remove());
    const accounts = enabledSyncAccounts();
    const mask = document.createElement('div');
    mask.className = 'confirm-mask destination-mask open';
    mask.innerHTML = `
      <section class="confirm-dialog destination-dialog" role="dialog" aria-modal="true" aria-labelledby="destinationDialogTitle" aria-describedby="destinationDialogMessage">
        <h2 id="destinationDialogTitle">${esc(title)}</h2>
        <p id="destinationDialogMessage">${esc(message)}</p>
        <label class="destination-field">${esc(t('add.destination.label'))}
          <select class="set-select" data-destination-account>
            <option value="">${esc(t('add.destination.local'))}</option>
            ${accounts.map((account) => `<option value="${esc(account.id)}">${esc(t('add.destination.freshRss', { name: account.displayName || account.username || t('syncAccounts.defaultName') }))}</option>`).join('')}
          </select>
        </label>
        <div class="confirm-actions">
          <button class="usage-btn" data-destination-cancel>${esc(t('common.cancel'))}</button>
          <button class="usage-btn filled" data-destination-confirm>${esc(confirmText)}</button>
        </div>
      </section>`;
    const select = mask.querySelector('[data-destination-account]');
    select.value = accounts.some((account) => account.id === initialAccountId) ? initialAccountId : '';
    let dialogSession;
    const close = (value) => {
      dialogSession?.deactivate();
      mask.remove();
      resolve(value);
    };
    mask.addEventListener('click', (event) => { if (event.target === mask) close({ confirmed: false }); });
    mask.querySelector('[data-destination-cancel]').addEventListener('click', () => close({ confirmed: false }));
    mask.querySelector('[data-destination-confirm]').addEventListener('click', () => close({ confirmed: true, targetAccountId: select.value }));
    document.body.appendChild(mask);
    dialogSession = activateDialog(mask, () => close({ confirmed: false }), '[data-destination-account]');
  });
}

async function chooseOpmlTargetAndImport() {
  const directAccountId = directSyncAccount()?.id || '';
  if (directAccountId) {
    await importOpml(directAccountId);
    return;
  }
  if (!enabledSyncAccounts().length) {
    await importOpml('');
    return;
  }
  const choice = await destinationDialog({
    title: t('opml.destination.title'),
    message: t('opml.destination.message'),
    confirmText: t('feeds.manager.import'),
    initialAccountId: state.activeAccountId || ''
  });
  if (!choice.confirmed) return;
  await importOpml(choice.targetAccountId);
}

async function importOpml(targetAccountId = state.addTargetAccountId || '', { starter = false } = {}) {
  if (!api || state.opmlImporting) return;
  targetAccountId = directSyncAccount()?.id || targetAccountId;
  state.opmlImporting = true;
  updateOpmlImportControls();
  try {
    const importAction = starter ? api.importStarterFeeds : api.importOpmlDialog || api.importOpml;
    if (!importAction) throw Object.assign(new Error('OPML_IMPORT_UNAVAILABLE'), { code: 'OPML_IMPORT_UNAVAILABLE' });
    const result = await run(t('feeds.manager.import'), () => starter ? importAction() : importAction({ targetAccountId }));
    if (result?.canceled) return;
    notifyOpmlImportResult(result);
    await loadSnapshot();
    applyCategoryDisplayMode();
    renderAll();
    reconcileSettingsProjection({ nav: true, pane: true });
  } finally {
    state.opmlImporting = false;
    updateOpmlImportControls();
  }
}

function applyOpmlImportProgress(progress = {}) {
  if (progress.phase !== 'accepted') return;
  closeModal();
  if (progress.refreshTotal > 0) {
    toast(t('toast.opmlImportStarted', { count: progress.refreshTotal }), 'info', 6000);
  }
  loadSnapshot({ keepSelection: false, silent: true }).then(() => {
    applyCategoryDisplayMode();
    renderAll();
    reconcileSettingsProjection({ nav: true, pane: true });
  }).catch(() => {});
}

function notifyOpmlImportResult(result = {}) {
  const values = {
    added: result.added ?? result.imported ?? 0,
    duplicates: result.duplicates ?? 0,
    abnormal: result.abnormal ?? result.invalid ?? 0,
  };
  const allAbnormal = values.abnormal > 0
    && values.added === 0
    && values.duplicates === 0;
  const type = allAbnormal ? 'error' : 'success';
  toast(t('toast.opmlImported', values), type, 7000);
}

async function exportOpml() {
  const result = await run(t('feeds.manager.export'), () => api.exportOpml());
  if (!result?.canceled) toast(t('toast.opmlExported'));
}

async function exportConfig() {
  if (!api?.exportConfig) return;
  const result = await run(t('data.config.exportTitle'), () => api.exportConfig({ includeSecrets: state.configIncludeSecrets }));
  if (!result?.canceled) toast(t('toast.configExported', { count: result.feeds || 0 }), 'success', 5000);
}

async function importConfig() {
  if (!api?.importConfig) return;
  const result = await run(t('data.config.importTitle'), () => api.importConfig({ importSecrets: state.configImportSecrets }));
  if (!result?.canceled) toast(t('toast.configImported', { count: (result.feedsImported || 0) + (result.feedsUpdated || 0) }), 'success', 5000);
  await loadSnapshot();
  renderAll();
  reconcileSettingsProjection({ nav: true, pane: true });
}

async function refreshAll(options = {}) {
  if (!api || (state.refreshing && refreshUsesForegroundPresentation(state.refreshProgress))) return;
  const scope = refreshScope({ forceGlobal: options?.forceGlobal === true });
  resetUnreadListRetention();
  state.refreshing = true;
  state.refreshProgress = {
    active: true,
    sources: ['manual'],
    total: Math.max(scope.feedIds ? scope.feedIds.length : (appData.feedsRaw || []).length, scope.accountIds?.length || 0),
    completed: 0,
    ok: 0,
    failed: 0
  };
  updateRefreshButtons();
  try {
    const startedAt = Date.now();
    const results = await run(scope.label, () => api.refreshAll({
      ...(scope.feedIds ? { feedIds: scope.feedIds } : {}),
      ...(scope.accountIds ? { accountIds: scope.accountIds } : {}),
      iconTimeoutMs: 1200,
      fetchIcon: scope.type !== 'all',
      fetchSubtitles: false
    }));
    await flushSyncProjectionRefresh({ force: true });
    const list = Array.isArray(results) ? results : [];
    const ok = list.filter((item) => item.ok).length;
    const failed = Math.max(0, list.length - ok);
    const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    const toastKey = scope.type === 'feed'
      ? 'toast.refreshFeedScopeComplete'
      : (scope.type === 'category' ? 'toast.refreshCategoryScopeComplete' : 'toast.refreshComplete');
    toast(t(toastKey, { name: scope.name, ok, failed, seconds }), failed ? 'info' : 'success', 4200);
  } finally {
    if (refreshUsesForegroundPresentation(state.refreshProgress)) {
      try {
        await loadSnapshot({ keepSelection: true, silent: true });
      } catch {
        state.refreshing = false;
        state.refreshProgress = { ...state.refreshProgress, active: false, inFlight: 0 };
      }
    }
    updateRefreshButtons();
  }
}

async function refreshSingleFeed(feedId) {
  if (!api?.refreshFeed || (state.refreshing && refreshUsesForegroundPresentation(state.refreshProgress))) return;
  const before = rawFeed(feedId);
  const name = before?.title || before?.text || before?.xmlUrl || t('feeds.unnamed');
  state.refreshing = true;
  state.refreshProgress = { active: true, sources: ['manual'], total: 1, completed: 0, ok: 0, failed: 0, inFlight: 1 };
  updateRefreshButtons();
  try {
    const result = await api.refreshFeed(feedId);
    await loadSnapshot({ keepSelection: true, silent: true });
    renderAll({ preserveReaderScroll: true, preserveContent: true, stableProjection: true });
    reconcileSettingsProjection({ nav: true, pane: true });
    if (result?.ok) {
      toast(t('toast.feedRefreshSuccess', { name, count: result.inserted || 0 }), 'success', 4200);
      return result;
    }
    const current = rawFeed(feedId) || result || {};
    toast(
      t('toast.feedRefreshFailed', { name, error: feedErrorText(current) }),
      'error',
      10000,
      current.hasDiagnostic ? { label: t('error.copyDiagnostic'), onClick: () => copyFeedDiagnostic(feedId) } : null
    );
    return result;
  } catch (error) {
    const action = error?.diagnostic && api?.copyText
      ? { label: t('error.copyDiagnostic'), onClick: () => api.copyText(error.diagnostic).then(() => toast(t('toast.diagnosticCopied'), 'success')) }
      : null;
    toast(t('toast.feedRefreshFailed', { name, error: errorText(error) }), 'error', 10000, action);
    return null;
  } finally {
    if (refreshUsesForegroundPresentation(state.refreshProgress)) {
      try {
        await loadSnapshot({ keepSelection: true, silent: true });
      } catch {
        state.refreshing = false;
        state.refreshProgress = { ...state.refreshProgress, active: false, inFlight: 0 };
      }
    }
    updateRefreshButtons();
  }
}

function captureReaderScrollForRender() {
  const body = $('#contentBody');
  const content = appData.content?.[state.activeArticle];
  if (!body || !content || content.isBrief || isMedia(state.view) || state.originalView) return;
  const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
  const scrollTop = Math.max(0, Number(body.scrollTop) || 0);
  if (scrollTop <= 0 || maxScroll <= 0) return;
  state.readerScrollRestore = {
    entryId: state.activeArticle,
    scrollTop,
    maxScroll,
    ratio: Math.max(0, Math.min(1, scrollTop / maxScroll))
  };
}

function restoreReaderScrollAfterRender(entryId, renderToken) {
  const checkpoint = state.readerScrollRestore;
  const body = $('#contentBody');
  if (!checkpoint || checkpoint.entryId !== entryId || state.activeArticle !== entryId
      || renderToken !== state.contentRenderToken || !body) return;
  const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
  const geometryStable = Math.abs(maxScroll - checkpoint.maxScroll) <= Math.max(120, checkpoint.maxScroll * 0.1);
  body.scrollTop = Math.max(0, Math.min(maxScroll, geometryStable ? checkpoint.scrollTop : checkpoint.ratio * maxScroll));
  state.readerScrollRestore = null;
  scheduleReaderNavigationUpdate();
}

function renderAll(options = {}) {
  if (options.preserveReaderScroll) captureReaderScrollForRender();
  applyStaticI18n();
  renderTabs({ stable: !!options.stableProjection });
  renderViewMeta();
  renderFeeds({ stable: !!options.stableProjection });
  renderList({ stable: !!options.stableProjection });
  const stableReader = options.preserveContent
    && $('#contentBody .cb-wrap')?.dataset.entryId === state.activeArticle;
  if (!stableReader) renderContent();
  else updateArticleToolbarState(appData.content?.[state.activeArticle]);
  updateRefreshButtons();
  applyFastTooltips();
}

function moveActive(delta) {
  if (state.showNotes) {
    const index = Math.max(0, noteUi.page.findIndex((note) => note.id === noteUi.selected?.id));
    const note = noteUi.page[Math.min(noteUi.page.length - 1, Math.max(0, index + delta))];
    if (note) openNote(note);
    return note?.entryId || '';
  }
  const items = currentListItems();
  if (!items.length) return '';
  const index = Math.max(0, items.findIndex((item) => item.id === state.activeArticle));
  const next = items[Math.min(items.length - 1, Math.max(0, index + delta))];
  if (next) openArticle(next.id);
  return next?.id || '';
}

function shortcutActionForEvent(event) {
  return SHORTCUT_ACTION_KEYS.find((key) => SHORTCUTS.matchesSpec(event, shortcutSpec(key))) || '';
}

async function runShortcutAction(action) {
  if (action === 'next') return moveActive(1);
  if (action === 'previous') return moveActive(-1);
  if (action === 'open') return renderContent();
  if (action === 'toggleRead' && state.activeArticle) {
    const content = appData.content?.[state.activeArticle];
    await markRead(state.activeArticle, !content?.read);
    return;
  }
  if (action === 'star' && state.activeArticle) return toggleStar();
  if (action === 'openExternal' && state.activeArticle) return openArticleExternal();
  if (action === 'jumpToFeed' && state.activeArticle) return jumpToArticleFeed();
  if (action === 'globalSearch') return openGlobalSearch();
  if (action === 'translate' && state.activeArticle) return toggleTranslate();
  if (action === 'readingMode' && !isMedia(state.view) && state.activeArticle) return toggleReading();
  if (action === 'refresh') return refreshAll();
  if (action === 'settings') return openSettings();
}

function wireGlobalEvents() {
  readerPanel = window.createReaderPanel({
    $, t, esc, state, navigation: readerNavigationState, jump: scrollToReaderHeading,
    items: currentListItems, openArticle, onError: error => toast(errorText(error), 'error'),
    loadMore: async () => {
      await loadArticleListPage();
      renderList({ stable: true });
    },
    switchLayout() {
      readerNavigationState.railMetrics = null;
      applyReaderRailLayout();
      scheduleReaderHeadingTopRefresh();
    }
  });
  $('#contentHead').addEventListener('click', event => {
    if (!event.target.closest('#btnSidebar')) return;
    toggleReading(true);
    if (!event.detail) $(state.reading ? '#showOutline' : '#btnSidebar').focus();
  });
  settingsSearch = window.createSettingsSearch({ $, t, esc, settingsNavItems, platformInfo, state, SHORTCUTS });
  wireGlobalSearch();
  wireAudioEngine();
  document.addEventListener('pointerdown', (event) => {
    if (event.target.closest?.('#btnRefresh, #btnRefreshMedia, #btnRefreshMediaEmpty, #settingsRefreshAll')) return;
    noteInteraction();
  }, { capture: true, passive: true });
  document.addEventListener('keydown', noteInteraction, true);
  document.addEventListener('input', noteInteraction, true);
  document.addEventListener('scroll', noteInteraction, { capture: true, passive: true });
  document.addEventListener('keydown', handleDialogKeyboard, true);
  api?.onTranslationProgress?.(applyTranslationProgress);
  api?.onSummaryStream?.(applySummaryStreamProgress);
  api?.onChatStream?.(applyChatStreamProgress);
  api?.onAddFeedsProgress?.(applyAddFeedsProgress);
  api?.onOpmlImportProgress?.(applyOpmlImportProgress);
  api?.onRefreshProgress?.((progress) => {
    applyRefreshProgress(progress).catch((error) => console.error('Failed to reconcile refresh progress', error));
  });
  api?.onFeedIconChanged?.(applyFeedIconChanged);
  api?.onOpenFind?.(() => {
    if (topDialogSession()?.root.id === 'settingsModal' && !state.shortcutRecordingKey) {
      $('#settingsSearch').focus();
      $('#settingsSearch').select();
    } else openArticleFind();
  });
  api?.onShortcutAction?.((action) => runShortcutAction(action));
  api?.onOriginalViewFailed?.((failure) => {
    fallbackOriginalViewToSystemBrowser(failure).catch(() => {});
  });
  api?.onRadarChanged?.(() => {
    loadSnapshot({ silent: true }).then(() => {
      renderAll();
      reconcileSettingsProjection({ nav: true, pane: true });
    }).catch(() => {});
  });
  api?.onSyncAccountsChanged?.((accounts) => {
    if (!Array.isArray(accounts)) return;
    const shouldTrackProjection = state.syncAccountsLoaded;
    const nextAccountIds = new Set(accounts.map((account) => account.id));
    const removedAccountIds = state.syncAccounts
      .filter((account) => !nextAccountIds.has(account.id))
      .map((account) => account.id);
    const preserveDraft = state.activeSyncAccountId === SYNC_ACCOUNT_DRAFT_ID && !!state.syncAccountDraft;
    state.syncAccounts = accounts;
    applyDirectAccountScope();
    state.syncAccountsLoaded = true;
    state.syncAccountsLoadError = '';
    if (!preserveDraft && !state.syncAccounts.some((account) => account.id === state.activeSyncAccountId)) {
      state.activeSyncAccountId = state.syncAccounts[0]?.id || '';
      state.syncAccountDraft = null;
    }
    removedAccountIds.forEach((accountId) => {
      syncProjectionAppliedAt.delete(accountId);
      syncProjectionRequestedAt.delete(accountId);
      purgeDeletedSyncAccount(accountId);
    });
    if (!state.syncAccountBusy) reconcileSettingsProjection({ nav: true, pane: true });
    if ($('#addModal')?.classList.contains('open')) renderAddDestination();
    if (removedAccountIds.length) {
      renderAll();
      loadSnapshot({ keepSelection: false, silent: true }).catch(() => {}).finally(() => {
        removedAccountIds.forEach(purgeDeletedSyncAccount);
        renderAll();
        if (!state.syncAccountBusy) reconcileSettingsProjection({ nav: true, pane: true });
      });
    } else {
      renderFeeds();
    }
    if (shouldTrackProjection) {
      requestSyncProjectionRefresh(accounts, { defer: state.refreshing }).catch(() => {});
    }
  });
  $('#readExit').addEventListener('click', toggleReading);
  $('#btnAdd').addEventListener('click', openModal);
  $('#btnGlobalSearch')?.addEventListener('click', (event) => openGlobalSearch(event.currentTarget));
  $('#btnCollapseCategories')?.addEventListener('click', collapseAllCategories);
  $('#addClose').addEventListener('click', closeModal);
  $('#addPrivate').addEventListener('click', () => {
    if (directory.busy) return;
    if (state.addTargetAccountId) return toast(t('access.local'), 'error');
    const input = $('#addInput');
    const targets = addTargetsFromText(input.value);
    const prefill = targets.length === 1 ? targets[0] : '';
    if (window.TIDINGS_FEED_INPUT.looksPrivate(prefill)) input.value = '';
    feedAccessUI.open(null, prefill);
  });
  for (const [id, catalog] of [['#addByAddress', false], ['#addByCatalog', true]]) {
    $(id).addEventListener('click', () => {
      if (directory.active === catalog || directory.busy) return;
      state.addProgress = [];
      state.addProgressSummary = null;
      renderAddProgress();
      directory.show(catalog, state.addTargetAccountId).focus();
    });
  }
  $('#addModal').addEventListener('click', (event) => { if (event.target.id === 'addModal') closeModal(); });
  $('#addInput')?.addEventListener('input', renderAddDestination);
  $('#addDestination')?.addEventListener('change', (event) => {
    if (event.currentTarget.value === '__more_sync_accounts__') {
      state.addDestinationRenderLimit += 10;
      renderAddDestination();
      return;
    }
    state.addTargetAccountId = event.currentTarget.value;
    renderAddDestination();
  });
  $('#addSearch').addEventListener('click', addSubscription);
  $('#feedsTitle')?.addEventListener('click', selectGlobalScope);
  $('#btnRefresh')?.addEventListener('click', refreshAll);
  $('#btnUnreadBrief')?.addEventListener('click', generateUnreadBrief);
  $('#btnUnread')?.addEventListener('click', () => {
    resetUnreadListRetention();
    saveSettings({ general: { hideRead: !settings().general?.hideRead } });
  });
  $('#btnMarkAllRead')?.addEventListener('click', async () => {
    const targets = currentListItems()
      .filter((article) => !article.isBrief && !String(article.id).startsWith('problem:') && article.unread)
      .map((article) => article.id);
    await markCurrentQueryRead(articleListQuerySpec(), targets);
  });
  $('#importOpmlTool')?.addEventListener('click', () => importOpml().catch(() => {}));
  $('#btnSettings').addEventListener('click', openSettings);
  $('#settingsClose').addEventListener('click', closeSettings);
  $('#settingsModal').addEventListener('click', (event) => { if (event.target.id === 'settingsModal') closeSettings(); });
  $('#feedsBody').addEventListener('scroll', scheduleFeedTreeRender, { passive: true });
  $('#listBody').addEventListener('scroll', () => {
    noteInteraction();
    if (!state.showNotes) scheduleVirtualListRender();
  }, { passive: true });
  $('#contentBody').addEventListener('scroll', () => {
    noteInteraction();
    scheduleReaderNavigationUpdate();
    scheduleMediaVirtualRender();
  }, { passive: true });
  const resizePanes = () => {
    scheduleMediaVirtualRender();
    scheduleReaderRailLayout();
    scheduleFeedTreeRender();
    scheduleVirtualListRender();
    if (state.globalSearchOpen && !state.globalSearchFrame) {
      state.globalSearchFrame = requestAnimationFrame(() => {
        state.globalSearchFrame = 0;
        renderGlobalSearchWindow();
      });
    }
  };
  if (window.ResizeObserver) {
    state.contentResizeObserver = new ResizeObserver(resizePanes);
    for (const id of ['#content', '#listBody', '#feedsBody', '#globalSearchResults']) {
      const pane = $(id);
      if (pane) state.contentResizeObserver.observe(pane);
    }
  } else window.addEventListener('resize', resizePanes, { passive: true });
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (state.shortcutRecordingKey) {
      recordShortcut(event, state.shortcutRecordingKey);
      return;
    }
    if (SHORTCUTS.matchesSpec(event, 'Mod+F')) {
      if (openArticleFind()) event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && !event.isComposing) {
      if (!$('#readerPanel').hidden && !articleFindState.open) {
        readerPanel.toggleDirectory();
        return;
      }
      closeArticleFind();
      closeContextMenu();
      if (state.reading) toggleReading();
      closeModal();
      closeSettings();
      return;
    }
    const target = event.target;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
      || target?.isContentEditable || target?.closest?.('[role="textbox"]')) return;
    // Let Enter activate the focused control before the global Open binding.
    // Modified shortcuts such as Ctrl+Enter must still toggle reading mode.
    if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      && target?.closest?.('button, a[href], summary')) return;
    if ($('#settingsModal')?.classList.contains('open')) return;
    const action = shortcutActionForEvent(event);
    if (!action) return;
    event.preventDefault();
    runShortcutAction(action);
  });
}

async function init() {
  wireGlobalEvents();
  await loadSnapshot({ keepSelection: false });
  if (platformInfo().isWindows) await windowsUpdatePanel.start().catch(() => {});
  if (api?.listSyncAccounts) await loadSyncAccounts({ silent: true }).catch(() => {});
  markSyncProjectionApplied(state.syncAccounts);
  applyCategoryDisplayMode();
  applyStaticI18n();
  await switchView(resolveVisibleView('articles'));
  applyFastTooltips();
  cancelSettingsWarm();
  await prepareSettingsLayout();
  $('#app')?.removeAttribute('inert');
  $('#app')?.setAttribute('aria-busy', 'false');
}

init().catch((error) => {
  $('#app')?.removeAttribute('inert');
  $('#app')?.setAttribute('aria-busy', 'false');
  toast(errorText(error), 'error');
  renderAll();
});
