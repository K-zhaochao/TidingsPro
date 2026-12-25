(function exposeAiEndpointPolicy(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TIDINGS_AI_ENDPOINT_POLICY = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const INSECURE_HTTP_CONSENT_VERSION = 1;

  function normalizedHostname(hostname = '') {
    return String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  }

  function ipv4Octets(hostname = '') {
    const values = normalizedHostname(hostname).split('.').map(Number);
    return values.length === 4
      && values.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
      ? values
      : null;
  }

  function isLocalAiHostname(hostname = '') {
    const host = normalizedHostname(hostname);
    if (!host) return false;
    if (
      host === 'localhost'
      || host.endsWith('.localhost')
      || host.endsWith('.local')
      || host === 'home.arpa'
      || host.endsWith('.home.arpa')
      || host === 'host.docker.internal'
      || host === 'gateway.docker.internal'
    ) return true;

    const octets = ipv4Octets(host);
    if (octets) {
      const [a, b] = octets;
      return a === 0
        || a === 10
        || a === 127
        || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168)
        || (a === 100 && b >= 64 && b <= 127);
    }

    if (host === '::1') return true;
    if (!host.includes(':')) return false;
    return /^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]?:/.test(host);
  }

  function classifyAiEndpoint(value = '') {
    let parsed;
    try {
      parsed = value instanceof URL ? new URL(value.href) : new URL(String(value || '').trim());
    } catch {
      return { valid: false, origin: '', protocol: '', isLocal: false, requiresHttpConfirmation: false };
    }
    const supported = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    const isLocal = supported && isLocalAiHostname(parsed.hostname);
    return {
      valid: supported,
      origin: supported ? parsed.origin : '',
      protocol: parsed.protocol,
      isLocal,
      requiresHttpConfirmation: parsed.protocol === 'http:' && !isLocal
    };
  }

  return {
    INSECURE_HTTP_CONSENT_VERSION,
    classifyAiEndpoint,
    isLocalAiHostname
  };
}));
