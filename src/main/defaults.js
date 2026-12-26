const DEFAULT_AI_PROVIDER_ID = 'provider:default';
const { DEFAULT_SHORTCUTS } = require('../shared/shortcut-utils');

const UI_LOCALE_AI_LANGUAGES = Object.freeze({
  'zh-CN': '简体中文',
  'en-US': 'English',
  'ja-JP': '日本語',
  'ko-KR': '한국어',
  'fr-FR': 'Français',
  'de-DE': 'Deutsch',
  'es-ES': 'Español',
  'pt-BR': 'Português do Brasil'
});

function normalizeUiLocale(locale = '') {
  const normalized = String(locale || '').trim().toLowerCase().replaceAll('_', '-');
  if (normalized === 'zh' || normalized.startsWith('zh-cn') || normalized.startsWith('zh-sg') || normalized.startsWith('zh-hans')) {
    return 'zh-CN';
  }
  const primary = normalized.split('-')[0];
  return {
    en: 'en-US',
    ja: 'ja-JP',
    ko: 'ko-KR',
    fr: 'fr-FR',
    de: 'de-DE',
    es: 'es-ES',
    pt: 'pt-BR'
  }[primary] || 'en-US';
}

const DEFAULT_SETTINGS = {
  network: { mainlandMode: false, rsshubBase: '' },
  windowsUpdates: { mode: 'manual', route: 'official' },
  general: {
    autoLaunch: false,
    language: 'zh-CN',
    hideRead: false,
    startupUnreadOnly: false,
    dimRead: true,
    markReadRule: 'open',
    initialUnreadWindowDays: 7,
    refreshIntervalMinutes: 30,
    performanceMode: 'low',
    pinyinSearch: true,
    categoryDisplayMode: 'collapsed'
  },
  appearance: {
    dockUnread: true,
    unreadDisplayMode: 'compact',
    theme: 'system',
    hideEmptyUnreadFeeds: false,
    readerProgressMode: 'auto',
    readingFont: 'system',
    readingSize: 15,
    readingSpacing: 'regular',
    viewOrder: ['all', 'articles', 'x', 'pictures', 'videos', 'audio'],
    hiddenViews: []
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
    tokenLimit: 0,
    tokenUsed: 0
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
  privacy: {
    aiProviderConsents: {},
    aiInsecureHttpConsents: {}
  },
  sync: {
    accounts: [],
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
  shortcuts: { ...DEFAULT_SHORTCUTS },
  about: {
    version: '1.1.4'
  }
};

function createDefaultSettings(locale = DEFAULT_SETTINGS.general.language) {
  const language = normalizeUiLocale(locale);
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.general.language = language;
  settings.ai.outputLanguage = UI_LOCALE_AI_LANGUAGES[language];
  return settings;
}

const SETTINGS_NAV = [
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
];

const VIEW_DEFS = [
  { key: 'all', label: '全部' },
  { key: 'articles', label: '文章' },
  { key: 'x', label: '社区' },
  { key: 'pictures', label: '图片' },
  { key: 'videos', label: '视频', red: true },
  { key: 'audio', label: '音频' }
];

module.exports = {
  DEFAULT_SETTINGS,
  DEFAULT_AI_PROVIDER_ID,
  createDefaultSettings,
  normalizeUiLocale,
  SETTINGS_NAV,
  VIEW_DEFS
};
