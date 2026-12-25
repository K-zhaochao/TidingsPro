const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_DAILY_RADAR_TIME,
  SCHEDULED_RADAR_VIEWS,
  RADAR_RETRY_DELAYS_MS,
  normalizeDailyRadarTime,
  nextDailyRadarTime,
  DailyRadarScheduler
} = require('../../src/main/daily-radar-scheduler');

function fakeTimers() {
  let sequence = 0;
  const timers = new Map();
  return {
    timers,
    setTimer(callback, delay) {
      const id = ++sequence;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    fire(id) {
      const timer = timers.get(id);
      timers.delete(id);
      return timer?.callback();
    }
  };
}

test('normalizes the local daily time with a 09:00 fallback', () => {
  assert.equal(DEFAULT_DAILY_RADAR_TIME, '09:00');
  assert.equal(normalizeDailyRadarTime('9:05'), '09:05');
  assert.equal(normalizeDailyRadarTime('23:59'), '23:59');
  assert.equal(normalizeDailyRadarTime('24:00'), '09:00');
  assert.equal(normalizeDailyRadarTime('09:60'), '09:00');
  assert.equal(normalizeDailyRadarTime('bad'), '09:00');
});

test('computes each next run from local calendar fields instead of adding 24 hours', () => {
  const before = new Date(2026, 6, 19, 8, 45, 0, 0);
  const after = new Date(2026, 6, 19, 10, 0, 0, 0);
  const beforeTarget = nextDailyRadarTime(before, '09:00');
  const afterTarget = nextDailyRadarTime(after, '09:00');

  assert.deepEqual(
    [beforeTarget.getFullYear(), beforeTarget.getMonth(), beforeTarget.getDate(), beforeTarget.getHours(), beforeTarget.getMinutes()],
    [2026, 6, 19, 9, 0]
  );
  assert.deepEqual(
    [afterTarget.getFullYear(), afterTarget.getMonth(), afterTarget.getDate(), afterTarget.getHours(), afterTarget.getMinutes()],
    [2026, 6, 20, 9, 0]
  );
});

test('checks missed work on startup and arms exactly one timer', async () => {
  const clock = { now: new Date(2026, 6, 19, 10, 0, 0, 0) };
  const calls = [];
  const timers = fakeTimers();
  const scheduler = new DailyRadarScheduler({
    now: () => new Date(clock.now),
    getDailyTime: () => '09:00',
    runIfDue: async (input) => calls.push(input),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  });

  await scheduler.start();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].now.getTime(), clock.now.getTime());
  assert.deepEqual(calls[0].views, SCHEDULED_RADAR_VIEWS);
  assert.equal(timers.timers.size, 1);
  assert.equal([...timers.timers.values()][0].delay, 23 * 60 * 60 * 1000);
});

test('waits for startup refresh settlement before the first catch-up check', async () => {
  const timers = fakeTimers();
  let finishRefresh;
  let calls = 0;
  const startupRefresh = new Promise((_resolve, reject) => { finishRefresh = reject; });
  const scheduler = new DailyRadarScheduler({
    now: () => new Date(2026, 6, 19, 10, 0, 0, 0),
    runIfDue: async () => { calls += 1; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  });

  const starting = scheduler.startAfter(startupRefresh);
  await Promise.resolve();
  assert.equal(calls, 0);
  assert.equal(timers.timers.size, 0);

  finishRefresh(new Error('startup refresh failed'));
  await starting;
  assert.equal(calls, 1);
  assert.equal(timers.timers.size, 1);
});

test('resume and settings changes recheck due work without overlapping runs', async () => {
  const clock = { now: new Date(2026, 6, 19, 8, 0, 0, 0) };
  const timers = fakeTimers();
  let release;
  let calls = 0;
  const scheduler = new DailyRadarScheduler({
    now: () => new Date(clock.now),
    getDailyTime: () => '09:00',
    runIfDue: () => {
      calls += 1;
      return new Promise((resolve) => { release = resolve; });
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  });

  const startup = scheduler.start();
  const resume = scheduler.wake();
  const settings = scheduler.reschedule();
  assert.equal(calls, 0);
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(timers.timers.size, 1);

  release('done');
  await Promise.all([startup, resume, settings]);
  assert.equal(calls, 1);
});

test('timer firing checks once, then recomputes tomorrow from the current local date', async () => {
  const clock = { now: new Date(2026, 6, 19, 8, 30, 0, 0) };
  const timers = fakeTimers();
  const calls = [];
  const scheduler = new DailyRadarScheduler({
    now: () => new Date(clock.now),
    getDailyTime: () => '09:00',
    runIfDue: async ({ now }) => calls.push(now),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  });
  await scheduler.start();
  const firstTimerId = [...timers.timers.keys()][0];
  assert.equal([...timers.timers.values()][0].delay, 30 * 60 * 1000);

  clock.now = new Date(2026, 6, 19, 9, 0, 0, 0);
  await timers.fire(firstTimerId);
  assert.equal(calls.length, 2);
  assert.equal(timers.timers.size, 1);
  assert.equal([...timers.timers.values()][0].delay, 24 * 60 * 60 * 1000);
});

test('retries same-day failures after 1, 5 and 15 minutes, then stops after success', async () => {
  const clock = { now: new Date(2026, 6, 19, 10, 0, 0, 0) };
  const timers = fakeTimers();
  let calls = 0;
  const scheduler = new DailyRadarScheduler({
    now: () => new Date(clock.now),
    runIfDue: async () => {
      calls += 1;
      return { retryNeeded: calls < 4 };
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  });

  await scheduler.start();
  for (const expectedDelay of RADAR_RETRY_DELAYS_MS) {
    const [timerId, timer] = [...timers.timers.entries()][0];
    assert.equal(timer.delay, expectedDelay);
    clock.now = new Date(clock.now.getTime() + expectedDelay);
    await timers.fire(timerId);
  }

  assert.equal(calls, 4);
  assert.equal(timers.timers.size, 1);
  assert.ok([...timers.timers.values()][0].delay > RADAR_RETRY_DELAYS_MS.at(-1));
});

test('stop clears the outstanding timer and prevents later wake checks', async () => {
  const timers = fakeTimers();
  let calls = 0;
  const scheduler = new DailyRadarScheduler({
    now: () => new Date(2026, 6, 19, 8, 0, 0, 0),
    runIfDue: async () => { calls += 1; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  });
  await scheduler.start();
  assert.equal(timers.timers.size, 1);

  scheduler.stop();
  await scheduler.wake();

  assert.equal(timers.timers.size, 0);
  assert.equal(calls, 1);
});
