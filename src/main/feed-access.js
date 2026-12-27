const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { SecretCodec, ENCRYPTED_KEY } = require('./secret-codec');
const { derivedPublicPolicy, isPotentiallyPrivateHostname } = require('./network-policy');
const { fetchText, isLoginPage, parseFetchedFeed, contentBlocks, sanitizeContent, stripHtml, textExcerpt } = require('./feed-service');
const { parseForumThreadComments } = require('./forum-comments');
const { FORUM_COMMENT_ATTACHMENT_VERSION } = require('./entry-attachments');
const { looksPrivate } = require('../shared/feed-input');
const { signIn } = require('./site-login');

const LINUX_LATEST = 'https://linux.do/latest.rss';
const privatePath = '/.tidings-private/';
const fail = code => Object.assign(new Error(code), { code });
const expired = () => fail('FEED_ACCESS_EXPIRED');

function accessUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash
      && !url.pathname.startsWith(privatePath) && url.href.length <= 4096
      && !isPotentiallyPrivateHostname(url.hostname)) return url;
  } catch { /* Never include an input URL in a diagnostic. */ }
  throw fail('FEED_ACCESS_HTTPS');
}

function safeFailure(error, authorized) {
  const code = String(error?.code || '');
  if (/^(FEED_ACCESS_[A-Z_]+|FEED_LOGIN_[A-Z_]+|FEED_PRIVATE_REQUIRED)$/.test(code)) return fail(code);
  if (code === 'HTTP_401') return authorized ? expired() : fail('FEED_LOGIN_REQUIRED');
  if (code === 'NETWORK_TOO_MANY_REDIRECTS') return fail('FEED_ACCESS_REDIRECT');
  // Transport and parser errors can echo request URLs, headers and feed content.
  const clean = fail(/^(HTTP_\d{3}|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|NETWORK_[A-Z_]+)$/.test(code)
    ? code : 'FEED_ACCESS_FAILED');
  if (error?.retryAfterMs) clean.retryAfterMs = error.retryAfterMs;
  return clean;
}

