const { monitorEventLoopDelay } = require('node:perf_hooks');

const NANOSECONDS_PER_MILLISECOND = 1_000_000;

function milliseconds(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return numeric / NANOSECONDS_PER_MILLISECOND;
}

function createMainPerformanceMonitor(options = {}) {
  const createHistogram = options.createHistogram || ((settings) => monitorEventLoopDelay(settings));
  const histogram = createHistogram({ resolution: 10 });
  let closed = false;
  histogram.enable();

  return {
    reset() {
      histogram.reset();
      return { reset: true };
    },
    read() {
      const sampleCount = Number(histogram.count || 0);
      const empty = sampleCount <= 0;
      return {
        mainEventLoopDelay: {
          sampleCount,
          minMs: empty ? 0 : milliseconds(histogram.min),
          maxMs: empty ? 0 : milliseconds(histogram.max),
          meanMs: empty ? 0 : milliseconds(histogram.mean),
          p50Ms: empty ? 0 : milliseconds(histogram.percentile(50)),
          p95Ms: empty ? 0 : milliseconds(histogram.percentile(95)),
          p99Ms: empty ? 0 : milliseconds(histogram.percentile(99))
        }
      };
    },
    close() {
      if (closed) return;
      closed = true;
      histogram.disable();
    }
  };
}

module.exports = { createMainPerformanceMonitor };
