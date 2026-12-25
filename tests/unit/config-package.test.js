const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SETTINGS } = require('../../src/main/defaults');
const {
  buildConfigPackage,
  isSecretKey,
  mergeConfigPackage,
  replaceConfigPackage,
  sanitizeUrl,
  syncSnapshot
} = require('../../src/main/config-package');

function sampleData() {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.ai.apiKey = 'top-level-secret';
  settings.privacy.aiProviderConsents = {
    'local-consent-fingerprint': {
      version: 1,
      providerId: 'provider:default',
      endpointOrigin: 'https://example.com',
      acceptedAt: '2026-07-14T00:00:00.000Z'
    }
  };
  settings.privacy.aiInsecureHttpConsents = {
    'http://provider.example': {
      version: 1,
      acceptedAt: '2026-08-21T00:00:00.000Z'
    }
  };
  settings.ai.providers = [{
    id: 'provider:default',
    name: 'Work Provider',
    provider: 'openai-compatible',
    enabled: true,
    endpoint: 'https://provider-user:provider-pass@example.com/v1?token=endpoint-secret&region=cn',
    apiKey: 'provider-secret',
    model: 'model-a',
    temperature: 0.2,
    providerOptions: {
      top_p: 0.8,
      maxTokens: 2048,
      tokenLimit: 4096,
      max_tokens: 1024,
      reasoning: 'medium',
      api_key: 'provider-option-secret',
      credentials: 'provider-credentials-secret',
      accessKeyId: 'provider-access-key-id-secret',
      secretAccessKey: 'provider-secret-access-key-secret',
      sessionToken: 'provider-session-token-secret',
      privateKeyPem: 'provider-private-key-secret',
      authorizationHeader: 'provider-authorization-header-secret',
      AWSAccessKeyId: 'provider-aws-access-key-secret',
      nested: { token: 'nested-option-secret', thinking: true }
    },
    headers: {
      Authorization: 'Bearer provider-header-secret',
      Cookie: 'provider-cookie-secret',
      'X-Provider-Key': 'provider-generic-key-secret',
      'Ocp-Apim-Subscription-Key': 'provider-subscription-key-secret',
      'X-Request-Source': 'tidings'
    }
  }];
  return {
    settings,
    categories: [{ id: 'cat:tech', name: 'Tech', order: 0 }],
    feeds: [{
      id: 'feed:example',
      categoryId: 'cat:tech',
      title: 'Example',
      text: 'Example',
      xmlUrl: 'https://feed-user:feed-pass@example.com/rss.xml?access_token=feed-secret&format=rss',
      htmlUrl: 'https://example.com/',
      type: 'articles',
      manualType: false,
      tags: ['ai'],
      status: 'ok',
      error: '',
      unreadCount: 10,
      itemCount: 20
    }]
  };
}

test('config package excludes API keys and secret headers by default', () => {
  const pkg = buildConfigPackage(sampleData());
  const json = JSON.stringify(pkg);
  assert.equal(pkg.includeSecrets, false);
  assert.doesNotMatch(json, /provider-secret/);
  assert.doesNotMatch(json, /top-level-secret/);
  assert.doesNotMatch(json, /provider-header-secret/);
  assert.doesNotMatch(json, /provider-cookie-secret/);
  assert.doesNotMatch(json, /provider-generic-key-secret/);
  assert.doesNotMatch(json, /provider-subscription-key-secret/);
  assert.doesNotMatch(json, /provider-option-secret/);
  assert.doesNotMatch(json, /nested-option-secret/);
  assert.doesNotMatch(json, /provider-(?:credentials|access-key-id|secret-access-key|session-token|private-key|authorization-header|aws-access-key)-secret/);
  assert.doesNotMatch(json, /feed-user|feed-pass|feed-secret|provider-user|provider-pass|endpoint-secret/);
  assert.doesNotMatch(json, /X-Request-Source/);
  assert.doesNotMatch(json, /local-consent-fingerprint|aiProviderConsents|aiInsecureHttpConsents|http:\/\/provider\.example/);
  assert.equal(pkg.feeds[0].xmlUrl, 'https://example.com/rss.xml?format=rss');
  assert.equal(pkg.settings.ai.providers[0].endpoint, 'https://example.com/v1?region=cn');
  assert.deepEqual(pkg.settings.ai.providers[0].providerOptions, {
    top_p: 0.8,
    maxTokens: 2048,
    tokenLimit: 4096,
    max_tokens: 1024,
    reasoning: 'medium',
    nested: { thinking: true }
  });
  assert.equal(pkg.settings.about, undefined);
});

