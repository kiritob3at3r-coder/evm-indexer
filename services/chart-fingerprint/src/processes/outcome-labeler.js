/**
 * Process 5: outcome-labeler
 *
 * Daily batch job. For every bucket older than 7d+1h that doesn't have outcomes yet,
 * compute outcome labels (returns, drawdowns, categorical labels) and write to
 * token_bucket_outcomes in Postgres.
 *
 * Usage:
 *   node outcome-labeler.js              # run once (cron/manual)
 *   node outcome-labeler.js --force      # recompute all (ignore existing)
 */
const config = require('../../config');
const { connectMongo, getClickhouse, getPg, shutdown } = require('../lib/db');

const FORCE = process.argv.includes('--force');

// Outcome horizons in seconds
const HORIZONS = {
  '1h': 3600,
  '6h': 21600,
  '24h': 86400,
  '7d': 604800,
};

// Minimum age (seconds) for a bucket to be eligible for outcome labeling
// 7 days + 1 hour buffer
const MIN_AGE_SEC = 604800 + 3600;

/**
 * Classify outcome label based on return and drawdown.
 * Applied hierarchically as specified in the design.
 */
function classifyOutcome(return24h, maxDrawdown24h, maxReturn24h) {
  // rugged: >90% drawdown in 24h
  if (maxDrawdown24h !== null && maxDrawdown24h <= -0.9) return 'rugged';
  // big_winner: >3x (200%+ return) in 24h peak
  if (maxReturn24h !== null && maxReturn24h >= 2.0) return 'big_winner';
  // winner: >1.5x (50%+ return) in 24h
  if (return24h !== null && return24h >= 0.5) return 'winner';
  // loser: <0.7x (-30%+ loss)
  if (return24h !== null && return24h <= -0.3) return 'loser';
  // flat: 0.7-1.5x
  return 'flat';
}

async function main() {
  console.log('=== Outcome Labeler ===');
  console.log(`Mode: ${FORCE ? 'force (recompute all)' : 'incremental'}`);

  await connectMongo();
  const ch = getClickhouse();
  const pg = getPg();

  // Cutoff: only process buckets older than 7d+1h
  const cutoffTs = Math.floor(Date.now() / 1000) - MIN_AGE_SEC;
  const cutoffDate = new Date(cutoffTs * 1000).toISOString().slice(0, 19);
  console.log(`Cutoff: ${cutoffDate} UTC (buckets older than this get outcomes)`);

  // Get all distinct tokens
  const tokensResult = await ch.query({
    query: 'SELECT DISTINCT token_address FROM token_bucket_features',
    format: 'JSONEachRow',
  });
  const tokens = await tokensResult.json();
  console.log(`Processing ${tokens.length} tokens`);

  let totalLabeled = 0;
  let totalSkipped = 0;
  const labelCounts = { big_winner: 0, winner: 0, flat: 0, loser: 0, rugged: 0 };

  for (let ti = 0; ti < tokens.length; ti++) {
    const tokenAddress = tokens[ti].token_address;

    // Get all buckets for this token (chronologically)
    const bucketsResult = await ch.query({
      query: `
        SELECT bucket_start_ts, close_price_usd, vol_usd_bucket, lp_usd_close
        FROM token_bucket_features
        WHERE token_address = '${tokenAddress}'
        ORDER BY bucket_start_ts ASC
      `,
      format: 'JSONEachRow',
    });
    const buckets = await bucketsResult.json();

    if (buckets.length < 2) continue;

    // Check which buckets already have outcomes (if not forcing)
    let existingBuckets = new Set();
    if (!FORCE) {
      const existingResult = await pg.query(
        'SELECT bucket_start_ts FROM token_bucket_outcomes WHERE token_address = $1',
        [tokenAddress]
      );
      existingBuckets = new Set(existingResult.rows.map(r => r.bucket_start_ts.toISOString()));
    }

    // Build a time-indexed price map for fast lookups
    const priceMap = new Map(); // bucketTs (epoch sec) → close_price_usd
    const volMap = new Map();
    for (const b of buckets) {
      const ts = Math.floor(new Date(b.bucket_start_ts).getTime() / 1000);
      priceMap.set(ts, b.close_price_usd);
      volMap.set(ts, b.vol_usd_bucket);
    }

    const sortedTs = [...priceMap.keys()].sort((a, b) => a - b);
    const batchValues = [];
    const batchParams = [];
    let paramIdx = 1;

    for (let i = 0; i < sortedTs.length; i++) {
      const bucketTs = sortedTs[i];
      const bucketDate = new Date(bucketTs * 1000);

      // Only process buckets older than cutoff
      if (bucketTs > cutoffTs) continue;

      // Skip if already labeled
      if (!FORCE && existingBuckets.has(bucketDate.toISOString())) {
        totalSkipped++;
        continue;
      }

      const basePrice = priceMap.get(bucketTs);
      if (!basePrice || basePrice <= 0) continue;

      // Compute outcomes for each horizon
      const outcomes = {};

      for (const [horizon, horizonSec] of Object.entries(HORIZONS)) {
        const targetTs = bucketTs + horizonSec;
        // Find the closest bucket at or after targetTs
        const closestBucketTs = findClosestBucket(sortedTs, targetTs, i);
        if (closestBucketTs !== null) {
          const futurePrice = priceMap.get(closestBucketTs);
          if (futurePrice && futurePrice > 0) {
            outcomes['return_' + horizon] = (futurePrice - basePrice) / basePrice;
          }
        }
      }

      // Max return and max drawdown within 24h
      let maxReturn24h = 0;
      let maxDrawdown24h = 0;
      let vol24h = 0;
      const endTs24h = bucketTs + 86400;

      for (let j = i + 1; j < sortedTs.length && sortedTs[j] <= endTs24h; j++) {
        const price = priceMap.get(sortedTs[j]);
        if (price && price > 0) {
          const ret = (price - basePrice) / basePrice;
          if (ret > maxReturn24h) maxReturn24h = ret;
          if (ret < maxDrawdown24h) maxDrawdown24h = ret;
        }
        vol24h += volMap.get(sortedTs[j]) || 0;
      }

      const label = classifyOutcome(
        outcomes.return_24h ?? null,
        maxDrawdown24h,
        maxReturn24h
      );
      labelCounts[label]++;

      batchValues.push(
        `($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4}, $${paramIdx + 5}, $${paramIdx + 6}, $${paramIdx + 7}, $${paramIdx + 8}, $${paramIdx + 9})`
      );
      batchParams.push(
        tokenAddress,
        bucketDate,
        outcomes.return_1h ?? null,
        outcomes.return_6h ?? null,
        outcomes.return_24h ?? null,
        outcomes.return_7d ?? null,
        maxReturn24h,
        maxDrawdown24h,
        vol24h,
        label
      );
      paramIdx += 10;
      totalLabeled++;

      // Batch insert every 200 rows
      if (batchValues.length >= 200) {
        await flushOutcomes(pg, batchValues, batchParams);
        batchValues.length = 0;
        batchParams.length = 0;
        paramIdx = 1;
      }
    }

    // Flush remaining for this token
    if (batchValues.length > 0) {
      await flushOutcomes(pg, batchValues, batchParams);
    }

    if ((ti + 1) % 5 === 0 || ti === tokens.length - 1) {
      console.log(`[${ti + 1}/${tokens.length}] ${tokenAddress.slice(0, 12)}... labeled=${totalLabeled} skipped=${totalSkipped}`);
    }
  }

  console.log('\n=== Outcome Labeling Complete ===');
  console.log(`Total labeled: ${totalLabeled}`);
  console.log(`Skipped (existing): ${totalSkipped}`);
  console.log('Label distribution:');
  for (const [label, count] of Object.entries(labelCounts)) {
    const pct = totalLabeled > 0 ? (count / totalLabeled * 100).toFixed(1) : '0';
    console.log(`  ${label}: ${count} (${pct}%)`);
  }

  await shutdown();
}

