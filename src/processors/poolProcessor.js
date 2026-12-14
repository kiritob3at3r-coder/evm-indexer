const Pool = require('../db/models/Pool');
const Token = require('../db/models/Token');
const { chainConfig, chainName } = require('../config');
const { batchTokenMetadata, batchPoolTokens } = require('../utils/multicall');
const { decodeLog } = require('../indexer/decoder');
const { isReferenceToken, isStablecoin, isWeth } = require('./priceResolver');

// In-memory pool registry: address/poolId → { token0, token1, dexType, ... }
const poolRegistry = new Map();
// In-memory token registry: address → { decimals, symbol, name, ... }
const tokenRegistry = new Map();
// Primary pool per token: token → poolAddress (the "best" pool for candle data)
const tokenPrimaryPool = new Map();

/**
 * Load existing pools and tokens from DB into memory registries.
 */
async function loadRegistries() {
  const pools = await Pool.find({ chain: chainName }).lean();
  for (const p of pools) {
    poolRegistry.set(p.address, {
      token0: p.token0,
      token1: p.token1,
      dexType: p.dexType,
      dexName: p.dexName,
      fee: p.fee,
      liquidity: p.liquidity || '0',
      reserve0: p.reserve0 || '0',
      reserve1: p.reserve1 || '0',
    });
  }

  const tokens = await Token.find({ chain: chainName }).lean();
  for (const t of tokens) {
    tokenRegistry.set(t.address, {
      name: t.name,
      symbol: t.symbol,
      decimals: t.decimals,
      totalSupply: t.totalSupply,
      isReference: t.isReference,
    });
  }

  // Ensure reference tokens are in the registry
  for (const [addr, info] of Object.entries(chainConfig.referenceTokens)) {
    const lower = addr.toLowerCase();
    if (!tokenRegistry.has(lower)) {
      tokenRegistry.set(lower, {
        name: info.symbol,
        symbol: info.symbol,
        decimals: info.decimals,
        totalSupply: '0',
        isReference: true,
      });
    }
  }

  buildPrimaryPools();
  console.log(`[PoolProcessor] Loaded ${poolRegistry.size} pools, ${tokenRegistry.size} tokens, ${tokenPrimaryPool.size} primary pools from DB`);
}

/**
 * Build the primary pool map: for each non-reference token, pick the single
 * best pool for candle/price data.
 *
 * Selection criteria (in priority order):
 *   1. Paired with ETH/WETH or stablecoin (resolvable to USD)
 *   2. Standard fee tier (prefer 3000, then 500, 10000, 100)
 *   3. Pool has non-zero liquidity/reserves
 *   4. Deterministic tiebreak on pool address (stable across restarts)
 */
function buildPrimaryPools() {
  // Collect candidate pools per token
  const candidates = new Map(); // token → [{ pool, fee, score }]

  for (const [addr, pool] of poolRegistry) {
    const { token0, token1, fee, dexType, liquidity, reserve0, reserve1 } = pool;
    // Skip extreme-fee pools: >10000 for V2/V3, >100000 (10%) for V4
    if (dexType !== 'v4' && (fee || 0) > 10000) continue;
    if (dexType === 'v4' && (fee || 0) > 100000) continue;

    // For each non-reference side of the pair, record this pool as a candidate
    const sides = [
      { token: token0, other: token1 },
      { token: token1, other: token0 },
    ];
    for (const { token, other } of sides) {
      if (isWeth(token) || isStablecoin(token)) continue; // skip reference tokens
      const pairedRef = isWeth(other) || isStablecoin(other);
      // Score: higher is better
      // +1000 if paired with ETH/stablecoin (can resolve USD)
      // +500 if pool has non-zero liquidity/reserves (strongly prefer active pools)
      // +fee-proximity-to-3000 score (0-100 range)
      // +300/200/0 dexType preference (V2 > V3 > V4 for price reliability)
      let score = pairedRef ? 1000 : 0;
      // V3/V4 use `liquidity`, V2 uses `reserve0`/`reserve1`
      const liq = BigInt(liquidity || '0');
      const res0 = BigInt(reserve0 || '0');
      const res1 = BigInt(reserve1 || '0');
      const hasLiquidity = liq > 0n || res0 > 0n || res1 > 0n;
      if (hasLiquidity) score += 500;
      // Fee scoring — standard fee tiers score highest regardless of dexType
      const feeVal = fee || 3000;
      if (feeVal === 3000) score += 100;
      else if (feeVal === 500) score += 90;
      else if (feeVal === 10000) score += 80;
      else if (feeVal === 100) score += 70;
      else if (feeVal <= 50000) score += 60;
      else score += 10; // extreme fee pools (>50000) score very low

      // DEX type preference: V2/V3 are more reliable for candle/price data
      if (dexType === 'v2') score += 300;
      else if (dexType === 'v3') score += 200;

      // Liquidity magnitude bonus — strongly prefer pools with more liquidity
      const liqVal = liq > 0n ? liq : res0 > 0n ? res0 : 0n;
      const liqMag = liqVal > 0n ? liqVal.toString().length : 0;
      if (liqMag >= 18) score += 200;       // very deep liquidity
      else if (liqMag >= 15) score += 100;  // moderate liquidity

      if (!candidates.has(token)) candidates.set(token, []);
      candidates.get(token).push({ pool: addr, score });
    }
  }

  tokenPrimaryPool.clear();
  for (const [token, pools] of candidates) {
    // Sort by score desc, then pool address for deterministic tiebreak
    pools.sort((a, b) => b.score - a.score || a.pool.localeCompare(b.pool));
    tokenPrimaryPool.set(token, pools[0].pool);
  }
}

