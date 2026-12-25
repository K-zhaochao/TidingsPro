// Mock fallback for running the renderer without the Electron preload bridge.
// Production data comes from the main process; fallback stays empty so Tidings
// never presents built-in subscriptions.

const DATA = {
  views: [
    { key: 'all', label: '全部', badge: '0' },
    { key: 'articles', label: '文章', badge: '0' },
    { key: 'x', label: '社区', badge: '0' },
    { key: 'pictures', label: '图片', badge: '0' },
    { key: 'videos', label: '视频', badge: '0', red: true }
  ],
  sectionMeta: {
    all: { title: '全部', count: '计 0' },
    articles: { title: '文章', count: '计 0' },
    x: { title: '社区', count: '计 0' },
    pictures: { title: '图片', count: '计 0' },
    videos: { title: '视频', count: '计 0' }
  },
  feeds: {
    all: [],
    articles: [],
    x: [],
    pictures: [],
    videos: []
  },
  articles: {
    all: { listTitle: '全部', items: [] },
    articles: { listTitle: '文章', items: [] },
    x: { listTitle: '社区', items: [] },
    radar: { listTitle: '信息雷达', items: [] }
  },
  content: {},
  videos: [],
  pictures: [],
  settingsNav: [
    { key: 'general', icon: '⚙', label: '通用' },
    { key: 'appearance', icon: '◐', label: '外观' },
    { key: 'integrations', icon: '⌘', label: '三方集成' },
    { key: 'aiProviders', icon: '▣', label: 'AI Provider' },
    { key: 'ai', icon: '✦', label: 'AI' },
    { key: 'syncAccounts', icon: '⇄', label: '同步账户' },
    { key: 'data', icon: '▤', label: '数据控制' },
    { key: 'shortcut', icon: '⌨', label: '快捷键' },
    { key: 'feeds', icon: '📡', label: '订阅源' },
    { key: 'about', icon: 'ⓘ', label: '关于' }
  ],
  settings: {
    general: {
      autoLaunch: false,
      language: 'zh-CN',
      hideRead: false,
      startupUnreadOnly: false,
      dimRead: true,
      markReadRule: 'open',
      initialUnreadWindowDays: 7,
      refreshIntervalMinutes: 30,
      categoryDisplayMode: 'collapsed'
    },
    appearance: {
      dockUnread: true,
      unreadDisplayMode: 'compact',
      theme: 'system',
      hideEmptyUnreadFeeds: false,
      readerProgressMode: 'auto'
    },
    ai: {
      provider: 'openai-compatible',
      endpoint: '',
      apiKey: '',
      model: '',
      activeProviderId: '',
      providers: [],
      sceneProviders: {
        summary: '',
        translate: '',
        chat: '',
        brief: ''
      },
      summaryEnabled: true,
      translateEnabled: true,
      briefEnabled: true,
      translatePreference: 'bilingual',
      outputLanguage: '简体中文',
      chatEnabled: true,
      tokenUsed: 0,
      tokenLimit: 0
    },
    brief: {
      autoGenerateEnabled: true,
      dailyTime: '09:00',
      style: 'editorial',
      customPrompt: '',
      focusTopics: [],
      mutedTopics: [],
      maxUnread: 400,
      maxTopics: 5,
      maxDeepItems: 24,
      forumCommentEnhancement: true,
      forumCommentCandidateLimit: 8,
      retentionDays: 0,
      sameDayMode: 'newVersion'
    },
    data: {
      radarHistoryLimit: 50,
      cacheLimitMb: 800
    },
    toolbar: {
      articleQuick: ['translate', 'original', 'refresh', 'openExternal', 'star', 'readMode', 'copyLink'],
      articleMore: ['markRead', 'copyTitleLink', 'exportPdf', 'exportMarkdown', 'exportObsidian']
    },
    integrations: {
      obsidian: {
        enabled: true,
        path: '',
        aiDescription: false
      }
    },
    shortcuts: { ...window.TIDINGS_SHORTCUTS.DEFAULT_SHORTCUTS },
    about: {
      version: '1.1.4'
    }
  },
  platform: {
    os: 'darwin', isMac: true, isWindows: false, dockBadge: true
  },
  dataStats: {
    cacheBytes: 0,
    cacheLimitMb: 800
  },
  feedsRaw: [],
  categories: [],
  briefs: [],
  smokeReports: []
};
