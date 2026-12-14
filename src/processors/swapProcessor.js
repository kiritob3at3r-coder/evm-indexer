const Swap = require('../db/models/Swap');
const Candle = require('../db/models/Candle');
const Pool = require('../db/models/Pool');
const Token = require('../db/models/Token');
const { chainName, EVENT_TOPICS } = require('../config');
const { decodeLog } = require('../indexer/decoder');
const { getPoolRegistry, getTokenRegistry, resolveUnknownPools, isPrimaryPool } = require('./poolProcessor');
const { resolvePrice, getDecimals, isStablecoin, isWeth } = require('./priceResolver');

/**
 * Process a batch of swap + sync logs.
 * Logs must already be sorted by blockNumber/logIndex and have timestamps attached.
 */
async function processSwapLogs(logs, timestampMap, txSenderMap = {}) {
  const poolRegistry = getPoolRegistry();
  const tokenRegistry = getTokenRegistry();

  // Pre-resolve unknown V2/V3 pools from this batch via multicall
  const unknownPools = new Set();
  for (const log of logs) {
    const topic0 = log.topics[0];
    if (topic0 === EVENT_TOPICS.V2_SWAP || topic0 === EVENT_TOPICS.V3_SWAP || topic0 === EVENT_TOPICS.V2_SYNC) {
      const addr = log.address.toLowerCase();
      if (!poolRegistry.has(addr)) unknownPools.add(addr);
    }
  }
  if (unknownPools.size > 0) {
    await resolveUnknownPools([...unknownPools]);
  }
  const swapDocs = [];
  const candleUpdates = []; // { token, priceUsd, volumeUsd, timestamp }
  const syncUpdates = [];
  const tokenPriceUpdates = new Map(); // token → lastPriceUsd
  let swapCount = 0;

  for (const log of logs) {
    const decoded = decodeLog(log);
    if (!decoded) continue;

    const timestamp = timestampMap[log.blockNumber];
    if (!timestamp) continue;
    const tsDate = new Date(timestamp * 1000);

    // Handle Sync events (V2 reserve updates)
    if (decoded.type === 'v2Sync') {
      const poolAddr = log.address.toLowerCase();
      // Update in-memory registry so buildPrimaryPools uses fresh reserves
      const memPool = poolRegistry.get(poolAddr);
      if (memPool) {
        memPool.reserve0 = decoded.data.reserve0;
        memPool.reserve1 = decoded.data.reserve1;
      }
      syncUpdates.push({
        updateOne: {
          filter: { chain: chainName, address: poolAddr },
          update: {
            $set: {
              reserve0: decoded.data.reserve0,
              reserve1: decoded.data.reserve1,
            },
          },
        },
      });
      continue;
    }

    // Only process swap events
    if (!decoded.type.includes('Swap')) continue;

    // Determine pool address/id and look up tokens
    let poolKey, amount0, amount1, liquidity;

    switch (decoded.type) {
      case 'v2Swap': {
        poolKey = log.address.toLowerCase();
        // V2: net amounts. amount0 = amount0In - amount0Out
        const a0In = BigInt(decoded.data.amount0In);
        const a0Out = BigInt(decoded.data.amount0Out);
        const a1In = BigInt(decoded.data.amount1In);
        const a1Out = BigInt(decoded.data.amount1Out);
        amount0 = (a0In - a0Out).toString();
        amount1 = (a1In - a1Out).toString();
        break;
      }
      case 'v3Swap': {
        poolKey = log.address.toLowerCase();
        amount0 = decoded.data.amount0;
        amount1 = decoded.data.amount1;
        liquidity = decoded.data.liquidity;
        break;
      }
      case 'v4Swap': {
        poolKey = decoded.data.poolId;
        amount0 = decoded.data.amount0;
        amount1 = decoded.data.amount1;
        liquidity = decoded.data.liquidity;
        break;
      }
      default:
        continue;
    }

    // Skip zero-amount swaps (V4 pool init / warm-up events)
    if (amount0 === '0' && amount1 === '0') continue;

    const pool = poolRegistry.get(poolKey);
    if (!pool) continue; // Unknown pool — skip

    const { token0, token1 } = pool;
    const decimals0 = getDecimals(token0, tokenRegistry);
    const decimals1 = getDecimals(token1, tokenRegistry);

    // V3/V4 have sqrtPriceX96 (post-swap pool price) — much more accurate than amount ratios
    const sqrtPriceX96 = decoded.data.sqrtPriceX96 || null;

    const { priceToken0Usd, priceToken1Usd, volumeUsd } = resolvePrice(
      token0, token1, amount0, amount1, decimals0, decimals1, sqrtPriceX96
    );

    swapDocs.push({
      chain: chainName,
      pool: poolKey,
      token0,
      token1,
      dexType: pool.dexType,
      amount0,
      amount1,
      priceToken0Usd,
      priceToken1Usd,
      volumeUsd,
      maker: decoded.data.sender || '',
      txFrom: txSenderMap[log.transactionHash] || '',
      blockNumber: log.blockNumber,
      txHash: log.transactionHash,
      logIndex: log.index,
      timestamp: tsDate,
    });
    swapCount++;

    // Only generate candle data from each token's primary pool.
    // This prevents mixing prices from multiple pools (different fee tiers,
    // different liquidity depths) which creates noisy/spiky candle charts.
    // The primary pool is the ETH/stablecoin-paired pool with the standard fee tier.
    //
    // Queue candle updates for tokens with a resolved price.
    // Validate prices: reject obvious garbage (e.g., WETH at $1M instead of $2K).
    // A price is suspect if it's >10x or <0.1x the token's last known price.
    const lastPrice0 = tokenPriceUpdates.get(token0) || (tokenRegistry.get(token0)?.lastPriceUsd);
    const lastPrice1 = tokenPriceUpdates.get(token1) || (tokenRegistry.get(token1)?.lastPriceUsd);

    const swapKey = `${log.blockNumber}:${log.index}`;
    if (priceToken0Usd > 0 && !isStablecoin(token0) && isPrimaryPool(token0, poolKey)) {
      // Sanity: reject if >10x jump from last known price, AND reject if volume is dust ($0.50)
      const sane = (!lastPrice0 || (priceToken0Usd < lastPrice0 * 10 && priceToken0Usd > lastPrice0 / 10))
        && volumeUsd > 0.5;
      if (sane) {
        candleUpdates.push({ token: token0, priceUsd: priceToken0Usd, volumeUsd, timestamp: tsDate, swapKey });
        if (!isWeth(token0)) tokenPriceUpdates.set(token0, priceToken0Usd);
      }
    }
    if (priceToken1Usd > 0 && !isStablecoin(token1) && isPrimaryPool(token1, poolKey)) {
      const sane = (!lastPrice1 || (priceToken1Usd < lastPrice1 * 10 && priceToken1Usd > lastPrice1 / 10))
        && volumeUsd > 0.5;
      if (sane) {
        candleUpdates.push({ token: token1, priceUsd: priceToken1Usd, volumeUsd, timestamp: tsDate, swapKey });
        if (!isWeth(token1)) tokenPriceUpdates.set(token1, priceToken1Usd);
      }
    }

    // Update liquidity on pool for V3/V4
    if (liquidity && (pool.dexType === 'v3' || pool.dexType === 'v4')) {
      pool.liquidity = liquidity; // update in-memory registry too
      syncUpdates.push({
        updateOne: {
          filter: { chain: chainName, address: poolKey },
          update: { $set: { liquidity } },
        },
      });
    }
  }

  // Bulk write swaps — track if any were actually new
  let hasNewSwaps = true;
  if (swapDocs.length > 0) {
    try {
      const result = await Swap.bulkWrite(
        swapDocs.map(s => ({
          updateOne: {
            filter: { chain: s.chain, blockNumber: s.blockNumber, logIndex: s.logIndex },
            update: { $setOnInsert: s },
            upsert: true,
          },
        })),
        { ordered: false }
      );
      // If no new swaps were inserted (all duplicates from reprocessing), skip candle updates
      // to prevent volume doubling via $inc on reprocess
      hasNewSwaps = result.upsertedCount > 0;
    } catch (err) {
      if (!err.message.includes('duplicate key')) throw err;
    }
  }

  // Bulk write sync/liquidity updates
  if (syncUpdates.length > 0) {
    await Pool.bulkWrite(syncUpdates, { ordered: false });
  }

  // Upsert candles — skip entirely if all swaps were already in DB (reprocessing)
  if (candleUpdates.length > 0 && hasNewSwaps) {
    await upsertCandles(candleUpdates);
  }

  // Update token lastPriceUsd
  if (tokenPriceUpdates.size > 0) {
    const tokenOps = [];
    for (const [addr, price] of tokenPriceUpdates) {
      tokenOps.push({
        updateOne: {
          filter: { chain: chainName, address: addr },
          update: { $set: { lastPriceUsd: price, lastUpdated: new Date() } },
        },
      });
    }
    await Token.bulkWrite(tokenOps, { ordered: false });
  }

  return swapCount;
}