/**
 * Check if a pool is the primary pool for a given token.
 */
function isPrimaryPool(token, poolKey) {
  const primary = tokenPrimaryPool.get(token);
  // If no primary pool recorded (new token), allow any pool
  return !primary || primary === poolKey;
}

/**
 * Process a batch of pool creation logs.
 * Returns count of new pools discovered.
 */
async function processPoolLogs(logs, blockNumber) {
  const newPools = [];
  const newTokenAddresses = new Set();

  for (const log of logs) {
    const decoded = decodeLog(log);
    if (!decoded) continue;

    let poolDoc;
    switch (decoded.type) {
      case 'v2PairCreated': {
        const { token0, token1, pair } = decoded.data;
        if (poolRegistry.has(pair)) continue;
        // Identify factory → dexName
        const factory = log.address.toLowerCase();
        const factoryInfo = chainConfig.factories[factory] || chainConfig.factories[log.address] || {};
        poolDoc = {
          chain: chainName,
          address: pair,
          token0,
          token1,
          dexType: 'v2',
          dexName: factoryInfo.name || 'unknown',
          fee: 3000, // V2 is always 0.3%
          createdBlock: log.blockNumber,
        };
        break;
      }

      case 'v3PoolCreated': {
        const { token0, token1, fee, tickSpacing, pool } = decoded.data;
        if (poolRegistry.has(pool)) continue;
        const factory = log.address.toLowerCase();
        const factoryInfo = chainConfig.factories[factory] || chainConfig.factories[log.address] || {};
        poolDoc = {
          chain: chainName,
          address: pool,
          token0,
          token1,
          dexType: 'v3',
          dexName: factoryInfo.name || 'unknown',
          fee,
          tickSpacing,
          createdBlock: log.blockNumber,
        };
        break;
      }

      case 'v4Initialize': {
        const { poolId, currency0, currency1, fee, tickSpacing, hooks } = decoded.data;
        if (poolRegistry.has(poolId)) continue;
        poolDoc = {
          chain: chainName,
          address: poolId,
          contractAddress: chainConfig.v4PoolManager.toLowerCase(),
          token0: currency0,
          token1: currency1,
          dexType: 'v4',
          dexName: 'uniswap',
          fee,
          tickSpacing,
          hooks,
          createdBlock: log.blockNumber,
        };
        break;
      }

      default:
        continue;
    }

    // Track new token addresses for metadata fetch
    if (!tokenRegistry.has(poolDoc.token0)) newTokenAddresses.add(poolDoc.token0);
    if (!tokenRegistry.has(poolDoc.token1)) newTokenAddresses.add(poolDoc.token1);

    // Add to in-memory registry
    poolRegistry.set(poolDoc.address, {
      token0: poolDoc.token0,
      token1: poolDoc.token1,
      dexType: poolDoc.dexType,
      dexName: poolDoc.dexName,
      fee: poolDoc.fee,
      liquidity: '0',
    });

    newPools.push(poolDoc);
  }

  // Bulk upsert pools
  if (newPools.length > 0) {
    const ops = newPools.map(p => ({
      updateOne: {
        filter: { chain: p.chain, address: p.address },
        update: { $setOnInsert: p },
        upsert: true,
      },
    }));
    await Pool.bulkWrite(ops, { ordered: false });
  }

  // Fetch metadata for new tokens
  if (newTokenAddresses.size > 0) {
    await fetchAndStoreTokenMetadata([...newTokenAddresses], blockNumber);
  }

  // Rebuild primary pool map when new pools are added
  if (newPools.length > 0) buildPrimaryPools();

  return newPools.length;
}

