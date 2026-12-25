const { parentPort } = require('node:worker_threads');
const {
  contentBlocks,
  normalizeFeedHtml,
  parseReadableArticleSource
} = require('./feed-service');

function parseArticleExtractorTask({ type = 'extract-readable', source = {} } = {}) {
  if (type !== 'rebuild-cached-blocks') return parseReadableArticleSource(source);
  return {
    body: contentBlocks(
      normalizeFeedHtml(source.contentHtml || ''),
      source.text || '',
      Array.isArray(source.images) ? source.images : [],
      null,
      Array.isArray(source.actionLinks) ? source.actionLinks : []
    )
  };
}

if (parentPort) {
  parentPort.on('message', async (message) => {
    try {
      parentPort.postMessage({ id: message.id, result: parseArticleExtractorTask(message) });
    } catch (error) {
      parentPort.postMessage({ id: message.id, error: error.message || String(error) });
    }
  });
}

module.exports = { parseArticleExtractorTask };
