const { detectForumSource, fetchForumThreadComments } = require('./forum-comments');
const { normalizeError, stableErrorCode } = require('./error-diagnostics');

const FORUM_COMMENT_ATTACHMENT_KEY = 'forumComments';
const FORUM_COMMENT_ATTACHMENT_VERSION = 2;

const providers = [];

function attachmentProviderKey(provider) {
  return provider?.key || provider?.id;
}

function registerEntryAttachmentProvider(provider) {
  const key = attachmentProviderKey(provider);
  if (!key || typeof provider.match !== 'function' || typeof provider.fetch !== 'function') {
    throw new Error('attachment provider requires key/id, match(entry), and fetch(entry)');
  }
  const existing = providers.findIndex((item) => attachmentProviderKey(item) === key);
  if (existing >= 0) providers.splice(existing, 1, provider);
  else providers.push(provider);
  return () => {
    const index = providers.findIndex((item) => item === provider);
    if (index >= 0) providers.splice(index, 1);
  };
}

function listEntryAttachmentProviders() {
  return [...providers];
}

function matchingEntryAttachmentProviders(entry = {}) {
  return matchingEntryAttachmentProvidersFor(entry);
}

function matchingEntryAttachmentProvidersFor(entry = {}, options = {}) {
  const keys = options.keys || options.key;
  const selectedKeys = keys
    ? new Set((Array.isArray(keys) ? keys : [keys]).map((item) => String(item || '')))
    : null;
  return providers.filter((provider) => {
    const key = attachmentProviderKey(provider);
    if (selectedKeys && !selectedKeys.has(key) && !selectedKeys.has(provider.id)) return false;
    try {
      return provider.match(entry);
    } catch {
      return false;
    }
  });
}

function hasEntryAttachmentProvider(entry = {}, options = {}) {
  return matchingEntryAttachmentProvidersFor(entry, options).length > 0;
}

function isAttachmentFresh(entry = {}, provider) {
  const key = attachmentProviderKey(provider);
  const attachment = entry.attachments?.[key];
  if (!attachment) return false;
  if (provider.version && attachment.version !== provider.version) return false;
  if (Array.isArray(provider.freshStatuses) && provider.freshStatuses.includes(attachment.status)) return true;
  const failedRetryDelayMs = Number(provider.failedRetryDelayMs) || 0;
  const fetchedAt = Date.parse(attachment.fetchedAt || '');
  return attachment.status === 'failed'
    && failedRetryDelayMs > 0
    && Number.isFinite(fetchedAt)
    && Date.now() - fetchedAt < failedRetryDelayMs;
}

function isEntryAttachmentFresh(entry = {}, options = {}) {
  const matching = matchingEntryAttachmentProvidersFor(entry, options);
  return matching.length > 0 && matching.every((provider) => isAttachmentFresh(entry, provider));
}

async function enrichEntryAttachments(entry = {}, options = {}) {
  const nextAttachments = { ...(entry.attachments || {}) };
  let changed = false;
  for (const provider of matchingEntryAttachmentProvidersFor(entry, options)) {
    const key = attachmentProviderKey(provider);
    if (!options.force && isAttachmentFresh(entry, provider)) continue;
    try {
      const providerOptions = options.networkPolicyPromise
        ? { ...options, networkPolicy: await options.networkPolicyPromise }
        : options;
      nextAttachments[key] = await provider.fetch(entry, providerOptions);
      try { options.onProviderSuccess?.(key); } catch {}
    } catch (error) {
      const failure = normalizeError(error);
      try { options.onProviderError?.(key, failure); } catch {}
      try {
        nextAttachments[key] = provider.failedAttachment
          ? provider.failedAttachment(failure, entry)
          : null;
      } catch {
        nextAttachments[key] = null;
      }
      if (!nextAttachments[key]) {
        nextAttachments[key] = {
          status: 'failed',
          version: provider.version || 1,
          fetchedAt: new Date().toISOString(),
          error: failure.message,
          errorCode: stableErrorCode(failure) || 'OPERATION_FAILED'
        };
      }
    }
    changed = true;
  }
  return changed ? { attachments: nextAttachments } : {};
}

registerEntryAttachmentProvider({
  id: 'forum-comments',
  key: FORUM_COMMENT_ATTACHMENT_KEY,
  version: FORUM_COMMENT_ATTACHMENT_VERSION,
  freshStatuses: ['ok', 'empty'],
  failedRetryDelayMs: 60_000,
  match(entry = {}) {
    return entry.type === 'x' && ['v2ex', 'linuxdo'].includes(detectForumSource(entry.link || ''));
  },
  async fetch(entry = {}, options = {}) {
    const thread = await fetchForumThreadComments(entry.link, {
      timeoutMs: options.timeoutMs || 15000,
      networkPolicy: options.networkPolicy,
      networkClient: options.networkClient,
      fetchImpl: options.fetchImpl,
      signal: options.signal
    });
    return {
      type: 'forum-comments',
      status: thread.status,
      version: FORUM_COMMENT_ATTACHMENT_VERSION,
      source: thread.source,
      fetchedUrl: thread.fetchedUrl || '',
      fallback: thread.fallback || '',
      fetchedAt: new Date().toISOString(),
      error: '',
      comments: thread.comments || []
    };
  },
  failedAttachment(error, entry = {}) {
    const failure = normalizeError(error);
    const previous = entry.attachments?.[FORUM_COMMENT_ATTACHMENT_KEY] || {};
    return {
      type: 'forum-comments',
      status: 'failed',
      version: FORUM_COMMENT_ATTACHMENT_VERSION,
      fetchedAt: new Date().toISOString(),
      error: failure.message,
      errorCode: stableErrorCode(failure) || 'OPERATION_FAILED',
      comments: previous.comments || []
    };
  }
});

module.exports = {
  FORUM_COMMENT_ATTACHMENT_KEY,
  FORUM_COMMENT_ATTACHMENT_VERSION,
  registerEntryAttachmentProvider,
  listEntryAttachmentProviders,
  matchingEntryAttachmentProviders,
  hasEntryAttachmentProvider,
  isEntryAttachmentFresh,
  enrichEntryAttachments
};
