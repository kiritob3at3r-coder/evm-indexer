/**
 * Process 1: feature-bucketer-live
 *
 * Continuous process. Polls MongoDB `swaps` collection for new swaps,
 * aggregates into 5-minute buckets, writes to ClickHouse.
 */
const config = require('../../config');
const { connectMongo, getCollection, getClickhouse, getPg, shutdown } = require('../lib/db');
const BucketComputer = require('../lib/bucket-computer');
const { writeBatch } = require('../lib/ch-writer');
const { getTokenInfo, getHolderSnapshot, getLpSnapshot, getDeployerMetadata, getEthPrice } = require('../lib/snapshots');

const BUCKET_SEC = config.bucketSec;
const POLL_MS = config.pollIntervalMs;

// In-memory state
const computers = new Map();     // tokenAddress → BucketComputer
const prevHolderCounts = new Map(); // tokenAddress → last holder_count_total
const prevLpUsd = new Map();       // tokenAddress → last lp_usd_close
const metadataCache = new Map();   // tokenAddress → deployer metadata
let lastSeenBlock = 0;
let currentBucketTs = 0;
let ethPriceUsd = 2500;

// New buyer tracking
const pg = getPg;
const buyerCache = new Map(); // tokenAddress → Set<wallet> (recent buyers, flushed per bucket)

function nowBucketTs() {
  return Math.floor(Date.now() / 1000 / BUCKET_SEC) * BUCKET_SEC;
}

async function initNewBuyerCheck(tokenAddress, wallet) {
  const pool = getPg();
  try {
    const res = await pool.query(
      'INSERT INTO token_buyer_first_seen (token_address, wallet_address, first_buy_ts) VALUES ($1, $2, NOW()) ON CONFLICT DO NOTHING RETURNING wallet_address',
      [tokenAddress, wallet]
    );
    return res.rowCount > 0; // true = new buyer
  } catch (e) {
    return false;
  }
}

async function closeBucketForToken(tokenAddress, bucketTs) {
  const computer = computers.get(tokenAddress);
  if (!computer || computer.currentBucket !== bucketTs) return null;

  const tokenInfo = await getTokenInfo(tokenAddress);
  if (!tokenInfo) return null;

  // Holder snapshot
  const price = computer.agg?.close || tokenInfo.lastPriceUsd;
  let holderSnapshot = null;
  try {
    holderSnapshot = await getHolderSnapshot(tokenAddress, price);
    if (holderSnapshot) {
      const prevCount = prevHolderCounts.get(tokenAddress);
      if (prevCount !== undefined) {
        holderSnapshot.holdersDelta = holderSnapshot.totalHolders - prevCount;
      }
      prevHolderCounts.set(tokenAddress, holderSnapshot.totalHolders);
    }
  } catch (e) {
    // Non-fatal
  }

  // LP snapshot
  let lpSnapshot = null;
  try {
    lpSnapshot = await getLpSnapshot(tokenAddress, ethPriceUsd);
    if (lpSnapshot) {
      const prevLp = prevLpUsd.get(tokenAddress);
      if (prevLp !== undefined) {
        lpSnapshot.lpUsdDelta = lpSnapshot.lpUsdClose - prevLp;
      }
      prevLpUsd.set(tokenAddress, lpSnapshot.lpUsdClose);
    }
  } catch (e) {
    // Non-fatal
  }

  // Metadata (cached per token)
  let metadata = metadataCache.get(tokenAddress);
  if (!metadata) {
    try {
      metadata = await getDeployerMetadata(tokenAddress);
      if (metadata) metadataCache.set(tokenAddress, metadata);
    } catch (e) {
      // Non-fatal
    }
  }

  // Count new buyers for this bucket
  const newBuyersCount = computer.agg?._newBuyersCount || 0;

  // Rolling volume averages (query ClickHouse for recent buckets)
  let rollingVols = null;
  try {
    const ch = getClickhouse();
    const result = await ch.query({
      query: `SELECT
        avg(vol_usd_bucket) as avg_vol,
        count() as cnt
      FROM token_bucket_features
      WHERE token_address = {addr:String}
        AND bucket_start_ts >= {since:UInt32}`,
      query_params: {
        addr: tokenAddress,
        since: bucketTs - 86400 * 7, // 7 days back
      },
      format: 'JSONEachRow',
    });
    const rows = await result.json();
    if (rows.length > 0 && rows[0].cnt > 0) {
      const avg7d = rows[0].avg_vol;
      // For 24h: requery with 24h window
      const result24 = await ch.query({
        query: `SELECT avg(vol_usd_bucket) as avg_vol, count() as cnt
          FROM token_bucket_features
          WHERE token_address = {addr:String}
            AND bucket_start_ts >= {since:UInt32}`,
        query_params: { addr: tokenAddress, since: bucketTs - 86400 },
        format: 'JSONEachRow',
      });
      const rows24 = await result24.json();
      rollingVols = {
        avg24h: (rows24.length > 0 && rows24[0].cnt >= 12) ? rows24[0].avg_vol : null, // at least 1h of data
        avg7d: rows[0].cnt >= 288 ? avg7d : null, // at least 1 day of data
      };
    }
  } catch (e) {
    // Non-fatal — first buckets won't have history
  }

  const row = computer.closeBucket(bucketTs, {
    holderSnapshot,
    lpSnapshot,
    metadata,
    newBuyersCount,
    rollingVols,
    totalSupply: tokenInfo.totalSupply,
  });

  return row;
}

