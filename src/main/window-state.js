const fs = require('node:fs');
const path = require('node:path');

const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const statePath = (dir) => path.join(dir, 'window-state.json');

// Electron supplies display work areas in logical pixels. Always clamp the
// restored frame, including its title bar, after a DPI or monitor change.
function windowPlacement(saved, displays, primary) {
  const valid = saved && ['x', 'y', 'width', 'height'].every((field) => Number.isSafeInteger(saved[field]))
    && saved.width > 0 && saved.height > 0;
  let target = primary;
  let overlap = 0;
  if (valid) {
    for (const display of displays) {
      const { x, y, width, height } = display.workArea;
      const area = Math.max(0, Math.min(x + width, saved.x + saved.width) - Math.max(x, saved.x))
        * Math.max(0, Math.min(y + height, saved.y + saved.height) - Math.max(y, saved.y));
      if (area > overlap) { target = display; overlap = area; }
    }
  }
  const area = target.workArea;
  const minWidth = Math.min(900, area.width);
  const minHeight = Math.min(600, area.height);
  const width = clamp(valid ? saved.width : 1280, minWidth, area.width);
  const height = clamp(valid ? saved.height : 800, minHeight, area.height);
  const x = overlap ? saved.x : area.x + Math.floor((area.width - width) / 2);
  const y = overlap ? saved.y : area.y + Math.floor((area.height - height) / 2);
  return {
    bounds: {
      x: clamp(x, area.x, area.x + area.width - width),
      y: clamp(y, area.y, area.y + area.height - height),
      width, height, minWidth, minHeight
    },
    maximized: !!valid && saved.maximized === true
  };
}

function loadWindowPlacement(dir, screen) {
  let saved;
  try {
    const file = statePath(dir);
    if (fs.statSync(file).size <= 1024) saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* Missing or damaged geometry must never block startup. */ }
  return windowPlacement(saved, screen.getAllDisplays(), screen.getPrimaryDisplay());
}

// Let the OS finish a display change first. Windows may already have moved
// the window, and an ordinary drag between displays should never be undone.
function watchDisplays(win, screen) {
  let timer;
  let pending = false;
  const schedule = () => {
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) return;
      const displays = screen.getAllDisplays().filter(({ workArea }) => workArea.width > 0 && workArea.height > 0);
      if (!displays.length) return;
      pending = false;
      const primary = screen.getPrimaryDisplay();
      const current = win.getBounds();
      const { bounds } = windowPlacement(current, displays,
        displays.find((display) => display.id === primary.id) || displays[0]);
      const { minWidth, minHeight, ...frame } = bounds;
      const [oldWidth, oldHeight] = win.getMinimumSize();
      if (oldWidth !== minWidth || oldHeight !== minHeight) win.setMinimumSize(minWidth, minHeight);
      if (Object.keys(frame).some((key) => frame[key] !== current[key])) win.setBounds(frame);
    }, 150);
  };
  const restore = () => { if (pending) schedule(); };
  const changes = ['display-removed', 'display-metrics-changed'];
  const restores = ['restore', 'unmaximize', 'leave-full-screen'];
  for (const event of changes) screen.on(event, schedule);
  for (const event of restores) win.on(event, restore);
  win.once('closed', () => {
    clearTimeout(timer);
    for (const event of changes) screen.removeListener(event, schedule);
    for (const event of restores) win.removeListener(event, restore);
  });
}

function rememberWindowPlacement(win, dir, screen) {
  if (screen) watchDisplays(win, screen);
  let maximized = win.isMaximized();
  win.on('maximize', () => { maximized = true; });
  win.on('unmaximize', () => { maximized = false; });
  win.on('close', () => {
    const file = statePath(dir);
    const temp = file + '.tmp';
    try {
      const bounds = win.getNormalBounds();
      fs.writeFileSync(temp, JSON.stringify({ ...bounds, maximized }), { mode: 0o600 });
      fs.renameSync(temp, file);
    } catch {
      try { fs.unlinkSync(temp); } catch {}
    }
  });
}

module.exports = { windowPlacement, loadWindowPlacement, rememberWindowPlacement };
