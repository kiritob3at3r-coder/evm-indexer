#!/usr/bin/env node
/**
 * One-time repair: recompute wallet positions/lots/pnl for tokens
 * that were affected by the native ETH (0x000...000) misattribution.
 *
 * After fixing swap_attributions, the affected rows now have
 * counterpart_token = '0x0000000000000000000000000000000000000000'.
 */
const config = require('../config');
const { connectMongo, getPg, shutdown } = require('../src/lib/db');

const ZERO = '0x0000000000000000000000000000000000000000';
const ATTRIBUTABLE = ['direct_eoa', 'trading_bot_proxy', 'unknown_contract_with_eoa_beneficiary'];
const BATCH_SIZE = 500;

async function main() {
  const pg = getPg();

  // Get distinct affected tokens
  console.log('[repair] Finding affected tokens...');
  const { rows: tokenRows } = await pg.query(
    `SELECT DISTINCT token_address FROM swap_attributions WHERE counterpart_token = $1`,
    [ZERO]
  );
  console.log(`[repair] ${tokenRows.length} tokens to repair`);

  let totalProcessed = 0;
  let totalTokens = 0;

  for (const { token_address: token } of tokenRows) {
    // Delete existing positions/lots/pnl for this token (might have partial wrong data)
    await pg.query('DELETE FROM wallet_token_positions WHERE token_address = $1', [token]);
    await pg.query('DELETE FROM wallet_token_lots WHERE token_address = $1', [token]);
    await pg.query('DELETE FROM wallet_trade_pnl WHERE token_address = $1', [token]);

    // Fetch all attributable swaps for this token, ordered by time
    const { rows: swaps } = await pg.query(
      `SELECT swap_id, swap_ts, tx_hash, beneficial_owner, token_address, counterpart_token,
              is_buy, amount_token, amount_usd, price_usd, pool, block_number, log_index,
              attribution_class
       FROM swap_attributions
       WHERE token_address = $1
         AND beneficial_owner IS NOT NULL
         AND attribution_class = ANY($2)
       ORDER BY block_number, log_index`,
      [token, ATTRIBUTABLE]
    );

    if (swaps.length === 0) { totalTokens++; continue; }

    // Build cluster cache for this token
    const clusterCache = new Map();
    const owners = [...new Set(swaps.map(s => s.beneficial_owner))];
    const { rows: clusters } = await pg.query(
      `SELECT root_address, cluster_id FROM wallet_clusters WHERE root_address = ANY($1)`,
      [owners]
    );
    for (const c of clusters) clusterCache.set(c.root_address, c.cluster_id);

    const client = await pg.connect();
    try {
      for (const swap of swaps) {
        await processSwap(client, swap, clusterCache);
      }
    } finally {
      client.release();
    }

    totalProcessed += swaps.length;
    totalTokens++;
    if (totalTokens % 500 === 0) {
      console.log(`[repair] ${totalTokens}/${tokenRows.length} tokens | ${totalProcessed} swaps`);
    }
  }

  console.log(`[repair] Done: ${totalTokens} tokens, ${totalProcessed} swaps reprocessed`);
}

async function processSwap(client, swap, clusterCache) {
  const owner = swap.beneficial_owner;
  const token = swap.token_address;

  let clusterId = clusterCache.get(owner);
  if (!clusterId) {
    const { rows } = await client.query(
      'SELECT cluster_id FROM wallet_clusters WHERE root_address = $1',
      [owner]
    );
    if (rows.length > 0) {
      clusterId = rows[0].cluster_id;
      clusterCache.set(owner, clusterId);
    } else {
      const { rows: ins } = await client.query(
        `INSERT INTO wallet_clusters (root_address, member_addresses)
         VALUES ($1, ARRAY[$1])
         ON CONFLICT (root_address) DO UPDATE SET root_address = $1
         RETURNING cluster_id`,
        [owner]
      );
      clusterId = ins[0].cluster_id;
      clusterCache.set(owner, clusterId);
    }
  }

  const amountToken = parseFloat(swap.amount_token) || 0;
  const amountUsd = parseFloat(swap.amount_usd) || 0;
  if (amountToken <= 0 || amountUsd <= 0) return;

  if (swap.is_buy) {
    const costPerUnit = amountToken > 0 ? amountUsd / amountToken : 0;
    await client.query(
      `INSERT INTO wallet_token_lots (cluster_id, token_address, quantity_remaining, cost_per_unit_usd, acquired_ts, swap_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING`,
      [clusterId, token, amountToken, costPerUnit, swap.swap_ts, swap.swap_id]
    );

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
    let remainingToSell = amountToken;
    let totalRealizedPnl = 0;
    const lotsConsumed = [];
    const sellPricePerUnit = amountToken > 0 ? amountUsd / amountToken : 0;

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
      totalRealizedPnl += proceeds - costBasis;
      remainingToSell -= consumed;
      lotsConsumed.push({ lot_id: lot.lot_id, quantity: consumed, cost_per_unit: parseFloat(lot.cost_per_unit_usd || 0) });

      const newRemaining = parseFloat(lot.quantity_remaining) - consumed;
      if (newRemaining <= 0.000001) {
        await client.query('DELETE FROM wallet_token_lots WHERE lot_id = $1', [lot.lot_id]);
      } else {
        await client.query('UPDATE wallet_token_lots SET quantity_remaining = $1 WHERE lot_id = $2', [newRemaining, lot.lot_id]);
      }
    }

    if (lotsConsumed.length > 0) {
      const soldQty = amountToken - remainingToSell;
      await client.query(
        `INSERT INTO wallet_trade_pnl (cluster_id, token_address, sell_swap_id, realized_pnl_usd, lots_consumed_json, sold_qty, sold_at_usd_price, sell_ts)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT DO NOTHING`,
        [clusterId, token, swap.swap_id, totalRealizedPnl, JSON.stringify(lotsConsumed), soldQty, sellPricePerUnit, swap.swap_ts]
      );
    }

    // Update position
    const sellQty = amountToken - remainingToSell;
    const sellCost = sellQty * sellPricePerUnit;
    await client.query(
      `INSERT INTO wallet_token_positions (cluster_id, token_address, current_quantity, total_cost_basis_usd, last_updated_ts)
       VALUES ($1, $2, 0, 0, $3)
       ON CONFLICT (cluster_id, token_address) DO UPDATE SET
         current_quantity = GREATEST(0, wallet_token_positions.current_quantity - $4),
         last_updated_ts = $3`,
      [clusterId, token, swap.swap_ts, sellQty]
    );
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

main()
  .then(() => { shutdown(); process.exit(0); })
  .catch(err => { console.error('[repair] FATAL:', err); process.exit(1); });
