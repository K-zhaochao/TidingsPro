const { hasUrlSecretParameters } = require('./config-package');

const RSSHUB_SOURCE_ORIGIN = 'https://rsshub.app';
const RSSHUB_INSTANCES_DOCS_URL = 'https://docs.rsshub.app/guide/instances';

// Snapshot of the public instances listed by RSSNext/rsshub-docs on 2026-08-11.
// These instances are maintained by the community, not operated by RSSHub.
const RSSHUB_PUBLIC_INSTANCE_BASES = Object.freeze([
  'https://rsshub.rssforever.com',
  'https://hub.slarker.me',
  'https://rsshub.pseudoyu.com',
  'https://rsshub.rss.tips',
  'https://rsshub.ktachibana.party',
  'https://rss.owo.nz',
  'https://rss.wudifeixue.com',
  'https://rss.littlebaby.life/rsshub',
  'https://rsshub.henry.wang',
  'https://holoxx.f5.si/',
  'https://rsshub.umzzz.com',
  'https://rsshub.isrss.com',
  'https://rsshub.email-once.com',
  'https://rss.datuan.dev',
  'https://rss.4040940.xyz',
  'https://rsshub.cups.moe',
  'https://rss.spriple.org',
  'https://rsshub-balancer.virworks.moe'
]);

function parseRssHubAppUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value || ''));
  } catch {
    return null;
  }
  if (parsed.origin !== RSSHUB_SOURCE_ORIGIN || parsed.username || parsed.password) return null;
  // A probe sends the route and query to a different operator before a switch.
  if (hasUrlSecretParameters(parsed)) return null;
  parsed.hash = '';
  return parsed;
}

function candidateUrlForBase(source, base) {
  const sourceUrl = parseRssHubAppUrl(source);
  if (!sourceUrl) return '';
  const baseUrl = new URL(base);
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  const routePath = sourceUrl.pathname.startsWith('/') ? sourceUrl.pathname : `/${sourceUrl.pathname}`;
  baseUrl.pathname = `${basePath}${routePath}` || '/';
  baseUrl.search = sourceUrl.search;
  baseUrl.hash = '';
  return baseUrl.toString();
}

function rssHubFallbackCandidates(source, bases = RSSHUB_PUBLIC_INSTANCE_BASES) {
  const sourceUrl = parseRssHubAppUrl(source);
  if (!sourceUrl) return [];
  return bases.map((base) => candidateUrlForBase(sourceUrl, base));
}

function validateRssHubFallbackCandidate(source, candidate, bases = RSSHUB_PUBLIC_INSTANCE_BASES) {
  const candidates = rssHubFallbackCandidates(source, bases);
  if (!candidates.length) return null;
  let normalized;
  try {
    const parsed = new URL(String(candidate || ''));
    if (parsed.username || parsed.password || parsed.hash) return null;
    normalized = parsed.toString();
  } catch {
    return null;
  }
  if (!candidates.includes(normalized)) return null;
  return normalized;
}

async function findRssHubFallback(source, parseFeed, options = {}) {
  const candidates = rssHubFallbackCandidates(source, options.bases);
  if (!candidates.length) return null;
  const concurrency = Math.max(1, Math.min(Number(options.concurrency) || 3, 3, candidates.length));
  const timeoutMs = Math.max(1, Math.min(Number(options.timeoutMs) || 12000, 12000));
  const controller = new AbortController();
  const checked = [];
  let nextIndex = 0;
  let available = null;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const worker = async () => {
    while (!available && !controller.signal.aborted) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= candidates.length) return;
      const candidateUrl = candidates[index];
      try {
        await parseFeed(candidateUrl, {
          limit: 25,
          fetchIcon: false,
          timeoutMs,
          signal: controller.signal,
          networkPolicy: options.networkPolicy
        });
        checked.push(candidateUrl);
        if (!available) {
          available = candidateUrl;
          controller.abort();
        }
      } catch (error) {
        checked.push(candidateUrl);
        if (error?.name === 'AbortError' && controller.signal.aborted) return;
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    clearTimeout(timer);
  }
  if (available) {
    return {
      status: 'available',
      candidateUrl: available,
      candidateHost: new URL(available).host,
      docsUrl: RSSHUB_INSTANCES_DOCS_URL,
      checked: checked.length
    };
  }
  return {
    status: 'unavailable',
    docsUrl: RSSHUB_INSTANCES_DOCS_URL,
    checked: checked.length,
    timedOut
  };
}

module.exports = {
  RSSHUB_INSTANCES_DOCS_URL,
  RSSHUB_PUBLIC_INSTANCE_BASES,
  parseRssHubAppUrl,
  candidateUrlForBase,
  rssHubFallbackCandidates,
  validateRssHubFallbackCandidate,
  findRssHubFallback
};
