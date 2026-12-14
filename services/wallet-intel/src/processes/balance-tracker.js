/**
 * Process 2: wallet-balance-tracker (continuous, real-time)
 *
 * Consumes attributable swap events from swap_attributions.
 * For each:
 *   - Resolve beneficial_owner to cluster_id
 *   - On buy: append FIFO lot to wallet_token_lots
 *   - On sell: consume FIFO lots, compute realized PnL, write to wallet_trade_pnl
 *   - Update wallet_token_positions denormalized state
 *
 * Idempotent: tracks last_processed swap_id via backfill_progress.
 */
const config = require('../../config');
const { connectMongo, getPg, shutdown } = require('../lib/db');

const POLL_INTERVAL = config.pollIntervalMs;
const BATCH_SIZE = 2000;

// Attributable classes (swaps that flow into wallet profiles)
const ATTRIBUTABLE = new Set([
  'direct_eoa',
  'trading_bot_proxy',
  'unknown_contract_with_eoa_beneficiary',
]);

let running = true;

async function main() {
  await connectMongo();
  const pg = getPg();

  // Get last processed block
  const { rows: [progress] } = await pg.query(
    "SELECT last_processed_block, status FROM backfill_progress WHERE phase = 'balance_tracker'"
  );

  let lastBlock = progress ? Number(progress.last_processed_block) : 0;
  let lastLogIndex = 0;

  if (lastBlock === 0) {
    await pg.query(
      `INSERT INTO backfill_progress (phase, last_processed_block, status)
       VALUES ('balance_tracker', 0, 'running')
       ON CONFLICT (phase) DO UPDATE SET status = 'running'`
    );
  } else {
    await pg.query(
      "UPDATE backfill_progress SET status = 'running' WHERE phase = 'balance_tracker'"
    );
  }

  console.log(`[balance] Starting from block ${lastBlock}`);

  // Cache cluster lookups: address -> cluster_id
  const clusterCache = new Map();

  while (running) {
    try {
      // Fetch next batch of attributable swaps
      const { rows: swaps } = await pg.query(
        `SELECT swap_id, swap_ts, tx_hash, beneficial_owner, token_address, counterpart_token,
                is_buy, amount_token, amount_usd, price_usd, pool, block_number, log_index,
                attribution_class
         FROM swap_attributions
         WHERE beneficial_owner IS NOT NULL
           AND attribution_class = ANY($1)
           AND (block_number > $2 OR (block_number = $2 AND log_index > $3))
         ORDER BY block_number, log_index
         LIMIT $4`,
        [Array.from(ATTRIBUTABLE), lastBlock, lastLogIndex, BATCH_SIZE]
      );

      if (swaps.length === 0) {
        await sleep(POLL_INTERVAL);
        continue;
      }

      // Process each swap
      const client = await pg.connect();
      try {
        for (const swap of swaps) {
          await processSwap(client, swap, clusterCache);
        }

        // Update progress
        const last = swaps[swaps.length - 1];
        lastBlock = Number(last.block_number);
        lastLogIndex = Number(last.log_index);

        await client.query(
          `UPDATE backfill_progress
           SET last_processed_block = $1, last_processed_ts = NOW(), total_processed = total_processed + $2
           WHERE phase = 'balance_tracker'`,
          [lastBlock, swaps.length]
        );
      } finally {
        client.release();
      }

      console.log(`[balance] Processed ${swaps.length} swaps up to block ${lastBlock}`);
    } catch (err) {
      console.error('[balance] Error:', err.message);
      await sleep(5000);
    }
  }
}