async function processNewSwaps() {
  const swaps = getCollection('swaps');

  const cursor = swaps.find({
    chain: config.chain,
    blockNumber: { $gt: lastSeenBlock },
  }).sort({ blockNumber: 1, logIndex: 1 }).limit(2000);

  const docs = await cursor.toArray();
  if (docs.length === 0) return;

  const nowBucket = nowBucketTs();

  for (const swap of docs) {
    lastSeenBlock = Math.max(lastSeenBlock, swap.blockNumber);

    // Determine which token(s) this swap affects
    const tokens = [];
    const t0 = swap.token0, t1 = swap.token1;
    const isRef0 = t0 === config.weth || t0 === config.zeroAddress || config.stablecoins.has(t0);
    const isRef1 = t1 === config.weth || t1 === config.zeroAddress || config.stablecoins.has(t1);

    if (!isRef0) tokens.push(t0);
    if (!isRef1) tokens.push(t1);

    for (const tokenAddr of tokens) {
      if (!computers.has(tokenAddr)) {
        const tokenInfo = await getTokenInfo(tokenAddr);
        const firstTs = swap.timestamp; // approximate
        computers.set(tokenAddr, new BucketComputer(tokenAddr, firstTs));
      }
      const comp = computers.get(tokenAddr);

      // Check new buyer
      const { isBuy } = comp._classifySwap ? { isBuy: false } : { isBuy: false };
      // Re-classify inline
      let isBuyCheck = false;
      if (t0 === tokenAddr) {
        const a0 = BigInt(swap.amount0 || '0');
        isBuyCheck = swap.dexType === 'v2' ? a0 < 0n : a0 < 0n;
      } else {
        const a1 = BigInt(swap.amount1 || '0');
        isBuyCheck = swap.dexType === 'v2' ? a1 < 0n : a1 < 0n;
      }

      if (isBuyCheck) {
        const wallet = swap.txFrom || swap.maker;
        if (wallet) {
          const isNew = await initNewBuyerCheck(tokenAddr, wallet);
          if (isNew) {
            if (!comp.agg) comp.agg = {};
            comp.agg._newBuyersCount = (comp.agg._newBuyersCount || 0) + 1;
          }
        }
      }

      comp.addSwap(swap);
    }
  }
}

async function flushClosedBuckets() {
  const nowBucket = nowBucketTs();
  if (nowBucket <= currentBucketTs) return;

  // Close all buckets from currentBucketTs
  const prevBucket = nowBucket - BUCKET_SEC;
  const rows = [];

  for (const [tokenAddr, comp] of computers) {
    if (comp.currentBucket !== null && comp.currentBucket < nowBucket) {
      try {
        const row = await closeBucketForToken(tokenAddr, comp.currentBucket);
        if (row) rows.push(row);
      } catch (e) {
        console.error(`[BucketerLive] Error closing bucket for ${tokenAddr}:`, e.message);
      }
    }
  }

  if (rows.length > 0) {
    try {
      await writeBatch(rows);
      console.log(`[BucketerLive] Wrote ${rows.length} bucket rows for ts=${prevBucket} (${new Date(prevBucket * 1000).toISOString()})`);
    } catch (e) {
      console.error('[BucketerLive] ClickHouse write error:', e.message);
    }
  }

  // Clean up old computers (no activity for 30 min)
  const cutoff = nowBucket - 1800;
  for (const [addr, comp] of computers) {
    if (comp.currentBucket === null && (!comp.prevClose || comp.agg === null)) {
      // Inactive — keep for now, only remove if memory pressure
    }
  }

  currentBucketTs = nowBucket;
}

async function main() {
  console.log('=== Feature Bucketer Live ===');
  console.log(`Bucket size: ${BUCKET_SEC}s | Poll interval: ${POLL_MS}ms`);

  await connectMongo();
  getClickhouse();
  getPg();

  // Initialize from indexer state
  const states = getCollection('indexerstates');
  const realtimeState = await states.findOne({ chain: config.chain, stage: 'realtime' });
  lastSeenBlock = realtimeState ? realtimeState.lastBlock - 50 : 0; // start slightly behind
  currentBucketTs = nowBucketTs();

  ethPriceUsd = await getEthPrice();

  console.log(`[BucketerLive] Starting from block ${lastSeenBlock}`);
  console.log(`[BucketerLive] Current bucket: ${new Date(currentBucketTs * 1000).toISOString()}`);
  console.log(`[BucketerLive] ETH price: $${ethPriceUsd.toFixed(0)}`);

  // Refresh ETH price every 5 minutes
  setInterval(async () => {
    try { ethPriceUsd = await getEthPrice(); } catch (e) {}
  }, 300_000);

  // Main loop
  const loop = async () => {
    try {
      await processNewSwaps();
      await flushClosedBuckets();
    } catch (e) {
      console.error('[BucketerLive] Loop error:', e.message);
    }
    setTimeout(loop, POLL_MS);
  };

  loop();
}

// Graceful shutdown
process.on('SIGINT', async () => { await shutdown(); process.exit(0); });
process.on('SIGTERM', async () => { await shutdown(); process.exit(0); });

main().catch(e => {
  console.error('[BucketerLive] Fatal:', e);
  process.exit(1);
});