function credentialsFor(record, target) {
  const root = accessUrl(record.url);
  const url = accessUrl(target);
  if (root.href !== url.href && !(root.href === LINUX_LATEST && record.mode === 'site'
    && url.origin === root.origin && /^\/(?:latest|t\/[1-9]\d*)\.json$/.test(url.pathname) && (!url.search || (url.pathname === '/latest.json' && /^\?page=[1-9]\d{0,2}$/.test(url.search))))) {
    throw fail('FEED_ACCESS_DENIED');
  }
  if (record.mode === 'private') return {};
  if (record.mode === 'bearer') {
    if (!/^[\x21-\x7e]{1,4096}$/.test(record.token || '')) throw fail('FEED_ACCESS_TOKEN');
    return { Authorization: `Bearer ${record.token}` };
  }
  if (record.mode !== 'site') throw expired();
  const cookies = (record.cookies || []).filter(item => {
    if (item.expirationDate && item.expirationDate * 1000 <= Date.now()) return false;
    const scope = item.path || '/';
    return (scope === url.pathname || url.pathname.startsWith(scope.endsWith('/') ? scope : scope + '/'))
      && !/[\r\n;]/.test(item.name + item.value);
  });
  if (!cookies.length || (root.href === LINUX_LATEST && !cookies.some(c => c.name === '_t' && c.value))) throw expired();
  return { Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; ') };
}

function redactResponse(text, record) {
  const url = new URL(record.url);
  const hidden = [record.token, ...(record.cookies || []).map(item => item.value)];
  if (record.mode === 'private') {
    hidden.push(url.href, url.href.replaceAll('&', '&amp;'), ...url.searchParams.values(),
      ...url.pathname.split('/').filter(piece => piece.length >= 12));
  }
  for (const value of new Set(hidden.filter(value => value && value.length >= 6))) {
    text = text.replaceAll(value, '[redacted]').replaceAll(encodeURIComponent(value), '[redacted]');
  }
  return text;
}

// Only the opaque local identity is passed to the parser, renderer and store.
// Secret material is kept separately, never on the feed or in an IPC result.
class FeedAccess {
  constructor(dir, { safeStorage, login = signIn, request = fetchText } = {}) {
    this.dir = path.join(dir, 'feed-access');
    this.codec = new SecretCodec(safeStorage);
    this.memory = new Map();
    this.login = login;
    this.request = request;
  }

  canPersist() {
    try {
      return this.codec.isAvailable() && this.codec.safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
    } catch { return false; }
  }

  file(key) {
    if (!/^[a-f0-9-]{36}$/.test(key)) throw expired();
    return path.join(this.dir, key + '.json');
  }

  save(feed, record) {
    const key = randomUUID();
    const data = { ...record, feedId: feed.id };
    let persistent = false;
    if (this.canPersist()) {
      try {
        const envelope = this.codec.encode(data);
        fs.mkdirSync(this.dir, { mode: 0o700, recursive: true });
        fs.writeFileSync(this.file(key), JSON.stringify(envelope), { flag: 'wx', mode: 0o600 });
        persistent = true;
      } catch { /* Never fall back to plaintext. */ }
    }
    if (!persistent) this.memory.set(key, data);
    return { key, mode: record.mode, persistent };
  }

  read(feed) {
    try {
      const { key, mode, persistent } = feed.access;
      let record = this.memory.get(key);
      if (persistent && this.canPersist()) {
        const envelope = JSON.parse(fs.readFileSync(this.file(key), 'utf8'));
        if (!envelope?.[ENCRYPTED_KEY]) throw expired();
        record = this.codec.decode(envelope, {});
      }
      if (!record || record.feedId !== feed.id || record.mode !== mode || record.identity !== feed.xmlUrl) throw expired();
      return record;
    } catch { throw expired(); }
  }

  forget(access) {
    if (!access?.key) return;
    this.memory.delete(access.key);
    if (access.persistent) fs.rmSync(this.file(access.key), { force: true });
  }

  prune(feeds) {
    const used = new Set(feeds.map(feed => feed.access?.key).filter(Boolean));
    for (const key of this.memory.keys()) if (!used.has(key)) this.memory.delete(key);
    if (!fs.existsSync(this.dir)) return;
    for (const file of fs.readdirSync(this.dir)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
      const key = file.slice(0, -5);
      if (!used.has(key)) this.forget({ key, persistent: true });
    }
  }

  async prepare(input, existing, options) {
    const mode = input.mode;
    const privateLink = mode === 'private';
    if (!['site', 'bearer', 'private'].includes(mode) || existing?.accountId || existing?.remoteId
      || (existing && privateLink !== (existing.access?.mode === 'private'))) throw fail('FEED_ACCESS_DENIED');
    const url = accessUrl(existing && !privateLink ? existing.xmlUrl : input.url);
    if (!privateLink && looksPrivate(url.href)) throw fail('FEED_PRIVATE_REQUIRED');
    if (existing && new URL(existing.xmlUrl).origin !== url.origin) throw fail('FEED_ACCESS_DENIED');
    const identity = existing?.xmlUrl || (privateLink
      ? url.origin + privatePath + createHash('sha256').update(url.href).digest('hex').slice(0, 32) : url.href);
    const record = { url: url.href, identity, mode };
    if (mode === 'site') record.cookies = await this.login(url.href, options);
    if (mode === 'bearer') record.token = String(input.token || '').trim();
    return record;
  }

  async fetch(record, url, options) {
    const headers = credentialsFor(record, url);
    const result = await this.request(url, {
      headers, networkPolicy: derivedPublicPolicy(), maxRedirects: 0, maxBytes: 12 * 1024 * 1024,
      checkForumSession: record.url === LINUX_LATEST, signal: options.signal, timeoutMs: options.timeoutMs || 20000
    });
    if (result.notModified || (result.url && result.url !== url)) throw fail('FEED_ACCESS_REDIRECT');
    if (!/^\s*\{/.test(result.text) && !/<(?:rss|feed|rdf:RDF)\b/i.test(result.text.slice(0, 1024))
      && isLoginPage(result.text, url)) throw expired();
    if (String(result.loggedIn) === 'false' && record.mode === 'site') throw expired();
    return redactResponse(result.text, record);
  }

  async parse(record, options) {
    try {
      const forum = record.url === LINUX_LATEST && record.mode === 'site';
      const source = forum ? 'https://linux.do/latest.json' + (options.historyPage ? `?page=${options.historyPage}` : '') : record.url;
      let text = await this.fetch(record, source, options);
      if (forum) {
        const topics = JSON.parse(text)?.topic_list?.topics;
        if (!Array.isArray(topics)) throw fail('FEED_ACCESS_FAILED');
        text = JSON.stringify({
          title: 'LINUX DO · 最新话题', home_page_url: 'https://linux.do/latest',
          items: topics.filter(item => Number.isSafeInteger(item.id) && item.id > 0).map(item => ({
            id: `linux.do-topic-${item.id}`, url: `https://linux.do/t/topic/${item.id}`, title: item.title,
            content_html: item.excerpt || '', date_published: item.created_at, date_modified: item.bumped_at
          }))
        });
      } else if (text.trimStart().startsWith('{') && !Array.isArray(JSON.parse(text)?.items)) {
        throw fail('FEED_ACCESS_FAILED');
      }
      if (options.beforeParse) await options.beforeParse();
      const result = await parseFetchedFeed({ text, url: record.identity, contentType: '' }, {
        limit: options.limit || 100, signal: options.signal, identityFeedUrl: record.identity,
        fetchIcon: false, fetchSubtitles: false, maxConcurrency: options.maxConcurrency
      });
      return { ...result, title: result.title === record.identity ? new URL(source).host : result.title,
        htmlUrl: new URL(source).origin, iconUrl: '', iconSourceUrl: '', discoveredFromHtml: false };
    } catch (error) { throw safeFailure(error, true); }
  }

  async load(feed, options) {
    return this.parse(this.read(feed), options);
  }

  async topic(feed, entry, options) {
    try {
      const id = /^https:\/\/linux\.do\/t\/(?:topic\/)?([1-9]\d*)\/?(?:[?#].*)?$/.exec(entry.link)?.[1];
      if (!id || feed.xmlUrl !== LINUX_LATEST || feed.access?.mode !== 'site') throw fail('FEED_ACCESS_DENIED');
      const url = `https://linux.do/t/${id}.json`;
      const payload = JSON.parse(await this.fetch(this.read(feed), url, options));
      const first = payload.post_stream?.posts?.find(post => post.post_number === 1);
      if (!first?.cooked || String(payload.id) !== id) throw fail('FEED_ACCESS_FAILED');
      const html = sanitizeContent(first.cooked);
      const text = stripHtml(html);
      const comments = parseForumThreadComments('linuxdo', payload, { baseUrl: entry.link });
      const now = new Date().toISOString();
      return {
        contentHtml: html, body: contentBlocks(html, text, []), text, summary: textExcerpt(text),
        fullTextStatus: 'full', fullTextError: '', fullTextFetchedAt: now, fullTextVersion: options.version,
        attachments: { ...entry.attachments, forumComments: {
          type: 'forum-comments', version: FORUM_COMMENT_ATTACHMENT_VERSION, source: 'linuxdo',
          status: comments.length ? 'ok' : 'empty', comments, fetchedAt: now, fetchedUrl: url, error: ''
        } }
      };
    } catch (error) { throw safeFailure(error, true); }
  }
}

module.exports = { FeedAccess, LINUX_LATEST, fail, safeFailure, credentialsFor, privatePath };
