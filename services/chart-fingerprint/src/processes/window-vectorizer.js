/**
 * Process 3: window-vectorizer
 *
 * Computes 6h/24h/7d window summary vectors from z-scored bucket features
 * and writes them as pgvector vectors for similarity search.
 *
 * Modes:
 *   node window-vectorizer.js --backfill              # process all existing data
 *   node window-vectorizer.js --backfill <addr> ...   # specific tokens only
 *   node window-vectorizer.js                          # live mode (polls for new buckets)
 */
const config = require('../../config');
const { connectMongo, getClickhouse, getPg, shutdown } = require('../lib/db');

const FEATURES = [...new Set(config.featureNames)]; // deduplicated
const VECTOR_DIM = 180; // schema dimension
const STATS_PER_FEATURE = 6; // mean, std, min, max, slope, last
const REAL_DIMS = FEATURES.length * STATS_PER_FEATURE; // 29 * 6 = 174
const PAD_DIMS = VECTOR_DIM - REAL_DIMS; // 6 padding zeros

const WINDOWS = config.windowSizes; // { '6h': 72, '24h': 288, '7d': 2016 }

const IS_BACKFILL = process.argv.includes('--backfill');
const CLI_TOKENS = process.argv.filter(a => a.startsWith('0x'));

let cohortStats = null; // loaded from Postgres

/**
 * Load cohort statistics into a fast lookup map.
 * Key: "ageBucket|mcapBucket|featureName|statType" → value
 */
async function loadCohortStats() {
  const pg = getPg();
  const res = await pg.query(
    "SELECT age_bucket, mcap_bucket, feature_name, stat_type, value FROM cohort_statistics WHERE window_size = 'raw'"
  );
  const map = new Map();
  for (const r of res.rows) {
    map.set(`${r.age_bucket}|${r.mcap_bucket}|${r.feature_name}|${r.stat_type}`, r.value);
  }
  console.log(`[Vectorizer] Loaded ${map.size} cohort stat entries`);
  return map;
}

/**
 * Get the age cohort label for a given age in minutes.
 */
function ageCohort(ageMinutes) {
  for (const c of config.ageCohorts) {
    if (ageMinutes < c.maxMinutes) return c.label;
  }
  return config.ageCohorts[config.ageCohorts.length - 1].label;
}

/**
 * Get the mcap cohort label for a given market cap.
 */
function mcapCohort(mcapUsd) {
  if (mcapUsd === null || mcapUsd === undefined || mcapUsd <= 0) return '<100k';
  for (const c of config.mcapCohorts) {
    if (mcapUsd < c.maxUsd) return c.label;
  }
  return config.mcapCohorts[config.mcapCohorts.length - 1].label;
}

/**
 * Z-score a feature value using cohort statistics.
 * Returns 0 if stats are missing or stddev is 0.
 */
function zScore(value, ageBucket, mcapBucket, featureName) {
  if (value === null || value === undefined || !isFinite(value)) return 0;
  const mean = cohortStats.get(`${ageBucket}|${mcapBucket}|${featureName}|mean`);
  const stddev = cohortStats.get(`${ageBucket}|${mcapBucket}|${featureName}|stddev`);
  if (mean === undefined || stddev === undefined || stddev === 0) return 0;
  return (value - mean) / stddev;
}

/**
 * Compute linear regression slope for an array of values.
 * Time is in hours (index * 5/60).
 */
function linearSlope(values) {
  const n = values.length;
  if (n < 2) return 0;

  // x values are time in hours: 0, 5/60, 10/60, ...
  const dt = 5 / 60; // 5 minutes in hours
  let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;
  for (let i = 0; i < n; i++) {
    const x = i * dt;
    const y = values[i];
    sumX += x;
    sumY += y;
    sumXY += x * y;
    sumX2 += x * x;
  }
  const denom = n * sumX2 - sumX * sumX;
  if (denom === 0) return 0;
  return (n * sumXY - sumX * sumY) / denom;
}

/**
 * Compute the 6 summary stats for a feature over a window of z-scored values.
 * Returns [mean, std, min, max, slope, last]
 */