/**
 * Find the closest bucket timestamp at or after the target.
 * Uses binary search on the sorted timestamp array.
 */
function findClosestBucket(sortedTs, targetTs, startIdx) {
  // Linear search forward from startIdx (usually close)
  for (let i = startIdx; i < sortedTs.length; i++) {
    if (sortedTs[i] >= targetTs) return sortedTs[i];
  }
  // If no bucket at or after target, use the last available
  return sortedTs.length > startIdx ? sortedTs[sortedTs.length - 1] : null;
}

async function flushOutcomes(pg, values, params) {
  const sql = `
    INSERT INTO token_bucket_outcomes
      (token_address, bucket_start_ts, outcome_return_1h, outcome_return_6h,
       outcome_return_24h, outcome_return_7d, outcome_max_return_24h,
       outcome_max_drawdown_24h, outcome_volume_24h_usd, outcome_label)
    VALUES ${values.join(', ')}
    ON CONFLICT (token_address, bucket_start_ts)
    DO UPDATE SET
      outcome_return_1h = EXCLUDED.outcome_return_1h,
      outcome_return_6h = EXCLUDED.outcome_return_6h,
      outcome_return_24h = EXCLUDED.outcome_return_24h,
      outcome_return_7d = EXCLUDED.outcome_return_7d,
      outcome_max_return_24h = EXCLUDED.outcome_max_return_24h,
      outcome_max_drawdown_24h = EXCLUDED.outcome_max_drawdown_24h,
      outcome_volume_24h_usd = EXCLUDED.outcome_volume_24h_usd,
      outcome_label = EXCLUDED.outcome_label,
      computed_at = NOW()
  `;
  await pg.query(sql, params);
}

process.on('SIGINT', async () => { await shutdown(); process.exit(0); });
process.on('SIGTERM', async () => { await shutdown(); process.exit(0); });

main().catch(e => {
  console.error('[OutcomeLabeler] Fatal:', e);
  process.exit(1);
});