async function processSwap(client, swap, clusterCache) {
  const owner = swap.beneficial_owner;
  const token = swap.token_address;

  // Resolve cluster_id
  let clusterId = clusterCache.get(owner);
  if (!clusterId) {
    const { rows } = await client.query(
      'SELECT cluster_id FROM wallet_clusters WHERE root_address = $1',
      [owner]
    );
    if (rows.length > 0) {
      clusterId = rows[0].cluster_id;
    } else {
      // Should not happen (attributor creates clusters), but handle gracefully
      const { rows: inserted } = await client.query(
        `INSERT INTO wallet_clusters (root_address, member_addresses)
         VALUES ($1, ARRAY[$1])
         ON CONFLICT (root_address) DO UPDATE SET root_address = $1
         RETURNING cluster_id`,
        [owner]
      );
      clusterId = inserted[0].cluster_id;
    }
    clusterCache.set(owner, clusterId);
  }

  const amountToken = parseFloat(swap.amount_token) || 0;
  const amountUsd = parseFloat(swap.amount_usd) || 0;
  const priceUsd = parseFloat(swap.price_usd) || 0;

  if (amountToken <= 0 || amountUsd <= 0) return; // skip zero-value

  if (swap.is_buy) {
    // BUY: append FIFO lot
    const costPerUnit = amountToken > 0 ? amountUsd / amountToken : 0;
    await client.query(
      `INSERT INTO wallet_token_lots (cluster_id, token_address, quantity_remaining, cost_per_unit_usd, acquired_ts, swap_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING`,
      [clusterId, token, amountToken, costPerUnit, swap.swap_ts, swap.swap_id]
    );

    // Update position
    await client.query(
      `INSERT INTO wallet_token_positions (cluster_id, token_address, current_quantity, total_cost_basis_usd, last_updated_ts)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (cluster_id, token_address) DO UPDATE SET
         current_quantity = wallet_token_positions.current_quantity + $3,
         total_cost_basis_usd = wallet_token_positions.total_cost_basis_usd + $4,
         last_updated_ts = $5`,
      [clusterId, token, amountToken, amountUsd, swap.swap_ts]
    );
  } else {
    // SELL: consume FIFO lots and compute realized PnL
    let remainingToSell = amountToken;
    let totalRealizedPnl = 0;
    const lotsConsumed = [];
    const sellPricePerUnit = amountToken > 0 ? amountUsd / amountToken : 0;

    // Get open lots in FIFO order
    const { rows: lots } = await client.query(
      `SELECT lot_id, quantity_remaining, cost_per_unit_usd, acquired_ts
       FROM wallet_token_lots
       WHERE cluster_id = $1 AND token_address = $2 AND quantity_remaining > 0
       ORDER BY acquired_ts ASC`,
      [clusterId, token]
    );

    for (const lot of lots) {
      if (remainingToSell <= 0) break;

      const consumed = Math.min(remainingToSell, parseFloat(lot.quantity_remaining));
      const costBasis = consumed * parseFloat(lot.cost_per_unit_usd || 0);
      const proceeds = consumed * sellPricePerUnit;
      const pnl = proceeds - costBasis;

      totalRealizedPnl += pnl;
      remainingToSell -= consumed;

      lotsConsumed.push({
        lot_id: lot.lot_id,
        quantity: consumed,
        cost_per_unit: parseFloat(lot.cost_per_unit_usd || 0),
      });

      // Update lot
      const newRemaining = parseFloat(lot.quantity_remaining) - consumed;
      if (newRemaining <= 0.000001) {
        // Fully consumed — delete lot
        await client.query('DELETE FROM wallet_token_lots WHERE lot_id = $1', [lot.lot_id]);
      } else {
        await client.query(
          'UPDATE wallet_token_lots SET quantity_remaining = $1 WHERE lot_id = $2',
          [newRemaining, lot.lot_id]
        );
      }
    }

    // If still remaining to sell with no lots, it's tokens received outside our tracking
    // Cost basis = 0, so full sale amount = PnL
    if (remainingToSell > 0) {
      const proceeds = remainingToSell * sellPricePerUnit;
      totalRealizedPnl += proceeds;
      lotsConsumed.push({
        lot_id: null,
        quantity: remainingToSell,
        cost_per_unit: 0,
        note: 'no_cost_basis',
      });
    }

    // Write PnL record
    await client.query(
      `INSERT INTO wallet_trade_pnl (cluster_id, token_address, sell_swap_id, realized_pnl_usd, lots_consumed_json, sold_qty, sold_at_usd_price, sell_ts)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        clusterId, token, swap.swap_id, totalRealizedPnl,
        JSON.stringify(lotsConsumed), amountToken, sellPricePerUnit, swap.swap_ts,
      ]
    );

    // Update position
    const costReduced = lotsConsumed.reduce((sum, l) => sum + l.quantity * l.cost_per_unit, 0);
    await client.query(
      `INSERT INTO wallet_token_positions (cluster_id, token_address, current_quantity, total_cost_basis_usd, last_updated_ts)
       VALUES ($1, $2, 0, 0, $3)
       ON CONFLICT (cluster_id, token_address) DO UPDATE SET
         current_quantity = GREATEST(0, wallet_token_positions.current_quantity - $4),
         total_cost_basis_usd = GREATEST(0, wallet_token_positions.total_cost_basis_usd - $5),
         last_updated_ts = $3`,
      [clusterId, token, swap.swap_ts, amountToken, costReduced]
    );
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.log(`[balance] ${sig} received, shutting down...`);
    running = false;
    const pg = getPg();
    await pg.query("UPDATE backfill_progress SET status = 'paused' WHERE phase = 'balance_tracker'");
    await shutdown();
    process.exit(0);
  });
}

main().catch(err => {
  console.error('[balance] FATAL:', err);
  process.exit(1);
});