function computeWindowStats(values) {
  const n = values.length;
  if (n === 0) return [0, 0, 0, 0, 0, 0];

  const mean = values.reduce((a, b) => a + b, 0) / n;
  const std = n >= 2
    ? Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1))
    : 0;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const slope = linearSlope(values);
  const last = values[n - 1];

  return [mean, std, min, max, slope, last];
}

/**
 * Build the 180-dim vector for a window of z-scored bucket rows.
 */
function buildVector(zScoredRows, windowBuckets) {
  if (zScoredRows.length < windowBuckets) return null;

  // Take the most recent `windowBuckets` rows
  const windowRows = zScoredRows.slice(-windowBuckets);

  const dims = [];
  for (const feat of FEATURES) {
    const values = windowRows.map(r => r[feat] ?? 0);
    const stats = computeWindowStats(values);
    dims.push(...stats);
  }

  // Pad to VECTOR_DIM
  while (dims.length < VECTOR_DIM) dims.push(0);

  // Clamp NaN/Infinity to 0, and cap extreme values to prevent pgvector overflow
  for (let i = 0; i < dims.length; i++) {
    if (!isFinite(dims[i])) dims[i] = 0;
    else if (dims[i] > 1e6) dims[i] = 1e6;
    else if (dims[i] < -1e6) dims[i] = -1e6;
  }

  return dims;
}

/**
 * Process one token: fetch all its buckets, z-score, compute vectors, write.
 */
