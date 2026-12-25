const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AI_DISCLOSURE_VERSION,
  disclosureFor,
  endpointOrigin,
  providerFingerprint
} = require('../../src/main/ai-consent');

function settings(endpoint = 'https://api.example.com/v1') {
  return {
    ai: {
      activeProviderId: 'provider:one',
      providers: [{ id: 'provider:one', name: 'Example AI', provider: 'openai-compatible', endpoint }],
      sceneProviders: { summary: 'provider:one', translate: 'provider:one', chat: 'provider:one', brief: 'provider:one' }
    },
    privacy: { aiProviderConsents: {} }
  };
}

test('AI disclosure is provider-specific and excludes secrets', () => {
  const input = settings();
  input.ai.providers[0].apiKey = 'secret';
  input.ai.providers[0].headers = { Authorization: 'secret-header' };
  const disclosure = disclosureFor(input, 'summary');
  assert.equal(disclosure.requiresConsent, true);
  assert.equal(disclosure.endpointOrigin, 'https://api.example.com');
  assert.equal(disclosure.version, AI_DISCLOSURE_VERSION);
  assert.doesNotMatch(JSON.stringify(disclosure), /secret/);
});

test('changing endpoint origin invalidates a saved provider consent', () => {
  const input = settings();
  const first = disclosureFor(input, 'chat');
  input.privacy.aiProviderConsents[first.fingerprint] = {
    version: AI_DISCLOSURE_VERSION,
    acceptedAt: '2026-07-14T00:00:00.000Z'
  };
  assert.equal(disclosureFor(input, 'chat').requiresConsent, false);
  input.ai.providers[0].endpoint = 'https://another.example/v1';
  assert.equal(disclosureFor(input, 'chat').requiresConsent, true);
});

test('updated background Radar disclosure invalidates legacy version-one consent', () => {
  const input = settings();
  const disclosure = disclosureFor(input, 'brief');
  input.privacy.aiProviderConsents[disclosure.fingerprint] = {
    version: 1,
    acceptedAt: '2026-07-14T00:00:00.000Z'
  };
  assert.equal(AI_DISCLOSURE_VERSION, 2);
  assert.equal(disclosureFor(input, 'brief').requiresConsent, true);
});

test('fingerprint ignores provider display name and model changes', () => {
  const provider = settings().ai.providers[0];
  const initial = providerFingerprint(provider);
  provider.name = 'Renamed';
  provider.model = 'another-model';
  assert.equal(providerFingerprint(provider), initial);
  assert.equal(endpointOrigin('invalid'), '');
});

test('consent accepts HTTP and HTTPS origins while rejecting unsafe URLs', () => {
  assert.equal(endpointOrigin('https://api.example.com/v1'), 'https://api.example.com');
  assert.equal(endpointOrigin('http://127.0.0.1:11434/v1', 'openai-compatible'), 'http://127.0.0.1:11434');
  assert.equal(endpointOrigin('http://localhost:11434/v1', 'lmstudio'), 'http://localhost:11434');
  assert.equal(endpointOrigin('http://api.example.com/v1'), 'http://api.example.com');
  assert.equal(endpointOrigin('http://192.168.1.9:11434/v1', 'ollama'), 'http://192.168.1.9:11434');
  assert.equal(endpointOrigin('https://user:pass@api.example.com/v1'), '');
  assert.equal(endpointOrigin('https://api.example.com/v1?api_key=secret'), '');

  assert.equal(disclosureFor(settings('http://api.example.com/v1'), 'chat').endpointOrigin, 'http://api.example.com');
  assert.throws(
    () => disclosureFor(settings('https://api.example.com/v1?accessToken=secret'), 'chat'),
    (error) => error.code === 'AI_ENDPOINT_CREDENTIALS_FORBIDDEN'
  );
});

test('public HTTP disclosure requires a device-local origin confirmation', () => {
  const remote = settings('http://api.example.com/v1');
  assert.equal(disclosureFor(remote, 'chat').requiresInsecureHttpConsent, true);
  remote.privacy.aiInsecureHttpConsents = {
    'http://api.example.com': { version: 1, acceptedAt: '2026-08-21T00:00:00.000Z' }
  };
  assert.equal(disclosureFor(remote, 'chat').requiresInsecureHttpConsent, false);
  assert.equal(disclosureFor(settings('http://192.168.1.9:11434/v1'), 'chat').requiresInsecureHttpConsent, false);
});