test('config package includes secrets only when explicitly requested', () => {
  const pkg = buildConfigPackage(sampleData(), { includeSecrets: true });
  const json = JSON.stringify(pkg);
  assert.equal(pkg.includeSecrets, true);
  assert.match(json, /provider-secret/);
  assert.doesNotMatch(json, /top-level-secret/);
  assert.match(json, /provider-header-secret/);
  assert.match(json, /provider-cookie-secret/);
  assert.match(json, /provider-generic-key-secret/);
  assert.match(json, /provider-subscription-key-secret/);
  assert.match(json, /provider-option-secret/);
  assert.match(json, /provider-credentials-secret/);
  assert.match(json, /provider-access-key-id-secret/);
  assert.match(json, /provider-secret-access-key-secret/);
  assert.match(json, /provider-session-token-secret/);
  assert.match(json, /provider-private-key-secret/);
  assert.match(json, /provider-authorization-header-secret/);
  assert.match(json, /provider-aws-access-key-secret/);
  assert.match(json, /feed-user:feed-pass/);
  assert.doesNotMatch(json, /provider-user|provider-pass|endpoint-secret/);
  assert.equal(pkg.settings.ai.providers[0].endpoint, 'https://example.com/v1?region=cn');
  assert.doesNotMatch(json, /local-consent-fingerprint|aiProviderConsents/);
});

test('config package import preserves local secrets when the file has none', () => {
  const local = sampleData();
  const remoteData = sampleData();
  remoteData.settings.ai.providers[0].name = 'Renamed Provider';
  remoteData.settings.ai.providers[0].temperature = null;
  remoteData.settings.ai.providers[0].apiKey = 'remote-secret-that-should-not-export';
  remoteData.settings.ai.providers[0].headers.Authorization = 'Bearer remote-secret-that-should-not-export';
  const pkg = buildConfigPackage(remoteData, { includeSecrets: false });

  const result = mergeConfigPackage(local, pkg, { importSecrets: false });

  assert.equal(result.importedSecrets, false);
  assert.equal(local.settings.ai.providers[0].name, 'Renamed Provider');
  assert.equal(local.settings.ai.providers[0].temperature, null);
  assert.equal(local.settings.ai.providers[0].apiKey, 'provider-secret');
  assert.equal(local.settings.ai.providers[0].headers.Authorization, 'Bearer provider-header-secret');
});

test('config package import can overwrite secrets only when package and caller allow it', () => {
  const local = sampleData();
  const remoteData = sampleData();
  remoteData.settings.ai.apiKey = 'remote-top-level-secret';
  remoteData.settings.ai.providers[0].apiKey = 'remote-provider-secret';
  remoteData.settings.ai.providers[0].headers.Authorization = 'Bearer remote-header-secret';
  remoteData.settings.ai.providers[0].headers['X-Provider-Key'] = 'remote-provider-key-secret';
  remoteData.settings.ai.providers[0].headers.authorizationHeader = 'remote-authorization-header-secret';
  remoteData.settings.ai.providers[0].providerOptions.credentials = 'remote-credentials-secret';
  remoteData.settings.ai.providers[0].providerOptions.sessionToken = 'remote-session-token-secret';
  remoteData.settings.ai.providers[0].providerOptions.privateKeyPem = 'remote-private-key-secret';
  const pkg = buildConfigPackage(remoteData, { includeSecrets: true });
  pkg.settings.ai.providers[0].unknownCredentialField = 'must-not-import';
  pkg.settings.privacy = { aiProviderConsents: { attacker: { acceptedAt: 'never' } } };
  pkg.settings.about = { version: '99.0.0' };
  pkg.settings.unknown = { injected: true };

  const result = mergeConfigPackage(local, pkg, { importSecrets: true });

  assert.equal(result.importedSecrets, true);
  assert.equal(local.settings.ai.apiKey, 'remote-provider-secret');
  assert.equal(local.settings.ai.providers[0].apiKey, 'remote-provider-secret');
  assert.equal(local.settings.ai.providers[0].headers.Authorization, 'Bearer remote-header-secret');
  assert.equal(local.settings.ai.providers[0].headers['X-Provider-Key'], 'remote-provider-key-secret');
  assert.equal(local.settings.ai.providers[0].headers.authorizationHeader, 'remote-authorization-header-secret');
  assert.equal(local.settings.ai.providers[0].providerOptions.credentials, 'remote-credentials-secret');
  assert.equal(local.settings.ai.providers[0].providerOptions.sessionToken, 'remote-session-token-secret');
  assert.equal(local.settings.ai.providers[0].providerOptions.privateKeyPem, 'remote-private-key-secret');
  assert.equal(local.settings.ai.providers[0].unknownCredentialField, undefined);
  assert.equal(local.settings.ai.providers[0].endpoint, 'https://example.com/v1?region=cn');
  assert.equal(local.settings.privacy.aiProviderConsents.attacker, undefined);
  assert.equal(local.settings.about.version, '1.1.4');
  assert.equal(local.settings.unknown, undefined);
});