async function processToken(tokenAddress) {
  const ch = getClickhouse();
  const pg = getPg();

  // Fetch all buckets for this token, ordered chronologically
  const featureCols = FEATURES.join(', ');
  const result = await ch.query({
    query: `
      SELECT bucket_start_ts, token_age_minutes, mcap_usd_close, ${featureCols}
      FROM token_bucket_features
      WHERE token_address = '${tokenAddress}'
      ORDER BY bucket_start_ts ASC
    `,
    format: 'JSONEachRow',
  });
  const buckets = await result.json();

  if (buckets.length === 0) return { vectors: 0 };

  // Z-score each bucket's features
  const zScoredBuckets = buckets.map(row => {
    const age = ageCohort(row.token_age_minutes || 0);
    const mcap = mcapCohort(row.mcap_usd_close);
    const zRow = { bucket_start_ts: row.bucket_start_ts, age, mcap };
    for (const feat of FEATURES) {
      zRow[feat] = zScore(row[feat], age, mcap, feat);
    }
    return zRow;
  });

  // Compute vectors for each window size, at the most recent complete bucket
  // For backfill: compute at every bucket that has enough history
  let totalVectors = 0;
  let batchValues = [];
  let batchParams = [];
  let paramIdx = 1;
  const seenKeys = new Set(); // dedup (bucket_start_ts, window_size) within a token

  const windowEntries = Object.entries(WINDOWS); // [['6h', 72], ['24h', 288], ['7d', 2016]]

  if (IS_BACKFILL) {
    // For backfill, sample every 12th bucket (1 hour intervals) to keep reasonable size
    // For the most recent 288 buckets (24h), sample every bucket
    const sampleInterval = 12; // one vector per hour for historical
    const recentThreshold = 288;

    for (let i = 0; i < zScoredBuckets.length; i++) {
      const isRecent = i >= zScoredBuckets.length - recentThreshold;
      if (!isRecent && i % sampleInterval !== 0) continue;

      const row = zScoredBuckets[i];
      const rowsUpToHere = zScoredBuckets.slice(0, i + 1);

      for (const [windowName, windowBuckets] of windowEntries) {
        if (rowsUpToHere.length < windowBuckets) continue;

        // Skip duplicate (bucket_start_ts, window_size) keys within the same token
        const dedupKey = `${row.bucket_start_ts}|${windowName}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);

        const vec = buildVector(rowsUpToHere, windowBuckets);
        if (!vec) continue;

        batchValues.push(
          `($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4}, $${paramIdx + 5})`
        );
        batchParams.push(
          tokenAddress,
          row.bucket_start_ts,
          windowName,
          row.age,
          row.mcap,
          `[${vec.join(',')}]`
        );
        paramIdx += 6;
        totalVectors++;

        // Batch write every 200 vectors
        if (batchValues.length >= 200) {
          await flushVectors(pg, batchValues, batchParams);
          batchValues = [];
          batchParams = [];
          paramIdx = 1;
        }
      }
    }
  } else {
    // Live mode: only compute for the most recent bucket
    const lastRow = zScoredBuckets[zScoredBuckets.length - 1];
    for (const [windowName, windowBuckets] of windowEntries) {
      if (zScoredBuckets.length < windowBuckets) continue;
      const vec = buildVector(zScoredBuckets, windowBuckets);
      if (!vec) continue;

      batchValues.push(
        `($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4}, $${paramIdx + 5})`
      );
      batchParams.push(
        tokenAddress,
        lastRow.bucket_start_ts,
        windowName,
        lastRow.age,
        lastRow.mcap,
        `[${vec.join(',')}]`
      );
      paramIdx += 6;
      totalVectors++;
    }
  }

  // Flush remaining
  if (batchValues.length > 0) {
    await flushVectors(pg, batchValues, batchParams);
  }

  return { vectors: totalVectors, buckets: buckets.length };
}

async function flushVectors(pg, values, params) {
  const sql = `
    INSERT INTO token_window_vectors (token_address, bucket_start_ts, window_size, age_cohort, mcap_cohort, vector)
    VALUES ${values.join(', ')}
    ON CONFLICT (token_address, bucket_start_ts, window_size)
    DO UPDATE SET vector = EXCLUDED.vector, age_cohort = EXCLUDED.age_cohort,
                  mcap_cohort = EXCLUDED.mcap_cohort, computed_at = NOW()
  `;
  await pg.query(sql, params);
}

async function runBackfill() {
  const ch = getClickhouse();

  let tokenAddresses;
  if (CLI_TOKENS.length > 0) {
    tokenAddresses = CLI_TOKENS;
    console.log(`Processing ${tokenAddresses.length} tokens from CLI args`);
  } else {
    // Get all unique tokens from ClickHouse
    const result = await ch.query({
      query: 'SELECT DISTINCT token_address FROM token_bucket_features',
      format: 'JSONEachRow',
    });
    const data = await result.json();
    tokenAddresses = data.map(r => r.token_address);
    console.log(`Processing ${tokenAddresses.length} tokens from ClickHouse`);
  }

  let totalVectors = 0;
  const startTime = Date.now();

  for (let i = 0; i < tokenAddresses.length; i++) {
    const addr = tokenAddresses[i];
    try {
      const result = await processToken(addr);
      totalVectors += result.vectors;
      console.log(`[${i + 1}/${tokenAddresses.length}] ${addr.slice(0, 12)}...: ${result.vectors} vectors (${result.buckets} buckets)`);
    } catch (e) {
      console.error(`[${i + 1}/${tokenAddresses.length}] ${addr.slice(0, 12)}... FAIL: ${e.message}`);
    }
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nBackfill complete: ${totalVectors} vectors for ${tokenAddresses.length} tokens in ${elapsed}s`);
}

async function runLive() {
  console.log('Live mode: polling for new buckets...');
  // TODO: implement polling loop for production
  // For now, just process all tokens once
  await runBackfill();
}

async function main() {
  console.log('=== Window Vectorizer ===');
  console.log(`Features: ${FEATURES.length}, Vector dim: ${VECTOR_DIM}, Padding: ${PAD_DIMS}`);
  console.log(`Mode: ${IS_BACKFILL ? 'backfill' : 'live'}`);

  await connectMongo();
  getClickhouse();
  getPg();

  // Load cohort stats
  cohortStats = await loadCohortStats();

  if (IS_BACKFILL) {
    await runBackfill();
  } else {
    await runLive();
  }

  await shutdown();
}

process.on('SIGINT', async () => { await shutdown(); process.exit(0); });
process.on('SIGTERM', async () => { await shutdown(); process.exit(0); });

main().catch(e => {
  console.error('[Vectorizer] Fatal:', e);
  process.exit(1);
});
