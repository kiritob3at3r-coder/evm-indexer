/**
 * Process 1: swap-attributor (continuous, real-time)
 *
 * Polls MongoDB for new swaps, classifies attribution_class,
 * resolves beneficial_owner, writes to swap_attributions.
 *
 * Also ensures every new beneficial_owner gets a default cluster-of-one.
 */
const config = require('../../config');
const { connectMongo, getCollection, getPg, shutdown } = require('../lib/db');
const { refreshLabelCache, classifySwap, determineBuySell } = require('../lib/classifier');

const POLL_INTERVAL = config.pollIntervalMs;
const BATCH_SIZE = config.backfillBatchSize;

let running = true;

async function main() {
  await connectMongo();
  const pg = getPg();

  // Get last processed block from backfill_progress
  const { rows: [progress] } = await pg.query(
    "SELECT last_processed_block, status FROM backfill_progress WHERE phase = 'swap_attributor_live'"
  );

  let lastBlock = progress ? Number(progress.last_processed_block) : 0;

  // If no progress, start from the first block that has txFrom (25073671)
  if (lastBlock === 0) {
    lastBlock = 25073670; // will query > this
    await pg.query(
      `INSERT INTO backfill_progress (phase, last_processed_block, status)
       VALUES ('swap_attributor_live', $1, 'running')
       ON CONFLICT (phase) DO UPDATE SET status = 'running', last_processed_block = $1`,
      [lastBlock]
    );
  } else {
    await pg.query(
      "UPDATE backfill_progress SET status = 'running' WHERE phase = 'swap_attributor_live'"
    );
  }

  console.log(`[attributor] Starting from block ${lastBlock}`);
  await refreshLabelCache(pg);

  while (running) {
    try {
      const swaps = getCollection('swaps');

      // Fetch next batch of swaps
      const batch = await swaps.find({
        chain: 'ethereum',
        blockNumber: { $gt: lastBlock },
      })
        .sort({ blockNumber: 1, logIndex: 1 })
        .limit(BATCH_SIZE)
        .toArray();

      if (batch.length === 0) {
        await sleep(POLL_INTERVAL);
        continue;
      }

      // Group by txHash for multi-hop detection
      const byTx = new Map();
      for (const s of batch) {
        const h = s.txHash;
        if (!byTx.has(h)) byTx.set(h, []);
        byTx.get(h).push(s);
      }

      // Classify and build insert rows
      const rows = [];
      const newOwners = new Set();

      for (const s of batch) {
        const txSwaps = byTx.get(s.txHash);
        const classification = classifySwap(s, txSwaps);
        const buySell = determineBuySell(s, config);

        // Derive USD amount from volumeUsd
        const amountUsd = s.volumeUsd || 0;

        // Derive price
        let priceUsd = null;
        if (buySell.token_address === s.token0?.toLowerCase()) {
          priceUsd = s.priceToken0Usd;
        } else if (buySell.token_address === s.token1?.toLowerCase()) {
          priceUsd = s.priceToken1Usd;
        }

        // Derive token amount
        let amountToken = null;
        if (buySell.token_address === s.token0?.toLowerCase()) {
          amountToken = Math.abs(parseFloat(s.amount0 || '0'));
        } else {
          amountToken = Math.abs(parseFloat(s.amount1 || '0'));
        }

        rows.push({
          swap_id: s._id.toString(),
          swap_ts: s.timestamp,
          tx_hash: s.txHash,
          tx_from: s.txFrom || null,
          beneficial_owner: classification.beneficial_owner,
          token_address: buySell.token_address,
          counterpart_token: buySell.counterpart_token,
          is_buy: buySell.is_buy,
          amount_token: amountToken,
          amount_usd: amountUsd,
          price_usd: priceUsd,
          pool: s.pool,
          block_number: s.blockNumber,
          log_index: s.logIndex,
          attribution_class: classification.attribution_class,
          classification_confidence: classification.confidence,
          classification_reason: classification.reason,
        });

        if (classification.beneficial_owner) {
          newOwners.add(classification.beneficial_owner);
        }
      }

      // Bulk insert to swap_attributions
      if (rows.length > 0) {
        await bulkInsertAttributions(pg, rows);
      }

      // Ensure cluster-of-one for new beneficial owners
      if (newOwners.size > 0) {
        await ensureClusters(pg, [...newOwners]);
      }

      // Update progress
      const maxBlock = batch[batch.length - 1].blockNumber;
      lastBlock = maxBlock;
      await pg.query(
        `UPDATE backfill_progress
         SET last_processed_block = $1, last_processed_ts = NOW(), total_processed = total_processed + $2
         WHERE phase = 'swap_attributor_live'`,
        [maxBlock, rows.length]
      );

      console.log(`[attributor] Processed ${rows.length} swaps up to block ${maxBlock}`);

      // Refresh label cache periodically
      await refreshLabelCache(pg);
    } catch (err) {
      console.error('[attributor] Error:', err.message);
      await sleep(5000);
    }
  }
}

