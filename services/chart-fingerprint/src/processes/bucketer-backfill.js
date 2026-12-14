/**
 * Process 2: feature-bucketer-backfill
 *
 * Batch process. Iterates over the indexer's 6-month history token-by-token,
 * computing feature rows including holder distributions from Transfer events.
 * Exits when complete.
 */
const config = require('../../config');
const { connectMongo, getCollection, getClickhouse, getPg, shutdown } = require('../lib/db');
const BucketComputer = require('../lib/bucket-computer');
const { writeBatch } = require('../lib/ch-writer');
const { getTokenInfo, getDeployerMetadata, getEthPrice, loadFundingSources } = require('../lib/snapshots');
const TransferScanner = require('../lib/transfer-scanner');

const BUCKET_SEC = config.bucketSec;
const WORKER_COUNT = parseInt(process.env.WORKER_COUNT || '8');

// If CLI arg provided, use those tokens only
const CLI_TOKENS = process.argv.slice(2);

let ethPriceUsd = 2500;

/**
 * Backfill a single token: fetch all swaps + transfers, compute buckets.
 */
async function backfillToken(tokenAddress) {
  const tokenInfo = await getTokenInfo(tokenAddress);
  if (!tokenInfo) return { buckets: 0, error: 'Token not found' };

  const swaps = getCollection('swaps');
  const pools = getCollection('pools');
  const pg = getPg();

  // Check backfill progress
  const progressRes = await pg.query(
    'SELECT last_completed_bucket_ts, status FROM backfill_progress WHERE token_address = $1',
    [tokenAddress]
  );
  if (progressRes.rows.length > 0 && progressRes.rows[0].status === 'complete') {
    return { buckets: 0, error: null, skipped: true };
  }

  const resumeFrom = progressRes.rows[0]?.last_completed_bucket_ts || null;

  // Mark as in_progress
  await pg.query(
    `INSERT INTO backfill_progress (token_address, status, updated_at) VALUES ($1, 'in_progress', NOW())
     ON CONFLICT (token_address) DO UPDATE SET status = 'in_progress', updated_at = NOW()`,
    [tokenAddress]
  );

  // Get all swaps for this token, sorted chronologically
  const query = {
    chain: config.chain,
    $or: [{ token0: tokenAddress }, { token1: tokenAddress }],
  };
  if (resumeFrom) {
    query.timestamp = { $gt: new Date(resumeFrom) };
  }

  const allSwaps = await swaps.find(query).sort({ timestamp: 1 }).toArray();
  if (allSwaps.length === 0) {
    await pg.query(
      `UPDATE backfill_progress SET status = 'complete', updated_at = NOW() WHERE token_address = $1`,
      [tokenAddress]
    );
    return { buckets: 0, error: null };
  }

  // Get first trade timestamp
  const firstTradeTs = allSwaps[0].timestamp;

  // Get token's block range for Transfer scanning
  const firstBlock = allSwaps[0].blockNumber;
  const lastBlock = allSwaps[allSwaps.length - 1].blockNumber;

  // Initialize Transfer scanner for holder reconstruction
  const transferScanner = new TransferScanner(tokenAddress);

  // Cap scan range: skip ancient blocks for tokens with huge ranges (>1M blocks)
  const MAX_SCAN_BLOCKS = 1_000_000;
  const blockRange = lastBlock - firstBlock;
  const scanStartBlock = (blockRange > MAX_SCAN_BLOCKS)
    ? lastBlock - MAX_SCAN_BLOCKS
    : firstBlock;

  // Skip transfer scanning entirely for tiny tokens (< 10 swaps) — not worth the RPC time
  const skipTransferScan = allSwaps.length < 10;

  // Get deployer metadata
  const metadata = await getDeployerMetadata(tokenAddress);

  // Get LP pools for this token
  const tokenPools = await pools.find({
    chain: config.chain,
    $or: [{ token0: tokenAddress }, { token1: tokenAddress }],
  }).toArray();

  // Build bucket computer
  const computer = new BucketComputer(tokenAddress, firstTradeTs);

  // Group swaps by 5-min bucket
  const bucketSwaps = new Map(); // bucketTs → [swaps]
  for (const swap of allSwaps) {
    const bts = BucketComputer.bucketTs(swap.timestamp);
    if (!bucketSwaps.has(bts)) bucketSwaps.set(bts, []);
    bucketSwaps.get(bts).push(swap);
  }

  const sortedBuckets = [...bucketSwaps.keys()].sort((a, b) => a - b);
  const rows = [];
  let prevHolderCount = null;
  let prevLpUsd = null;
  let transferScanBlock = scanStartBlock;
  let transferScanTimeMs = 0;
  const TRANSFER_SCAN_BUDGET_MS = parseInt(process.env.TRANSFER_SCAN_BUDGET_MS || '60000'); // max ms on transfer scanning per token (0 = skip)

  // Track rolling volumes for relative features
  const recentVols = []; // last N bucket volumes
  const BUCKETS_24H = 288;
  const BUCKETS_7D = 2016;

  // New buyer tracking
  const buyersSeen = new Set();

  for (const bucketTs of sortedBuckets) {
    const swapsBatch = bucketSwaps.get(bucketTs);

    // Scan transfers up to this bucket's block range
    const lastSwapBlock = swapsBatch[swapsBatch.length - 1].blockNumber;

    // Scan transfers from last scanned block to this bucket's last swap block
    if (!skipTransferScan && transferScanTimeMs < TRANSFER_SCAN_BUDGET_MS
        && lastSwapBlock > transferScanBlock && lastSwapBlock >= scanStartBlock) {
      const effectiveFrom = Math.max(transferScanBlock, scanStartBlock);
      try {
        const t0 = Date.now();
        await transferScanner.scanRange(effectiveFrom, lastSwapBlock);
        transferScanTimeMs += Date.now() - t0;
        transferScanBlock = lastSwapBlock + 1;
      } catch (e) {
        // Non-fatal — holder features will use what we have
      }
    }

    // Count new buyers in this bucket
    let newBuyersCount = 0;
    for (const swap of swapsBatch) {
      computer.addSwap(swap);

      // Check if buyer
      const wallet = swap.txFrom || swap.maker;
      if (wallet) {
        const t0 = swap.token0, t1 = swap.token1;
        let isBuy = false;
        if (t0 === tokenAddress) {
          isBuy = BigInt(swap.amount0 || '0') < 0n;
        } else if (t1 === tokenAddress) {
          isBuy = BigInt(swap.amount1 || '0') < 0n;
        }
        if (isBuy && !buyersSeen.has(wallet)) {
          buyersSeen.add(wallet);
          newBuyersCount++;
        }
      }
    }

    // Holder snapshot from transfer scanner
    const price = computer.agg?.close || 0;
    const holderSnap = transferScanner.getSnapshot(
      tokenInfo.decimals,
      tokenInfo.totalSupply,
      price
    );

    let holdersDelta = null;
    if (prevHolderCount !== null) {
      holdersDelta = holderSnap.totalHolders - prevHolderCount;
    }
    prevHolderCount = holderSnap.totalHolders;

    // LP estimate from pool reserves (approximate — uses current pool state for backfill)
    let lpUsdClose = 0;
    for (const pool of tokenPools) {
      if (pool.liquidityUsd > 0) {
        lpUsdClose += pool.liquidityUsd;
      } else if (pool.dexType === 'v2') {
        const isWeth0 = pool.token0 === config.weth || pool.token0 === config.zeroAddress;
        const isWeth1 = pool.token1 === config.weth || pool.token1 === config.zeroAddress;
        if (isWeth0) lpUsdClose += parseFloat(pool.reserve0 || '0') / 1e18 * ethPriceUsd * 2;
        else if (isWeth1) lpUsdClose += parseFloat(pool.reserve1 || '0') / 1e18 * ethPriceUsd * 2;
      }
    }

    let lpDelta = null;
    if (prevLpUsd !== null) lpDelta = lpUsdClose - prevLpUsd;
    prevLpUsd = lpUsdClose;

    // Rolling volumes
    const rollingVols = {
      avg24h: recentVols.length >= 12
        ? recentVols.slice(-BUCKETS_24H).reduce((s, v) => s + v, 0) / Math.min(recentVols.length, BUCKETS_24H)
        : null,
      avg7d: recentVols.length >= BUCKETS_24H
        ? recentVols.slice(-BUCKETS_7D).reduce((s, v) => s + v, 0) / Math.min(recentVols.length, BUCKETS_7D)
        : null,
    };

    const row = computer.closeBucket(bucketTs, {
      holderSnapshot: { ...holderSnap, holdersDelta },
      lpSnapshot: { lpUsdClose, lpUsdDelta: lpDelta },
      metadata,
      newBuyersCount,
      rollingVols,
      totalSupply: tokenInfo.totalSupply,
    });

    if (row) {
      rows.push(row);
      recentVols.push(row.vol_usd_bucket);
    }

    // Batch write every 500 rows
    if (rows.length >= 500) {
      await writeBatch(rows);
      const lastRow = rows[rows.length - 1];
      await pg.query(
        `UPDATE backfill_progress SET last_completed_bucket_ts = $1, updated_at = NOW() WHERE token_address = $2`,
        [new Date(lastRow.bucket_start_ts * 1000), tokenAddress]
      );
      rows.length = 0;
    }
  }

  // Write remaining rows
  if (rows.length > 0) {
    await writeBatch(rows);
  }

  // Mark complete
  await pg.query(
    `UPDATE backfill_progress SET status = 'complete', last_completed_bucket_ts = $1, updated_at = NOW() WHERE token_address = $2`,
    [new Date(sortedBuckets[sortedBuckets.length - 1] * 1000), tokenAddress]
  );

  // Write buyer records to Postgres (batch)
  if (buyersSeen.size > 0) {
    const batchSize = 500;
    const buyers = [...buyersSeen];
    for (let i = 0; i < buyers.length; i += batchSize) {
      const batch = buyers.slice(i, i + batchSize);
      const values = batch.map((w, j) => `($${j * 3 + 1}, $${j * 3 + 2}, $${j * 3 + 3})`).join(',');
      const params = batch.flatMap(w => [tokenAddress, w, firstTradeTs]);
      try {
        await pg.query(
          `INSERT INTO token_buyer_first_seen (token_address, wallet_address, first_buy_ts) VALUES ${values} ON CONFLICT DO NOTHING`,
          params
        );
      } catch (e) {
        // Non-fatal
      }
    }
  }

  return { buckets: sortedBuckets.length, error: null, swaps: allSwaps.length, holders: prevHolderCount };
}

