const { isSecretKey } = require('./config-package');
const { isDeepStrictEqual } = require('node:util');

const ENCRYPTED_KEY = '__tidingsSecureV1';

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function hasPlainObjectValues(value) {
  return !!value
    && typeof value === 'object'
    && !Array.isArray(value)
    && value[ENCRYPTED_KEY] === undefined
    && Object.keys(value).length > 0;
}

function isProtectedValue(value) {
  return !!value && typeof value === 'object' && typeof value[ENCRYPTED_KEY] === 'string';
}

function hasSecretObjectValues(value) {
  if (Array.isArray(value)) return value.some((item) => hasSecretObjectValues(item));
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, item]) => {
    if (isSecretKey(key)) return item !== undefined && item !== null && item !== '';
    return hasSecretObjectValues(item);
  });
}

function stripSecretObjectValues(value) {
  if (Array.isArray(value)) return value.map((item) => stripSecretObjectValues(item));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !isSecretKey(key))
    .map(([key, item]) => [key, stripSecretObjectValues(item)]));
}

function hasSensitiveData(ai = {}) {
  if ((typeof ai.apiKey === 'string' && !!ai.apiKey) || isProtectedValue(ai.apiKey)) return true;
  return (ai.providers || []).some((provider) => (
    (typeof provider.apiKey === 'string' && !!provider.apiKey)
    || isProtectedValue(provider.apiKey)
    || hasSecretObjectValues(provider.headers)
    || isProtectedValue(provider.headers)
    || hasSecretObjectValues(provider.providerOptions)
    || isProtectedValue(provider.providerOptions)
  ));
}

function syncAccounts(input = {}) {
  return Array.isArray(input.settings?.sync?.accounts) ? input.settings.sync.accounts : [];
}

function hasSyncSensitiveData(input = {}) {
  return syncAccounts(input).some((account) => (
    isProtectedValue(account.credentials) || hasPlainObjectValues(account.credentials)
  ));
}

function hasPlaintextSensitiveData(input = {}) {
  const ai = input.settings?.ai;
  if (syncAccounts(input).some((account) => hasPlainObjectValues(account.credentials))) return true;
  if (!ai) return false;
  if (typeof ai.apiKey === 'string' && !!ai.apiKey) return true;
  return (ai.providers || []).some((provider) => (
    (typeof provider.apiKey === 'string' && !!provider.apiKey)
    || (!isProtectedValue(provider.headers) && hasSecretObjectValues(provider.headers))
    || (!isProtectedValue(provider.providerOptions) && hasSecretObjectValues(provider.providerOptions))
  ));
}

