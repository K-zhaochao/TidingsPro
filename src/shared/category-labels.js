(function exposeCategoryLabels(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TIDINGS_CATEGORY_LABELS = api;
}(globalThis, () => {
  // Match whole topics only. Feed titles, names of people and custom project
  // names must not be rewritten just because they contain a familiar word.
  const topics = new Map(Object.entries({
    'artificial intelligence': '人工智能',
    'engineering & technology': '工程与技术',
    security: '网络安全',
    'technology media': '科技媒体',
    'tech newsletters & weeklies': '技术通讯与周刊',
    'research & science': '科研与科学',
    news: '新闻',
    'product & design': '产品与设计',
    'business & startups': '商业与创业',
    'personal blogs': '个人博客',
    communities: '社区',
    'culture & ideas': '文化与思想',
    videos: '视频',
    podcasts: '播客',

    'default category': '默认分类', default: '默认', uncategorized: '未分类',
    general: '综合', other: '其他', misc: '杂项', favorites: '收藏', 'read later': '稍后阅读',
    feeds: '订阅源', subscriptions: '订阅', articles: '文章', social: '社交',
    'social media': '社交媒体', community: '社区', forums: '论坛', blogs: '博客',
    blog: '博客', 'personal blog': '个人博客', newsletters: '通讯', weeklies: '周刊',
    'tech newsletters': '技术通讯', 'tech blogs': '技术博客', 'company blogs': '企业博客',
    'tech news': '科技新闻', 'technology news': '科技新闻', 'world news': '国际新闻',
    'local news': '本地新闻', 'breaking news': '快讯', 'daily news': '每日新闻',
    business: '商业', startups: '创业', finance: '财经', economics: '经济学',
    investing: '投资', marketing: '市场营销', management: '管理', politics: '政治',
    tech: '科技', technology: '科技', engineering: '工程', 'engineering & tech': '工程与技术',
    'tech media': '科技媒体', 'open source': '开源', 'software engineering': '软件工程',
    programming: '编程', coding: '编程', development: '开发技术', developers: '开发者',
    'web development': '网站开发', 'software development': '软件开发',
    frontend: '前端', backend: '后端', 'cloud computing': '云计算', databases: '数据库',
    'information security': '信息安全', cybersecurity: '网络安全', privacy: '隐私',
    software: '软件', hardware: '硬件', mobile: '移动设备', gadgets: '数码产品',
    apps: '应用', tools: '工具', productivity: '效率', product: '产品', design: '设计',
    'product design': '产品设计', 'product management': '产品管理',
    science: '科学', research: '科研', papers: '论文', 'research papers': '学术论文',
    'science & ai': '科学与 AI', ai: '人工智能', 'machine learning': '机器学习',
    'deep learning': '深度学习', 'data science': '数据科学', 'computer science': '计算机科学',
    education: '教育', learning: '学习', books: '图书', reading: '阅读', writing: '写作',
    culture: '文化', ideas: '思想', history: '历史', art: '艺术', photography: '摄影',
    'life & culture': '人文生活', life: '生活', lifestyle: '生活方式', travel: '旅行',
    food: '美食', health: '健康', sports: '体育', entertainment: '娱乐', games: '游戏',
    gaming: '游戏', movies: '电影', music: '音乐', audio: '音频', podcast: '播客',
    video: '视频', images: '图片', pictures: '图片', photos: '照片'
  }));

  function categoryLabel(name, locale) {
    if (locale !== 'zh-CN' || !name || typeof name !== 'string') return name;
    const match = name.trim().match(/^([\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\s]*)([A-Za-z].*)$/u);
    if (!match) return name;
    const key = match[2].toLowerCase().replace(/\s+/g, ' ').replace(/ *(?:&|＆|\/|\band\b) */g, ' & ');
    let label = topics.get(key);
    if (!label) {
      const parts = key.split(' & ').map(part => topics.get(part));
      if (!parts.every(Boolean)) return name;
      label = parts.join('与');
    }
    return match[1] + label;
  }

  // A library can contain both "News" and "新闻". Reserve literal names first
  // so the two choices remain distinguishable without merging any folders.
  function displayNames(categories, locale) {
    const taken = new Set(categories.map(category => category.name));
    const labels = new Map();
    for (const { name } of categories) {
      if (labels.has(name)) continue;
      const base = categoryLabel(name, locale);
      if (base === name) {
        labels.set(name, name);
        continue;
      }
      let label = base;
      for (let number = 2; taken.has(label); number++) label = `${base}（${number}）`;
      labels.set(name, label);
      taken.add(label);
    }
    return labels;
  }

  return { categoryLabel, displayNames };
}));
