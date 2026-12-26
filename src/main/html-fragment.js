// No scripts, browsing context or per-item Window. Keep the heavy HTML parser
// off the startup path for a library that only needs cached text and metadata.
function parseFragment(html) {
  return require('jsdom').JSDOM.fragment(html);
}

function articleRoot(html) {
  return parseFragment(`<main>${html}</main>`).firstElementChild;
}

module.exports = { parseFragment, articleRoot };
