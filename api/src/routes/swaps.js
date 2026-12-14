const { Hono } = require('hono');
const { Swap } = require('../db');
const { CHAIN } = require('../config');
const { parsePagination, parseCursorPagination, paginationMeta } = require('../utils/pagination');
const { ok, err } = require('../utils/response');
const { getPrimaryPool } = require('../utils/primaryPool');

const app = new Hono();

// GET /swaps — query swaps with offset or cursor pagination
app.get('/', async (c) => {
  const pool = c.req.query('pool');
  const token = c.req.query('token');
  const maker = c.req.query('maker');
  const dexType = c.req.query('dexType');
  const from = c.req.query('from');
  const to = c.req.query('to');
  const minVolume = parseFloat(c.req.query('minVolume'));
  const cursorParam = c.req.query('cursor');

  const allPools = c.req.query('allPools') === 'true';

  const filter = { chain: CHAIN };
  if (pool) filter.pool = pool.toLowerCase();
  if (token) {
    const addr = token.toLowerCase();
    // By default, only show swaps from the primary pool for cleaner data.
    // Use ?allPools=true to see swaps from all pools.
    if (!pool && !allPools) {
      const primary = await getPrimaryPool(addr);
      if (primary) {
        filter.pool = primary;
      } else {
        filter.$or = [{ token0: addr }, { token1: addr }];
      }
    } else {
      filter.$or = [{ token0: addr }, { token1: addr }];
    }
  }
  if (maker) filter.maker = maker.toLowerCase();
  if (dexType) filter.dexType = dexType;
  if (from || to) {
    filter.timestamp = {};
    if (from) filter.timestamp.$gte = new Date(from);
    if (to) filter.timestamp.$lte = new Date(to);
  }
  if (!isNaN(minVolume) && minVolume > 0) filter.volumeUsd = { $gte: minVolume };

  // Cursor-based pagination (by _id) for deep pages
  if (cursorParam) {
    const { cursor, limit } = parseCursorPagination(c);
    filter._id = { $lt: cursor };
    const data = await Swap.find(filter).sort({ _id: -1 }).limit(limit + 1)
      .select('-__v').lean();

    const hasMore = data.length > limit;
    if (hasMore) data.pop();
    const nextCursor = data.length ? data[data.length - 1]._id : null;

    return ok(c, data, { cursor: nextCursor, limit, hasMore });
  }

  // Offset pagination — require at least one filter for large collection
  const hasFilter = pool || token || maker || dexType || from || to || (!isNaN(minVolume) && minVolume > 0);
  if (!hasFilter) return err(c, 'At least one filter (pool, token, maker, dexType, from/to, minVolume) is required', 'MISSING_PARAM');

  const { page, limit, skip } = parsePagination(c);

  // Use indexed sort field based on filter
  const sortField = pool ? { timestamp: -1 } : { _id: -1 };

  const [data, total] = await Promise.all([
    Swap.find(filter).sort(sortField).skip(skip).limit(limit)
      .select('-__v').lean(),
    Swap.countDocuments(filter),
  ]);

  return ok(c, data, paginationMeta(total, page, limit));
});

// GET /swaps/recent — latest swaps (optimized, no count)
app.get('/recent', async (c) => {
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit')) || 20));
  const pool = c.req.query('pool');
  const token = c.req.query('token');
  const allPools = c.req.query('allPools') === 'true';

  const filter = { chain: CHAIN };
  if (pool) {
    filter.pool = pool.toLowerCase();
  } else if (token && !allPools) {
    const addr = token.toLowerCase();
    const primary = await getPrimaryPool(addr);
    if (primary) {
      filter.pool = primary;
    } else {
      filter.$or = [{ token0: addr }, { token1: addr }];
    }
  } else if (token) {
    const addr = token.toLowerCase();
    filter.$or = [{ token0: addr }, { token1: addr }];
  }

  // Use pool-specific index when filtering by pool, otherwise _id for speed
  const sortField = filter.pool ? { timestamp: -1 } : { _id: -1 };
  const data = await Swap.find(filter).sort(sortField).limit(limit)
    .select('-__v').lean();

  return ok(c, data);
});

// GET /swaps/volume — aggregated volume
app.get('/volume', async (c) => {
  const token = c.req.query('token');
  const pool = c.req.query('pool');
  const period = c.req.query('period') || '24h';
  const groupBy = c.req.query('groupBy') || 'hour';

  const hours = { '1h': 1, '6h': 6, '24h': 24, '7d': 168, '30d': 720 }[period] || 24;
  const since = new Date(Date.now() - hours * 3600_000);

  const match = { chain: CHAIN, timestamp: { $gte: since }, volumeUsd: { $gt: 0 } };
  if (pool) match.pool = pool.toLowerCase();
  if (token) {
    const addr = token.toLowerCase();
    match.$or = [{ token0: addr }, { token1: addr }];
  }

  const truncUnit = groupBy === 'day' ? 'day' : 'hour';

  const pipeline = [
    { $match: match },
    { $group: {
      _id: { $dateTrunc: { date: '$timestamp', unit: truncUnit } },
      volume: { $sum: '$volumeUsd' },
      swapCount: { $sum: 1 },
    }},
    { $sort: { _id: 1 } },
    { $project: { _id: 0, timestamp: '$_id', volume: 1, swapCount: 1 } },
  ];

  const data = await Swap.aggregate(pipeline);
  return ok(c, data);
});

// GET /swaps/:txHash — all swaps in a transaction
app.get('/:txHash', async (c) => {
  const txHash = c.req.param('txHash').toLowerCase();
  if (!/^0x[a-f0-9]{64}$/.test(txHash)) return err(c, 'Invalid transaction hash', 'INVALID_PARAM');

  const data = await Swap.find({ chain: CHAIN, txHash }).sort({ logIndex: 1 })
    .select('-__v').lean();

  if (!data.length) return err(c, 'No swaps found for this transaction', 'NOT_FOUND', 404);
  return ok(c, data);
});

module.exports = app;
