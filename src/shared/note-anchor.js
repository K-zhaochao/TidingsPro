(function (root) {
  function locate(text, anchor) {
    const { exact, prefix = '', suffix = '', start = 0 } = anchor || {};
    if (!exact) return -1;
    const contextMatches = (at) => (!prefix || text.slice(Math.max(0, at - prefix.length), at) === prefix)
      && (!suffix || text.slice(at + exact.length, at + exact.length + suffix.length) === suffix);
    if (text.slice(start, start + exact.length) === exact && contextMatches(start)) return start;
    let match = -1;
    let matches = 0;
    let only = -1;
    let count = 0;
    for (let at = text.indexOf(exact); at >= 0; at = text.indexOf(exact, at + Math.max(1, exact.length))) {
      count += 1; only = at;
      if (contextMatches(at)) { matches += 1; match = at; }
    }
    return matches === 1 ? match : (matches === 0 && count === 1 ? only : -1);
  }
  const api = { locate };
  if (typeof module !== 'undefined') module.exports = api;
  else root.NoteAnchor = api;
})(globalThis);
