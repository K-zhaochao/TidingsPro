const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const mainSource = fs.readFileSync(path.resolve(__dirname, '..', '..', 'main.js'), 'utf8');

function loadBuildApplicationMenu(platform, Menu, language = 'en-US') {
  const start = mainSource.indexOf('function buildApplicationMenu()');
  const end = mainSource.indexOf('\n}\n\nfunction createWindow', start);
  assert.ok(start >= 0 && end > start, 'application menu builder must remain a standalone testable helper');
  const context = {
    process: { platform },
    Menu,
    app: { name: 'Tidings' },
    service: { data: { settings: { general: { language } } } },
    menuCopy: (key) => key,
    openFindInFocusedWindow: () => {}
  };
  vm.runInNewContext(mainSource.slice(start, end + 2)
    + '\nglobalThis.buildApplicationMenu = buildApplicationMenu;', context);
  return context.buildApplicationMenu;
}

function loadShutdownAttemptController() {
  const start = mainSource.indexOf('function createShutdownAttemptController(');
  const end = mainSource.indexOf('\n}\n\nasync function runShutdownSequence', start);
  assert.ok(start >= 0 && end > start, 'shutdown attempt controller must remain a standalone testable helper');
  const context = {};
  vm.runInNewContext(mainSource.slice(start, end + 2)
    + '\nglobalThis.createShutdownAttemptController = createShutdownAttemptController;', context);
  return context.createShutdownAttemptController;
}

function loadShutdownSequence() {
  const start = mainSource.indexOf('async function runShutdownSequence(');
  const end = mainSource.indexOf('\n}\n\nconst requestShutdownAttempt', start);
  assert.ok(start >= 0 && end > start, 'runShutdownSequence must remain a standalone testable helper');
  const context = { Date, setTimeout, clearTimeout };
  vm.runInNewContext(mainSource.slice(start, end + 2) + '\nglobalThis.runShutdownSequence = runShutdownSequence;', context);
  return context.runShutdownSequence;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

function manualClock() {
  let current = 0;
  const timers = [];
  return {
    now: () => current,
    setTimer(callback, delay) {
      const timer = { callback, delay, dueAt: current + delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) timer.cleared = true;
    },
    active() {
      return timers.find((timer) => !timer.cleared);
    },
    fire(timer) {
      assert.ok(timer && !timer.cleared);
      current = timer.dueAt;
      timer.callback();
    }
  };
}

async function waitUntil(predicate) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('condition did not become true');
}

function shutdownOptions(overrides = {}) {
  const clock = overrides.clock || manualClock();
  return {
    clock,
    options: {
      totalTimeoutMs: 20_000,
      repairReserveMs: 6_000,
      closeReserveMs: 3_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      ...overrides
    }
  };
}

