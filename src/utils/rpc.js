const { ethers } = require('ethers');
const { chainConfig } = require('../config');

const provider = new ethers.JsonRpcProvider(chainConfig.rpcUrl);

const MIN_BATCH = 25;
const MAX_BATCH = 1500;  // 2000+ aborts on swap-heavy ranges
const MAX_RETRIES = 5;
const RETRY_DELAY = 2000;

/**
 * Fetch logs with adaptive batch sizing and retry logic.
 * If a request fails/times out, halve the batch size.
 * If it succeeds quickly, increase batch size.
 */
async function fetchLogs(fromBlock, toBlock, topics, addresses = null) {
  const filter = {
    fromBlock,
    toBlock,
    topics: [topics], // topics[0] is an array of topic0 values (OR filter)
  };
  if (addresses) {
    filter.address = addresses;
  }

  let retries = 0;
  while (retries < MAX_RETRIES) {
    try {
      const logs = await provider.getLogs(filter);
      return logs;
    } catch (err) {
      retries++;
      const msg = err.message || '';
      if (msg.includes('timeout') || msg.includes('TIMEOUT') || msg.includes('exceeded')) {
        console.warn(`[RPC] Timeout fetching blocks ${fromBlock}-${toBlock}, retry ${retries}/${MAX_RETRIES}`);
      } else if (msg.includes('rate') || msg.includes('429')) {
        console.warn(`[RPC] Rate limited, retry ${retries}/${MAX_RETRIES}`);
      } else {
        console.warn(`[RPC] Error: ${msg.slice(0, 200)}, retry ${retries}/${MAX_RETRIES}`);
      }
      if (retries >= MAX_RETRIES) throw err;
      await sleep(RETRY_DELAY * retries);
    }
  }
}

/**
 * Fetch logs across a large range using adaptive batch sizing.
 * Yields batches of logs along with the processed block range.
 */
async function* fetchLogsInBatches(startBlock, endBlock, topics, addresses = null, initialBatchSize = null) {
  let batchSize = initialBatchSize || chainConfig.batchSize;
  let current = startBlock;

  while (current <= endBlock) {
    const batchEnd = Math.min(Math.floor(current + batchSize - 1), endBlock);
    const startTime = Date.now();

    try {
      const logs = await fetchLogs(current, batchEnd, topics, addresses);
      const elapsed = Date.now() - startTime;

      // Adaptive sizing: if fast, grow; if slow, shrink
      if (elapsed < 3000 && batchSize < MAX_BATCH) {
        batchSize = Math.min(Math.floor(batchSize * 1.5), MAX_BATCH);
      } else if (elapsed > 15000 && batchSize > MIN_BATCH) {
        batchSize = Math.max(Math.floor(batchSize * 0.6), MIN_BATCH);
      }

      yield { logs, fromBlock: current, toBlock: batchEnd, batchSize: Math.floor(batchSize) };
      current = batchEnd + 1;
    } catch (err) {
      // On failure, halve the batch size and retry
      batchSize = Math.max(Math.floor(batchSize / 2), MIN_BATCH);
      console.warn(`[RPC] Reducing batch size to ${batchSize} after error`);
      // Don't advance current — retry the same range with smaller batch
    }
  }
}

async function getBlockNumber() {
  return provider.getBlockNumber();
}

async function getBlock(blockNumber) {
  return provider.getBlock(blockNumber);
}

// Anchor-based timestamp estimation.
// Fetch one real timestamp per batch, estimate the rest using ~12s block time.
// Always refresh anchor per call to avoid stale estimates across restarts/stages.
let _anchorBlock = 0;
let _anchorTs = 0;
const BLOCK_TIME = 12; // seconds

async function getBlockTimestamps(blockNumbers) {
  const unique = [...new Set(blockNumbers)];
  if (unique.length === 0) return {};

  // Always fetch a real timestamp for the min block in each batch.
  // This prevents stale anchors from causing 60s+ drift across restarts or stages.
  // One getBlock() call per batch is negligible cost.
  const minBlock = Math.min(...unique);
  try {
    const block = await provider.getBlock(minBlock);
    if (block) {
      _anchorBlock = minBlock;
      _anchorTs = block.timestamp;
    }
  } catch {
    // If RPC fails, fall back to existing anchor (better than nothing)
    if (_anchorBlock === 0) {
      console.warn('[RPC] Could not fetch anchor timestamp, using estimation');
    }
  }

  const result = {};
  for (const bn of unique) {
    result[bn] = _anchorTs + (bn - _anchorBlock) * BLOCK_TIME;
  }
  return result;
}

/**
 * Batch-fetch transaction senders (tx.from) for a list of txHashes.
 * Returns a map: txHash -> lowercase sender address.
 */
async function getTxSenders(txHashes) {
  const unique = [...new Set(txHashes)];
  const map = {};
  if (unique.length === 0) return map;

  const chunkSize = 20;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize);
    const results = await Promise.all(
      chunk.map(async hash => {
        try {
          const tx = await provider.getTransaction(hash);
          return { hash, from: tx?.from?.toLowerCase() || '' };
        } catch {
          return { hash, from: '' };
        }
      })
    );
    for (const { hash, from } of results) {
      map[hash] = from;
    }
  }
  return map;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = {
  provider,
  fetchLogs,
  fetchLogsInBatches,
  getBlockNumber,
  getBlock,
  getBlockTimestamps,
  getTxSenders,
  sleep,
};
