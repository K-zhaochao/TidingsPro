const { parseFragment } = require('./html-fragment');
const { contentBlocks, extractImages, fetchText, parseFeedUrl, readableTextFromHtml } = require('./feed-service');

const linuxDoJsonTasks = new Map();
const linuxDoRssTasks = new Map();

function detectForumSource(url = '') {
  const host = (() => {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (host.includes('news.ycombinator.com')) return 'hackernews';
  if (host.includes('v2ex.com')) return 'v2ex';
  if (host.includes('linux.do')) return 'linuxdo';
  if (host.includes('lobste.rs')) return 'lobsters';
  return '';
}

function compactText(value = '') {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function pickTexts(document, selectors, limit) {
  const texts = new Set();
  for (const selector of selectors) {
    for (const node of document.querySelectorAll(selector)) {
      const text = compactText(node.textContent).slice(0, 500);
      if (text) texts.add(text);
      if (texts.size >= limit) return [...texts];
    }
  }
  return [...texts];
}

function parseNumber(text = '', pattern) {
  const match = compactText(text).match(pattern);
  return match ? Number(match[1]) : 0;
}

function parseForumComments(source, html, options = {}) {
  const maxComments = Math.max(1, Math.min(Number(options.maxComments) || 15, 30));
  const document = parseFragment(html || '');
  document.querySelectorAll('title,script,style,noscript').forEach((node) => node.remove());
  if (source === 'hackernews') {
    const subtext = compactText(document.querySelector('.subtext, .subline')?.textContent || '');
    return {
      source,
      points: parseNumber(subtext, /(\d+)\s+points?/i),
      comments: parseNumber(subtext, /(\d+)\s+comments?/i),
      topComments: pickTexts(document, ['.commtext', '.comment'], maxComments)
    };
  }
  if (source === 'v2ex') {
    const pageText = compactText(document.textContent || '');
    return {
      source,
      points: 0,
      comments: parseNumber(pageText, /(\d+)\s*(?:条)?回复/),
      topComments: pickTexts(document, ['.reply_content', '.cell .topic_content', '.topic_content'], maxComments)
    };
  }
  if (source === 'linuxdo') {
    const pageText = compactText(document.textContent || '');
    return {
      source,
      points: 0,
      comments: parseNumber(pageText, /(\d+)\s*(?:个帖子|posts?|replies?)/i),
      topComments: pickTexts(document, ['.cooked', '.topic-post article', 'article'], maxComments)
    };
  }
  if (source === 'lobsters') {
    const pageText = compactText(document.textContent || '');
    return {
      source,
      points: parseNumber(pageText, /(\d+)\s+points?/i),
      comments: parseNumber(pageText, /(\d+)\s+comments?/i),
      topComments: pickTexts(document, ['.comment_text', '.comment .body', '.comment'], maxComments)
    };
  }
  return { source: source || 'unsupported', points: 0, comments: 0, topComments: [] };
}

function absolutizeHtml(html = '', baseUrl = '') {
  if (!baseUrl) return html;
  return String(html || '').replace(/\s(src|href)=["']([^"']+)["']/gi, (full, attr, value) => {
    if (/^(https?:|data:|mailto:)/i.test(value)) return full;
    try {
      return ` ${attr}="${new URL(value, baseUrl).toString()}"`;
    } catch {
      return full;
    }
  });
}

function commentFromHtml({ source, id, floor, author, publishedAt, html, baseUrl }) {
  const contentHtml = absolutizeHtml(html || '', baseUrl);
  const text = readableTextFromHtml(contentHtml);
  const images = extractImages(contentHtml, {});
  const body = contentBlocks(contentHtml, text, images);
  if (!text && !body.some((block) => block.t === 'img')) return null;
  return {
    source,
    id: id || `${source}:${floor}`,
    floor,
    author: compactText(author),
    publishedAt: compactText(publishedAt),
    text,
    body
  };
}

function parseV2exThreadComments(html, options = {}) {
  const document = parseFragment(html || '');
  const baseUrl = options.baseUrl || '';
  return Array.from(document.querySelectorAll('.cell[id^="r_"], .cell[id^="reply"]'))
    .map((cell, index) => {
      const content = cell.querySelector('.reply_content');
      if (!content) return null;
      const id = cell.getAttribute('id') || `v2ex:${index + 1}`;
      const floorText = cell.querySelector('.no, .floor')?.textContent || '';
      const floor = parseNumber(floorText, /(\d+)/) || index + 1;
      const author = cell.querySelector('strong a, .dark, a[href^="/member/"]')?.textContent || '';
      const publishedAt = cell.querySelector('.ago, .fade')?.textContent || '';
      return commentFromHtml({
        source: 'v2ex',
        id,
        floor,
        author,
        publishedAt,
        html: content.innerHTML,
        baseUrl
      });
    })
    .filter(Boolean)
    .sort((a, b) => a.floor - b.floor);
}

function parseLinuxDoThreadComments(payload, options = {}) {
  const baseUrl = options.baseUrl || 'https://linux.do/';
  const posts = payload?.post_stream?.posts || [];
  const minFloor = Math.max(1, Number(options.minFloor) || 1);
  return posts
    .filter((post) => Number(post.post_number) > minFloor)
    .map((post) => commentFromHtml({
      source: 'linuxdo',
      id: `linuxdo:${post.id || post.post_number}`,
      floor: Number(post.post_number) || 0,
      author: post.username || post.name || '',
      publishedAt: post.created_at || '',
      html: post.cooked || '',
      baseUrl
    }))
    .filter(Boolean)
    .sort((a, b) => a.floor - b.floor);
}

function linuxDoJsonUrl(url = '') {
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.endsWith('.json')) {
      parsed.pathname = parsed.pathname.replace(/\/$/, '') + '.json';
    }
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function linuxDoTopicId(url = '') {
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '');
    return pathname.match(/^\/t\/(?:[^/]+\/)?(\d+)(?:\/\d+)?$/i)?.[1] || '';
  } catch {
    return '';
  }
}

function linuxDoPostNumber(url = '') {
  try {
    const parsed = new URL(url);
    const fromHash = parsed.hash.match(/^#post_(\d+)$/i)?.[1];
    if (fromHash) return Number(fromHash) || 1;
    const fromPath = parsed.pathname.replace(/\/+$/, '').match(/^\/t\/(?:[^/]+\/)?\d+\/(\d+)$/i)?.[1];
    return Number(fromPath) || 1;
  } catch {
    return 1;
  }
}

function linuxDoRssUrl(url = '') {
  try {
    const parsed = new URL(url);
    const topicId = linuxDoTopicId(url);
    if (!topicId) return '';
    parsed.pathname = `/t/-/${topicId}.rss`;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function isHttp429(error) {
  return error?.status === 429 || error?.code === 'HTTP_429' || /HTTP\s+429/i.test(error?.message || '');
}

function sharedTask(tasks, key, create) {
  const running = tasks.get(key);
  if (running) return running;
  const task = Promise.resolve().then(create).finally(() => tasks.delete(key));
  tasks.set(key, task);
  return task;
}

async function fetchLinuxDoThreadSource(url, options = {}) {
  const jsonUrl = linuxDoJsonUrl(url);
  const rssUrl = linuxDoRssUrl(url);
  const timeoutMs = Math.max(1000, Math.min(Number(options.timeoutMs) || 10000, 15000));
  const startedAt = Date.now();
  try {
    const fetched = await sharedTask(linuxDoJsonTasks, jsonUrl, () => fetchText(jsonUrl, {
      timeoutMs,
      signal: options.signal,
      networkPolicy: options.networkPolicy,
      networkClient: options.networkClient,
      fetchImpl: options.fetchImpl,
      maxBytes: 12 * 1024 * 1024
    }));
    return { kind: 'json', fetchedUrl: fetched.url || jsonUrl, content: fetched.text };
  } catch (error) {
    if (!isHttp429(error) || !rssUrl) throw error;
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) throw error;
    try {
      const feed = await sharedTask(linuxDoRssTasks, rssUrl, () => parseFeedUrl(rssUrl, {
        timeoutMs: remainingMs,
        signal: options.signal,
        networkPolicy: options.networkPolicy,
        networkClient: options.networkClient,
        fetchImpl: options.fetchImpl,
        fetchIcon: false,
        limit: 30
      }));
      return { kind: 'rss', fetchedUrl: feed.feedUrl || rssUrl, entries: feed.entries || [] };
    } catch {
      throw error;
    }
  }
}

function parseLinuxDoTopicRssComments(entries = [], options = {}) {
  const minFloor = Math.max(1, Number(options.minFloor) || 1);
  return entries
    .map((entry) => {
      const floor = linuxDoPostNumber(entry.link || '');
      if (floor <= minFloor) return null;
      const body = (entry.body || []).filter((block) => !/^(?:阅读完整话题|read (?:the )?full topic)$/i.test(compactText(block.zh || '')));
      const text = compactText(entry.text || '').replace(/\s*(?:阅读完整话题|read (?:the )?full topic)\s*$/i, '').trim();
      if (!text && !body.length) return null;
      return {
        source: 'linuxdo',
        id: `linuxdo-rss:${floor}`,
        floor,
        author: compactText(entry.author),
        publishedAt: compactText(entry.publishedAt),
        text,
        body
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.floor - b.floor);
}

function parseForumThreadComments(source, content, options = {}) {
  if (source === 'v2ex') return parseV2exThreadComments(content, options);
  if (source === 'linuxdo') {
    const payload = typeof content === 'string' ? JSON.parse(content) : content;
    return parseLinuxDoThreadComments(payload, options);
  }
  return [];
}

async function fetchForumThreadComments(url, options = {}) {
  const source = detectForumSource(url);
  if (!['v2ex', 'linuxdo'].includes(source)) {
    return { status: 'unsupported', source: source || 'unsupported', comments: [] };
  }
  const timeoutMs = Math.max(1000, Math.min(Number(options.timeoutMs) || 10000, 15000));
  const targetUrl = source === 'linuxdo' ? linuxDoJsonUrl(url) : url;
  if (!targetUrl) return { status: 'unsupported', source, comments: [] };
  if (source === 'linuxdo') {
    const thread = await fetchLinuxDoThreadSource(url, { ...options, timeoutMs });
    const minFloor = linuxDoPostNumber(url);
    const comments = thread.kind === 'rss'
      ? parseLinuxDoTopicRssComments(thread.entries, { minFloor })
      : parseForumThreadComments(source, thread.content, { ...options, baseUrl: thread.fetchedUrl, minFloor });
    return {
      status: comments.length ? 'ok' : 'empty',
      source,
      fetchedUrl: thread.fetchedUrl,
      ...(thread.kind === 'rss' ? { fallback: 'topic-rss' } : {}),
      comments
    };
  }
  const fetched = await fetchText(targetUrl, {
    timeoutMs,
    networkPolicy: options.networkPolicy,
    maxBytes: 12 * 1024 * 1024
  });
  const comments = parseForumThreadComments(source, fetched.text, { ...options, baseUrl: fetched.url || targetUrl });
  return {
    status: comments.length ? 'ok' : 'empty',
    source,
    fetchedUrl: fetched.url || targetUrl,
    comments
  };
}

async function fetchForumEnhancement(ref, options = {}) {
  const source = detectForumSource(ref.link);
  if (!source) {
    return { status: 'unsupported', source: 'unsupported', points: 0, comments: 0, topComments: [] };
  }
  const timeoutMs = Math.max(1000, Math.min(Number(options.timeoutMs) || 10000, 15000));
  const fetched = await fetchText(ref.link, {
    timeoutMs,
    signal: options.signal,
    networkPolicy: options.networkPolicy,
    networkClient: options.networkClient,
    fetchImpl: options.fetchImpl,
    maxBytes: 12 * 1024 * 1024
  });
  const parsed = parseForumComments(source, fetched.text, { maxComments: options.maxComments });
  return { status: parsed.topComments.length || parsed.comments || parsed.points ? 'ok' : 'empty', ...parsed };
}

async function enrichForumReferences(references, options = {}) {
  const limit = Math.max(1, Math.min(Number(options.limit) || 8, 20));
  const forumRefs = references.filter((ref) => ref.type === 'x').slice(0, limit);
  const concurrency = Math.max(1, Math.min(Number(options.concurrency) || 3, 5));
  let cursor = 0;
  let enhanced = 0;
  const failures = [];

  const worker = async () => {
    while (cursor < forumRefs.length) {
      const ref = forumRefs[cursor++];
      try {
        const enrichment = await fetchForumEnhancement(ref, options);
        ref.commentEnrichment = enrichment;
        if (enrichment.status === 'ok') enhanced += 1;
      } catch (error) {
        ref.commentEnrichment = {
          status: 'failed',
          source: detectForumSource(ref.link) || 'unsupported',
          error: error.message || String(error),
          topComments: []
        };
        failures.push({ ref: ref.ref, error: ref.commentEnrichment.error });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, forumRefs.length || 1) }, () => worker()));
  return { enhanced, attempted: forumRefs.length, failures };
}

module.exports = {
  detectForumSource,
  linuxDoJsonUrl,
  linuxDoRssUrl,
  parseForumComments,
  parseForumThreadComments,
  fetchForumThreadComments,
  enrichForumReferences
};