/**
 * Upsert 1-second + 1-minute candles from swap data.
 * Pre-aggregates updates by (token, bucket) to reduce DB ops.
 */
async function upsertCandles(updates) {
  const agg1s = new Map();
  const agg1m = new Map();

  for (const { token, priceUsd, volumeUsd, timestamp } of updates) {
    // 1-second bucket
    const bucket1s = Math.floor(timestamp.getTime() / 1000) * 1000;
    const key1s = `${token}|${bucket1s}`;
    if (!agg1s.has(key1s)) {
      agg1s.set(key1s, {
        token, bucketMs: bucket1s,
        open: priceUsd, high: priceUsd, low: priceUsd, close: priceUsd,
        volume: volumeUsd, txCount: 1,
      });
    } else {
      const c = agg1s.get(key1s);
      c.high = Math.max(c.high, priceUsd);
      c.low = Math.min(c.low, priceUsd);
      c.close = priceUsd;
      c.volume += volumeUsd;
      c.txCount++;
    }

    // 1-minute bucket
    const bucket1m = Math.floor(timestamp.getTime() / 60000) * 60000;
    const key1m = `${token}|${bucket1m}`;
    if (!agg1m.has(key1m)) {
      agg1m.set(key1m, {
        token, bucketMs: bucket1m,
        open: priceUsd, high: priceUsd, low: priceUsd, close: priceUsd,
        volume: volumeUsd, txCount: 1,
      });
    } else {
      const c = agg1m.get(key1m);
      c.high = Math.max(c.high, priceUsd);
      c.low = Math.min(c.low, priceUsd);
      c.close = priceUsd;
      c.volume += volumeUsd;
      c.txCount++;
    }
  }

  const ops = [];

  for (const c of agg1s.values()) {
    const bucket = new Date(c.bucketMs);
    ops.push({
      updateOne: {
        filter: { chain: chainName, token: c.token, timeframe: '1s', timestamp: bucket },
        update: {
          $setOnInsert: { chain: chainName, token: c.token, timeframe: '1s', timestamp: bucket, open: c.open },
          $set: { close: c.close },
          $max: { high: c.high },
          $min: { low: c.low },
          $inc: { volume: c.volume, txCount: c.txCount },
        },
        upsert: true,
      },
    });
  }

  for (const c of agg1m.values()) {
    const bucket = new Date(c.bucketMs);
    ops.push({
      updateOne: {
        filter: { chain: chainName, token: c.token, timeframe: '1m', timestamp: bucket },
        update: {
          $setOnInsert: { chain: chainName, token: c.token, timeframe: '1m', timestamp: bucket, open: c.open },
          $set: { close: c.close },
          $max: { high: c.high },
          $min: { low: c.low },
          $inc: { volume: c.volume, txCount: c.txCount },
        },
        upsert: true,
      },
    });
  }

  if (ops.length > 0) {
    await Candle.bulkWrite(ops, { ordered: false });
  }
}

module.exports = { processSwapLogs };
