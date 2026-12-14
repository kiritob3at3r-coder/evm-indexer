/**
 * Process 4: cohort-stats-updater
 *
 * Daily batch job. Computes cohort statistics (mean, stddev) per feature
 * across (age_bucket, mcap_bucket) cohorts from the trailing 30 days
 * of bucket data in ClickHouse. Writes to cohort_statistics in Postgres.
 *
 * Usage:
 *   node cohort-stats-updater.js          # run once (cron/manual)
 *   node cohort-stats-updater.js --days 7 # override trailing window
 */
const config = require('../../config');
const { connectMongo, getClickhouse, getPg, shutdown } = require('../lib/db');

const TRAILING_DAYS = (() => {
  const eqArg = process.argv.find(a => a.startsWith('--days='));
  if (eqArg) return parseInt(eqArg.split('=')[1]) || 30;
  const idx = process.argv.indexOf('--days');
  if (idx >= 0 && process.argv[idx + 1]) return parseInt(process.argv[idx + 1]) || 30;
  return 30;
})();

// Feature list for cohort stats
const FEATURES = config.featureNames;

// Deduplicate features (config has vol_usd_bucket twice)
const UNIQUE_FEATURES = [...new Set(FEATURES)];

/**
 * Classify token age in minutes into cohort label.
 */
function ageCohort(ageMinutes) {
  for (const c of config.ageCohorts) {
    if (ageMinutes < c.maxMinutes) return c.label;
  }
  return config.ageCohorts[config.ageCohorts.length - 1].label;
}

/**
 * Classify market cap into cohort label.
 */
function mcapCohort(mcapUsd) {
  if (mcapUsd === null || mcapUsd === undefined || mcapUsd <= 0) return '<100k';
  for (const c of config.mcapCohorts) {
    if (mcapUsd < c.maxUsd) return c.label;
  }
  return config.mcapCohorts[config.mcapCohorts.length - 1].label;
}

/**
 * Compute mean and stddev for an array of numbers.
 */
function computeStats(values) {
  if (values.length === 0) return { mean: 0, stddev: 0 };
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { mean, stddev: 0 };
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1);
  return { mean, stddev: Math.sqrt(variance) };
}

