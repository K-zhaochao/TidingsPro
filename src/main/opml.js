const fs = require('fs');
const { XMLParser, XMLBuilder } = require('fast-xml-parser');

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  trimValues: true,
  allowBooleanAttributes: true
});

function asArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function isLikelyUrl(value) {
  return /^https?:\/\//i.test(value || '');
}

function parseOpmlString(text) {
  const doc = parser.parse(text);
  const body = doc?.opml?.body;
  const feeds = [];
  const categories = [];

  function walk(node, categoryName) {
    for (const outline of asArray(node?.outline)) {
      const name = outline.text || outline.title || categoryName || '默认分类';
      if (outline.xmlUrl) {
        feeds.push({
          category: categoryName || '默认分类',
          text: outline.text || outline.title || outline.xmlUrl,
          title: outline.title || outline.text || outline.xmlUrl,
          xmlUrl: outline.xmlUrl,
          htmlUrl: outline.htmlUrl || '',
          valid: isLikelyUrl(outline.xmlUrl),
          error: isLikelyUrl(outline.xmlUrl) ? '' : '订阅源 URL 缺少 http(s)://'
        });
      } else {
        categories.push(name);
        walk(outline, name);
      }
    }
  }

  walk(body, '默认分类');
  return { title: doc?.opml?.head?.title || 'OPML', categories, feeds };
}

function parseOpmlFile(filePath) {
  return parseOpmlString(fs.readFileSync(filePath, 'utf8'));
}

function exportOpml({ categories, feeds }) {
  const byCategory = new Map(categories.map((category) => [category.id, { ...category, feeds: [] }]));
  for (const feed of feeds) {
    const category = byCategory.get(feed.categoryId) || byCategory.values().next().value;
    if (category) category.feeds.push(feed);
  }
  const outlines = [...byCategory.values()].map((category) => ({
    '@_text': category.name,
    '@_title': category.name,
    outline: category.feeds.map((feed) => ({
      '@_text': feed.text || feed.title,
      '@_title': feed.title || feed.text,
      '@_type': 'rss',
      '@_xmlUrl': feed.xmlUrl,
      '@_htmlUrl': feed.htmlUrl || ''
    }))
  }));
  const builder = new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    format: true
  });
  return builder.build({
    '?xml': { '@_version': '1.0', '@_encoding': 'UTF-8' },
    opml: {
      '@_version': '2.0',
      head: { title: 'Tidings subscriptions' },
      body: { outline: outlines }
    }
  });
}

module.exports = {
  parseOpmlString,
  parseOpmlFile,
  exportOpml
};
