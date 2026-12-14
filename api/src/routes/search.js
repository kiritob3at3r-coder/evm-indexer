const { Hono } = require('hono');
const { Token, Pool } = require('../db');
const { CHAIN } = require('../config');
const { ok, err } = require('../utils/response');

// WETH + stablecoins — used to identify the "interesting" token in a pair
const REF_TOKENS = new Set([
  '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', // WETH
  '0x0000000000000000000000000000000000000000', // Native ETH (V4)
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
  '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
  '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
]);

const app = new Hono();

// GET /search — multi-resource search
app.get('/', async (c) => {
  const q = c.req.query('q');
  if (!q) return err(c, 'q parameter is required', 'MISSING_PARAM');

  const type = c.req.query('type') || 'all';
  const limit = Math.min(50, Math.max(1, parseInt(c.req.query('limit')) || 10));
  const isAddress = /^0x[a-fA-F0-9]{40}$/i.test(q);
  const isHex = /^0x[a-fA-F0-9]+$/i.test(q); // V4 pool IDs are longer hex

  const results = {};

  if (type === 'all' || type === 'token') {
    if (isAddress) {
      const addr = q.toLowerCase();
      const token = await Token.findOne({ chain: CHAIN, address: addr }).lean();
      if (token) {
        results.tokens = [token];
      } else {
        // Not a token — check if it's a V2/V3 pair address
        const pool = await Pool.findOne({ chain: CHAIN, address: addr }).lean();
        if (pool) {
          // Resolve to the non-reference token in the pair
          const interesting = REF_TOKENS.has(pool.token0) ? pool.token1 : pool.token0;
          const resolved = await Token.findOne({ chain: CHAIN, address: interesting }).lean();
          results.tokens = resolved ? [resolved] : [];
        } else {
          results.tokens = [];
        }
      }
    } else if (isHex && q.length > 42) {
      // Looks like a V4 pool ID (bytes32 hex) — resolve to token
      const pool = await Pool.findOne({ chain: CHAIN, address: q.toLowerCase() }).lean();
      if (pool) {
        const interesting = REF_TOKENS.has(pool.token0) ? pool.token1 : pool.token0;
        const resolved = await Token.findOne({ chain: CHAIN, address: interesting }).lean();
        results.tokens = resolved ? [resolved] : [];
      } else {
        results.tokens = [];
      }
    } else {
      const regex = new RegExp(q, 'i');
      results.tokens = await Token.find({
        chain: CHAIN,
        $or: [{ name: regex }, { symbol: regex }],
      }).sort({ poolCount: -1 }).limit(limit).lean();
    }
  }

  if (type === 'all' || type === 'pool') {
    if (isAddress) {
      // Search as pool address or as token in pool
      const addr = q.toLowerCase();
      const [byAddr, byToken] = await Promise.all([
        Pool.findOne({ chain: CHAIN, address: addr }).lean(),
        Pool.find({ chain: CHAIN, $or: [{ token0: addr }, { token1: addr }] })
          .sort({ liquidityUsd: -1 }).limit(limit).lean(),
      ]);
      const poolMap = new Map();
      if (byAddr) poolMap.set(byAddr.address, byAddr);
      for (const p of byToken) poolMap.set(p.address, p);
      results.pools = [...poolMap.values()];
    } else {
      results.pools = [];
    }
  }

  return ok(c, results);
});

module.exports = app;
