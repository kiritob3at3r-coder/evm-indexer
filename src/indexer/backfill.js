const IndexerState = require('../db/models/IndexerState');
const { chainConfig, chainName, POOL_TOPICS, SWAP_TOPICS, TRANSFER_TOPICS } = require('../config');
const { fetchLogsInBatches, getBlockNumber, getBlockTimestamps, getTxSenders } = require('../utils/rpc');
const { processPoolLogs } = require('../processors/poolProcessor');
const { processSwapLogs } = require('../processors/swapProcessor');
const { processTransferLogs } = require('../processors/holderProcessor');

/**
 * Get or create indexer state for a stage.
 */
async function getState(stage) {
  let state = await IndexerState.findOne({ chain: chainName, stage });
  if (!state) {
    state = await IndexerState.create({
      chain: chainName,
      stage,
      lastBlock: 0,
      startBlock: chainConfig.startBlock,
      targetBlock: 0,
      eventsProcessed: 0,
    });
  }
  return state;
}

/**
 * Save checkpoint for a stage.
 */
async function saveCheckpoint(stage, lastBlock, eventsProcessed, targetBlock = null) {
  const update = {
    lastBlock,
    eventsProcessed,
    updatedAt: new Date(),
  };
  if (targetBlock !== null) update.targetBlock = targetBlock;

  await IndexerState.updateOne(
    { chain: chainName, stage },
    { $set: update },
    { upsert: true }
  );
}

/**
 * Stage 1: Pool Discovery
 * Scans for PairCreated, PoolCreated, and V4 Initialize events.
 */
async function backfillPools() {
  const currentBlock = await getBlockNumber();
  const state = await getState('pools');

  const startBlock = state.lastBlock > 0 ? state.lastBlock + 1 : chainConfig.startBlock;
  if (startBlock > currentBlock) {
    console.log('[Stage 1] Pool discovery already up to date');
    return;
  }

  console.log(`[Stage 1] Pool discovery: blocks ${startBlock} → ${currentBlock}`);
  await saveCheckpoint('pools', state.lastBlock, state.eventsProcessed, currentBlock);

  // Factory addresses to filter (V2/V3 factories)
  const factoryAddresses = Object.keys(chainConfig.factories);
  // V4 events come from PoolManager
  const v4Address = chainConfig.v4PoolManager;

  let totalEvents = state.eventsProcessed;
  let batchCount = 0;

  // Pool creation events are low volume — use 10K block batches
  const iterator = fetchLogsInBatches(startBlock, currentBlock, POOL_TOPICS, [...factoryAddresses, v4Address], 10000);

  for await (const { logs, fromBlock, toBlock, batchSize } of iterator) {
    batchCount++;
    const newPools = await processPoolLogs(logs, toBlock);
    totalEvents += logs.length;

    if (batchCount % 5 === 0 || newPools > 0) {
      const progress = ((toBlock - chainConfig.startBlock) / (currentBlock - chainConfig.startBlock) * 100).toFixed(1);
      console.log(`[Stage 1] Block ${toBlock} (${progress}%) | batch=${batchSize} | events=${logs.length} | new pools=${newPools} | total=${totalEvents}`);
    }

    await saveCheckpoint('pools', toBlock, totalEvents);
  }

  console.log(`[Stage 1] Complete: ${totalEvents} pool events processed`);
}

/**
 * Stage 2: Swap Backfill
 * Scans for V2 Swap, V3 Swap, V4 Swap, and V2 Sync events.
 */
async function backfillSwaps() {
  const currentBlock = await getBlockNumber();
  const state = await getState('swaps');

  const startBlock = state.lastBlock > 0 ? state.lastBlock + 1 : chainConfig.startBlock;
  if (startBlock > currentBlock) {
    console.log('[Stage 2] Swap backfill already up to date');
    return;
  }

  console.log(`[Stage 2] Swap backfill: blocks ${startBlock} → ${currentBlock}`);
  await saveCheckpoint('swaps', state.lastBlock, state.eventsProcessed, currentBlock);

  let totalEvents = state.eventsProcessed;
  let totalSwaps = 0;
  let batchCount = 0;

  const iterator = fetchLogsInBatches(startBlock, currentBlock, SWAP_TOPICS);

  for await (const { logs, fromBlock, toBlock, batchSize } of iterator) {
    batchCount++;

    if (logs.length > 0) {
      // Fetch timestamps and tx senders for all unique blocks/txs in this batch
      const blockNumbers = [...new Set(logs.map(l => l.blockNumber))];
      const txHashes = [...new Set(logs.map(l => l.transactionHash))];
      const [timestampMap, txSenderMap] = await Promise.all([
        getBlockTimestamps(blockNumbers),
        getTxSenders(txHashes),
      ]);

      const swapCount = await processSwapLogs(logs, timestampMap, txSenderMap);
      totalSwaps += swapCount;
    }
    totalEvents += logs.length;

    if (batchCount % 10 === 0) {
      const progress = ((toBlock - chainConfig.startBlock) / (currentBlock - chainConfig.startBlock) * 100).toFixed(1);
      console.log(`[Stage 2] Block ${toBlock} (${progress}%) | batch=${batchSize} | events=${logs.length} | swaps=${totalSwaps} | total=${totalEvents}`);
    }

    await saveCheckpoint('swaps', toBlock, totalEvents);
  }

  console.log(`[Stage 2] Complete: ${totalSwaps} swaps from ${totalEvents} events`);
}

/**
 * Stage 3: Holder Balance Backfill
 * Scans for all ERC20 Transfer events, updating balances for known tokens.
 */
async function backfillHolders() {
  const currentBlock = await getBlockNumber();
  const state = await getState('holders');

  const startBlock = state.lastBlock > 0 ? state.lastBlock + 1 : chainConfig.startBlock;
  if (startBlock > currentBlock) {
    console.log('[Stage 3] Holder backfill already up to date');
    return;
  }

  console.log(`[Stage 3] Holder backfill: blocks ${startBlock} → ${currentBlock}`);
  await saveCheckpoint('holders', state.lastBlock, state.eventsProcessed, currentBlock);

  let totalEvents = state.eventsProcessed;
  let totalUpdates = 0;
  let batchCount = 0;

  // Transfer events are MUCH denser than swaps — start with 50-block batches
  const iterator = fetchLogsInBatches(startBlock, currentBlock, TRANSFER_TOPICS, null, 50);

  for await (const { logs, fromBlock, toBlock, batchSize } of iterator) {
    batchCount++;

    if (logs.length > 0) {
      const updates = await processTransferLogs(logs);
      totalUpdates += updates;
    }
    totalEvents += logs.length;

    if (batchCount % 10 === 0) {
      const progress = ((toBlock - chainConfig.startBlock) / (currentBlock - chainConfig.startBlock) * 100).toFixed(1);
      console.log(`[Stage 3] Block ${toBlock} (${progress}%) | batch=${batchSize} | transfers=${logs.length} | holder updates=${totalUpdates} | total=${totalEvents}`);
    }

    await saveCheckpoint('holders', toBlock, totalEvents);
  }

  console.log(`[Stage 3] Complete: ${totalUpdates} holder updates from ${totalEvents} transfer events`);
}

module.exports = {
  backfillPools,
  backfillSwaps,
  backfillHolders,
};