/**
 * Fetch token metadata via multicall and store in DB + registry.
 */
async function fetchAndStoreTokenMetadata(addresses, blockNumber) {
  const metadata = await batchTokenMetadata(addresses);

  const tokenDocs = [];
  for (const addr of addresses) {
    const lower = addr.toLowerCase();
    const meta = metadata[lower] || { name: '', symbol: '', decimals: 18, totalSupply: '0' };
    const isRef = isReferenceToken(lower);

    // Override decimals for known reference tokens
    const refInfo = chainConfig.referenceTokens[lower] ||
                    chainConfig.referenceTokens[addr];
    if (refInfo) {
      meta.decimals = refInfo.decimals;
      meta.symbol = meta.symbol || refInfo.symbol;
      meta.name = meta.name || refInfo.symbol;
    }

    tokenRegistry.set(lower, {
      name: meta.name,
      symbol: meta.symbol,
      decimals: meta.decimals,
      totalSupply: meta.totalSupply,
      isReference: isRef,
    });

    tokenDocs.push({
      updateOne: {
        filter: { chain: chainName, address: lower },
        update: {
          $setOnInsert: {
            chain: chainName,
            address: lower,
            name: meta.name,
            symbol: meta.symbol,
            decimals: meta.decimals,
            totalSupply: meta.totalSupply,
            firstSeenBlock: blockNumber,
            isReference: isRef,
            lastUpdated: new Date(),
          },
          $inc: { poolCount: 1 },
        },
        upsert: true,
      },
    });
  }

  if (tokenDocs.length > 0) {
    await Token.bulkWrite(tokenDocs, { ordered: false });
  }
}

/**
 * Resolve pools not discovered during Stage 1 (created before START_BLOCK).
 * Fetches token0/token1/fee via multicall on the pool contracts.
 * Only works for V2/V3 pools (V4 pools can't be reverse-looked-up).
 */
async function resolveUnknownPools(addresses) {
  if (addresses.length === 0) return 0;

  const poolData = await batchPoolTokens(addresses);
  const newPools = [];
  const newTokenAddresses = new Set();

  for (const [addr, data] of Object.entries(poolData)) {
    if (!data.token0 || !data.token1) continue;

    const dexType = data.fee !== null ? 'v3' : 'v2';
    const poolInfo = {
      token0: data.token0,
      token1: data.token1,
      dexType,
      dexName: 'unknown',
      fee: data.fee || 3000,
    };

    poolRegistry.set(addr, poolInfo);

    if (!tokenRegistry.has(data.token0)) newTokenAddresses.add(data.token0);
    if (!tokenRegistry.has(data.token1)) newTokenAddresses.add(data.token1);

    newPools.push({
      chain: chainName,
      address: addr,
      token0: data.token0,
      token1: data.token1,
      dexType,
      dexName: 'unknown',
      fee: data.fee || (dexType === 'v2' ? 3000 : 0),
      createdBlock: 0,
    });
  }

  // Bulk upsert pools to DB
  if (newPools.length > 0) {
    const ops = newPools.map(p => ({
      updateOne: {
        filter: { chain: p.chain, address: p.address },
        update: { $setOnInsert: p },
        upsert: true,
      },
    }));
    await Pool.bulkWrite(ops, { ordered: false });
  }

  // Fetch metadata for new tokens
  if (newTokenAddresses.size > 0) {
    await fetchAndStoreTokenMetadata([...newTokenAddresses], 0);
  }

  if (newPools.length > 0) buildPrimaryPools();

  return newPools.length;
}

function getPoolRegistry() {
  return poolRegistry;
}

function getTokenRegistry() {
  return tokenRegistry;
}

module.exports = {
  loadRegistries,
  processPoolLogs,
  resolveUnknownPools,
  getPoolRegistry,
  getTokenRegistry,
  isPrimaryPool,
};
