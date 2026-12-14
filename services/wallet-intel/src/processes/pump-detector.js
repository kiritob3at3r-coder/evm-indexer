/**
 * Process 5: pump-event-detector (daily batch)
 *
 * Scans ClickHouse token_bucket_features for pump events:
 *   - > 2x price move over < 24h window
 *   - > $50k volume in that window
 *
 * Idempotent: uses ON CONFLICT to skip already-detected events.
 */
const http = require('http');
const config = require('../../config');
const { connectMongo, getPg, shutdown } = require('../lib/db');

async function main() {
  const pg = getPg();

  console.log('[pump-detector] Starting pump event detection');

  // Query ClickHouse for potential pump events per token
  // Strategy: for each token, find 24h windows where close_price_usd >= 2 * open_price_usd
  const query = `
    SELECT
      token_address,
      min(bucket_start_ts) as window_start,
      max(bucket_start_ts) as window_end,
      min(open_price_usd) as min_price,
      max(close_price_usd) as max_price,
      max(close_price_usd) / nullIf(min(open_price_usd), 0) as multiplier,
      sum(vol_usd_bucket) as total_volume
    FROM chart_fingerprint.token_bucket_features
    WHERE close_price_usd > 0 AND open_price_usd > 0
    GROUP BY token_address,
             toStartOfInterval(bucket_start_ts, INTERVAL 24 HOUR)
    HAVING multiplier >= 2 AND total_volume >= 50000
    ORDER BY token_address, window_start
    FORMAT JSONEachRow
  `;

  console.log('[pump-detector] Querying ClickHouse...');
  const events = await clickhouseQuery(query);
  console.log(`[pump-detector] Found ${events.length} potential pump windows`);

  // Deduplicate by merging overlapping windows per token
  const byToken = new Map();
  for (const e of events) {
    if (!byToken.has(e.token_address)) byToken.set(e.token_address, []);
    byToken.get(e.token_address).push(e);
  }

  let inserted = 0;
  for (const [token, windows] of byToken) {
    // Merge overlapping windows
    const merged = mergeWindows(windows);
    for (const w of merged) {
      // Cap multiplier to prevent REAL overflow
      const mult = Math.min(parseFloat(w.multiplier) || 0, 1e6);
      const peakPrice = parseFloat(w.max_price) || 0;
      const vol = parseFloat(w.total_volume) || 0;
      if (mult < 2 || !isFinite(mult)) continue;

      const { rows } = await pg.query(
        `INSERT INTO pump_events (token_address, pump_start_ts, pump_end_ts, peak_price_usd, multiplier, volume_during_usd)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING
         RETURNING pump_event_id`,
        [token, w.window_start, w.window_end, peakPrice, mult, vol]
      );
      if (rows.length > 0) inserted++;
    }
  }

  console.log(`[pump-detector] Inserted ${inserted} new pump events across ${byToken.size} tokens`);

  // Update global base rate
  const { rows: [{ count: totalBuys }] } = await pg.query(
    "SELECT COUNT(*) FROM swap_attributions WHERE is_buy = true AND beneficial_owner IS NOT NULL"
  );
  const { rows: [{ count: totalPumps }] } = await pg.query(
    "SELECT COUNT(*) FROM pump_events"
  );
  await pg.query(
    `INSERT INTO global_base_rates (metric, value, computed_at_ts)
     VALUES ('total_pump_events', $1, NOW()),
            ('total_attributable_buys', $2, NOW())
     ON CONFLICT (metric) DO UPDATE SET value = EXCLUDED.value, computed_at_ts = NOW()`,
    [totalPumps, totalBuys]
  );

  console.log('[pump-detector] Done');
  await shutdown();
  process.exit(0);
}

function mergeWindows(windows) {
  if (windows.length <= 1) return windows;
  windows.sort((a, b) => new Date(a.window_start) - new Date(b.window_start));

  const merged = [windows[0]];
  for (let i = 1; i < windows.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = windows[i];
    const prevEnd = new Date(prev.window_end).getTime();
    const currStart = new Date(curr.window_start).getTime();

    if (currStart <= prevEnd + 24 * 3600 * 1000) {
      // Overlap — merge
      prev.window_end = new Date(Math.max(prevEnd, new Date(curr.window_end).getTime())).toISOString();
      prev.max_price = Math.max(prev.max_price, curr.max_price);
      prev.multiplier = Math.max(prev.multiplier, curr.multiplier);
      prev.total_volume = (parseFloat(prev.total_volume) + parseFloat(curr.total_volume));
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

function clickhouseQuery(query) {
  return new Promise((resolve, reject) => {
    const url = new URL(config.clickhouse.url);
    const data = query;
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
        if (res.statusCode !== 200) {
          return reject(new Error(`ClickHouse ${res.statusCode}: ${body.slice(0, 200)}`));
        }
        if (!body) return resolve([]);
        try {
          const lines = body.split('\n').filter(l => l.trim());
          resolve(lines.map(l => JSON.parse(l)));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('ClickHouse timeout')); });
    req.write(data);
    req.end();
  });
}

main().catch(err => {
  console.error('[pump-detector] FATAL:', err);
  process.exit(1);
});
