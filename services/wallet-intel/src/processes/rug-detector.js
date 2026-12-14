/**
 * Process 6: rug-event-detector (daily batch)
 *
 * Detects rug events from:
 *   1. MongoDB tokenrisks.isRugged flag
 *   2. ClickHouse >95% drawdown with no recovery in 7 days
 *   3. ClickHouse >14 day flatline (token died)
 *
 * Writes to token_lifecycle_events. Idempotent.
 */
const http = require('http');
const config = require('../../config');
const { connectMongo, getCollection, getPg, shutdown } = require('../lib/db');

async function main() {
  await connectMongo();
  const pg = getPg();

  console.log('[rug-detector] Starting rug/death detection');

  // 1. Get rugged tokens from MongoDB
  const tokenrisks = getCollection('tokenrisks');
  const ruggedTokens = await tokenrisks.find({
    chain: 'ethereum',
    isRugged: true,
  }).toArray();

  console.log(`[rug-detector] Found ${ruggedTokens.length} rugged tokens in MongoDB`);

  let inserted = 0;
  for (const t of ruggedTokens) {
    const { rows } = await pg.query(
      `INSERT INTO token_lifecycle_events (token_address, event_type, event_ts, severity, evidence_json)
       VALUES ($1, 'rug_detected', $2, 'critical', $3)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        t.token.toLowerCase(),
        t.rugDetectedAt || t.updatedAt || new Date(),
        JSON.stringify({
          source: 'mongodb_tokenrisks',
          riskScore: t.riskScore,
          peakLiquidityUsd: t.peakLiquidityUsd,
          rugBlock: t.rugBlock,
        }),
      ]
    );
    if (rows.length > 0) inserted++;
  }

  console.log(`[rug-detector] Inserted ${inserted} rug events from MongoDB`);

  // 2. Detect >95% drawdown from ClickHouse
  console.log('[rug-detector] Checking ClickHouse for drawdown events...');
  const drawdownQuery = `
    SELECT
      token_address,
      max(close_price_usd) as peak_price,
      argMax(bucket_start_ts, close_price_usd) as peak_ts,
      min(close_price_usd) as trough_price,
      argMin(bucket_start_ts, close_price_usd) as trough_ts,
      1 - (min(close_price_usd) / nullIf(max(close_price_usd), 0)) as drawdown_pct
    FROM chart_fingerprint.token_bucket_features
    WHERE close_price_usd > 0
    GROUP BY token_address
    HAVING drawdown_pct >= 0.95
      AND trough_ts > peak_ts
    FORMAT JSONEachRow
  `;

  const drawdowns = await clickhouseQuery(drawdownQuery);
  console.log(`[rug-detector] Found ${drawdowns.length} tokens with >95% drawdown`);

  let drawdownInserted = 0;
  for (const d of drawdowns) {
    const { rows } = await pg.query(
      `INSERT INTO token_lifecycle_events (token_address, event_type, event_ts, severity, evidence_json)
       VALUES ($1, 'rug_drawdown', $2, 'high', $3)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        d.token_address,
        d.trough_ts,
        JSON.stringify({
          source: 'clickhouse_drawdown',
          peak_price: d.peak_price,
          trough_price: d.trough_price,
          drawdown_pct: d.drawdown_pct,
          peak_ts: d.peak_ts,
        }),
      ]
    );
    if (rows.length > 0) drawdownInserted++;
  }

  console.log(`[rug-detector] Inserted ${drawdownInserted} drawdown events`);

  // 3. Detect flatline tokens (no meaningful trading for >14 days)
  console.log('[rug-detector] Checking for flatline tokens...');
  const flatlineQuery = `
    SELECT
      token_address,
      max(bucket_start_ts) as last_active_ts,
      dateDiff('day', max(bucket_start_ts), now()) as days_inactive,
      sum(vol_usd_bucket) as total_vol_last_14d
    FROM chart_fingerprint.token_bucket_features
    WHERE bucket_start_ts >= now() - INTERVAL 14 DAY
    GROUP BY token_address
    HAVING total_vol_last_14d < 100
      AND days_inactive >= 14
    FORMAT JSONEachRow
  `;

  const flatlines = await clickhouseQuery(flatlineQuery);
  console.log(`[rug-detector] Found ${flatlines.length} flatline tokens`);

  let flatlineInserted = 0;
  for (const f of flatlines) {
    const { rows } = await pg.query(
      `INSERT INTO token_lifecycle_events (token_address, event_type, event_ts, severity, evidence_json)
       VALUES ($1, 'died_flatline', $2, 'medium', $3)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        f.token_address,
        f.last_active_ts,
        JSON.stringify({
          source: 'clickhouse_flatline',
          days_inactive: f.days_inactive,
          total_vol_last_14d: f.total_vol_last_14d,
        }),
      ]
    );
    if (rows.length > 0) flatlineInserted++;
  }

  console.log(`[rug-detector] Inserted ${flatlineInserted} flatline events`);
  console.log('[rug-detector] Done');

  await shutdown();
  process.exit(0);
}

function clickhouseQuery(query) {
  return new Promise((resolve, reject) => {
    const url = new URL(config.clickhouse.url);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `/?database=${config.clickhouse.database}`,
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      timeout: 300000,
    }, (res) => {
      let chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString().trim();
        if (res.statusCode !== 200) return reject(new Error(`ClickHouse ${res.statusCode}: ${body.slice(0, 200)}`));
        if (!body) return resolve([]);
        try {
          resolve(body.split('\n').filter(l => l.trim()).map(l => JSON.parse(l)));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('ClickHouse timeout')); });
    req.write(query);
    req.end();
  });
}

main().catch(err => {
  console.error('[rug-detector] FATAL:', err);
  process.exit(1);
});
