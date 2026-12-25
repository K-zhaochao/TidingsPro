const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SecretCodec, ENCRYPTED_KEY } = require('../../src/main/secret-codec');
const { JsonStore } = require('../../src/main/store');
const { TidingsService } = require('../../src/main/app-service');
const { buildConfigPackage } = require('../../src/main/config-package');

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`secured:${value}`, 'utf8'),
    decryptString: (value) => value.toString('utf8').replace(/^secured:/, '')
  };
}

function sampleData() {
  return {
    settings: {
      ai: {
        apiKey: 'top-secret',
        providers: [{
          id: 'provider:one',
          apiKey: 'provider-secret',
          headers: { Authorization: 'Bearer secret', 'X-Region': 'cn' },
          providerOptions: { token: 'option-secret', reasoning: true }
        }]
      }
    },
    feeds: [{ xmlUrl: 'https://example.com/feed' }]
  };
}

test('encrypts AI credentials and restores them without mutating runtime data', () => {
  const codec = new SecretCodec(fakeSafeStorage());
  const source = sampleData();
  const protectedData = codec.protectData(source);
  const json = JSON.stringify(protectedData);

  assert.equal(source.settings.ai.apiKey, 'top-secret');
  assert.equal(typeof protectedData.settings.ai.apiKey[ENCRYPTED_KEY], 'string');
  assert.doesNotMatch(json, /top-secret|provider-secret|Bearer secret|option-secret/);
  assert.deepEqual(codec.revealData(protectedData), source);
});

test('detects plaintext records that need a one-time migration', () => {
  const codec = new SecretCodec(fakeSafeStorage());
  assert.equal(codec.needsMigration(sampleData()), true);
  assert.equal(codec.needsMigration(codec.protectData(sampleData())), false);
  assert.equal(codec.needsMigration({ settings: { ai: { providers: [{ headers: 'legacy-invalid' }] } } }), false);
});

