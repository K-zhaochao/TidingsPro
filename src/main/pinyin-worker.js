const { parentPort } = require('node:worker_threads');
const { pinyin } = require('pinyin-pro');

function keysForTitle(title) {
  let full = '';
  let initials = '';
  for (const token of pinyin(title, { type: 'array', toneType: 'none', nonZh: 'spaced', v: true })) {
    const part = token.toLowerCase().replace(/[^a-z0-9]/g, '');
    full += part;
    initials += part.slice(0, 1);
  }
  return full + ' ' + initials;
}

parentPort.on('message', ({ start, titles }) => {
  parentPort.postMessage({ start, keys: titles.map(keysForTitle) });
});
