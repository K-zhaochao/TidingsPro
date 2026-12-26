(function expose(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TIDINGS_ARTICLE_FIND = api;
}(globalThis, () => {
  const BLOCK = 'p,li,h1,h2,h3,h4,h5,h6,blockquote,pre,td,th,div,figcaption,.trans-line,.cb-title-main';
  const SKIP = '.article-find,.reader-rail,button,input,textarea,select,style,script,[hidden],[aria-hidden="true"]';
  const normalize = (value) => value.normalize('NFKC').toLowerCase();
  const HIGHLIGHT_LIMIT = 512;

  function firstEndingAfter(items, index) {
    let left = 0;
    let right = items.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (items[mid].end > index) right = mid;
      else left = mid + 1;
    }
    return items[left];
  }

  // Compatibility forms, dotted I and combining marks can change length.
  // Preserve offsets in the source text even when a match uses only part of
  // a normalized grapheme (e.g. "fi" within a single ligature).
  function offsetMapping(text, folded) {
    if (text === folded || !/[^\x00-\x7f]/.test(text)) return null;
    if (text.length === folded.length && text === text.normalize('NFKC')) return null;
    const start = new Uint32Array(folded.length);
    const end = new Uint32Array(folded.length);
    let cursor = 0;
    for (const part of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
      const limit = cursor + normalize(part.segment).length;
      start.fill(part.index, cursor, limit);
      end.fill(part.index + part.segment.length, cursor, limit);
      cursor = limit;
    }
    return { start, end };
  }

  function collect(root, query) {
    const needle = normalize(String(query || '').trim());
    if (!root || !needle) return { length: 0 };
    const doc = root.ownerDocument;
    const { NodeFilter } = doc.defaultView;
    const groups = [];
    let count = 0;
    let group;
    function finish() {
      if (!group) return;
      const text = group.parts.map((item) => item.node.data).join('');
      const folded = normalize(text);
      const offsets = [];
      let found = folded.indexOf(needle);
      while (found !== -1) {
        offsets.push(found);
        found = folded.indexOf(needle, found + needle.length);
      }
      if (offsets.length) {
        groups.push({
          start: count, end: count + offsets.length, parts: group.parts,
          offsets: Uint32Array.from(offsets), mapping: offsetMapping(text, folded)
        });
        count += offsets.length;
      }
      group = null;
    }
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        if (node.nodeType === 3) return NodeFilter.FILTER_ACCEPT;
        if (node.matches(SKIP)) return NodeFilter.FILTER_REJECT;
        return node.tagName === 'BR' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
    });
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeType !== 3) { finish(); continue; }
      const block = node.parentElement.closest(BLOCK);
      if (!group || block !== group.block) {
        finish();
        group = { block, length: 0, parts: [] };
      }
      group.parts.push({ node, start: group.length, end: group.length + node.length });
      group.length += node.length;
    }
    finish();

    function rangeAt(index) {
      if (!Number.isInteger(index) || index < 0 || index >= count) return null;
      const match = firstEndingAfter(groups, index);
      const offset = match.offsets[index - match.start];
      const start = match.mapping?.start[offset] ?? offset;
      const end = match.mapping?.end[offset + needle.length - 1] ?? offset + needle.length;
      const first = firstEndingAfter(match.parts, start);
      const last = firstEndingAfter(match.parts, end - 1);
      if (!first || !last || !root.contains(first.node) || !root.contains(last.node)
          || start - first.start > first.node.length || end - last.start > last.node.length) return null;
      const range = doc.createRange();
      range.setStart(first.node, start - first.start);
      range.setEnd(last.node, end - last.start);
      return range;
    }
    return { length: count, rangeAt };
  }

  return { collect, HIGHLIGHT_LIMIT };
}));
