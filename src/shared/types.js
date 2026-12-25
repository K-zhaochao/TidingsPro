/**
 * Shared contract notes for Tidings.
 *
 * Feed: subscription metadata and latest connectivity state.
 * Entry: normalized RSS/Atom/JSON Feed item persisted by the main process.
 * Snapshot: renderer-ready projection shaped like the original prototype DATA.
 *
 * The project is plain CommonJS for now, so this file is documentation plus a
 * stable import anchor rather than a TypeScript compile target.
 */

const ENTRY_TYPES = ['articles', 'pictures', 'videos', 'audio', 'x'];
const MARK_READ_RULES = ['scroll', 'hover', 'open'];

module.exports = {
  ENTRY_TYPES,
  MARK_READ_RULES
};