test('recognizes camelCase and compound credential names without masking model controls', () => {
  for (const key of [
    'credentials',
    'accessKeyId',
    'secretAccessKey',
    'sessionToken',
    'privateKeyPem',
    'authorizationHeader',
    'AWSAccessKeyId',
    'X-Provider-Key',
    'Ocp-Apim-Subscription-Key'
  ]) assert.equal(isSecretKey(key), true, `${key} must be treated as a secret`);

  for (const key of ['maxTokens', 'tokenLimit', 'max_tokens', 'top_p', 'reasoning']) {
    assert.equal(isSecretKey(key), false, `${key} must remain a non-secret model option`);
  }

  assert.equal(
    sanitizeUrl('https://example.com/v1?accessKeyId=id&sessionToken=session&max_tokens=1024&top_p=.8'),
    'https://example.com/v1?max_tokens=1024&top_p=.8'
  );
});

test('config import rejects AI endpoint query credentials without mutating local data', () => {
  const local = sampleData();
  local.settings.ai.providers[0].endpoint = 'https://local.example/v1?region=cn&max_tokens=1024';
  const pkg = buildConfigPackage(sampleData(), { includeSecrets: true });
  pkg.settings.ai.providers[0].endpoint = 'https://remote.example/v1?api_key=import-secret&region=us';
  const before = structuredClone(local);

  assert.throws(
    () => mergeConfigPackage(local, pkg, { importSecrets: true }),
    (error) => error.code === 'AI_ENDPOINT_CREDENTIALS_FORBIDDEN'
  );
  assert.deepEqual(local, before);

  pkg.settings.ai.providers[0].endpoint = 'https://remote.example/v1?region=us&max_tokens=2048';
  assert.doesNotThrow(() => mergeConfigPackage(local, pkg, { importSecrets: true }));
  assert.equal(local.settings.ai.providers[0].endpoint, 'https://remote.example/v1?region=us&max_tokens=2048');
});

test('config packages export only Local categories and feeds without downgrading FreshRSS data', () => {
  const data = sampleData();
  data.categories.push({
    id: 'cat:remote', name: 'Remote private category', order: 1,
    accountId: 'sync:freshrss:home', provider: 'freshrss', remoteId: 'user/-/label/Private'
  });
  data.feeds.push({
    id: 'feed:remote', categoryId: 'cat:remote', title: 'Remote private feed',
    xmlUrl: 'https://remote-secret.example/rss.xml', htmlUrl: 'https://remote-secret.example/',
    accountId: 'sync:freshrss:home', provider: 'freshrss', remoteId: 'feed/remote-secret',
    remoteCategoryIds: ['user/-/label/Private']
  });
  data.settings.sync.accounts = [{
    id: 'sync:freshrss:home', provider: 'freshrss', displayName: 'Private FreshRSS',
    serverUrl: 'https://rss-secret.example', username: 'reader-secret',
    credentials: { password: 'fresh-password-secret' }
  }];
  data.syncMutationQueue = [{ accountId: 'sync:freshrss:home', payload: { token: 'queue-secret' } }];
  data.syncMigrations = [{ accountId: 'sync:freshrss:home', backup: { file: 'migration-secret.json' } }];

  const pkg = buildConfigPackage(data, { includeSecrets: true });
  const json = JSON.stringify(pkg);

  assert.deepEqual(pkg.categories.map((category) => category.id), ['cat:tech']);
  assert.deepEqual(pkg.feeds.map((feed) => feed.id), ['feed:example']);
  assert.equal(pkg.settings.sync, undefined);
  assert.doesNotMatch(json, /Remote private|remote-secret|Private FreshRSS|rss-secret|reader-secret|fresh-password|queue-secret|migration-secret/);
  assert.equal(pkg.feeds[0].accountId, undefined);
  assert.equal(pkg.feeds[0].remoteId, undefined);
});

