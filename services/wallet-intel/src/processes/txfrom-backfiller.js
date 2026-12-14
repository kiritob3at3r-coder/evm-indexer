/**
 * Process: txfrom-backfiller (one-shot)
 *
 * Fetches txFrom via RPC for historical swaps that don't have it,
 * then runs the classifier and writes to swap_attributions.
 *
 * Resumable via backfill_progress checkpoint.
 */
const http = require('http');
const config = require('../../config');
const { connectMongo, getCollection, getPg, shutdown } = require('../lib/db');
const { refreshLabelCache, classifySwap, determineBuySell } = require('../lib/classifier');

const RPC_BATCH = config.rpcBatchSize;
const SWAP_BATCH = config.backfillBatchSize;
const CONCURRENCY = config.rpcConcurrency;

let running = true;

async function main() {
  await connectMongo();
  const pg = getPg();
  await refreshLabelCache(pg);

  const { rows: [progress] } = await pg.query(
    "SELECT last_processed_block, total_processed, status FROM backfill_progress WHERE phase = 'txfrom_backfill'"
  );

  let lastBlock = progress ? Number(progress.last_processed_block) : 0;
  let totalProcessed = progress ? Number(progress.total_processed) : 0;

  // The earliest indexed block is 23700767, txFrom populated from 25073671
  // We need to backfill blocks 23700767 to 25073670
  const TARGET_BLOCK = 25073670;

  if (lastBlock === 0) {
    lastBlock = 23700766; // will query > this
    await pg.query(
      `INSERT INTO backfill_progress (phase, last_processed_block, total_processed, status)
       VALUES ('txfrom_backfill', $1, 0, 'running')
       ON CONFLICT (phase) DO UPDATE SET status = 'running', last_processed_block = $1`,
      [lastBlock]
    );
  } else if (lastBlock >= TARGET_BLOCK) {
    console.log('[txfrom-backfill] Already complete');
    await shutdown();
    process.exit(0);
    return;
  } else {
    await pg.query(
      "UPDATE backfill_progress SET status = 'running' WHERE phase = 'txfrom_backfill'"
    );
  }

  console.log(`[txfrom-backfill] Starting from block ${lastBlock}, target ${TARGET_BLOCK}`);
  console.log(`[txfrom-backfill] Already processed: ${totalProcessed.toLocaleString()}`);

  const swaps = getCollection('swaps');

  while (running && lastBlock < TARGET_BLOCK) {
    try {
      // Fetch batch of swaps without txFrom
      const batch = await swaps.find({
        chain: 'ethereum',
        blockNumber: { $gt: lastBlock, $lte: TARGET_BLOCK },
      })
        .sort({ blockNumber: 1, logIndex: 1 })
        .limit(SWAP_BATCH)
        .toArray();

      if (batch.length === 0) break; // done

      // Get unique txHashes
      const txHashes = [...new Set(batch.map(s => s.txHash))];

      // Batch RPC to get txFrom for each hash
      const txFromMap = await batchGetTxSenders(txHashes);

      // Classify and write
      const byTx = new Map();
      for (const s of batch) {
        s.txFrom = txFromMap.get(s.txHash) || null;
        if (!byTx.has(s.txHash)) byTx.set(s.txHash, []);
        byTx.get(s.txHash).push(s);
      }

      const rows = [];
      for (const s of batch) {
        const txSwaps = byTx.get(s.txHash);
        const classification = classifySwap(s, txSwaps);
        const buySell = determineBuySell(s, config);

        let priceUsd = null;
        if (buySell.token_address === s.token0?.toLowerCase()) priceUsd = s.priceToken0Usd;
        else if (buySell.token_address === s.token1?.toLowerCase()) priceUsd = s.priceToken1Usd;

        let amountToken = null;
        if (buySell.token_address === s.token0?.toLowerCase()) amountToken = Math.abs(parseFloat(s.amount0 || '0'));
        else amountToken = Math.abs(parseFloat(s.amount1 || '0'));

        rows.push({
          swap_id: s._id.toString(),
          swap_ts: s.timestamp,
          tx_hash: s.txHash,
          tx_from: s.txFrom,
          beneficial_owner: classification.beneficial_owner,
          token_address: buySell.token_address,
          counterpart_token: buySell.counterpart_token,
          is_buy: buySell.is_buy,
          amount_token: amountToken,
          amount_usd: s.volumeUsd || 0,
          price_usd: priceUsd,
          pool: s.pool,
          block_number: s.blockNumber,
          log_index: s.logIndex,
          attribution_class: classification.attribution_class,
          classification_confidence: classification.confidence,
        });
      }

      // Bulk insert
      await bulkInsert(pg, rows);

      const maxBlock = batch[batch.length - 1].blockNumber;
      totalProcessed += rows.length;
      lastBlock = maxBlock;

      await pg.query(
        `UPDATE backfill_progress
         SET last_processed_block = $1, last_processed_ts = NOW(), total_processed = $2
         WHERE phase = 'txfrom_backfill'`,
        [maxBlock, totalProcessed]
      );

      const pct = ((maxBlock - 23700767) / (TARGET_BLOCK - 23700767) * 100).toFixed(1);
      console.log(`[txfrom-backfill] Block ${maxBlock} | ${totalProcessed.toLocaleString()} swaps | ${pct}% | ${txHashes.length} RPC calls`);

      // Periodic label cache refresh
      if (totalProcessed % 100000 < SWAP_BATCH) {
        await refreshLabelCache(pg);
      }
    } catch (err) {
      console.error('[txfrom-backfill] Error:', err.message);
      await sleep(5000);
    }
  }

  console.log(`[txfrom-backfill] Complete! Total: ${totalProcessed.toLocaleString()}`);
  await pg.query(
    "UPDATE backfill_progress SET status = 'completed' WHERE phase = 'txfrom_backfill'"
  );
  await shutdown();
  process.exit(0);
}

async function batchGetTxSenders(txHashes) {
  const results = new Map();

  // Process in chunks with concurrency
  for (let i = 0; i < txHashes.length; i += RPC_BATCH * CONCURRENCY) {
    const superChunk = txHashes.slice(i, i + RPC_BATCH * CONCURRENCY);
    const promises = [];

    for (let j = 0; j < superChunk.length; j += RPC_BATCH) {
      const chunk = superChunk.slice(j, j + RPC_BATCH);
      const rpcBatch = chunk.map((hash, idx) => ({
        jsonrpc: '2.0',
        id: j + idx,
        method: 'eth_getTransactionByHash',
        params: [hash],
      }));
      promises.push(rpcCall(rpcBatch).then(responses => {
        for (let k = 0; k < chunk.length; k++) {
          const res = responses[k];
          if (res && res.result && res.result.from) {
            results.set(chunk[k], res.result.from.toLowerCase());
          }
        }
      }).catch(err => {
        console.error('[txfrom-backfill] RPC error:', err.message);
      }));
    }

    await Promise.all(promises);
  }

  return results;
}

async function bulkInsert(pg, rows) {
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

function rpcCall(body) {
  return new Promise((resolve, reject) => {
    const url = new URL(config.ethRpc);
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 60000,
    }, (res) => {
      let chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
        catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('RPC timeout')); });
    req.write(data);
    req.end();
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.log(`[txfrom-backfill] ${sig} received, saving checkpoint...`);
    running = false;
  });
}

main().catch(err => {
  console.error('[txfrom-backfill] FATAL:', err);
  process.exit(1);
});
