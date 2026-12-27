(function exposeChinaFeeds(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TIDINGS_CHINA_FEEDS = api;
}(globalThis, () => {
  // A local directory. Opening it never contacts publishers or downloads icons.
  const groups = {
    tech: ['科技数码', 'Technology'],
    business: ['商业产品', 'Business'],
    science: ['科学与 AI', 'Science & AI'],
    developer: ['开发技术', 'Development'],
    life: ['人文生活', 'Life & culture'],
    podcasts: ['中文播客', 'Podcasts']
  };
  const feeds = [
    ['tech', '少数派', 'https://sspai.com/feed', '效率工具 · 数字生活', 'shaoshupai ssp'],
    ['tech', 'IT之家', 'https://www.ithome.com/rss/', '消费电子 · 行业快讯', 'itzhijia itzj'],
    ['tech', '爱范儿', 'https://www.ifanr.com/feed', '科技产品 · 设计', 'aifaner afe'],
    ['tech', '小众软件', 'https://www.appinn.com/feed/', '实用软件 · Windows', 'xiaozhongruanjian xzrj'],
    ['tech', '奇客 Solidot', 'https://www.solidot.org/index.rss', '互联网 · 开源资讯'],
    ['tech', '超能网', 'https://www.expreview.com/feed', '电脑硬件 · 评测'],
    ['tech', '雷科技', 'https://www.leikeji.com/rss', '智能生活 · 硬件'],
    ['tech', '异次元软件世界', 'https://feed.iplaysoft.com/', '应用 · 软件推荐'],
    ['tech', '机核', 'https://www.gcores.com/rss', '游戏 · 文化'],
    ['business', '36氪', 'https://www.36kr.com/feed', '创业 · 新经济', '36ke'],
    ['business', '虎嗅', 'https://rss.huxiu.com/', '商业观察 · 公司'],
    ['business', '钛媒体', 'https://www.tmtpost.com/feed', '产业与资本'],
    ['business', '人人都是产品经理', 'https://www.woshipm.com/feed', '产品设计 · 运营'],
    ['business', '动点科技', 'https://cn.technode.com/feed/', '创新创业 · 全球市场'],
    ['business', '虹线', 'https://1q43.blog/feed/', '互联网 · 商业评论'],
    ['science', '量子位', 'https://www.qbitai.com/feed', '人工智能 · AI 动态', 'liangziwei lzw'],
    ['science', '科学空间', 'https://kexue.fm/feed', '数学 · 深度学习 · AI'],
    ['science', '卢昌海个人主页', 'https://www.changhai.org/feed.xml', '物理 · 科学史'],
    ['developer', '阮一峰的网络日志', 'https://www.ruanyifeng.com/blog/atom.xml', '科技爱好者周刊', 'ryf'],
    ['developer', '美团技术团队', 'https://tech.meituan.com/rss.xml', '工程实践 · 架构'],
    ['developer', '潮流周刊', 'https://weekly.tw93.fun/rss.xml', '开发工具 · 设计'],
    ['developer', 'LINUX DO · 最新话题', 'https://linux.do/latest.rss', '技术社区 · 最新讨论', 'linuxdo linux do'],
    ['developer', 'V2EX · 技术', 'https://www.v2ex.com/feed/tab/tech.xml', '开发者社区'],
    ['developer', '张鑫旭', 'https://www.zhangxinxu.com/wordpress/feed/', '前端开发 · CSS'],
    ['developer', '豌豆花下猫', 'https://pythoncat.top/rss.xml', 'Python · 编程'],
    ['developer', '卡瓦邦噶', 'https://www.kawabangga.com/feed', '系统 · 网络'],
    ['developer', '王福强', 'https://afoo.me/feeds.xml', '软件架构 · 随笔'],
    ['developer', '程序员的喵', 'https://catcoding.me/atom.xml', '编程 · 技术随笔'],
    ['developer', '鸟窝', 'https://colobu.com/atom.xml', 'Go · 并发编程'],
    ['life', '槽边往事', 'https://www.hecaitou.com/feeds/posts/default', '和菜头 · 生活观察'],
    ['life', '拾月的博客', 'https://www.skyue.com/feed/', '阅读 · 个人记录'],
    ['life', '月光博客', 'https://www.williamlong.info/rss.xml', '互联网 · 随笔'],
    ['life', '张洪Heo', 'https://blog.zhheo.com/rss.xml', '设计 · 博客'],
    ['life', '印记', 'https://yinji.org/feed.xml', '生活记录'],
    ['life', '静风说', 'https://www.jfsay.com/feed', '生活 · 阅读'],
    ['life', '一派胡言', 'https://yipai.me/feed', '个人随笔'],
    ['life', '胡涂说', 'https://hutusi.com/feed.xml', '读书 · 思考'],
    ['life', '祝融说', 'https://zhurongshuo.com/index.xml', '短文 · 随想'],
    ['podcasts', '故事FM', 'https://feeds.storyfm.cn/storyfm.xml', '真实人物故事'],
    ['podcasts', '疯投圈', 'https://crazy.capital/feed', '商业 · 投资'],
    ['podcasts', '枫言枫语', 'https://justinyan.me/feed/podcast', '科技 · 创作'],
    ['podcasts', '字谈字畅', 'https://www.thetype.com/typechat/feed/', '字体 · 排版'],
    ['podcasts', '津津乐道', 'https://feeds.daopub.com/all.xml', '访谈 · 生活方式'],
    ['podcasts', '迟早更新', 'https://podcast.weareones.com/feed.xml', '科技 · 社会文化']
  ].map(([group, title, url, description, aliases = '']) => Object.freeze({ group, title, url, description, aliases }));
  const byUrl = new Map(feeds.map((item) => [item.url, item]));
  const groupName = (group, locale) => groups[group]?.[locale === 'zh-CN' ? 0 : 1] || '';
  function subscription(url, locale) {
    const item = byUrl.get(url);
    return item ? { title: item.title, category: groupName(item.group, locale) } : null;
  }

  function identity(url) {
    try {
      const parsed = new URL(url);
      parsed.hash = '';
      if (parsed.pathname !== '/') parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
      return parsed.href;
    } catch {
      return '';
    }
  }

  return { feeds: Object.freeze(feeds), groups: Object.keys(groups), groupName, subscription, identity };
}));