function secretError(code, cause) {
  const error = new Error(code, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

class SecretCodec {
  constructor(safeStorage) {
    this.safeStorage = safeStorage;
    this.storageStatus = 'persistent';
  }

  isAvailable() {
    try {
      return !!this.safeStorage?.isEncryptionAvailable?.();
    } catch {
      return false;
    }
  }

  encode(value) {
    if (value === undefined || value === null || value === '') return value;
    if (value && typeof value === 'object' && typeof value[ENCRYPTED_KEY] === 'string') return value;
    if (!this.isAvailable()) throw secretError('SECRET_STORAGE_UNAVAILABLE');
    const plaintext = typeof value === 'string' ? value : JSON.stringify(value);
    try {
      return { [ENCRYPTED_KEY]: this.safeStorage.encryptString(plaintext).toString('base64') };
    } catch (error) {
      throw secretError('SECRET_STORAGE_ENCRYPT_FAILED', error);
    }
  }

  decode(value, fallback) {
    if (!value || typeof value !== 'object' || typeof value[ENCRYPTED_KEY] !== 'string') return value;
    if (!this.isAvailable()) throw secretError('SECRET_STORAGE_UNAVAILABLE');
    try {
      const plaintext = this.safeStorage.decryptString(Buffer.from(value[ENCRYPTED_KEY], 'base64'));
      return typeof fallback === 'string' ? plaintext : JSON.parse(plaintext);
    } catch (error) {
      throw secretError('SECRET_STORAGE_DECRYPT_FAILED', error);
    }
  }

  protectData(input = {}, context = {}) {
    let data = cloneJson(input);
    let ai = data.settings?.ai;
    let accounts = syncAccounts(data);
    if (!ai?.apiKey && !ai?.providers?.length && !accounts.length) {
      this.storageStatus = 'persistent';
      return data;
    }
    if (this.isAvailable()) {
      try {
        if (ai) {
          ai.apiKey = this.encode(ai.apiKey);
          ai.providers = (ai.providers || []).map((provider) => ({
            ...provider,
            apiKey: this.encode(provider.apiKey),
            headers: this.encode(provider.headers),
            providerOptions: this.encode(provider.providerOptions)
          }));
        }
        if (accounts.length) {
          data.settings.sync.accounts = accounts.map((account) => ({
            ...account,
            credentials: this.encode(account.credentials)
          }));
        }
        this.storageStatus = 'persistent';
        return data;
      } catch {
        // Continue with a memory-only credential fallback. Plaintext secrets
        // must never reach disk even when Keychain becomes unavailable midway.
        data = cloneJson(input);
        ai = data.settings?.ai;
        accounts = syncAccounts(data);
      }
    }

    const previousDisk = context.previousAiDisk || {};
    const previousRuntime = context.previousAiRuntime || {};
    const previousProviders = new Map((previousRuntime.providers || []).map((provider) => [provider.id, provider]));
    const previousDiskProviders = new Map((previousDisk.providers || []).map((provider) => [provider.id, provider]));
    let volatileSecrets = false;
    const protectedOrSanitized = (current, oldRuntime, oldDisk, fallback, sanitize = (value) => value) => {
      if (isProtectedValue(oldDisk) && isDeepStrictEqual(current, oldRuntime)) return oldDisk;
      if ((typeof current === 'string' && !!current) || hasSecretObjectValues(current)) volatileSecrets = true;
      return sanitize(current) ?? fallback;
    };

    if (ai) {
      ai.apiKey = protectedOrSanitized(ai.apiKey, previousRuntime.apiKey, previousDisk.apiKey, '', () => '');
      ai.providers = (ai.providers || []).map((provider) => {
        const oldRuntime = previousProviders.get(provider.id) || {};
        const oldDisk = previousDiskProviders.get(provider.id) || {};
        return {
          ...provider,
          apiKey: protectedOrSanitized(provider.apiKey, oldRuntime.apiKey, oldDisk.apiKey, '', () => ''),
          headers: protectedOrSanitized(provider.headers, oldRuntime.headers, oldDisk.headers, {}, stripSecretObjectValues),
          providerOptions: protectedOrSanitized(
            provider.providerOptions,
            oldRuntime.providerOptions,
            oldDisk.providerOptions,
            {},
            stripSecretObjectValues
          )
        };
      });
    }
    const previousSyncDisk = context.previousSyncDisk || {};
    const previousSyncRuntime = context.previousSyncRuntime || {};
    const previousSyncDiskAccounts = new Map((previousSyncDisk.accounts || []).map((account) => [account.id, account]));
    const previousSyncRuntimeAccounts = new Map((previousSyncRuntime.accounts || []).map((account) => [account.id, account]));
    if (accounts.length) {
      data.settings.sync.accounts = accounts.map((account) => {
        const oldRuntime = previousSyncRuntimeAccounts.get(account.id) || {};
        const oldDisk = previousSyncDiskAccounts.get(account.id) || {};
        return {
          ...account,
          credentials: protectedOrSanitized(account.credentials, oldRuntime.credentials, oldDisk.credentials, {}, () => ({}))
        };
      });
    }
    const preservedProtectedSecrets = hasSensitiveData(previousDisk)
      || hasSyncSensitiveData({ settings: { sync: previousSyncDisk } });
    this.storageStatus = volatileSecrets ? 'session' : (preservedProtectedSecrets ? 'unavailable' : 'persistent');
    return data;
  }

  revealData(input = {}) {
    const data = cloneJson(input);
    const ai = data.settings?.ai;
    let unavailable = false;
    const decodeOrFallback = (value, fallback) => {
      try {
        return this.decode(value, fallback);
      } catch {
        unavailable = true;
        return cloneJson(fallback);
      }
    };
    if (ai) {
      ai.apiKey = decodeOrFallback(ai.apiKey, '');
      ai.providers = (ai.providers || []).map((provider) => ({
        ...provider,
        apiKey: decodeOrFallback(provider.apiKey, ''),
        headers: decodeOrFallback(provider.headers, {}),
        providerOptions: decodeOrFallback(provider.providerOptions, {})
      }));
    }
    const accounts = syncAccounts(data);
    if (accounts.length) {
      data.settings.sync.accounts = accounts.map((account) => ({
        ...account,
        credentials: decodeOrFallback(account.credentials, {})
      }));
    }
    this.storageStatus = unavailable ? 'unavailable' : 'persistent';
    return data;
  }

  credentialStorageStatus() {
    return this.storageStatus;
  }

  needsMigration(input = {}) {
    const ai = input.settings?.ai;
    const hasPlaintext = syncAccounts(input).some((account) => hasPlainObjectValues(account.credentials))
      || (typeof ai?.apiKey === 'string' && !!ai.apiKey)
      || (ai?.providers || []).some((provider) => (
        (typeof provider.apiKey === 'string' && !!provider.apiKey)
        || hasPlainObjectValues(provider.headers)
        || hasPlainObjectValues(provider.providerOptions)
      ));
    return hasPlaintext && this.isAvailable();
  }

  hasPlaintextSensitiveData(input = {}) {
    return hasPlaintextSensitiveData(input);
  }
}

module.exports = {
  ENCRYPTED_KEY,
  hasSensitiveData,
  hasPlaintextSensitiveData,
  hasSecretObjectValues,
  secretError,
  SecretCodec
};
