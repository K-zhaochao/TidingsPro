'use strict';

// Run once per checkout in a fresh Node process. Keep only list previews
// alive when measuring how much article data the JS heap still references.
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
const { entryListProjectionHints } = require(path.join(root, 'src/main/entry-query-shared'));
const { version } = require(path.join(root, 'package.json'));

function heap() {
  assert.equal(typeof global.gc, 'function', 'Run with node --expose-gc');
  global.gc();
  global.gc();
  return process.memoryUsage().heapUsed;
}

function previews(count, bytes) {
  const body = Buffer.alloc(bytes, 97);
  const retained = [];
  for (let index = 0; index < count; index++) {
    body.write(String(index).padStart(6, '0') + ' The city reader. ');
    retained.push(entryListProjectionHints({
      text: body.toString('ascii'), fullTextStatus: 'full', bodyExpected: true
    }).listExcerpt);
  }
  return retained;
}

const count = 400;
const bytes = 200_000;
const before = heap();
const items = previews(count, bytes);
const retainedMiB = (heap() - before) / 1024 ** 2;
assert.equal(new Set(items).size, count);
for (const [index, item] of items.entries()) {
  assert.equal(item.length, 140);
  assert.ok(item.startsWith(String(index).padStart(6, '0')) && item.endsWith('…'));
}
console.log(JSON.stringify({ version, node: process.version, count, bytes, retainedMiB: +retainedMiB.toFixed(2) }));