test('migrates plaintext credentials without leaving them in the backup and locks both files', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-secret-migration-'));
  try {
    const file = path.join(dataDir, 'tidings-data.json');
    const backup = path.join(dataDir, 'tidings-data.backup.json');
    fs.writeFileSync(file, JSON.stringify(sampleData()), { mode: 0o644 });
    new JsonStore(dataDir, { secretCodec: new SecretCodec(fakeSafeStorage()) }).load();

    for (const candidate of [file, backup]) {
      const raw = fs.readFileSync(candidate, 'utf8');
      assert.doesNotMatch(raw, /top-secret|provider-secret|Bearer secret|option-secret/);
      assert.equal(fs.statSync(candidate).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('loads legacy plaintext credentials for the session and sanitizes both files when secure storage is unavailable', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-secret-load-closed-'));
  try {
    const file = path.join(dataDir, 'tidings-data.json');
    fs.writeFileSync(file, JSON.stringify(sampleData()), { mode: 0o600 });
    const store = new JsonStore(dataDir, {
      secretCodec: new SecretCodec({ isEncryptionAvailable: () => false })
    });

    const runtime = store.load();
    assert.equal(runtime.settings.ai.providers[0].apiKey, 'provider-secret');
    assert.equal(store.credentialStorageStatus(), 'session');
    for (const candidate of [file, path.join(dataDir, 'tidings-data.backup.json')]) {
      const raw = fs.readFileSync(candidate, 'utf8');
      assert.doesNotMatch(raw, /top-secret|provider-secret|Bearer secret|option-secret/);
      assert.match(raw, /X-Region/);
      assert.equal(fs.statSync(candidate).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('JsonStore persists encrypted credentials and exposes decrypted runtime values', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-secret-store-'));
  try {
    const codec = new SecretCodec(fakeSafeStorage());
    const store = new JsonStore(dataDir, { secretCodec: codec });
    store.load();
    store.updateSettings({ ai: sampleData().settings.ai });

    const raw = fs.readFileSync(path.join(dataDir, 'tidings-data.json'), 'utf8');
    assert.doesNotMatch(raw, /top-secret|provider-secret|Bearer secret|option-secret/);

    const reloaded = new JsonStore(dataDir, { secretCodec: codec }).load();
    assert.equal(reloaded.settings.ai.apiKey, 'provider-secret');
    assert.equal(reloaded.settings.ai.providers[0].headers.Authorization, 'Bearer secret');
    assert.equal(reloaded.settings.ai.providers[0].providerOptions.token, 'option-secret');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('falls back to empty runtime credentials when encrypted values cannot be decrypted', () => {
  const codec = new SecretCodec({ isEncryptionAvailable: () => false });
  assert.throws(
    () => codec.decode({ [ENCRYPTED_KEY]: 'invalid' }, ''),
    (error) => error.code === 'SECRET_STORAGE_UNAVAILABLE'
  );
  const protectedData = codec.protectData(sampleData());
  assert.doesNotMatch(JSON.stringify(protectedData), /top-secret|provider-secret|Bearer secret|option-secret/);
  assert.equal(codec.credentialStorageStatus(), 'session');
  const revealed = codec.revealData({ settings: { ai: { apiKey: { [ENCRYPTED_KEY]: 'invalid' }, providers: [] } } });
  assert.equal(revealed.settings.ai.apiKey, '');
  assert.equal(codec.credentialStorageStatus(), 'unavailable');
  assert.doesNotThrow(() => codec.protectData({
    settings: {
      ai: {
        providers: [{ apiKey: '', headers: { 'X-Region': 'cn' }, providerOptions: { reasoning: true } }]
      }
    }
  }));
});

test('keeps secret settings in memory while persisting non-secret changes when secure storage is unavailable', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-secret-rollback-'));
  try {
    const codec = new SecretCodec({ isEncryptionAvailable: () => false });
    const store = new JsonStore(dataDir, { secretCodec: codec });
    const data = store.load();
    data.briefs = [{ id: 'old-brief', createdAt: '2020-01-01T00:00:00.000Z' }];
    store.save();
    store.updateSettings({
      general: { language: 'en-US' },
      brief: { retentionDays: 1 },
      ai: { apiKey: 'must-never-survive' }
    });

    assert.equal(store.getData().settings.ai.apiKey, 'must-never-survive');
    assert.equal(store.getData().settings.general.language, 'en-US');
    assert.equal(store.credentialStorageStatus(), 'session');
    const failedRaw = fs.readFileSync(path.join(dataDir, 'tidings-data.json'), 'utf8');
    assert.doesNotMatch(failedRaw, /must-never-survive/);
    assert.equal(fs.existsSync(path.join(dataDir, 'tidings-data.json.tmp')), false);

    const reloaded = new JsonStore(dataDir, { secretCodec: codec }).load();
    assert.equal(reloaded.settings.general.language, 'en-US');
    assert.equal(reloaded.settings.ai.apiKey, '');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('allows secret config imports for the current session without writing plaintext', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-secret-import-rollback-'));
  try {
    const service = new TidingsService(dataDir);
    service.init();
    const pkg = buildConfigPackage(service.data);
    pkg.includeSecrets = true;
    pkg.settings.ai.apiKey = 'imported-secret-must-not-survive';
    const configPath = path.join(dataDir, 'secret-config.json');
    fs.writeFileSync(configPath, JSON.stringify(pkg));
    service.store.secretCodec = new SecretCodec({ isEncryptionAvailable: () => false });

    service.importConfig(configPath, { importSecrets: true });

    assert.equal(service.data.settings.ai.apiKey, 'imported-secret-must-not-survive');
    assert.equal(service.store.credentialStorageStatus(), 'session');
    const raw = fs.readFileSync(path.join(dataDir, 'tidings-data.json'), 'utf8');
    assert.doesNotMatch(raw, /imported-secret-must-not-survive/);
    service.store.updateSettings({ general: { language: 'en-US' } });
    assert.equal(service.data.settings.general.language, 'en-US');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('falls back to session-only credentials after encryption errors', () => {
  const encryptFailure = new SecretCodec({
    isEncryptionAvailable: () => true,
    encryptString: () => { throw new Error('keychain unavailable'); }
  });
  const protectedData = encryptFailure.protectData(sampleData());
  assert.doesNotMatch(JSON.stringify(protectedData), /top-secret|provider-secret|Bearer secret|option-secret/);
  assert.equal(encryptFailure.credentialStorageStatus(), 'session');

  let encryptionCalls = 0;
  const partialFailure = new SecretCodec({
    isEncryptionAvailable: () => true,
    encryptString: (value) => {
      encryptionCalls += 1;
      if (encryptionCalls > 1) throw new Error('keychain became unavailable');
      return Buffer.from(`secured:${value}`, 'utf8');
    }
  });
  const partiallyProtected = partialFailure.protectData(sampleData());
  assert.doesNotMatch(JSON.stringify(partiallyProtected), /top-secret|provider-secret|Bearer secret|option-secret/);
  assert.equal(partialFailure.credentialStorageStatus(), 'session');

  const decryptFailure = new SecretCodec({
    isEncryptionAvailable: () => true,
    decryptString: () => { throw new Error('keychain unavailable'); }
  });
  assert.throws(
    () => decryptFailure.decode({ [ENCRYPTED_KEY]: 'dGVzdA==' }, ''),
    (error) => error.code === 'SECRET_STORAGE_DECRYPT_FAILED'
  );
  const revealed = decryptFailure.revealData({ settings: { ai: { apiKey: { [ENCRYPTED_KEY]: 'dGVzdA==' } } } });
  assert.equal(revealed.settings.ai.apiKey, '');
  assert.equal(decryptFailure.credentialStorageStatus(), 'unavailable');
});

test('preserves existing encrypted credentials during unrelated saves while Keychain is unavailable', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-secret-preserve-'));
  let available = true;
  const safeStorage = fakeSafeStorage();
  safeStorage.isEncryptionAvailable = () => available;
  try {
    const codec = new SecretCodec(safeStorage);
    const store = new JsonStore(dataDir, { secretCodec: codec });
    store.load();
    store.updateSettings({ ai: sampleData().settings.ai });
    const before = JSON.parse(fs.readFileSync(path.join(dataDir, 'tidings-data.json'), 'utf8'));

    available = false;
    store.updateSettings({ general: { language: 'en-US' } });
    const after = JSON.parse(fs.readFileSync(path.join(dataDir, 'tidings-data.json'), 'utf8'));

    assert.deepEqual(after.settings.ai.apiKey, before.settings.ai.apiKey);
    assert.deepEqual(after.settings.ai.providers[0].apiKey, before.settings.ai.providers[0].apiKey);
    assert.equal(store.getData().settings.ai.providers[0].apiKey, 'provider-secret');
    assert.equal(store.credentialStorageStatus(), 'unavailable');

    available = true;
    const reloaded = new JsonStore(dataDir, { secretCodec: new SecretCodec(safeStorage) }).load();
    assert.equal(reloaded.settings.ai.providers[0].apiKey, 'provider-secret');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('does not erase encrypted credentials after a restart that cannot unlock Keychain', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-secret-restart-preserve-'));
  try {
    const safeStorage = fakeSafeStorage();
    const writer = new JsonStore(dataDir, { secretCodec: new SecretCodec(safeStorage) });
    writer.load();
    writer.updateSettings({ ai: sampleData().settings.ai });
    const before = JSON.parse(fs.readFileSync(path.join(dataDir, 'tidings-data.json'), 'utf8'));

    const lockedStore = new JsonStore(dataDir, {
      secretCodec: new SecretCodec({ isEncryptionAvailable: () => false })
    });
    const lockedRuntime = lockedStore.load();
    assert.equal(lockedRuntime.settings.ai.providers[0].apiKey, '');
    assert.equal(lockedStore.credentialStorageStatus(), 'unavailable');
    lockedStore.updateSettings({ general: { language: 'en-US' } });
    const after = JSON.parse(fs.readFileSync(path.join(dataDir, 'tidings-data.json'), 'utf8'));
    assert.deepEqual(after.settings.ai.providers[0].apiKey, before.settings.ai.providers[0].apiKey);

    const recovered = new JsonStore(dataDir, { secretCodec: new SecretCodec(safeStorage) }).load();
    assert.equal(recovered.settings.ai.providers[0].apiKey, 'provider-secret');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('opening and saving a local library never probes secure storage without credentials', () => {
  let probes = 0;
  const codec = new SecretCodec({ isEncryptionAvailable() { probes += 1; return false; } });
  const data = { settings: { ai: { apiKey: '', providers: [] }, sync: { accounts: [] } } };
  assert.equal(codec.needsMigration(data), false);
  assert.deepEqual(codec.protectData(data), data);
  assert.equal(probes, 0);
  data.settings.ai.apiKey = 'fixture';
  assert.equal(codec.protectData(data).settings.ai.apiKey, '');
  assert.ok(probes > 0);
});
