const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { windowPlacement, loadWindowPlacement, rememberWindowPlacement } = require('../../src/main/window-state');

const primary = { workArea: { x: 0, y: 30, width: 1600, height: 870 } };
const left = { workArea: { x: -1280, y: 0, width: 1280, height: 720 } };

test('restores the monitor with the largest visible area and clamps to its usable pixels', () => {
  const saved = { x: -1310, y: -100, width: 1200, height: 780, maximized: true };
  const result = windowPlacement(saved, [primary, left], primary);
  assert.deepEqual(result.bounds, { x: -1280, y: 0, width: 1200, height: 720, minWidth: 900, minHeight: 600 });
  assert.equal(result.maximized, true);
  assert.deepEqual(windowPlacement(saved, [primary], primary).bounds,
    { x: 200, y: 75, width: 1200, height: 780, minWidth: 900, minHeight: 600 });
});

test('invalid geometry and a small high-DPI screen cannot make the window inaccessible', () => {
  const small = { workArea: { x: 0, y: 0, width: 840, height: 550 } };
  for (const saved of [null, {}, { x: 77, y: NaN, maximized: true, width: -1, height: 900 }]) {
    assert.deepEqual(windowPlacement(saved, [small], small), {
      bounds: { ...small.workArea, minWidth: 840, minHeight: 550 }, maximized: false
    });
  }
});

test('persists normal bounds separately from maximized state, tolerating corrupt files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidings-placement-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const screen = { getAllDisplays: () => [primary], getPrimaryDisplay: () => primary };
  fs.writeFileSync(path.join(dir, 'window-state.json'), '{');
  assert.equal(loadWindowPlacement(dir, screen).maximized, false);
  const win = Object.assign(new EventEmitter(), {
    isMaximized: () => false, getNormalBounds: () => ({ x: 90, y: 100, width: 980, height: 700 })
  });
  rememberWindowPlacement(win, dir);
  win.emit('maximize');
  win.emit('close');
  const restored = loadWindowPlacement(dir, screen);
  assert.equal(restored.maximized, true);
  assert.equal(restored.bounds.width, 980);
  assert.equal(restored.bounds.y, 100);
});

test('coalesces display changes, preserves maximized state and fits the restored window after undocking', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const laptop = { id: 1, workArea: { x: 0, y: 20, width: 800, height: 540 } };
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => [laptop], getPrimaryDisplay: () => laptop
  });
  const changes = [];
  let minimum = [900, 600];
  let frame = { x: -1200, y: 100, width: 1100, height: 610 };
  let maximized = true;
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isMaximized: () => maximized, isMinimized: () => false, isFullScreen: () => false,
    getBounds: () => frame, getMinimumSize: () => minimum,
    setMinimumSize: (...size) => { minimum = size; changes.push('min'); },
    setBounds: (bounds) => { frame = bounds; changes.push('resize'); }
  });
  rememberWindowPlacement(win, '', screen);
  screen.emit('display-removed', {}, left);
  screen.emit('display-metrics-changed', {}, laptop, ['workArea', 'scaleFactor']);
  t.mock.timers.tick(200);
  assert.deepEqual(changes, []);
  maximized = false;
  win.emit('unmaximize');
  t.mock.timers.tick(200);
  assert.deepEqual(changes, ['min', 'resize']);
  assert.deepEqual(minimum, [800, 540]);
  assert.deepEqual(frame, laptop.workArea);
  screen.emit('display-metrics-changed');
  t.mock.timers.tick(200);
  assert.equal(changes.length, 2);
  screen.emit('display-removed');
  win.emit('closed');
  assert.equal(screen.listenerCount('display-removed'), 0);
  assert.equal(screen.listenerCount('display-metrics-changed'), 0);
  assert.equal(win.listenerCount('restore'), 0);
  frame = { x: -1400, y: 30, width: 1024, height: 768 };
  t.mock.timers.tick(300);
  assert.equal(changes.length, 2);
});
