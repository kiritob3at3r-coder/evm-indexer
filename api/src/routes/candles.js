const { Hono } = require('hono');
const { Candle } = require('../db');
const { CHAIN } = require('../config');
const { MAX_CANDLE_LIMIT } = require('../utils/pagination');
const { ok, err } = require('../utils/response');

const app = new Hono();

// Connect consecutive candles: set each open = previous close.
// This eliminates visual gaps between candles (matching GMGN/DexScreener behavior).
// Candles MUST be sorted by timestamp ascending before calling this.
function connectCandles(candles) {
  for (let i = 1; i < candles.length; i++) {
    const prevClose = candles[i - 1].close;
    candles[i].open = prevClose;
    // Extend high/low to include the new open if needed
    if (prevClose > candles[i].high) candles[i].high = prevClose;
    if (prevClose < candles[i].low) candles[i].low = prevClose;
  }
  return candles;
}

// Ensure candle integrity: no negatives, clamp extreme wicks caused by garbage prices.
// The $max/$min upsert can permanently lock in outlier highs/lows from bad price data.
// Cap wicks at 3x the body range — generous enough for any real move.
function sanitizeCandles(candles) {
  for (const c of candles) {
    c.open = Math.max(0, c.open);
    c.close = Math.max(0, c.close);
    c.high = Math.max(0, c.high);
    c.low = Math.max(0, c.low);

    const bodyHigh = Math.max(c.open, c.close);
    const bodyLow = Math.min(c.open, c.close);

    // Clamp extreme wicks: high should not exceed 1.5x the body top
    if (c.high > bodyHigh * 1.5 && bodyHigh > 0) c.high = bodyHigh;
    // Clamp extreme lows: low should not be below 2/3 of body bottom
    if (bodyLow > 0 && c.low < bodyLow * 0.67) c.low = bodyLow;

    // Standard integrity: high >= body, low <= body
    if (c.high < bodyHigh) c.high = bodyHigh;
    if (c.low > bodyLow) c.low = bodyLow;
  }
  return candles;
}

// GET /candles — OHLCV data
app.get('/', async (c) => {
  const token = c.req.query('token');
  if (!token) return err(c, 'token parameter is required', 'MISSING_PARAM');

  const address = token.toLowerCase();
  const timeframe = c.req.query('timeframe') || '1m';
  const from = c.req.query('from');
  const to = c.req.query('to');
  const limit = Math.min(MAX_CANDLE_LIMIT, Math.max(1, parseInt(c.req.query('limit')) || 500));
  const sort = c.req.query('sort') === 'asc' ? 1 : -1;

  // ETH: always use WETH candles
  const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const ZERO = '0x0000000000000000000000000000000000000000';
  const tokenFilter = (address === WETH || address === ZERO) ? WETH : address;

  const validTf = ['1s', '30s', '1m', '5m', '15m', '1h', '4h', '1d'];
  if (!validTf.includes(timeframe)) {
    return err(c, `Invalid timeframe. Use: ${validTf.join(', ')}`, 'INVALID_PARAM');
  }

  // Direct query for stored timeframes (1s, 1m)
  if (timeframe === '1s' || timeframe === '1m') {
    const filter = { chain: CHAIN, token: tokenFilter, timeframe };
    if (from || to) {
      filter.timestamp = {};
      if (from) filter.timestamp.$gte = new Date(from);
      if (to) filter.timestamp.$lte = new Date(to);
    }
    // Fetch in requested sort direction so limit grabs the correct end,
    // then re-sort ascending for connectCandles before final output.
    const data = await Candle.find(filter).sort({ timestamp: sort }).limit(limit)
      .select('timestamp open high low close volume txCount -_id').lean();
    if (sort === -1) data.reverse(); // back to ascending for connectCandles
    connectCandles(data);
    sanitizeCandles(data);
    if (sort === -1) data.reverse(); // final output in desc
    return ok(c, data);
  }

  // 30s: aggregate from 1s candles
  if (timeframe === '30s') {
    const match = { chain: CHAIN, token: tokenFilter, timeframe: '1s' };
    if (from || to) {
      match.timestamp = {};
      if (from) match.timestamp.$gte = new Date(from);
      if (to) match.timestamp.$lte = new Date(to);
    }
    const pipeline = [
      { $match: match },
      { $sort: { timestamp: 1 } },
      { $group: {
        _id: { $dateTrunc: { date: '$timestamp', unit: 'second', binSize: 30 } },
        open: { $first: '$open' },
        high: { $max: '$high' },
        low: { $min: '$low' },
        close: { $last: '$close' },
        volume: { $sum: '$volume' },
        txCount: { $sum: '$txCount' },
      }},
      { $sort: { _id: sort } },
      { $limit: limit },
      { $project: { _id: 0, timestamp: '$_id', open: 1, high: 1, low: 1, close: 1, volume: 1, txCount: 1 } },
    ];
    const data = await Candle.aggregate(pipeline);
    if (sort === -1) data.reverse(); // back to ascending for connectCandles
    connectCandles(data);
    sanitizeCandles(data);
    if (sort === -1) data.reverse(); // final output in desc
    return ok(c, data);
  }

  // 5m+ : aggregate from 1m candles
  const tfMinutes = { '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1d': 1440 }[timeframe];

  const match = { chain: CHAIN, token: tokenFilter, timeframe: '1m' };
  if (from || to) {
    match.timestamp = {};
    if (from) match.timestamp.$gte = new Date(from);
    if (to) match.timestamp.$lte = new Date(to);
  }

  const pipeline = [
    { $match: match },
    { $sort: { timestamp: 1 } },
    { $group: {
      _id: { $dateTrunc: { date: '$timestamp', unit: 'minute', binSize: tfMinutes } },
      open: { $first: '$open' },
      high: { $max: '$high' },
      low: { $min: '$low' },
      close: { $last: '$close' },
      volume: { $sum: '$volume' },
      txCount: { $sum: '$txCount' },
    }},
    { $sort: { _id: sort } },
    { $limit: limit },
    { $project: { _id: 0, timestamp: '$_id', open: 1, high: 1, low: 1, close: 1, volume: 1, txCount: 1 } },
  ];

  const data = await Candle.aggregate(pipeline);
  if (sort === -1) data.reverse(); // back to ascending for connectCandles
  connectCandles(data);
  sanitizeCandles(data);
  if (sort === -1) data.reverse(); // final output in desc
  return ok(c, data);
});

module.exports = app;