async function main() {
  console.log('=== Cohort Stats Updater ===');
  console.log(`Trailing window: ${TRAILING_DAYS} days`);
  console.log(`Features: ${UNIQUE_FEATURES.length}`);

  await connectMongo();
  const ch = getClickhouse();
  const pg = getPg();

  // Compute cutoff timestamp
  const cutoffTs = Math.floor(Date.now() / 1000) - TRAILING_DAYS * 86400;
  const cutoffDate = new Date(cutoffTs * 1000).toISOString().slice(0, 19);

  console.log(`Cutoff: ${cutoffDate} UTC`);

  // Build ClickHouse query to fetch all features for the trailing window
  const featureCols = UNIQUE_FEATURES.join(', ');
  const query = `
    SELECT
      token_age_minutes,
      mcap_usd_close,
      ${featureCols}
    FROM token_bucket_features
    WHERE bucket_start_ts >= '${cutoffDate}'
  `;

  console.log('Streaming bucket data from ClickHouse...');
  const result = await ch.query({ query, format: 'JSONEachRow' });

  // Stream rows and accumulate running statistics (sum, sumSq, count)
  // instead of storing all 2M+ rows in memory.
  // Key: "ageCohort|mcapCohort|featureName" → { sum, sumSq, count }
  const cohortAccum = new Map();
  let rowCount = 0;

  const stream = result.stream();
  for await (const rows of stream) {
    for (const row of rows) {
      const parsed = row.json();
      rowCount++;

      const ageLabel = ageCohort(parsed.token_age_minutes || 0);
      const mcapLabel = mcapCohort(parsed.mcap_usd_close);

      for (const feat of UNIQUE_FEATURES) {
        const val = parsed[feat];
        if (val === null || val === undefined || !isFinite(val)) continue;

        // Sanity clamp for percentage features
        if (feat === 'top10_concentration_pct' && (val < 0 || val > 100)) continue;
        if (feat === 'buy_sell_usd_ratio' && (val < 0 || val > 1)) continue;
        if (feat === 'buy_to_sell_wallet_ratio_bucket' && (val < 0 || val > 1)) continue;

        const key = `${ageLabel}|${mcapLabel}|${feat}`;
        let acc = cohortAccum.get(key);
        if (!acc) { acc = { sum: 0, sumSq: 0, count: 0 }; cohortAccum.set(key, acc); }
        acc.sum += val;
        acc.sumSq += val * val;
        acc.count++;
      }
    }
    if (rowCount % 500000 === 0) console.log(`  Streamed ${rowCount} rows...`);
  }
  console.log(`Streamed ${rowCount} bucket rows total`);

  if (rowCount === 0) {
    console.log('No data in trailing window. Exiting.');
    await shutdown();
    return;
  }

  console.log(`Computing stats for ${cohortAccum.size} cohort-feature combinations...`);

  // Compute stats from running accumulators and batch insert into Postgres
  const insertValues = [];
  const insertParams = [];
  let paramIdx = 1;
  let totalCohorts = 0;
  let skippedSmall = 0;

  for (const [key, acc] of cohortAccum.entries()) {
    const [ageBucket, mcapBucket, featureName] = key.split('|');

    // Skip cohorts with too few samples
    if (acc.count < 5) {
      skippedSmall++;
      continue;
    }

    // Compute mean and stddev from running sums (Bessel's correction)
    const mean = acc.sum / acc.count;
    const variance = acc.count >= 2
      ? (acc.sumSq - (acc.sum * acc.sum) / acc.count) / (acc.count - 1)
      : 0;
    const stddev = Math.sqrt(Math.max(0, variance));

    // Insert both mean and stddev rows
    // window_size = 'raw' for bucket-level stats
    for (const [statType, statValue] of [['mean', mean], ['stddev', stddev]]) {
      insertValues.push(
        `($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4}, $${paramIdx + 5}, $${paramIdx + 6})`
      );
      insertParams.push(ageBucket, mcapBucket, featureName, 'raw', statType, statValue, acc.count);
      paramIdx += 7;
    }
    totalCohorts++;

    // Batch insert every 500 cohorts (1000 rows)
    if (insertValues.length >= 1000) {
      await flushBatch(pg, insertValues, insertParams);
      insertValues.length = 0;
      insertParams.length = 0;
      paramIdx = 1;
    }
  }

  // Flush remaining
  if (insertValues.length > 0) {
    await flushBatch(pg, insertValues, insertParams);
  }

  console.log(`\nWritten ${totalCohorts} cohort-feature stats (${totalCohorts * 2} rows: mean + stddev)`);
  console.log(`Skipped ${skippedSmall} cohorts with < 5 samples`);

  // Print summary by cohort
  await printSummary(pg);

  await shutdown();
  console.log('=== Cohort Stats Update Complete ===');
}

async function flushBatch(pg, insertValues, insertParams) {
  const sql = `
    INSERT INTO cohort_statistics (age_bucket, mcap_bucket, feature_name, window_size, stat_type, value, sample_count)
    VALUES ${insertValues.join(', ')}
    ON CONFLICT (age_bucket, mcap_bucket, feature_name, window_size, stat_type)
    DO UPDATE SET value = EXCLUDED.value, sample_count = EXCLUDED.sample_count, updated_at = NOW()
  `;
  await pg.query(sql, insertParams);
}

async function printSummary(pg) {
  const res = await pg.query(`
    SELECT age_bucket, mcap_bucket, count(*) / 2 as feature_count,
           sum(sample_count) / count(*) as avg_samples
    FROM cohort_statistics
    WHERE window_size = 'raw'
    GROUP BY age_bucket, mcap_bucket
    ORDER BY age_bucket, mcap_bucket
  `);

  console.log('\nCohort summary:');
  console.log('Age Cohort     | MCap Cohort  | Features | Avg Samples');
  console.log('---------------|-------------|----------|------------');
  for (const r of res.rows) {
    console.log(
      `${r.age_bucket.padEnd(15)}| ${r.mcap_bucket.padEnd(12)}| ${String(r.feature_count).padStart(8)} | ${String(Math.round(r.avg_samples)).padStart(11)}`
    );
  }
}

process.on('SIGINT', async () => { await shutdown(); process.exit(0); });
process.on('SIGTERM', async () => { await shutdown(); process.exit(0); });

main().catch(e => {
  console.error('[CohortStats] Fatal:', e);
  process.exit(1);
});
