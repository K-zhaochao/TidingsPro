// Entries passed to storage are JSON records. Capture their nested values
// before dispatch can yield, without allocating a [key, value] pair for
// every scalar field of every article. Spreading also treats "__proto__"
// as an ordinary own property.
function snapshotValue(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(snapshotValue);
  const copy = { ...value };
  for (const key of Object.keys(copy)) {
    const item = copy[key];
    if (item && typeof item === 'object') copy[key] = snapshotValue(item);
  }
  return copy;
}

module.exports = { snapshotValue };
