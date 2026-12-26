const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_SHORTCUTS,
  chordFromEvent,
  displayParts,
  findConflict,
  isReservedChord,
  matchesSpec,
  normalizeSpec,
  parseSpec
} = require('../../src/shared/shortcut-utils');

test('parses built-in alternatives and renders clear Mac keycaps', () => {
  assert.deepEqual(parseSpec(DEFAULT_SHORTCUTS.next), ['J', 'ArrowDown']);
  assert.deepEqual(parseSpec(DEFAULT_SHORTCUTS.readingMode), ['Mod+Enter']);
  assert.deepEqual(parseSpec(DEFAULT_SHORTCUTS.star), ['Mod+D']);
  assert.deepEqual(parseSpec(DEFAULT_SHORTCUTS.openExternal), ['B']);
  assert.deepEqual(parseSpec(DEFAULT_SHORTCUTS.jumpToFeed), ['Mod+J']);
  assert.deepEqual(parseSpec(DEFAULT_SHORTCUTS.globalSearch), ['Mod+G']);
  assert.deepEqual(displayParts('Mod+Shift+Enter', true), ['⌘', '⇧', '↵']);
  assert.equal(normalizeSpec('cmd / ctrl + enter'), 'Mod+Enter');
});

test('records portable chords and matches only the complete modifier combination', () => {
  const event = { key: 'K', code: 'KeyK', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
  assert.equal(chordFromEvent(event), 'Mod+Shift+K');
  assert.equal(matchesSpec(event, 'Mod+Shift+K'), true);
  assert.equal(matchesSpec({ ...event, shiftKey: false, key: 'k' }, 'Mod+Shift+K'), false);
  assert.equal(matchesSpec({ key: 'ArrowDown', code: 'ArrowDown' }, DEFAULT_SHORTCUTS.next), true);
});

test('blocks reserved and duplicate shortcuts', () => {
  assert.equal(isReservedChord('Mod+F'), true);
  assert.equal(isReservedChord('Escape'), true);
  assert.equal(findConflict(DEFAULT_SHORTCUTS, 'star', 'J'), 'next');
  assert.equal(findConflict(DEFAULT_SHORTCUTS, 'star', 'Mod+Shift+S'), '');
});

test('explicit Windows control, punctuation and space chords match and conflict consistently', () => {
  const event = { code: 'KeyK', key: 'k', ctrlKey: true };
  assert.equal(matchesSpec(event, 'Ctrl+K'), true);
  assert.equal(matchesSpec({ ...event, shiftKey: true }, 'Ctrl+K'), false);
  assert.equal(matchesSpec({ ...event, metaKey: true, ctrlKey: false }, 'Ctrl+K'), false);
  assert.equal(matchesSpec({ ...event, metaKey: true }, 'Mod+K'), false);
  assert.equal(matchesSpec({ ...event, metaKey: true }, 'Mod+Ctrl+K'), true);
  assert.equal(chordFromEvent({ key: ' ' }), 'Space');
  assert.equal(matchesSpec({ code: 'Slash', ctrlKey: true }, 'Ctrl+/'), true);
  assert.deepEqual(parseSpec('/'), ['Slash']);
  assert.equal(isReservedChord('Ctrl+F'), true);
  assert.equal(findConflict(DEFAULT_SHORTCUTS, 'next', 'Ctrl+D'), 'star');
  assert.equal(findConflict({ ...DEFAULT_SHORTCUTS, open: 'Ctrl+K' }, 'next', 'Mod+K'), 'open');
});
