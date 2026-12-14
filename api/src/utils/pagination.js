const { DEFAULT_LIMIT, MAX_LIMIT, MAX_CANDLE_LIMIT } = require('../config');

function parsePagination(c, { maxLimit = MAX_LIMIT } = {}) {
  let page = Math.max(1, parseInt(c.req.query('page')) || 1);
  let limit = Math.min(maxLimit, Math.max(1, parseInt(c.req.query('limit')) || DEFAULT_LIMIT));
  const skip = (page - 1) * limit;
  return { page, limit, skip };
}

function parseCursorPagination(c) {
  const cursor = c.req.query('cursor') || null;
  let limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(c.req.query('limit')) || DEFAULT_LIMIT));
  return { cursor, limit };
}

function paginationMeta(total, page, limit) {
  return {
    total,
    page,
    limit,
    hasMore: page * limit < total,
  };
}

module.exports = { parsePagination, parseCursorPagination, paginationMeta, MAX_CANDLE_LIMIT };
