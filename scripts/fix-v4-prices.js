/**
 * Backfill script: Fix V4 swap prices and candles.
 *
 * Problem: V4 pools use native ETH (0x000...0) instead of WETH, so the price
 * resolver couldn't resolve USD prices for ETH/TOKEN V4 pairs.
 *
 * This script:
 * 1. Deletes zero-amount V4 swaps (pool init noise)
 * 2. Recomputes prices for V4 swaps that have amount data but priceUsd=0
 * 3. Rebuilds candles for affected tokens
 *
 * Safe: only updates existing docs, never deletes real swap data.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const Swap = require('../src/db/models/Swap');
const Candle = require('../src/db/models/Candle');
const Token = require('../src/db/models/Token');
const Pool = require('../src/db/models/Pool');

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/evmIndexer';
const CHAIN = 'ethereum';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';

const stablecoins = new Set([
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
  '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
  '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
]);

function isStablecoin(addr) { return stablecoins.has(addr); }
function isWeth(addr) { return addr === WETH || addr === ZERO_ADDRESS; }

// We need a running ETH/USD price. Fetch from recent WETH/USDC swaps.
let ethUsdPrice = 0;

function resolvePrice(token0, token1, amount0, amount1, decimals0, decimals1) {
  const amt0 = Math.abs(Number(amount0)) / (10 ** decimals0);
  const amt1 = Math.abs(Number(amount1)) / (10 ** decimals1);

  if (amt0 === 0 || amt1 === 0) return { priceToken0Usd: 0, priceToken1Usd: 0, volumeUsd: 0 };

  const price0in1 = amt1 / amt0;
  const price1in0 = amt0 / amt1;

  let priceToken0Usd = 0, priceToken1Usd = 0, volumeUsd = 0;

  if (isWeth(token0) && isStablecoin(token1)) {
    ethUsdPrice = price0in1;
    priceToken0Usd = ethUsdPrice; priceToken1Usd = 1; volumeUsd = amt1;
  } else if (isWeth(token1) && isStablecoin(token0)) {
    ethUsdPrice = price1in0;
    priceToken0Usd = 1; priceToken1Usd = ethUsdPrice; volumeUsd = amt0;
  } else if (isStablecoin(token0) && isStablecoin(token1)) {
    priceToken0Usd = 1; priceToken1Usd = 1; volumeUsd = amt0;
  } else if (isWeth(token0) && ethUsdPrice > 0) {
    priceToken0Usd = ethUsdPrice; priceToken1Usd = price1in0 * ethUsdPrice; volumeUsd = amt0 * ethUsdPrice;
  } else if (isWeth(token1) && ethUsdPrice > 0) {
    priceToken1Usd = ethUsdPrice; priceToken0Usd = price0in1 * ethUsdPrice; volumeUsd = amt1 * ethUsdPrice;
  } else if (isStablecoin(token0)) {
    priceToken0Usd = 1; priceToken1Usd = price1in0; volumeUsd = amt0;
  } else if (isStablecoin(token1)) {
    priceToken1Usd = 1; priceToken0Usd = price0in1; volumeUsd = amt1;
  }

  return { priceToken0Usd, priceToken1Usd, volumeUsd };
}

async function main() {
  await mongoose.connect(MONGODB_URI);
  console.log('[Fix V4] Connected to MongoDB');

  // Step 1: Delete zero-amount V4 swaps
  console.log('\n[Step 1] Deleting zero-amount V4 swaps (pool init noise)...');
  const delResult = await Swap.deleteMany({
    chain: CHAIN, dexType: 'v4', amount0: '0', amount1: '0',
  });
  console.log(`  Deleted ${delResult.deletedCount} zero-amount V4 swaps`);

  // Step 2: Bootstrap ETH/USD price from a recent WETH/stablecoin swap
  console.log('\n[Step 2] Bootstrapping ETH/USD price...');
  const ethSwap = await Swap.findOne({
    chain: CHAIN, dexType: { $in: ['v3', 'v2'] },
    token0: WETH, token1: { $in: [...stablecoins] },
    volumeUsd: { $gt: 100 },
  }).sort({ _id: -1 }).lean();

  if (ethSwap && ethSwap.priceToken0Usd > 0) {
    ethUsdPrice = ethSwap.priceToken0Usd;
  } else {
    ethUsdPrice = 2400; // fallback
  }
  console.log(`  ETH/USD price: $${ethUsdPrice.toFixed(2)}`);

  // Step 3: Build token decimals cache
  console.log('\n[Step 3] Building token decimals cache...');
  const allTokens = await Token.find({ chain: CHAIN }).select('address decimals').lean();
  const decimalsMap = new Map();
  for (const t of allTokens) decimalsMap.set(t.address, t.decimals);
  console.log(`  Cached ${decimalsMap.size} token decimals`);

  // Step 4: Find V4 swaps that need price fixing
  console.log('\n[Step 4] Finding V4 swaps needing price fix...');
  const needsFix = await Swap.countDocuments({
    chain: CHAIN, dexType: 'v4', volumeUsd: 0,
    amount0: { $ne: '0' },
  });
  console.log(`  Found ${needsFix} V4 swaps with zero price but non-zero amounts`);

  // Step 5: Process in batches of 5000
  console.log('\n[Step 5] Recomputing prices...');
  const BATCH = 5000;
  let processed = 0;
  let fixed = 0;
  let candleUpdates = [];
  const tokenPriceUpdates = new Map();
  let lastId = null;

  while (true) {
    const filter = {
      chain: CHAIN, dexType: 'v4', volumeUsd: 0,
      amount0: { $ne: '0' },
    };
    if (lastId) filter._id = { $gt: lastId };

    const batch = await Swap.find(filter)
      .sort({ _id: 1 }).limit(BATCH)
      .select('_id token0 token1 amount0 amount1 timestamp')
      .lean();

    if (batch.length === 0) break;
    lastId = batch[batch.length - 1]._id;

    const ops = [];
    for (const s of batch) {
      const dec0 = decimalsMap.get(s.token0) ?? 18;
      const dec1 = decimalsMap.get(s.token1) ?? 18;

      // Maintain running ETH price from WETH/stablecoin V4 swaps
      const { priceToken0Usd, priceToken1Usd, volumeUsd } = resolvePrice(
        s.token0, s.token1, s.amount0, s.amount1, dec0, dec1
      );

      if (volumeUsd > 0) {
        ops.push({
          updateOne: {
            filter: { _id: s._id },
            update: { $set: { priceToken0Usd, priceToken1Usd, volumeUsd } },
          },
        });
        fixed++;

        // Queue candle updates
        if (priceToken0Usd > 0 && !isStablecoin(s.token0) && !isWeth(s.token0)) {
          candleUpdates.push({ token: s.token0, priceUsd: priceToken0Usd, volumeUsd, timestamp: s.timestamp });
          tokenPriceUpdates.set(s.token0, priceToken0Usd);
        }
        if (priceToken1Usd > 0 && !isStablecoin(s.token1) && !isWeth(s.token1)) {
          candleUpdates.push({ token: s.token1, priceUsd: priceToken1Usd, volumeUsd, timestamp: s.timestamp });
          tokenPriceUpdates.set(s.token1, priceToken1Usd);
        }
      }
    }

    if (ops.length > 0) {
      await Swap.bulkWrite(ops, { ordered: false });
    }

    processed += batch.length;
    if (processed % 20000 === 0 || batch.length < BATCH) {
      console.log(`  Processed ${processed}/${needsFix}, fixed ${fixed}, candle updates queued: ${candleUpdates.length}`);
    }

    // Flush candle updates every 50k to avoid memory buildup
    if (candleUpdates.length >= 50000) {
      await upsertCandles(candleUpdates);
      candleUpdates = [];
    }
  }

  // Step 6: Flush remaining candles
  if (candleUpdates.length > 0) {
    console.log(`\n[Step 6] Writing ${candleUpdates.length} candle updates...`);
    await upsertCandles(candleUpdates);
  }

  // Step 7: Update token lastPriceUsd
  if (tokenPriceUpdates.size > 0) {
    console.log(`\n[Step 7] Updating ${tokenPriceUpdates.size} token prices...`);
    const tokenOps = [];
    for (const [addr, price] of tokenPriceUpdates) {
      tokenOps.push({
        updateOne: {
          filter: { chain: CHAIN, address: addr },
          update: { $set: { lastPriceUsd: price, lastUpdated: new Date() } },
        },
      });
    }
    await Token.bulkWrite(tokenOps, { ordered: false });
  }

  console.log('\n[Fix V4] Done!');
  console.log(`  Zero swaps deleted: ${delResult.deletedCount}`);
  console.log(`  Prices fixed: ${fixed}`);
  console.log(`  Tokens updated: ${tokenPriceUpdates.size}`);

  process.exit(0);
}

async function upsertCandles(updates) {
  const agg = new Map();
  for (const { token, priceUsd, volumeUsd, timestamp } of updates) {
    const ts = new Date(timestamp);
    const bucketMs = Math.floor(ts.getTime() / 60000) * 60000;
    const key = `${token}|${bucketMs}`;
    if (!agg.has(key)) {
      agg.set(key, { token, bucketMs, open: priceUsd, high: priceUsd, low: priceUsd, close: priceUsd, volume: volumeUsd, txCount: 1 });
    } else {
      const c = agg.get(key);
      c.high = Math.max(c.high, priceUsd);
      c.low = Math.min(c.low, priceUsd);
      c.close = priceUsd;
      c.volume += volumeUsd;
      c.txCount++;
    }
  }

  const ops = [];
  for (const c of agg.values()) {
    const bucket = new Date(c.bucketMs);
    ops.push({
      updateOne: {
        filter: { chain: CHAIN, token: c.token, timeframe: '1m', timestamp: bucket },
        update: {
          $setOnInsert: { chain: CHAIN, token: c.token, timeframe: '1m', timestamp: bucket, open: c.open },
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
    // Batch in chunks of 5000
    for (let i = 0; i < ops.length; i += 5000) {
      await Candle.bulkWrite(ops.slice(i, i + 5000), { ordered: false });
    }
    console.log(`  Wrote ${agg.size} candle buckets`);
  }
}

main().catch(e => { console.error('[FATAL]', e); process.exit(1); });