test('main process marks native focus and activation as foreground activity', () => {
  assert.match(mainSource, /win\.on\('focus', \(\) => service\?\.signalForegroundActivity\?\.\(\)\)/);
  assert.match(mainSource, /app\.on\('activate', \(\) => \{\s*if \(shutdownRequested\) return;\s*service\?\.signalForegroundActivity\?\.\(\)/);
});

test('main process passes an authoritative test API mode to the sandboxed preload', () => {
  assert.match(mainSource, /const allowTestApi = testApiEnabled\(process\.env, \{ isPackaged: app\.isPackaged === true \}\)/);
  assert.ok(mainSource.includes("additionalArguments: [`--tidings-test-api=${allowTestApi ? 'enabled' : 'disabled'}`]"));
  assert.match(mainSource, /const performanceMonitor = allowTestApi \? createMainPerformanceMonitor\(\) : null/);
});

test('Windows removes the native Electron menu bar without changing other platforms', () => {
  const calls = [];
  const Menu = {
    setApplicationMenu: (menu) => calls.push(menu),
    buildFromTemplate: (template) => ({ template })
  };

  loadBuildApplicationMenu('win32', Menu)();
  assert.deepEqual(calls, [null]);
  assert.match(mainSource, /autoHideMenuBar: process\.platform === 'win32'/);

  calls.length = 0;
  loadBuildApplicationMenu('darwin', Menu)();
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.template?.some((item) => item.label === 'Tidings'));
});

test('Chinese menus translate the built-in Electron actions without replacing their roles', () => {
  let active;
  const Menu = {
    setApplicationMenu: menu => { active = menu; },
    buildFromTemplate: template => ({
      items: template.map(item => ({ ...item, submenu: { items: item.submenu || [] } }))
    })
  };
  loadBuildApplicationMenu('linux', Menu, 'zh-CN')();
  assert.equal(active.items.find(item => item.role === 'viewMenu').label, '视图');
  assert.equal(active.items.find(item => item.role === 'windowMenu').label, '窗口');
  assert.equal(active.items[0].submenu.items.find(item => item.role === 'paste').label, '粘贴');
});

test('main process injects one feed network client backed by the shared Electron session transport', () => {
  const startup = mainSource.slice(
    mainSource.indexOf('if (hasSingleInstanceLock) app.whenReady()'),
    mainSource.indexOf("}).catch((error) => handleFatalError(error, 'startup'));")
  );
  const sessionAt = startup.indexOf("session.fromPartition('tidings-system-proxy')");
  const responseGuardAt = startup.indexOf('installElectronResponseHeaderGuard(proxySession,');
  const outboundFetchAt = startup.indexOf('const outboundFetch =');
  const transportAt = startup.indexOf('const systemProxyTransport = {');
  const clientAt = startup.indexOf('feedNetworkClient = new FeedNetworkClient({ systemProxyTransport });');
  const serviceAt = startup.indexOf('service = new TidingsService(dataDir, {');

  assert.match(mainSource, /const \{ FeedNetworkClient \} = require\('\.\/src\/main\/feed-network-client'\)/);
  assert.ok(sessionAt >= 0 && sessionAt < responseGuardAt && responseGuardAt < outboundFetchAt);
  assert.ok(outboundFetchAt < transportAt && transportAt < clientAt && clientAt < serviceAt);
  assert.match(startup, /const systemProxyTransport = \{\s*resolveProxy: \(url\) => proxySession\.resolveProxy\(url\),\s*fetch: outboundFetch\s*\}/);
  assert.equal(startup.includes('configureSystemProxyTransport(systemProxyTransport);'), true);
  assert.match(startup.slice(serviceAt), /new TidingsService\(dataDir, \{[\s\S]*feedNetworkClient,/);
});

test('only the known Electron fetch header exception bypasses fatal shutdown', () => {
  const handler = mainSource.slice(
    mainSource.indexOf("process.on('uncaughtException'"),
    mainSource.indexOf("process.on('unhandledRejection'")
  );
  assert.match(handler, /if \(isRecoverableElectronFetchHeaderError\(error\)\) \{[\s\S]*logService\.error\(error,[\s\S]*return;/);
  assert.match(handler, /startupDiagnostics\.mark\('main-error'\);[\s\S]*handleFatalError\(error, 'uncaughtException'\)/);
});

test('main process cancels startup work and closes background workers before quit', () => {
  const beforeQuit = mainSource.slice(mainSource.indexOf("app.on('before-quit'"));
  const prepareShutdown = mainSource.slice(
    mainSource.indexOf('function prepareShutdownForExit(options = {})'),
    mainSource.indexOf("app.on('before-quit'")
  );
  assert.match(mainSource, /let startupRefreshTimer = null/);
  assert.match(mainSource, /startupRefreshTimer = setTimeout\(/);
  assert.match(prepareShutdown, /clearTimeout\(startupRefreshTimer\)[\s\S]*startupRefreshTimer = null/);
  assert.ok(mainSource.indexOf('closeFeedParserPool()') < mainSource.indexOf('entryQueryWorker?.close?.()'));
  assert.ok(prepareShutdown.indexOf('automaticRefreshPump?.stop()') < prepareShutdown.indexOf('service?.beginShutdown?.()'));
  assert.ok(prepareShutdown.indexOf('service?.beginShutdown?.()') < prepareShutdown.indexOf('requestShutdownAttempt(options)'));
  assert.match(beforeQuit, /prepareShutdownForExit\(\)/);
});

test('main process drains entry persistence before closing the storage worker', () => {
  assert.equal(mainSource.includes("app.on('before-quit', (event) => {"), true);
  assert.equal(mainSource.includes('event.preventDefault();'), true);
  assert.equal(mainSource.includes('flushEntryPersistenceWithoutRepair'), true);
  assert.equal(mainSource.includes('repairEntryPersistenceAfterRestart'), true);
  assert.equal(mainSource.includes('if (!outcome?.durable)'), true);
  const beforeQuit = mainSource.slice(mainSource.indexOf("app.on('before-quit'"));
  assert.ok(beforeQuit.indexOf('if (!outcome?.durable)') < beforeQuit.indexOf('shutdownComplete = true;'));
  assert.ok(beforeQuit.indexOf('shutdownComplete = true;') < beforeQuit.indexOf('app.quit();'));
  const failedShutdown = beforeQuit.slice(
    beforeQuit.indexOf('if (!outcome?.durable)'),
    beforeQuit.indexOf('shutdownComplete = true;')
  );
  assert.equal(failedShutdown.includes('app.quit()'), false);
  assert.equal(mainSource.includes('if (shutdownRequested) return;'), true);
});

test('failed graceful shutdown stays terminal and escalates instead of reopening a half-closed service', () => {
  const beforeQuit = mainSource.slice(mainSource.indexOf("app.on('before-quit'"));
  const failedShutdown = beforeQuit.slice(
    beforeQuit.indexOf('if (!outcome?.durable)'),
    beforeQuit.indexOf('shutdownComplete = true;')
  );

  assert.equal(failedShutdown.includes("handleFatalError(error, 'shutdown:durability')"), true);
  assert.equal(failedShutdown.includes('shutdownRequested = false'), false);
  assert.equal(beforeQuit.includes("handleFatalError(error, 'shutdown:unexpected')"), true);
  assert.equal(mainSource.includes('return requestShutdownAttempt(options);'), true);
});

test('fatal process errors use the same bounded shutdown before exit', () => {
  const handlerSetup = mainSource.slice(
    mainSource.indexOf('const handleFatalError = createFatalErrorHandler({'),
    mainSource.indexOf('process.on(', mainSource.indexOf('const handleFatalError = createFatalErrorHandler({'))
  );
  assert.equal(handlerSetup.includes('beforeExit: (options) => prepareShutdownForExit(options)'), true);
});

test('shutdown attempts are exactly-once and require an explicit retry after durability failure', async () => {
  const createShutdownAttemptController = loadShutdownAttemptController();
  const firstAttempt = deferred();
  const calls = [];
  let attempts = 0;
  const requestShutdownAttempt = createShutdownAttemptController(() => {
    attempts += 1;
    calls.push(`attempt:${attempts}`);
    return attempts === 1 ? firstAttempt.promise : { durable: true };
  });

  const first = requestShutdownAttempt();
  const duplicate = requestShutdownAttempt();
  assert.equal(duplicate, first);
  await waitUntil(() => calls.length === 1);
  firstAttempt.resolve({ durable: false });
  assert.equal((await first).durable, false);

  assert.equal((await requestShutdownAttempt()).durable, false);
  assert.deepEqual(calls, ['attempt:1']);

  const retry = requestShutdownAttempt({ retry: true });
  const retryDuplicate = requestShutdownAttempt({ retry: true });
  assert.equal(retryDuplicate, retry);
  assert.equal((await retry).durable, true);
  assert.deepEqual(calls, ['attempt:1', 'attempt:2']);

  assert.equal((await requestShutdownAttempt({ retry: true })).durable, true);
  assert.deepEqual(calls, ['attempt:1', 'attempt:2']);
});

test('main process closes feed parser admission before draining late producers', () => {
  const start = mainSource.indexOf('async function runShutdownSequence(');
  const end = mainSource.indexOf("\n}\n\napp.on('before-quit'", start);
  const shutdownSequence = mainSource.slice(start, end);
  assert.ok(shutdownSequence.indexOf('closeFeedParserPool()') < shutdownSequence.indexOf('waitForStorageProducers'));
});

test('shutdown closes feed networking after producers settle and before persistence', async () => {
  const runShutdownSequence = loadShutdownSequence();
  const calls = [];
  const { options } = shutdownOptions();
  const outcome = await runShutdownSequence({
    ...options,
    service: {
      waitForStorageProducers: async () => { calls.push('producers'); },
      store: {
        flushCacheEnforcement: () => calls.push('cache'),
        flushEntryPersistenceWithoutRepair: async () => { calls.push('flush'); }
      },
      entryQueryWorker: { close: async () => { calls.push('storage'); } },
      articleExtractor: { close: async () => { calls.push('extractor'); } }
    },
    feedNetworkClient: { close: async () => { calls.push('network'); } },
    closeFeedParserPool: async () => { calls.push('parser'); },
    logError: () => {}
  });

  assert.equal(outcome.durable, true);
  assert.deepEqual(calls, ['cache', 'parser', 'producers', 'network', 'cache', 'flush', 'storage', 'extractor']);
});

test('shutdown waits for both asynchronous cache passes before closing entry storage', async () => {
  const runShutdownSequence = loadShutdownSequence();
  const calls = [];
  const first = deferred();
  const second = deferred();
  let cacheCalls = 0;
  const { options } = shutdownOptions();
  const shutdown = runShutdownSequence({
    ...options,
    service: {
      waitForStorageProducers: async () => { calls.push('producers'); },
      store: {
        flushCacheEnforcement: () => {
          cacheCalls += 1;
          calls.push(`cache:${cacheCalls}:start`);
          return (cacheCalls === 1 ? first.promise : second.promise).then(() => {
            calls.push(`cache:${cacheCalls}:done`);
          });
        },
        flushEntryPersistenceWithoutRepair: async () => { calls.push('flush'); }
      },
      entryQueryWorker: { close: async () => { calls.push('storage'); } },
      articleExtractor: { close: async () => { calls.push('extractor'); } }
    },
    feedNetworkClient: { close: async () => { calls.push('network'); } },
    closeFeedParserPool: async () => { calls.push('parser'); },
    logError: () => {}
  });

  await waitUntil(() => calls.includes('cache:1:start'));
  assert.equal(calls.includes('parser'), false);
  first.resolve();
  await waitUntil(() => calls.includes('cache:2:start'));
  assert.equal(calls.includes('flush'), false);
  second.resolve();
  const outcome = await shutdown;
  assert.equal(outcome.durable, true);
  assert.ok(calls.indexOf('cache:1:done') < calls.indexOf('parser'));
  assert.ok(calls.indexOf('cache:2:done') < calls.indexOf('flush'));
  assert.ok(calls.indexOf('flush') < calls.indexOf('storage'));
});

test('shutdown bounds a stuck second cache pass and does not close entry storage', async () => {
  const runShutdownSequence = loadShutdownSequence();
  const calls = [];
  const logs = [];
  const stuck = deferred();
  let cacheCalls = 0;
  const { clock, options } = shutdownOptions();
  const shutdown = runShutdownSequence({
    ...options,
    service: {
      waitForStorageProducers: async () => { calls.push('producers'); },
      store: {
        flushCacheEnforcement: () => {
          cacheCalls += 1;
          calls.push(`cache:${cacheCalls}`);
          return cacheCalls === 1 ? null : stuck.promise;
        },
        flushEntryPersistenceWithoutRepair: async () => { calls.push('flush'); }
      },
      entryQueryWorker: { close: async () => { calls.push('storage'); } },
      articleExtractor: { close: async () => { calls.push('extractor'); } }
    },
    feedNetworkClient: { close: async () => { calls.push('network'); } },
    closeFeedParserPool: async () => { calls.push('parser'); },
    logError: (error, context) => logs.push([error.code, context.phase])
  });

  await waitUntil(() => calls.includes('cache:2'));
  clock.fire(clock.active());
  const outcome = await shutdown;
  assert.equal(outcome.durable, false);
  assert.equal(calls.includes('flush'), false);
  assert.equal(calls.includes('storage'), false);
  assert.ok(logs.some(([code, phase]) => code === 'TIDINGS_SHUTDOWN_TIMEOUT' && phase === 'shutdown:cache'));
});

test('shutdown waits for the automatic refresh outer lifecycle before producer durability', async () => {
  const runShutdownSequence = loadShutdownSequence();
  const calls = [];
  const automaticRefresh = deferred();
  const { options } = shutdownOptions();
  const shutdown = runShutdownSequence({
    ...options,
    automaticRefreshTask: automaticRefresh.promise.then(() => { calls.push('automatic'); }),
    service: {
      waitForStorageProducers: async () => { calls.push('producers'); },
      store: {
        flushCacheEnforcement: () => calls.push('cache'),
        flushEntryPersistenceWithoutRepair: async () => { calls.push('flush'); }
      },
      entryQueryWorker: { close: async () => { calls.push('storage'); } },
      articleExtractor: { close: async () => { calls.push('extractor'); } }
    },
    feedNetworkClient: { close: async () => { calls.push('network'); } },
    closeFeedParserPool: async () => { calls.push('parser'); },
    logError: () => {}
  });

  await waitUntil(() => calls.includes('parser'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.includes('producers'), false);
  automaticRefresh.resolve();
  const outcome = await shutdown;

  assert.equal(outcome.durable, true);
  assert.ok(calls.indexOf('automatic') < calls.indexOf('producers'));
});

for (const failureMode of ['reject', 'timeout']) {
  test(`feed network close ${failureMode} is bounded and does not change persistence durability`, async () => {
    const runShutdownSequence = loadShutdownSequence();
    const calls = [];
    const logs = [];
    const networkClose = deferred();
    const { clock, options } = shutdownOptions();
    const shutdown = runShutdownSequence({
      ...options,
      service: {
        waitForStorageProducers: async () => { calls.push('producers'); },
        store: {
          flushCacheEnforcement: () => calls.push('cache'),
          flushEntryPersistenceWithoutRepair: async () => { calls.push('flush'); }
        },
        entryQueryWorker: { close: async () => { calls.push('storage'); } },
        articleExtractor: { close: async () => { calls.push('extractor'); } }
      },
      feedNetworkClient: {
        close: () => {
          calls.push('network');
          return networkClose.promise;
        }
      },
      closeFeedParserPool: async () => { calls.push('parser'); },
      logError: (error, context) => logs.push([error.code, context.phase])
    });

    await waitUntil(() => calls.includes('network'));
    assert.equal(calls.includes('flush'), false);
    if (failureMode === 'reject') {
      networkClose.reject(Object.assign(new Error('close failed'), { code: 'NETWORK_CLOSE_FAILED' }));
    } else {
      clock.fire(clock.active());
    }

    const outcome = await shutdown;
    assert.equal(outcome.durable, true);
    assert.deepEqual(calls, ['cache', 'parser', 'producers', 'network', 'cache', 'flush', 'storage', 'extractor']);
    assert.equal(logs.some(([, phase]) => phase === 'shutdown:feed-network'), true);
  });
}

test('shutdown closes feed networking even when producer draining times out', async () => {
  const runShutdownSequence = loadShutdownSequence();
  const calls = [];
  const producerDrain = deferred();
  const { clock, options } = shutdownOptions();
  const shutdown = runShutdownSequence({
    ...options,
    service: {
      waitForStorageProducers: () => { calls.push('producers'); return producerDrain.promise; },
      store: { flushCacheEnforcement: () => calls.push('cache') },
      articleExtractor: { close: async () => { calls.push('extractor'); } }
    },
    feedNetworkClient: { close: async () => { calls.push('network'); } },
    closeFeedParserPool: async () => { calls.push('parser'); },
    logError: () => {}
  });

  await waitUntil(() => calls.includes('producers'));
  clock.fire(clock.active());
  const outcome = await shutdown;

  assert.equal(outcome.durable, false);
  assert.equal(calls.includes('network'), true);
  assert.ok(calls.indexOf('producers') < calls.indexOf('network'));
  assert.equal(calls.includes('flush'), false);
});


test('shutdown lets a durable write exceed the old five-second phase timeout without restarting storage', async () => {
  const runShutdownSequence = loadShutdownSequence();
  const calls = [];
  const parser = deferred();
  const flush = deferred();
  const storage = deferred();
  let settled = false;
  const { clock, options } = shutdownOptions();
  const service = {
    waitForStorageProducers: async () => { calls.push('producers'); },
    store: {
      flushCacheEnforcement: () => calls.push('cache'),
      flushEntryPersistenceWithoutRepair: () => { calls.push('flush'); return flush.promise; },
      repairEntryPersistenceAfterRestart: async () => { calls.push('repair'); }
    },
    entryQueryWorker: {
      restartForRepair: async () => { calls.push('restart'); },
      close: () => { calls.push('storage'); return storage.promise; }
    },
    articleExtractor: { close: async () => { calls.push('extractor'); } }
  };

  const shutdown = runShutdownSequence({
    ...options,
    service,
    closeFeedParserPool: () => { calls.push('parser'); return parser.promise; },
    logError: () => {}
  });
  shutdown.then(() => { settled = true; });
  await waitUntil(() => calls.includes('parser'));
  assert.deepEqual(calls, ['cache', 'parser']);
  parser.resolve();
  await waitUntil(() => calls.includes('flush'));
  assert.ok(clock.active().delay > 5_000);
  flush.resolve();
  await waitUntil(() => calls.includes('storage'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(calls.includes('extractor'), false);
  storage.resolve();

  const outcome = await shutdown;
  assert.equal(outcome.durable, true);
  assert.equal(outcome.repaired, false);
  assert.deepEqual(calls, ['cache', 'parser', 'producers', 'cache', 'flush', 'storage', 'extractor']);
});

for (const failureMode of ['reject', 'timeout']) {
  test('shutdown repairs entry persistence after the initial flush ' + failureMode, async () => {
    const runShutdownSequence = loadShutdownSequence();
    const calls = [];
    const logs = [];
    const original = deferred();
    let originalSettled = false;
    const { clock, options } = shutdownOptions();
    const service = {
      waitForStorageProducers: async () => { calls.push('producers'); },
      store: {
        flushCacheEnforcement: () => calls.push('cache'),
        flushEntryPersistenceWithoutRepair: () => {
          calls.push('flush');
          return original.promise.finally(() => { originalSettled = true; });
        },
        repairEntryPersistenceAfterRestart: async () => {
          assert.equal(originalSettled, true);
          calls.push('repair');
        }
      },
      entryQueryWorker: {
        restartForRepair: async () => {
          calls.push('restart');
          original.reject(Object.assign(new Error('worker restarted'), { code: 'ENTRY_QUERY_WORKER_FAILED' }));
        },
        close: async () => { calls.push('storage'); }
      },
      articleExtractor: { close: async () => { calls.push('extractor'); } }
    };
    const shutdown = runShutdownSequence({
      ...options,
      service,
      closeFeedParserPool: async () => { calls.push('parser'); },
      logError: (error, context) => logs.push([error.code, context.phase])
    });
    await waitUntil(() => calls.includes('flush'));
    if (failureMode === 'reject') {
      original.reject(Object.assign(new Error('disk write failed'), { code: 'SQLITE_IOERR' }));
    } else {
      clock.fire(clock.active());
    }

    const outcome = await shutdown;
    assert.equal(outcome.durable, true);
    assert.equal(outcome.repaired, true);
    assert.deepEqual(calls, [
      'cache', 'parser', 'producers', 'cache', 'flush', 'restart', 'repair', 'storage', 'extractor'
    ]);
    assert.equal(logs.some(([, phase]) => phase === 'shutdown:persistence'), true);
  });
}

test('shutdown keeps the process fail-safe when durable repair fails', async () => {
  const runShutdownSequence = loadShutdownSequence();
  const calls = [];
  const logs = [];
  let restartCalls = 0;
  const { options } = shutdownOptions();
  const service = {
    waitForStorageProducers: async () => { calls.push('producers'); },
    store: {
      flushCacheEnforcement: () => calls.push('cache'),
      flushEntryPersistenceWithoutRepair: async () => {
        calls.push('flush');
        throw Object.assign(new Error('flush failed'), { code: 'SQLITE_IOERR' });
      },
      repairEntryPersistenceAfterRestart: async () => {
        calls.push('repair');
        throw Object.assign(new Error('repair failed'), { code: 'SQLITE_FULL' });
      }
    },
    entryQueryWorker: {
      restartForRepair: async () => { restartCalls += 1; calls.push('restart:' + restartCalls); },
      close: async () => { calls.push('storage'); }
    },
    articleExtractor: { close: async () => { calls.push('extractor'); } }
  };

  const outcome = await runShutdownSequence({
    ...options,
    service,
    closeFeedParserPool: async () => { calls.push('parser'); },
    logError: (error, context) => logs.push([error.code, context.phase])
  });

  assert.equal(outcome.durable, false);
  assert.equal(outcome.repaired, false);
  assert.equal(calls.includes('storage'), false);
  assert.equal(calls.at(-1), 'extractor');
  assert.equal(restartCalls, 2);
  assert.equal(logs.some(([code]) => code === 'TIDINGS_SHUTDOWN_DURABILITY_FAILED'), true);
});

test('shutdown does not wait forever when storage restart and the original flush both hang', async () => {
  const runShutdownSequence = loadShutdownSequence();
  const calls = [];
  const logs = [];
  const flush = deferred();
  const restart = deferred();
  const { clock, options } = shutdownOptions();
  const service = {
    waitForStorageProducers: async () => { calls.push('producers'); },
    store: {
      flushCacheEnforcement: () => calls.push('cache'),
      flushEntryPersistenceWithoutRepair: () => { calls.push('flush'); return flush.promise; },
      repairEntryPersistenceAfterRestart: async () => { calls.push('repair'); }
    },
    entryQueryWorker: {
      restartForRepair: () => { calls.push('restart'); return restart.promise; },
      close: async () => { calls.push('storage'); }
    },
    articleExtractor: { close: async () => { calls.push('extractor'); } }
  };

  const shutdown = runShutdownSequence({
    ...options,
    service,
    closeFeedParserPool: async () => { calls.push('parser'); },
    logError: (error, context) => logs.push([error.code, context.phase])
  });
  await waitUntil(() => calls.includes('flush'));
  clock.fire(clock.active());
  await waitUntil(() => calls.filter((call) => call === 'restart').length === 1);
  clock.fire(clock.active());
  await waitUntil(() => calls.filter((call) => call === 'restart').length === 2);
  clock.fire(clock.active());
  await waitUntil(() => calls.includes('extractor'));

  const outcome = await shutdown;
  assert.equal(outcome.durable, false);
  assert.equal(outcome.repaired, false);
  assert.equal(calls.includes('repair'), false);
  assert.equal(calls.includes('storage'), false);
  assert.equal(calls.at(-1), 'extractor');
  assert.equal(clock.now(), options.totalTimeoutMs);
  assert.equal(logs.some(([code, phase]) => code === 'TIDINGS_SHUTDOWN_TIMEOUT'
    && phase === 'shutdown:entry-storage-restart'), true);
});

test('main process explicitly enables worker-owned entry storage before awaiting init', () => {
  assert.equal(mainSource.includes('useEntryStorageWorker: true'), true);
  assert.equal(mainSource.includes('await service.init();'), true);
  assert.equal(mainSource.indexOf('await service.init();') < mainSource.indexOf('registerIpc(service, {'), true);
  assert.equal(mainSource.indexOf('await service.init();') < mainSource.indexOf('createWindow();'), true);
  assert.equal(mainSource.indexOf('await service.init();') < mainSource.indexOf('if (shutdownRequested) return;', mainSource.indexOf('await service.init();')), true);
  assert.equal(mainSource.includes('dailyRadarScheduler.startAfter(startupRefresh);'), true);
});

test('main process uses one bounded automatic refresh pump for startup and scheduled work', () => {
  assert.equal(mainSource.includes('automaticRefreshPump = createAutomaticRefreshPump({'), true);
  assert.equal(mainSource.includes('shouldStart: () => service.hasDueAutomaticRefreshWork()'), true);
  assert.equal(mainSource.includes('onStart: ({ source }) => service.beginAutomaticRefreshOperation({'), true);
  assert.equal(mainSource.includes('runBatch: ({ source, context, excludeFeedIds, excludeAccountIds, automaticBatchSize }) => service.refreshAll({'), true);
  assert.match(mainSource, /deferDockBadge: true/);
  assert.equal(mainSource.includes('onFinish: ({ context }) => service.finishAutomaticRefreshOperation(context)'), true);
  assert.equal(mainSource.includes("runAutomaticRefresh('scheduled')"), true);
  assert.equal(mainSource.includes("runAutomaticRefresh('startup')"), true);
  assert.equal(mainSource.includes('onAutomaticRefreshScheduleChanged: () => automaticRefreshWake?.()'), true);
  assert.equal(mainSource.includes("automaticRefreshWake = () => runAutomaticRefresh('scheduled', { wake: true })"), true);
  assert.equal(mainSource.includes('if (refreshTimer) return;'), true);
  assert.equal(mainSource.includes('automaticRefreshWake?.();'), true);
  assert.equal(mainSource.includes('automaticRefreshPump?.stop()'), true);
});

test('renderer reports rendered feed visibility and clears it for empty or detail states', () => {
  const rendererSource = fs.readFileSync(path.resolve(__dirname, '..', '..', 'renderer', 'app.js'), 'utf8');
  const functionBody = (start, end) => rendererSource.slice(
    rendererSource.indexOf(start),
    rendererSource.indexOf(end, rendererSource.indexOf(start))
  );
  const renderVirtualListWindow = functionBody('function renderVirtualListWindow', 'function scheduleVirtualListRender');
  const renderList = functionBody('function renderList(options = {})', 'function findRenderedArticleItem');
  const renderMediaVirtualWindow = functionBody('function renderMediaVirtualWindow', 'async function maybeLoadNextMediaPage');
  const renderMediaGrid = functionBody('function renderMediaGrid', 'function renderVideos');
  const renderVideos = functionBody('function renderVideos', 'function bindVideoPlayerActions');
  const renderPictures = functionBody('function renderPictures', 'function renderPictureDetail');

  assert.equal(renderVirtualListWindow.includes('scheduleVisibleFeedScopeSync(0);'), true);
  assert.equal(renderList.includes('scheduleVisibleFeedScopeSync(0);'), true);
  assert.equal(renderMediaVirtualWindow.includes('scheduleVisibleFeedScopeSync(0);'), true);
  assert.equal(renderMediaGrid.includes('scheduleVisibleFeedScopeSync(0);'), true);
  assert.equal(renderVideos.includes('clearVisibleFeedScope();'), true);
  assert.equal(renderPictures.includes('clearVisibleFeedScope();'), true);
});


test('renderer prewarms hidden settings and invalidates every external settings projection', () => {
  const rendererSource = fs.readFileSync(path.resolve(__dirname, '..', '..', 'renderer', 'app.js'), 'utf8');
  const rendererStyles = fs.readFileSync(path.resolve(__dirname, '..', '..', 'renderer', 'style.css'), 'utf8');
  const functionBody = (start, end) => rendererSource.slice(rendererSource.indexOf(start), rendererSource.indexOf(end, rendererSource.indexOf(start)));
  const loadSnapshot = functionBody('async function loadSnapshot', 'function syncProjectionTime');
  const globalEvents = functionBody('function wireGlobalEvents', 'async function init');
  const closeSettings = functionBody('function closeSettings', 'const disabledAttr');
  const prepareSettingsLayout = functionBody('function prepareSettingsLayout', 'function scheduleSettingsWarm');
  const openSettings = functionBody('function openSettings', 'function closeSettings');
  const init = rendererSource.slice(rendererSource.indexOf('async function init()'));

  assert.equal(loadSnapshot.includes('invalidateSettings({ nav: true, pane: true });'), true);
  assert.equal(globalEvents.slice(globalEvents.indexOf('onSyncAccountsChanged'), globalEvents.indexOf('#readExit')).includes('reconcileSettingsProjection({ nav: true, pane: true });'), true);
  assert.equal(init.includes("cancelSettingsWarm();\n  await prepareSettingsLayout();\n  $('#app')?.removeAttribute('inert');"), true);
  assert.equal(closeSettings.includes("modal.classList.remove('open');\n  modal.setAttribute('inert', '');\n  modal.setAttribute('aria-hidden', 'true');"), true);
  assert.equal(closeSettings.includes('settingsNavDirty || settingsPaneDirty || !settingsLayoutReady'), true);
  assert.equal(prepareSettingsLayout.includes("modal.classList.add('prepared');"), true);
  assert.equal(prepareSettingsLayout.includes('void modal.offsetWidth;'), true);
  assert.equal(prepareSettingsLayout.includes('requestAnimationFrame(() => {'), true);
  assert.equal(prepareSettingsLayout.includes('if (settingsWarmPromise) return settingsWarmPromise;'), true);
  assert.equal(openSettings.includes('invalidateSettingsTabIfNeeded();'), true);
  assert.match(rendererStyles, /.settings-mask.prepared { display: flex; visibility: hidden; opacity: 0; pointer-events: none; }/);
  assert.match(rendererStyles, /.settings-mask.open { display: flex; visibility: visible; opacity: 1; pointer-events: auto; }/);
});

test('refresh-overlap resets and requires Main and storage metrics immediately before refresh', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'perf', 'refresh-overlap-perf.js'), 'utf8');
  const runner = source.slice(source.indexOf('(async () => {'));
  assert.match(source, /await configurePerformanceModeAndSettleStorage\(page\);[\s\S]*await resetMainEventLoopDelay\(page\)/);
  const measurementAt = runner.indexOf('const observer = await installMeasurement(page);');
  const focusProbeAt = runner.indexOf('await prepareFocusApproximation(app);');
  const sidecarAt = runner.indexOf('environmentSidecar = await startEnvironmentSidecar();');
  const settleAt = runner.indexOf('await settleMainEventLoopMonitor(page);', sidecarAt);
  const triggerAt = runner.indexOf("if (refreshTrigger === 'manual') {", settleAt);
  assert.ok(measurementAt >= 0 && measurementAt < focusProbeAt);
  assert.ok(focusProbeAt < sidecarAt && sidecarAt < settleAt && settleAt < triggerAt);
  assert.match(runner.slice(triggerAt), /await startRefresh\([\s\S]*?\} else \{\s*await armAutomaticRefresh\(/);
  assert.match(runner, /mainEventLoopDelay: focusPhase,[\s\S]*= await measureFocusApproximation\(app, page\)[\s\S]*const interactionMeasurement = await beginMainEventLoopMeasurement\(page\);[\s\S]*measureOverlap[\s\S]*const interactionPhase = await collectMainPerformanceMetrics[\s\S]*const completionMeasurement = await beginMainEventLoopMeasurement\(page\);[\s\S]*collectCompletion[\s\S]*const completionPhase = await collectMainPerformanceMetrics/);
  assert.match(source, /if \(typeof window\.tidings\.resetTestPerformanceMetrics !== 'function'\) \{\s*throw new Error\('test-performance-metrics-reset-api-unavailable'\)/);
  assert.match(source, /async function collectMainPerformanceMetrics\(page, \{[\s\S]*minimumSamples = 1,[\s\S]*timeoutMs = 1_000,[\s\S]*includeStorage = true/);
  assert.equal(source.includes('const deadline = Date.now() + timeoutMs;'), true);
  assert.equal(source.includes('if (Number.isInteger(sampleCount) && sampleCount >= minimumSamples)'), true);
  assert.equal(source.includes('test-performance-metrics-api-returned-fewer-than-'), true);
  assert.match(source, /storage\.workerEnabled !== true \|\| storage\.adapterAttached !== true[\s\S]*storage\.mainDatabaseClosed !== true[\s\S]*storage\.threadId <= 0/);
  assert.match(source, /RELEASE_MIN_REAL_NETWORK_SUCCESS_COUNT = 50/);
  assert.match(source, /RELEASE_MIN_REAL_NETWORK_SUCCESS_RATE = 0\.8/);
  assert.match(source, /const networkHealth = summarizeNetworkHealth\(\{ fixture, refreshResults: completion\.refreshResults \}\)/);
  assert.match(source, /storage\.upsertEntryCount < requiredProductUpsertEntries/);
});
