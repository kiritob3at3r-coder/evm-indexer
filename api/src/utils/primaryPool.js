const { Pool } = require('../db');
const { CHAIN } = require('../config');

// WETH and stablecoins — same as indexer's priceResolver
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const ZERO = '0x0000000000000000000000000000000000000000';
const STABLES = new Set([
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
  '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
  '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
]);

function isRef(addr) {
  return addr === WETH || addr === ZERO || STABLES.has(addr);
}

// LRU cache: token → poolAddress (TTL 5 min)
const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

/**
 * Find the primary (best) pool for a token.
 * Criteria: has liquidity, paired with ETH/stablecoin, fee tier, deterministic tiebreak.
 * Returns the pool address string, or null if no suitable pool.
 */
async function getPrimaryPool(token) {
  const addr = token.toLowerCase();
  const cached = cache.get(addr);
  if (cached && Date.now() - cached.ts < CACHE_TTL) return cached.pool;

  const pools = await Pool.find({
    chain: CHAIN,
    $or: [{ token0: addr }, { token1: addr }],
    fee: { $lte: 1000000 },
  }).select('address token0 token1 fee dexType liquidity reserve0 reserve1').lean();

  if (pools.length === 0) {
    cache.set(addr, { pool: null, ts: Date.now() });
    return null;
  }

  // Score each pool
  const scored = pools.map(p => {
    const other = p.token0 === addr ? p.token1 : p.token0;
    const pairedRef = isRef(other);
    let score = pairedRef ? 1000 : 0;

    // Pools with non-zero liquidity/reserves get a massive bonus
    // V3/V4 use `liquidity`, V2 uses `reserve0`/`reserve1`
    const liq = BigInt(p.liquidity || '0');
    const res0 = BigInt(p.reserve0 || '0');
    const res1 = BigInt(p.reserve1 || '0');
    const hasLiquidity = liq > 0n || res0 > 0n || res1 > 0n;
    if (hasLiquidity) score += 500;

    // Fee scoring — standard fee tiers score highest regardless of dexType
    const fee = p.fee || 3000;
    if (fee === 3000) score += 100;
    else if (fee === 500) score += 90;
    else if (fee === 10000) score += 80;
    else if (fee === 100) score += 70;
    else if (fee <= 50000) score += 60;
    else score += 10; // extreme fee pools (>50000) score very low

    // Liquidity magnitude bonus — strongly prefer pools with more liquidity
    const liqMag = liq > 0n ? Number(liq.toString().length) : res0 > 0n ? Number(res0.toString().length) : 0;
    if (liqMag >= 18) score += 200;       // very deep liquidity
    else if (liqMag >= 15) score += 100;  // moderate liquidity
    return { pool: p.address, score };
  });

  scored.sort((a, b) => b.score - a.score || a.pool.localeCompare(b.pool));
  const best = scored[0].pool;

  cache.set(addr, { pool: best, ts: Date.now() });
  return best;
}

module.exports = { getPrimaryPool };
