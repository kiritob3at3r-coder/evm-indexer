const { connectDB } = require('./db/connection');
const { chainName, chainConfig } = require('./config');
const { loadRegistries } = require('./processors/poolProcessor');
const { backfillPools, backfillSwaps, backfillHolders } = require('./indexer/backfill');
const { startRealtime, stopRealtime } = require('./indexer/realtime');
const { getBlockNumber } = require('./utils/rpc');

async function main() {
  console.log(`\n=== EVM DEX Indexer ===`);
  console.log(`Chain: ${chainName}`);
  console.log(`RPC:   ${chainConfig.rpcUrl}`);
  console.log(`Start: block ${chainConfig.startBlock}`);
  console.log(`Batch: ${chainConfig.batchSize} blocks\n`);

  // Connect to MongoDB
  await connectDB();

  // Test RPC connection
  const currentBlock = await getBlockNumber();
  console.log(`[RPC] Connected — current block: ${currentBlock}`);
  const totalBlocks = currentBlock - chainConfig.startBlock;
  console.log(`[RPC] Range to index: ${totalBlocks.toLocaleString()} blocks\n`);

  // Load existing pool/token registries from DB (for resume)
  await loadRegistries();

  // Stage 1: Pool Discovery
  console.log('\n--- Stage 1: Pool Discovery ---');
  await backfillPools();

  // Reload registries after pool discovery
  await loadRegistries();

  // Stage 2: Swap Backfill
  console.log('\n--- Stage 2: Swap Backfill ---');
  await backfillSwaps();

  // Reload registries — Stage 2 discovers many pre-start-block pools
  await loadRegistries();

  // Stage 3: Holder Balances — runs concurrently with real-time mode.
  // Transfer events are ~1500/block on Ethereum, so full backfill takes days.
  // We start real-time immediately and backfill holders in the background.
  console.log('\n--- Stage 3: Holder Balances (background) + Real-time Mode ---');

  // Start real-time first so we don't miss new blocks
  await startRealtime();

  // Run holder backfill in background (non-blocking)
  backfillHolders().then(() => {
    console.log('[Holders] Background backfill complete');
  }).catch(err => {
    console.error('[Holders] Background backfill error:', err.message);
  });
}

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\nShutting down...');
  stopRealtime();
  setTimeout(() => process.exit(0), 2000);
});

process.on('SIGTERM', () => {
  console.log('\nShutting down...');
  stopRealtime();
  setTimeout(() => process.exit(0), 2000);
});

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
