(function exposeShortcutUtils(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TIDINGS_SHORTCUTS = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const DEFAULT_SHORTCUTS = Object.freeze({
    next: 'j / ArrowDown',
    previous: 'k / ArrowUp',
    open: 'Enter',
    toggleRead: 'm',
    star: 'Mod+D',
    openExternal: 'b',
    jumpToFeed: 'Mod+J',
    globalSearch: 'Mod+G',
    translate: 't',
    readingMode: 'Cmd/Ctrl+Enter',
    refresh: 'Cmd/Ctrl+R',
    settings: 'Cmd/Ctrl+,'
  });

  const MODIFIERS = ['Mod', 'Ctrl', 'Alt', 'Shift'];
  const KEY_ALIASES = {
    ' ': 'Space',
    esc: 'Escape',
    return: 'Enter',
    cmd: 'Mod',
    command: 'Mod',
    meta: 'Mod',
    mod: 'Mod',
    ctrl: 'Ctrl',
    control: 'Ctrl',
    alt: 'Alt',
    option: 'Alt',
    shift: 'Shift',
    ',': 'Comma',
    '.': 'Period',
    '/': 'Slash',
    ';': 'Semicolon',
    "'": 'Quote',
    '[': 'BracketLeft',
    ']': 'BracketRight',
    '\\': 'Backslash',
    '-': 'Minus',
    '=': 'Equal',
    '`': 'Backquote'
  };
  const DISPLAY_KEYS = {
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    Enter: '↵', Space: 'Space', Tab: 'Tab', Backspace: '⌫', Delete: '⌦',
    Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'",
    BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=', Backquote: '`'
  };
  const CODE_KEYS = {
    Comma: 'Comma', Period: 'Period', Slash: 'Slash', Semicolon: 'Semicolon', Quote: 'Quote',
    BracketLeft: 'BracketLeft', BracketRight: 'BracketRight', Backslash: 'Backslash',
    Minus: 'Minus', Equal: 'Equal', Backquote: 'Backquote', Space: 'Space'
  };

  function normalizeKey(value) {
    if (value === ' ') return 'Space';
    const raw = String(value || '').trim();
    if (!raw) return '';
    const alias = KEY_ALIASES[raw.toLowerCase()] || KEY_ALIASES[raw];
    if (alias) return alias;
    if (/^key[a-z]$/i.test(raw)) return raw.slice(3).toUpperCase();
    if (/^digit[0-9]$/i.test(raw)) return raw.slice(5);
    if (/^[a-z]$/i.test(raw)) return raw.toUpperCase();
    if (/^f(?:[1-9]|1[0-9]|2[0-4])$/i.test(raw)) return raw.toUpperCase();
    const known = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Space', 'Tab', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Escape'];
    return known.find((item) => item.toLowerCase() === raw.toLowerCase()) || raw;
  }

  function normalizeChord(value) {
    const prepared = String(value || '').trim().replace(/cmd\s*\/\s*ctrl/ig, 'Mod');
    if (!prepared) return '';
    const tokens = prepared.split('+').map((item) => item.trim()).filter(Boolean);
    const modifiers = new Set();
    let key = '';
    for (const token of tokens) {
      const normalized = normalizeKey(token);
      if (MODIFIERS.includes(normalized)) modifiers.add(normalized);
      else if (key) return '';
      else key = normalized;
    }
    if (!key || MODIFIERS.includes(key)) return '';
    return [...MODIFIERS.filter((modifier) => modifiers.has(modifier)), key].join('+');
  }

  function parseSpec(value) {
    const prepared = String(value || '').trim().replace(/cmd\s*\/\s*ctrl/ig, 'Mod');
    if (!prepared) return [];
    if (prepared === '/') return ['Slash'];
    return prepared.replace(/\+\s*\/(?=\s*(?:$|\/))/g, '+Slash')
      .split(/\s*\/\s*/).map(normalizeChord).filter(Boolean);
  }

  function normalizeSpec(value) {
    return [...new Set(parseSpec(value))].join(' / ');
  }

  function keyFromEvent(event = {}) {
    const code = String(event.code || '');
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (CODE_KEYS[code]) return CODE_KEYS[code];
    return normalizeKey(event.key);
  }

  function chordFromEvent(event = {}) {
    const key = keyFromEvent(event);
    if (!key || ['Mod', 'Ctrl', 'Alt', 'Shift'].includes(key)) return '';
    const parts = [];
    if (event.metaKey || event.ctrlKey) parts.push('Mod');
    if (event.metaKey && event.ctrlKey) parts.push('Ctrl');
    if (event.altKey) parts.push('Alt');
    if (event.shiftKey) parts.push('Shift');
    parts.push(key);
    return normalizeChord(parts.join('+'));
  }

  function matchesChord(event = {}, chord = '') {
    const tokens = normalizeChord(chord).split('+').filter(Boolean);
    const key = tokens.at(-1) || '';
    const modifiers = new Set(tokens.slice(0, -1));
    if (!key || keyFromEvent(event) !== key) return false;
    const ctrl = !!event.ctrlKey;
    const meta = !!event.metaKey;
    if (modifiers.has('Mod')) {
      if (modifiers.has('Ctrl') ? !ctrl || !meta : ctrl === meta) return false;
    } else if (meta || modifiers.has('Ctrl') !== ctrl) return false;
    if (modifiers.has('Alt') !== !!event.altKey) return false;
    if (modifiers.has('Shift') !== !!event.shiftKey) return false;
    return true;
  }

  function matchesSpec(event, spec) {
    return parseSpec(spec).some((chord) => matchesChord(event, chord));
  }

  function displayParts(chord, isMac = true) {
    return normalizeChord(chord).split('+').filter(Boolean).map((token) => {
      if (token === 'Mod') return isMac ? '⌘' : 'Ctrl';
      if (token === 'Ctrl') return isMac ? '⌃' : 'Ctrl';
      if (token === 'Alt') return isMac ? '⌥' : 'Alt';
      if (token === 'Shift') return isMac ? '⇧' : 'Shift';
      return DISPLAY_KEYS[token] || token;
    });
  }

  function isReservedChord(chord) {
    const normalized = normalizeChord(chord);
    return normalized === 'Escape' || normalized === 'Mod+F' || normalized === 'Ctrl+F';
  }

  function findConflict(shortcuts = {}, actionKey, chord) {
    // A portable Mod shortcut also responds to Ctrl. Treat the two
    // spellings as conflicting when importing an existing keyboard map.
    const comparable = (spec) => parseSpec(spec).map((item) => item.replace(/^Ctrl\+/, 'Mod+'));
    const candidates = comparable(chord);
    if (!candidates.length) return '';
    return Object.keys(DEFAULT_SHORTCUTS).find((key) => {
      if (key === actionKey) return false;
      const assigned = comparable(shortcuts[key]);
      return candidates.some((candidate) => assigned.includes(candidate));
    }) || '';
  }

  return {
    DEFAULT_SHORTCUTS,
    chordFromEvent,
    displayParts,
    findConflict,
    isReservedChord,
    matchesSpec,
    normalizeChord,
    normalizeSpec,
    parseSpec
  };
}));
