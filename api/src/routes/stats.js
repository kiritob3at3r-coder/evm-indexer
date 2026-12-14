const { Hono } = require('hono');
const { Token, Pool, Swap, IndexerState } = require('../db');
const { CHAIN } = require('../config');
const { ok } = require('../utils/response');

const app = new Hono();

// GET /stats — overview counts
app.get('/', async (c) => {
  const [pools, tokens, swaps, volume24h, latestState] = await Promise.all([
    Pool.countDocuments({ chain: CHAIN }),
    Token.countDocuments({ chain: CHAIN }),
    Swap.countDocuments({ chain: CHAIN }),
    Swap.aggregate([
      { $match: { chain: CHAIN, timestamp: { $gte: new Date(Date.now() - 86400_000) }, volumeUsd: { $gt: 0 } } },
      { $group: { _id: null, total: { $sum: '$volumeUsd' } } },
    ]),
    IndexerState.findOne({ chain: CHAIN, stage: 'realtime' }).select('lastBlock updatedAt').lean(),
  ]);

  return ok(c, {
    chain: CHAIN,
    pools,
    tokens,
    swaps,
    volume24hUsd: volume24h[0]?.total || 0,
    latestBlock: latestState?.lastBlock || 0,
    lastUpdated: latestState?.updatedAt || null,
  });
});

// GET /stats/indexer — stage progress
app.get('/indexer', async (c) => {
  const states = await IndexerState.find({ chain: CHAIN }).lean();
  return ok(c, states);
});

// GET /stats/dex — per-DEX breakdown
app.get('/dex', async (c) => {
  const pipeline = [
    { $match: { chain: CHAIN } },
    { $group: {
      _id: { dexName: '$dexName', dexType: '$dexType' },
      poolCount: { $sum: 1 },
      avgLiquidityUsd: { $avg: '$liquidityUsd' },
      totalLiquidityUsd: { $sum: '$liquidityUsd' },
    }},
    { $sort: { totalLiquidityUsd: -1 } },
    { $project: {
      _id: 0,
      dexName: '$_id.dexName',
      dexType: '$_id.dexType',
      poolCount: 1,
      avgLiquidityUsd: 1,
      totalLiquidityUsd: 1,
    }},
  ];

  const data = await Pool.aggregate(pipeline);
  return ok(c, data);
});

module.exports = app;
