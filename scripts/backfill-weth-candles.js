/**
 * Backfill WETH candles from existing swap data.
 * WETH was previously excluded from candle generation as a reference token.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const Swap = require('../src/db/models/Swap');
const Candle = require('../src/db/models/Candle');

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/evmIndexer';
const CHAIN = 'ethereum';
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const ZERO = '0x0000000000000000000000000000000000000000';
const BATCH = 10000;

async function main() {
  await mongoose.connect(MONGODB_URI);
  console.log('[Backfill WETH Candles] Connected');

  // Count total swaps involving WETH or zero address with a price
  const total = await Swap.countDocuments({
    chain: CHAIN,
    $or: [{ token0: { $in: [WETH, ZERO] } }, { token1: { $in: [WETH, ZERO] } }],
    volumeUsd: { $gt: 0 },
  });
  console.log(`Found ${total} WETH/ETH swaps to process`);

  let processed = 0;
  let lastId = null;
  const agg = new Map(); // key: "token|bucketMs"

  while (true) {
    const filter = {
      chain: CHAIN,
      $or: [{ token0: { $in: [WETH, ZERO] } }, { token1: { $in: [WETH, ZERO] } }],
      volumeUsd: { $gt: 0 },
    };
    if (lastId) filter._id = { $gt: lastId };

    const batch = await Swap.find(filter)
      .sort({ _id: 1 }).limit(BATCH)
      .select('token0 token1 priceToken0Usd priceToken1Usd volumeUsd timestamp')
      .lean();

    if (batch.length === 0) break;
    lastId = batch[batch.length - 1]._id;

    for (const s of batch) {
      let ethToken, ethPrice;
      if (s.token0 === WETH || s.token0 === ZERO) {
        ethToken = s.token0;
        ethPrice = s.priceToken0Usd;
      } else {
        ethToken = s.token1;
        ethPrice = s.priceToken1Usd;
      }
      if (!ethPrice || ethPrice <= 0) continue;

      const ts = new Date(s.timestamp);
      const bucketMs = Math.floor(ts.getTime() / 60000) * 60000;
      const key = `${ethToken}|${bucketMs}`;

      if (!agg.has(key)) {
        agg.set(key, {
          token: ethToken, bucketMs,
          open: ethPrice, high: ethPrice, low: ethPrice, close: ethPrice,
          volume: s.volumeUsd, txCount: 1,
        });
      } else {
        const c = agg.get(key);
        c.high = Math.max(c.high, ethPrice);
        c.low = Math.min(c.low, ethPrice);
        c.close = ethPrice;
        c.volume += s.volumeUsd;
        c.txCount++;
      }
    }

    processed += batch.length;
    if (processed % 100000 === 0 || batch.length < BATCH) {
      console.log(`  Processed ${processed}/${total}, buckets: ${agg.size}`);
    }

    // Flush every 500k to avoid memory buildup
    if (agg.size >= 500000) {
      await flushCandles(agg);
      agg.clear();
    }
  }

  // Final flush
  if (agg.size > 0) {
    await flushCandles(agg);
  }

  console.log(`\n[Done] Processed ${processed} swaps`);
  process.exit(0);
}

async function flushCandles(agg) {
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

  console.log(`  Flushing ${ops.length} candle buckets...`);
  for (let i = 0; i < ops.length; i += 5000) {
    await Candle.bulkWrite(ops.slice(i, i + 5000), { ordered: false });
  }
  console.log(`  Done`);
}

main().catch(e => { console.error('[FATAL]', e); process.exit(1); });
