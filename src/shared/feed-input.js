(function exposeFeedInput(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TIDINGS_FEED_INPUT = api;
}(globalThis, () => {
  const platformDomains = /^(?:mp\.weixin\.qq\.com|(?:[a-z0-9-]+\.)*(?:bilibili\.com|b23\.tv|xiaohongshu\.com|xhslink\.com|zhihu\.com|weibo\.com|weibo\.cn))$/i;
  function platformUrl(value) {
    try {
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) && !url.username && !url.password
        && !url.port && platformDomains.test(url.hostname) ? url : null;
    } catch {
      return null;
    }
  }

  function isFeedPath(pathname) {
    return /\.(?:rss|atom|xml|json)$/i.test(pathname) || /\/(?:rss|atom|feeds?)\/?$/i.test(pathname);
  }

  // A mobile share may be needed once to discover an author. Do not keep
  // its temporary tokens in a retry record or pass them to a sync server.
  // Leave explicit RSS URLs and non-platform subscriptions byte-for-byte intact.
  function publicShareAddress(value) {
    const url = platformUrl(value);
    if (!url || isFeedPath(url.pathname)) return value;
    const safe = new URL(url.origin + url.pathname);
    for (const [key, id] of url.searchParams) {
      if ((/^(?:uid|mid|idx|hid|cid|album_id|albumid|aid|value)$/.test(key) && /^\d{1,24}$/.test(id))
          || (key === '__biz' && /^[a-z0-9_+ -]{3,80}={0,2}$/i.test(id))
          || (key === 'type' && id === 'uid')) {
        safe.searchParams.set(key, id);
      }
    }
    if (url.hostname === 'link.zhihu.com') {
      const target = platformUrl(url.searchParams.get('target'));
      if (target && /(^|\.)zhihu\.com$/.test(target.hostname) && target.hostname !== url.hostname) {
        return target.origin + target.pathname;
      }
    }
    return safe.href;
  }

  // Share sheets wrap a link in a title, a short code and app-specific text.
  // Drop that prose only when the paste contains a known platform link.
  function splitTargets(value = '') {
    const text = String(value || '').trim();
    const urls = [];
    for (const part of text.split(/[\s<>"“”《》【】，。！？、；：（）]+/)) {
      if (!part) continue;
      const start = part.search(/https?:\/\//i);
      if (start !== -1) urls.push(...part.slice(start).split(/,(?=https?:\/\/)/i));
      else if (part.includes('.') && !part.includes('://') && platformUrl('https://' + part)) urls.push('https://' + part);
    }
    if (urls.some(platformUrl)) {
      return urls.map((url) => platformUrl(url)
        ? url.replace(/[.,;!)\]]+$/, '').replace(/&amp;/gi, '&') : url);
    }
    return text.split(/[\s,，]+/).filter(Boolean).map((url) => {
      const full = `https://${url}`;
      return !url.includes('://') && platformUrl(full) ? full : url;
    });
  }

  function safeSubscriptionInput(input, address) {
    const original = input.xmlUrl || input.url || input.text;
    address ||= splitTargets(original)[0];
    const parsed = platformUrl(address);
    if (!parsed || isFeedPath(parsed.pathname)) return input;
    const title = [input.title, input.text].find((v) => v && v !== original && v !== address) || '';
    const clean = { ...input, xmlUrl: publicShareAddress(address), title, text: title };
    delete clean.url;
    if (input.htmlUrl) clean.htmlUrl = publicShareAddress(input.htmlUrl);
    return clean;
  }

  function looksPrivate(value) {
    try {
      const url = new URL(value);
      if (platformUrl(value) && !isFeedPath(url.pathname)) return false;
      return !!(url.username || url.password) || url.pathname.startsWith('/.tidings-private/')
        || [...url.searchParams.keys()].some(key => /^(?:token|api[_-]?key|access[_-]?token|auth[_-]?token|auth|password|passwd|secret|credential|signature|private[_-]?key|bearer)$/i.test(key));
    } catch { return false; }
  }

  return { looksPrivate, splitTargets, platformUrl, isFeedPath, publicShareAddress, safeSubscriptionInput };
}));
