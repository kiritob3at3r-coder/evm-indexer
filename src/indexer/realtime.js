const { chainConfig, chainName, POOL_TOPICS, SWAP_TOPICS, TRANSFER_TOPICS } = require('../config');
const { fetchLogs, getBlockNumber, getBlockTimestamps, getTxSenders, sleep } = require('../utils/rpc');
const { processPoolLogs } = require('../processors/poolProcessor');
const { processSwapLogs } = require('../processors/swapProcessor');
const { processTransferLogs } = require('../processors/holderProcessor');
const IndexerState = require('../db/models/IndexerState');

let running = false;
let lastProcessedBlock = 0;

/**
 * Start the real-time indexer.
 * Polls for new blocks every ~12 seconds and processes all event types.
 */
async function startRealtime() {
  // Get the latest processed block from all stages
  const states = await IndexerState.find({ chain: chainName }).lean();
  const maxBlock = Math.max(
    ...states.map(s => s.lastBlock).filter(b => b > 0),
    chainConfig.startBlock
  );
  lastProcessedBlock = maxBlock;

  running = true;
  console.log(`[Realtime] Starting from block ${lastProcessedBlock + 1}, polling every ${chainConfig.blockTime}ms`);

  // Save realtime state
  await IndexerState.updateOne(
    { chain: chainName, stage: 'realtime' },
    {
      $set: {
        lastBlock: lastProcessedBlock,
        startBlock: lastProcessedBlock,
        updatedAt: new Date(),
      },
    },
    { upsert: true }
  );

  while (running) {
    try {
      const currentBlock = await getBlockNumber();

      if (currentBlock > lastProcessedBlock) {
        const fromBlock = lastProcessedBlock + 1;
        // Cap range to 50 blocks to avoid RPC abort on large unfiltered queries
        const toBlock = Math.min(currentBlock, fromBlock + 49);
        const blockCount = toBlock - fromBlock + 1;

        // Fetch all event types for the new block range
        const allTopics = [...POOL_TOPICS, ...SWAP_TOPICS, ...TRANSFER_TOPICS];

        // Factory + PoolManager addresses for pool events
        const factoryAddresses = [...Object.keys(chainConfig.factories), chainConfig.v4PoolManager];

        // 1. Pool creation events (filtered by factory addresses)
        const poolLogs = await fetchLogs(fromBlock, toBlock, POOL_TOPICS, factoryAddresses);
        if (poolLogs.length > 0) {
          const newPools = await processPoolLogs(poolLogs, toBlock);
          if (newPools > 0) console.log(`[Realtime] Block ${toBlock}: ${newPools} new pools`);
        }

        // 2. Swap + Sync events (no address filter)
        const swapLogs = await fetchLogs(fromBlock, toBlock, SWAP_TOPICS);
        if (swapLogs.length > 0) {
          const blockNumbers = [...new Set(swapLogs.map(l => l.blockNumber))];
          const txHashes = [...new Set(swapLogs.map(l => l.transactionHash))];
          const [timestampMap, txSenderMap] = await Promise.all([
            getBlockTimestamps(blockNumbers),
            getTxSenders(txHashes),
          ]);
          const swapCount = await processSwapLogs(swapLogs, timestampMap, txSenderMap);
          if (swapCount > 0) console.log(`[Realtime] Block ${toBlock}: ${swapCount} swaps`);
        }

        // 3. Transfer events (no address filter)
        const transferLogs = await fetchLogs(fromBlock, toBlock, TRANSFER_TOPICS);
        if (transferLogs.length > 0) {
          const updates = await processTransferLogs(transferLogs);
          if (updates > 0) console.log(`[Realtime] Block ${toBlock}: ${updates} holder updates`);
        }

        lastProcessedBlock = toBlock;

        // Save checkpoint
        await IndexerState.updateOne(
          { chain: chainName, stage: 'realtime' },
          { $set: { lastBlock: toBlock, updatedAt: new Date() } }
        );

        if (blockCount > 1) {
          console.log(`[Realtime] Processed ${blockCount} blocks (${fromBlock}-${toBlock})`);
        }
      }
    } catch (err) {
      console.error(`[Realtime] Error: ${err.message}`);
    }

    // Only sleep full block time when caught up; otherwise catch up fast
    if (lastProcessedBlock >= await getBlockNumber() - 1) {
      await sleep(chainConfig.blockTime);
    } else {
      await sleep(100);
    }
  }
}

function stopRealtime() {
  running = false;
  console.log('[Realtime] Stopping...');
}

module.exports = { startRealtime, stopRealtime };
