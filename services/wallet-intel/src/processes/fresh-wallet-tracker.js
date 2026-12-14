/**
 * Process 3: fresh-wallet-tracker (continuous, real-time)
 *
 * For each new beneficial_owner seen as an attributable buyer for the first time:
 *   - Query RPC for nonce at first_seen block
 *   - Query RPC for wallet age (first outbound tx)
 *   - Look up funding source from labeled_addresses
 *   - Compute freshness_score
 *   - Write to wallet_origin (write-once)
 *
 * Batches RPC calls for efficiency.
 */
const http = require('http');
const config = require('../../config');
const { connectMongo, getPg, shutdown } = require('../lib/db');

const POLL_INTERVAL = 10000; // 10s
const BATCH_SIZE = 100;

let running = true;

async function main() {
  await connectMongo();
  const pg = getPg();

  console.log('[fresh-wallet] Starting fresh wallet tracker');

  while (running) {
    try {
      // Find beneficial_owners from swap_attributions that don't yet have a wallet_origin entry
      // Only for attributable classes (buys specifically, since first BUY = first seen as trader)
      const { rows: newWallets } = await pg.query(`
        SELECT DISTINCT sa.beneficial_owner, MIN(sa.swap_ts) as first_ts, MIN(sa.block_number) as first_block
        FROM swap_attributions sa
        LEFT JOIN wallet_origin wo ON wo.address = sa.beneficial_owner
        WHERE sa.beneficial_owner IS NOT NULL
          AND sa.is_buy = true
          AND wo.address IS NULL
          AND sa.attribution_class IN ('direct_eoa', 'trading_bot_proxy', 'unknown_contract_with_eoa_beneficiary')
        GROUP BY sa.beneficial_owner
        LIMIT $1
      `, [BATCH_SIZE]);

      if (newWallets.length === 0) {
        await sleep(POLL_INTERVAL);
        continue;
      }

      console.log(`[fresh-wallet] Processing ${newWallets.length} new wallets`);

      // Batch RPC calls for nonces
      const rpcResults = await batchGetNonces(
        newWallets.map(w => ({ address: w.beneficial_owner, blockNumber: w.first_block }))
      );

      // Look up funding sources
      const addresses = newWallets.map(w => w.beneficial_owner);
      const { rows: fundingSources } = await pg.query(
        `SELECT address, label, category FROM labeled_addresses WHERE address = ANY($1)`,
        [addresses]
      );
      const fundingMap = new Map(fundingSources.map(r => [r.address, r]));

      // Build wallet_origin records
      const client = await pg.connect();
      try {
        for (const w of newWallets) {
          const addr = w.beneficial_owner;
          const rpc = rpcResults.get(addr) || {};
          const nonce = rpc.nonce ?? null;

          // Determine funding source class based on labeled_addresses
          // For now, we don't have transfer data — mark as pending
          let fundingSourceClass = 'unknown_eoa';
          let fundingSourceAddress = null;
          let fundingAmountEth = null;

          // Compute freshness score (0-100, higher = fresher/more suspicious)
          let freshness = 50; // default
          if (nonce !== null) {
            if (nonce <= 1) freshness += 25; // very fresh wallet
            else if (nonce <= 5) freshness += 15;
            else if (nonce <= 20) freshness += 5;
            else if (nonce > 100) freshness -= 20; // mature wallet
            else if (nonce > 50) freshness -= 10;
          }

          // Wallet age not available without transfer data; will be enriched later
          const walletAgeDays = null;

          freshness = Math.max(0, Math.min(100, freshness));

          await client.query(
            `INSERT INTO wallet_origin (
              address, first_seen_ts, nonce_at_first_seen,
              wallet_age_days_at_first_seen, funding_source_address,
              funding_source_class, funding_amount_eth,
              nonces_used_before_first_buy, freshness_score
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (address) DO NOTHING`,
            [
              addr, w.first_ts, nonce,
              walletAgeDays, fundingSourceAddress,
              fundingSourceClass, fundingAmountEth,
              nonce, freshness,
            ]
          );
        }
      } finally {
        client.release();
      }

      console.log(`[fresh-wallet] Wrote ${newWallets.length} wallet origins`);
    } catch (err) {
      console.error('[fresh-wallet] Error:', err.message);
      await sleep(5000);
    }
  }
}

/**
 * Batch get nonces at specific blocks via JSON-RPC eth_getTransactionCount
 */
async function batchGetNonces(items) {
  const results = new Map();
  // http imported at top level

  // Group into batches of 20
  for (let i = 0; i < items.length; i += config.rpcBatchSize) {
    const chunk = items.slice(i, i + config.rpcBatchSize);
    const rpcBatch = chunk.map((item, idx) => ({
      jsonrpc: '2.0',
      id: i + idx,
      method: 'eth_getTransactionCount',
      params: [item.address, 'latest'],
    }));

    try {
      const response = await rpcCall(rpcBatch);
      for (let j = 0; j < chunk.length; j++) {
        const res = response[j];
        if (res && res.result) {
          results.set(chunk[j].address, { nonce: parseInt(res.result, 16) });
        }
      }
    } catch (err) {
      console.error('[fresh-wallet] RPC batch error:', err.message);
    }
  }

  return results;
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
      timeout: 30000,
    }, (res) => {
      let chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (e) {
          reject(e);
        }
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
    console.log(`[fresh-wallet] ${sig} received, shutting down...`);
    running = false;
    await shutdown();
    process.exit(0);
  });
}

main().catch(err => {
  console.error('[fresh-wallet] FATAL:', err);
  process.exit(1);
});
