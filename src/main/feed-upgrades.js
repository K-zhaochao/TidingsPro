const { canonicalFeedIdentity } = require('./feed-identity');

// Exact public endpoints only. Never move a saved subscription to another
// author when the discovery catalog replaces a discontinued publication.
const replacements = new Map([
  ['https://deepmind.com/blog/feed/basic/', 'https://deepmind.google/blog/rss.xml'],
  ['https://codeascraft.com/feed/atom/', 'https://www.etsy.com/codeascraft/rss'],
  ['https://sjdhome.com/blog/atom.xml', 'https://sjdhome.com/atom.xml'],
  ['https://www.iconpik.com/rss/', 'https://blog.iconpik.com/rss/'],
  ['https://www.wikimoe.com/rss.php', 'https://www.wikimoe.com/rss'],
  ['https://securityaffairs.co/wordpress/feed', 'https://securityaffairs.com/feed'],
  ['https://yinji.org/feed', 'https://yinji.org/feed.xml'],
  ['https://linuxdorss.longpink.com/wiki.xml', 'https://linux.do/latest.rss'],
  ['http://macshuo.com/?feed=rss2', 'https://macshuo.com/?feed=rss2'],
  ['http://www.zhangxinxu.com/wordpress/?feed=rss2', 'https://www.zhangxinxu.com/wordpress/feed/'],
  ['http://lukefan.com/?feed=rss2', 'https://lukefan.com/feed/'],
  ['http://rss.sciam.com/ScientificAmerican-Global', 'https://www.scientificamerican.com/platform/syndication/rss/'],
  ['http://mercurychong.blogspot.com/feeds/posts/default', 'https://mercurychong.blogspot.com/feeds/posts/default'],
  ['http://www.jfsay.com/feed', 'https://www.jfsay.com/feed'],
  ['https://dongjunke.cn/atom.xml', 'https://dongjunke.cn/feed/atom-9k3q.xml'],
  ['https://zdyxry.github.io/atom.xml', 'https://blog.zhouyiran.link/atom.xml'],
  ['https://aws.amazon.com/blogs/amazon-ai/feed/', 'https://aws.amazon.com/blogs/machine-learning/feed/'],
  ['https://blog.stackoverflow.com/feed/', 'https://stackoverflow.blog/feed/'],
  ['https://www.schneier.com/blog/index.rdf', 'https://www.schneier.com/feed/atom/']
]);

function upgradeBundledFeeds(feeds) {
  const local = feeds.filter(feed => !feed.accountId && !feed.remoteId);
  const present = new Set(local.map(feed => canonicalFeedIdentity(feed.xmlUrl)));
  let changed = false;
  for (const feed of local) {
    const next = replacements.get(feed.xmlUrl);
    if (!next || feed.access || present.has(canonicalFeedIdentity(next))) continue;
    if (next === 'https://linux.do/latest.rss') {
      feed.htmlUrl = 'https://linux.do/latest';
      if (!feed.manualTitle) feed.title = feed.text = 'LINUX DO · 最新话题';
      feed.iconUrl = feed.iconSourceUrl = feed.iconFetchedAt = '';
    }
    Object.assign(feed, {
      xmlUrl: next, httpEtag: '', httpLastModified: '', nextRefreshAt: '', refreshRetryAt: '',
      serverRetryAt: '', refreshFailureCount: 0, status: 'idle', error: '', errorCode: '', errorAt: '', errorDiagnostic: null
    });
    present.add(canonicalFeedIdentity(next));
    changed = true;
  }
  return changed;
}

module.exports = { upgradeBundledFeeds };
