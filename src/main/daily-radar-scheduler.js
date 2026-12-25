const DEFAULT_DAILY_RADAR_TIME = '09:00';
const SCHEDULED_RADAR_VIEWS = Object.freeze(['all', 'articles']);
const RADAR_RETRY_DELAYS_MS = Object.freeze([60_000, 5 * 60_000, 15 * 60_000]);

function normalizeDailyRadarTime(value, fallback = DEFAULT_DAILY_RADAR_TIME) {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return fallback;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function localScheduledTime(date, dailyTime = DEFAULT_DAILY_RADAR_TIME, dayOffset = 0) {
  const now = date instanceof Date ? date : new Date(date);
  const [hour, minute] = normalizeDailyRadarTime(dailyTime).split(':').map(Number);
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + dayOffset,
    hour,
    minute,
    0,
    0
  );
}

function nextDailyRadarTime(now = new Date(), dailyTime = DEFAULT_DAILY_RADAR_TIME) {
  const current = now instanceof Date ? now : new Date(now);
  const today = localScheduledTime(current, dailyTime);
  return today.getTime() > current.getTime() ? today : localScheduledTime(current, dailyTime, 1);
}

function localDateKey(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-');
}

class DailyRadarScheduler {
  constructor(options = {}) {
    if (typeof options.runIfDue !== 'function') throw new TypeError('runIfDue must be a function');
    this.runIfDue = options.runIfDue;
    this.getDailyTime = options.getDailyTime || (() => DEFAULT_DAILY_RADAR_TIME);
    this.now = options.now || (() => new Date());
    this.setTimer = options.setTimer || setTimeout;
    this.clearTimer = options.clearTimer || clearTimeout;
    this.onError = options.onError || (() => {});
    this.timer = null;
    this.inFlight = null;
    this.started = false;
    this.deferredStartToken = 0;
    this.retryDateKey = '';
    this.retryAttempt = 0;
  }

  startAfter(prerequisite) {
    const token = ++this.deferredStartToken;
    return Promise.resolve(prerequisite)
      .catch(() => null)
      .then(() => token === this.deferredStartToken ? this.start() : null);
  }

  start() {
    if (this.started) return this.inFlight;
    this.started = true;
    const check = this.checkNow();
    this.armNext();
    return check;
  }

  stop() {
    this.deferredStartToken += 1;
    this.started = false;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  checkNow() {
    if (!this.started) return Promise.resolve(null);
    if (this.inFlight) return this.inFlight;
    const now = this.now();
    const task = Promise.resolve()
      .then(() => this.runIfDue({ now, views: [...SCHEDULED_RADAR_VIEWS] }))
      .then((result) => {
        if (result?.retryNeeded) this.armRetry(now);
        else this.resetRetry();
        return result;
      })
      .catch((error) => {
        this.onError(error);
        this.armRetry(now);
        return null;
      });
    const wrapped = task.finally(() => {
      if (this.inFlight === wrapped) this.inFlight = null;
    });
    this.inFlight = wrapped;
    return wrapped;
  }

  wake() {
    if (!this.started) return Promise.resolve(null);
    const check = this.checkNow();
    this.armNext();
    return check;
  }

  reschedule({ checkNow = true } = {}) {
    if (!this.started) return Promise.resolve(null);
    const check = checkNow ? this.checkNow() : Promise.resolve(null);
    this.armNext();
    return check;
  }

  armNext() {
    if (!this.started) return null;
    if (this.timer !== null) this.clearTimer(this.timer);
    const now = this.now();
    const dailyTime = normalizeDailyRadarTime(this.getDailyTime());
    const target = nextDailyRadarTime(now, dailyTime);
    const delay = Math.max(1, target.getTime() - now.getTime());
    this.timer = this.setTimer(() => {
      this.timer = null;
      const check = this.checkNow();
      this.armNext();
      return check;
    }, delay);
    return { target, delay };
  }

  resetRetry() {
    this.retryDateKey = '';
    this.retryAttempt = 0;
  }

  armRetry(now = this.now()) {
    if (!this.started) return null;
    const dateKey = localDateKey(now);
    if (dateKey !== this.retryDateKey) {
      this.retryDateKey = dateKey;
      this.retryAttempt = 0;
    }
    if (this.retryAttempt >= RADAR_RETRY_DELAYS_MS.length) return null;
    const delay = RADAR_RETRY_DELAYS_MS[this.retryAttempt];
    this.retryAttempt += 1;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = this.setTimer(() => {
      this.timer = null;
      const check = this.checkNow();
      this.armNext();
      return check;
    }, delay);
    return { delay, attempt: this.retryAttempt };
  }
}

module.exports = {
  DEFAULT_DAILY_RADAR_TIME,
  SCHEDULED_RADAR_VIEWS,
  RADAR_RETRY_DELAYS_MS,
  normalizeDailyRadarTime,
  localScheduledTime,
  localDateKey,
  nextDailyRadarTime,
  DailyRadarScheduler
};
