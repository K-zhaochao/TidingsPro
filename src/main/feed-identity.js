function normalizeFeedUrl(value = '') {
  const source = String(value || '').trim();
  if (!source) return '';
  try {
    const url = new URL(source);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.toString();
  } catch {
    return '';
  }
}

function canonicalFeedIdentity(value = '') {
  const source = String(value || '').trim();
  if (!source) return '';
  const normalizedUrl = normalizeFeedUrl(source);
  return normalizedUrl ? `url:${normalizedUrl}` : `invalid:${source}`;
}

function feedIdentityIndex(feeds = []) {
  const index = new Map();
  for (const feed of feeds) {
    const identity = canonicalFeedIdentity(feed?.xmlUrl || feed?.url || feed?.text);
    if (identity && !index.has(identity)) index.set(identity, feed);
  }
  return index;
}

module.exports = {
  canonicalFeedIdentity,
  feedIdentityIndex,
  normalizeFeedUrl
};
