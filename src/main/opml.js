const fs = require('fs');
const path = require('node:path');
const { XMLParser, XMLBuilder } = require('fast-xml-parser');
const { decodeTextBuffer } = require('./text-encoding');
const { categoryLabel } = require('../shared/category-labels');

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  transformAttributeName: (name) => name.toLowerCase(),
  transformTagName: (name) => name.toLowerCase(),
  trimValues: true,
  parseTagValue: false,
  htmlEntities: true,
  allowBooleanAttributes: true
});

function asArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function isLikelyUrl(value) {
  return /^https?:\/\//i.test(value) && URL.canParse(value);
}

function parseOpmlString(text) {
  let doc;
  try {
    // Validate the whole document before accepting any part of an import.
    // OPML does not require user-defined entities.
    if (/<!ENTITY\s/i.test(text)) throw new Error('Unsupported entity declaration');
    doc = parser.parse(text, { allowBooleanAttributes: true });
    const body = doc?.opml?.body;
    if (body !== '' && (!body || typeof body !== 'object' || Array.isArray(body))) {
      throw new Error('Missing OPML body');
    }
  } catch (cause) {
    throw Object.assign(new Error('Invalid OPML document', { cause }), { code: 'OPML_INVALID' });
  }

  const feeds = [];
  const categories = [];
  function walk(node, categoryName) {
    for (const outline of asArray(node?.outline)) {
      const text = String(outline['@_text'] || '').trim();
      const title = String(outline['@_title'] || '').trim();
      const xmlUrl = String(outline['@_xmlurl'] || '').trim();
      if (xmlUrl) {
        const valid = isLikelyUrl(xmlUrl);
        feeds.push({
          category: categoryName || '默认分类',
          text: text || title || xmlUrl,
          title: title || text || xmlUrl,
          xmlUrl,
          htmlUrl: String(outline['@_htmlurl'] || '').trim(),
          valid,
          error: valid ? '' : '订阅源 URL 缺少 http(s)://'
        });
      } else {
        const name = text || title || categoryName || '默认分类';
        categories.push(name);
        walk(outline, name);
      }
    }
  }

  walk(doc.opml.body, '默认分类');
  const title = doc.opml.head?.title;
  return { title: typeof title === 'string' && title ? title : 'OPML', categories, feeds };
}

// Only localize the bundled directory on import. User OPML keeps its original names.
function parseOpmlFile(filePath, locale = '') {
  const parsed = parseOpmlString(decodeTextBuffer(fs.readFileSync(filePath)).text);
  if (locale === 'zh-CN' && path.resolve(filePath) === path.join(__dirname, 'assets', 'tidings-top200.opml')) {
    const label = (name) => categoryLabel(name, locale);
    parsed.categories = parsed.categories.map(label);
    for (const feed of parsed.feeds) feed.category = label(feed.category);
  }
  return parsed;
}

function xmlValue(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu, '');
}

function exportOpml({ categories = [], feeds = [] }) {
  const byCategory = new Map(categories.map((category) => [category.id, { ...category, feeds: [] }]));
  let uncategorized;
  for (const feed of feeds) {
    if (feed.access) continue;
    const category = byCategory.get(feed.categoryId)
      || (uncategorized ||= { name: '默认分类', feeds: [] });
    category.feeds.push(feed);
  }
  const groups = [...byCategory.values()];
  if (uncategorized) groups.push(uncategorized);
  const outlines = groups.map((category) => ({
    '@_text': xmlValue(category.name),
    '@_title': xmlValue(category.name),
    outline: category.feeds.map((feed) => ({
      '@_text': xmlValue(feed.text || feed.title),
      '@_title': xmlValue(feed.title || feed.text),
      '@_type': 'rss',
      '@_xmlUrl': xmlValue(feed.xmlUrl),
      '@_htmlUrl': xmlValue(feed.htmlUrl)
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
