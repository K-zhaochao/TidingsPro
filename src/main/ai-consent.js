const crypto = require('crypto');
const { assertAiEndpointParametersSafe } = require('./config-package');
const { INSECURE_HTTP_CONSENT_VERSION, classifyAiEndpoint } = require('../shared/ai-endpoint-policy');

const AI_DISCLOSURE_VERSION = 2;

function consentError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function providerForScene(settings = {}, scene = 'chat') {
  const ai = settings.ai || {};
  const providers = Array.isArray(ai.providers) ? ai.providers : [];
  const providerId = scene === 'test'
    ? ai.activeProviderId
    : (ai.sceneProviders?.[scene] || ai.activeProviderId);
  return providers.find((provider) => provider.id === providerId) || providers[0] || null;
}

function validateEndpointOrigin(endpoint = '', providerType = 'openai-compatible') {
  let parsed;
  try {
    parsed = new URL(String(endpoint).trim());
  } catch {
    throw consentError('AI_ENDPOINT_INVALID');
  }
  if (parsed.username || parsed.password) throw consentError('AI_ENDPOINT_CREDENTIALS_FORBIDDEN');
  assertAiEndpointParametersSafe({ endpoint: parsed.href });
  if (!classifyAiEndpoint(parsed).valid) throw consentError('AI_ENDPOINT_INVALID');
  return parsed.origin;
}

function endpointOrigin(endpoint = '', providerType = 'openai-compatible') {
  try {
    return validateEndpointOrigin(endpoint, providerType);
  } catch {
    return '';
  }
}

function providerFingerprint(provider = {}) {
  const identity = JSON.stringify({
    version: AI_DISCLOSURE_VERSION,
    providerId: provider.id || '',
    providerType: provider.provider || 'openai-compatible',
    endpointOrigin: endpointOrigin(provider.endpoint, provider.provider)
  });
  return crypto.createHash('sha256').update(identity).digest('hex');
}

function disclosureFor(settings = {}, scene = 'chat') {
  const provider = providerForScene(settings, scene);
  if (!provider) throw consentError('AI_PROVIDER_DISABLED');
  const origin = validateEndpointOrigin(provider.endpoint, provider.provider);
  const endpointPolicy = classifyAiEndpoint(provider.endpoint);
  const fingerprint = providerFingerprint(provider);
  const consents = settings.privacy?.aiProviderConsents || {};
  const consent = consents[fingerprint];
  const insecureHttpConsent = settings.privacy?.aiInsecureHttpConsents?.[origin];
  return {
    version: AI_DISCLOSURE_VERSION,
    scene,
    providerId: provider.id || '',
    providerName: provider.name || provider.provider || 'AI Provider',
    endpointOrigin: origin,
    fingerprint,
    requiresInsecureHttpConsent: endpointPolicy.requiresHttpConfirmation
      && insecureHttpConsent?.version !== INSECURE_HTTP_CONSENT_VERSION,
    requiresConsent: !consent || consent.version !== AI_DISCLOSURE_VERSION,
    acceptedAt: consent?.acceptedAt || ''
  };
}

module.exports = {
  AI_DISCLOSURE_VERSION,
  INSECURE_HTTP_CONSENT_VERSION,
  providerForScene,
  consentError,
  validateEndpointOrigin,
  endpointOrigin,
  providerFingerprint,
  disclosureFor
};