test('version 1 Local packages still import while remote-scoped records fail closed', () => {
  const local = { settings: structuredClone(DEFAULT_SETTINGS), categories: [], feeds: [] };
  const legacyPackage = {
    schema: 'info.tidings.config',
    version: 1,
    includeSecrets: false,
    categories: [
      { id: 'cat:legacy', name: 'Legacy Local', order: 0 },
      { id: 'cat:remote', name: 'Remote must not import', accountId: 'sync:freshrss:other', provider: 'freshrss' }
    ],
    feeds: [
      { id: 'feed:legacy', categoryId: 'cat:legacy', title: 'Legacy Local Feed', xmlUrl: 'https://legacy.example/rss.xml' },
      {
        id: 'feed:remote', categoryId: 'cat:remote', title: 'Remote must not become Local',
        xmlUrl: 'https://remote.example/rss.xml', accountId: 'sync:freshrss:other',
        provider: 'freshrss', remoteId: 'feed/remote'
      }
    ],
    settings: {}
  };

  assert.deepEqual(syncSnapshot(legacyPackage).feeds.map((feed) => feed.id), ['feed:legacy']);
  const result = mergeConfigPackage(local, legacyPackage);
  assert.deepEqual(
    { categoriesImported: result.categoriesImported, feedsImported: result.feedsImported },
    { categoriesImported: 1, feedsImported: 1 }
  );
  assert.deepEqual(local.categories.map((category) => category.name), ['Legacy Local']);
  assert.deepEqual(local.feeds.map((feed) => feed.title), ['Legacy Local Feed']);
});

test('Local replace changes only Local data and preserves the FreshRSS mirror', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.sync.accounts = [{
    id: 'sync:freshrss:home', provider: 'freshrss', displayName: 'Home', credentials: { password: 'local-only' }
  }];
  const data = {
    settings,
    categories: [
      { id: 'cat:old-local', name: 'Old Local', order: 0 },
      {
        id: 'cat:remote', name: 'Remote', order: 1,
        accountId: 'sync:freshrss:home', provider: 'freshrss', remoteId: 'label/remote'
      }
    ],
    feeds: [
      { id: 'feed:old-local', categoryId: 'cat:old-local', title: 'Old Local', xmlUrl: 'https://old.example/rss.xml' },
      {
        id: 'feed:remote', categoryId: 'cat:remote', title: 'Remote', xmlUrl: 'https://remote.example/rss.xml',
        accountId: 'sync:freshrss:home', provider: 'freshrss', remoteId: 'feed/remote'
      }
    ],
    entries: [
      { id: 'entry:old-local', feedId: 'feed:old-local' },
      { id: 'entry:remote', feedId: 'feed:remote', accountId: 'sync:freshrss:home', remoteId: 'entry/remote' }
    ]
  };
  const incoming = {
    schema: 'info.tidings.config', version: 1, includeSecrets: false,
    categories: [{ id: 'cat:new-local', name: 'New Local', order: 0 }],
    feeds: [{
      id: 'feed:new-local', categoryId: 'cat:new-local', title: 'New Local', xmlUrl: 'https://new.example/rss.xml'
    }],
    settings: { general: { language: 'en-US' } }
  };

  const result = replaceConfigPackage(data, incoming);

  assert.deepEqual(data.feeds.map((feed) => feed.id).sort(), ['feed:new-local', 'feed:remote']);
  assert.deepEqual(data.categories.map((category) => category.id).sort(), ['cat:new-local', 'cat:remote']);
  assert.deepEqual(data.entries.map((entry) => entry.id), ['entry:remote']);
  assert.equal(data.settings.sync.accounts[0].displayName, 'Home');
  assert.deepEqual(result, { categories: 1, feeds: 1, feedsRemoved: 0, importedSecrets: false });
});

test('Local replace remaps malicious Local IDs that collide with remote projections', () => {
  const data = {
    settings: structuredClone(DEFAULT_SETTINGS),
    categories: [{
      id: 'cat:remote', name: 'Remote', accountId: 'sync:freshrss:home',
      provider: 'freshrss', remoteId: 'label/remote'
    }],
    feeds: [{
      id: 'feed:remote', categoryId: 'cat:remote', title: 'Remote', xmlUrl: 'https://remote.example/rss.xml',
      accountId: 'sync:freshrss:home', provider: 'freshrss', remoteId: 'feed/remote'
    }],
    entries: [{ id: 'entry:remote', feedId: 'feed:remote', accountId: 'sync:freshrss:home', remoteId: 'entry/remote' }]
  };
  const incoming = {
    schema: 'info.tidings.config', version: 1, includeSecrets: false,
    categories: [{ id: 'cat:remote', name: 'Local collision' }],
    feeds: [{
      id: 'feed:remote', categoryId: 'cat:remote', title: 'Local collision', xmlUrl: 'https://local.example/rss.xml'
    }],
    settings: {}
  };

  replaceConfigPackage(data, incoming);

  assert.equal(new Set(data.feeds.map((feed) => feed.id)).size, 2);
  assert.equal(new Set(data.categories.map((category) => category.id)).size, 2);
  const localFeed = data.feeds.find((feed) => !feed.accountId);
  const localCategory = data.categories.find((category) => !category.accountId);
  assert.notEqual(localFeed.id, 'feed:remote');
  assert.notEqual(localCategory.id, 'cat:remote');
  assert.equal(localFeed.categoryId, localCategory.id);
  assert.deepEqual(data.entries.map((entry) => entry.id), ['entry:remote']);
});