/**
 * Worker: processes tokens from a shared queue.
 */
async function worker(id, queue) {
  while (queue.length > 0) {
    const tokenAddress = queue.shift();
    const tokenInfo = await getTokenInfo(tokenAddress);
    const label = tokenInfo ? `${tokenInfo.symbol} (${tokenAddress.slice(0, 10)})` : tokenAddress.slice(0, 10);

    const start = Date.now();
    try {
      const result = await backfillToken(tokenAddress);
      const elapsed = ((Date.now() - start) / 1000).toFixed(1);
      if (result.skipped) {
        console.log(`[Worker ${id}] SKIP ${label} (already complete)`);
      } else {
        console.log(`[Worker ${id}] DONE ${label}: ${result.buckets} buckets, ${result.swaps || 0} swaps, ${result.holders || 0} holders (${elapsed}s)`);
      }
    } catch (e) {
      const elapsed = ((Date.now() - start) / 1000).toFixed(1);
      console.error(`[Worker ${id}] FAIL ${label}: ${e.message} (${elapsed}s)`);
      const pg = getPg();
      await pg.query(
        `UPDATE backfill_progress SET status = 'error', updated_at = NOW() WHERE token_address = $1`,
        [tokenAddress]
      );
    }
  }
}

async function main() {
  console.log('=== Feature Bucketer Backfill ===');
  console.log(`Workers: ${WORKER_COUNT} | Bucket size: ${BUCKET_SEC}s`);

  await connectMongo();
  getClickhouse();
  getPg();
  loadFundingSources();

  ethPriceUsd = await getEthPrice();
  console.log(`ETH price: $${ethPriceUsd.toFixed(0)}`);

  // Build token queue
  let tokenQueue;
  if (CLI_TOKENS.length > 0) {
    tokenQueue = CLI_TOKENS;
    console.log(`Processing ${tokenQueue.length} tokens from CLI args`);
  } else {
    // Get all tokens with at least 1 pool
    const tokens = getCollection('tokens');
    const allTokens = await tokens.find({
      chain: config.chain,
      poolCount: { $gte: 1 },
      address: { $ne: config.weth },
    }).project({ address: 1 }).toArray();

    // Filter out stablecoins and reference tokens
    tokenQueue = allTokens
      .map(t => t.address)
      .filter(a => !config.stablecoins.has(a) && a !== config.zeroAddress);

    console.log(`Processing ${tokenQueue.length} tokens`);
  }

  // Launch workers
  const startTime = Date.now();
  const workers = [];
  const effectiveWorkers = Math.min(WORKER_COUNT, tokenQueue.length);
  for (let i = 0; i < effectiveWorkers; i++) {
    workers.push(worker(i, tokenQueue));
  }
  await Promise.all(workers);

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\n=== Backfill complete in ${elapsed}s ===`);

  await shutdown();
}

process.on('SIGINT', async () => { await shutdown(); process.exit(0); });
process.on('SIGTERM', async () => { await shutdown(); process.exit(0); });

main().catch(e => {
  console.error('[Backfill] Fatal:', e);
  process.exit(1);
});