async function bulkInsertAttributions(pg, rows) {
  // Build bulk INSERT with ON CONFLICT DO NOTHING (idempotent)
  const CHUNK = 500;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const values = [];
    const placeholders = [];
    let idx = 1;

    for (const r of chunk) {
      placeholders.push(
        `($${idx},$${idx+1},$${idx+2},$${idx+3},$${idx+4},$${idx+5},$${idx+6},$${idx+7},$${idx+8},$${idx+9},$${idx+10},$${idx+11},$${idx+12},$${idx+13},$${idx+14},$${idx+15})`
      );
      values.push(
        r.swap_id, r.swap_ts, r.tx_hash, r.tx_from,
        r.beneficial_owner, r.token_address, r.counterpart_token, r.is_buy,
        r.amount_token, r.amount_usd, r.price_usd, r.pool,
        r.block_number, r.log_index,
        r.attribution_class, r.classification_confidence
      );
      idx += 16;
    }

    await pg.query(`
      INSERT INTO swap_attributions (
        swap_id, swap_ts, tx_hash, tx_from,
        beneficial_owner, token_address, counterpart_token, is_buy,
        amount_token, amount_usd, price_usd, pool,
        block_number, log_index,
        attribution_class, classification_confidence
      ) VALUES ${placeholders.join(',')}
      ON CONFLICT (swap_id, swap_ts) DO NOTHING
    `, values);
  }
}

async function ensureClusters(pg, owners) {
  // Batch check which owners already have clusters
  const CHUNK = 500;
  for (let i = 0; i < owners.length; i += CHUNK) {
    const chunk = owners.slice(i, i + CHUNK);
    const placeholders = chunk.map((_, j) => `$${j + 1}`);

    const { rows: existing } = await pg.query(
      `SELECT root_address FROM wallet_clusters WHERE root_address = ANY(ARRAY[${placeholders.join(',')}])`,
      chunk
    );
    const existingSet = new Set(existing.map(r => r.root_address));

    const newOnes = chunk.filter(a => !existingSet.has(a));
    if (newOnes.length === 0) continue;

    // Insert cluster-of-one for each new owner
    const vals = [];
    const phs = [];
    let idx = 1;
    for (const addr of newOnes) {
      phs.push(`($${idx}, ARRAY[$${idx}])`);
      vals.push(addr);
      idx += 1;
    }

    await pg.query(
      `INSERT INTO wallet_clusters (root_address, member_addresses)
       VALUES ${phs.join(',')}
       ON CONFLICT (root_address) DO NOTHING`,
      vals
    );
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Graceful shutdown
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.log(`[attributor] ${sig} received, shutting down...`);
    running = false;
    const pg = getPg();
    await pg.query(
      "UPDATE backfill_progress SET status = 'paused' WHERE phase = 'swap_attributor_live'"
    );
    await shutdown();
    process.exit(0);
  });
}

main().catch(err => {
  console.error('[attributor] FATAL:', err);
  process.exit(1);
});
