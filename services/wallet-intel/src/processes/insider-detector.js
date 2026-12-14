/**
 * Process 7: insider-detector (daily batch)
 *
 * For each pump event:
 *   1. Define pre-pump accumulation window (6-72h before pump start)
 *   2. Find wallets that accumulated in that window
 *   3. Score wallets with insider_score based on lift over base rate
 *
 * Depends on pump_events being populated (Process 5).
 */
const config = require('../../config');
const { connectMongo, getPg, shutdown } = require('../lib/db');

async function main() {
  const pg = getPg();

  console.log('[insider] Starting insider detection');

  // Get all pump events
  const { rows: pumpEvents } = await pg.query(
    'SELECT pump_event_id, token_address, pump_start_ts, multiplier, volume_during_usd FROM pump_events ORDER BY pump_start_ts'
  );
  console.log(`[insider] Processing ${pumpEvents.length} pump events`);

  let totalAccumulations = 0;

  for (const pump of pumpEvents) {
    // Pre-pump window: 6h to 72h before pump start
    const pumpStart = new Date(pump.pump_start_ts);
    const windowStart = new Date(pumpStart.getTime() - 72 * 3600 * 1000);
    const windowEnd = new Date(pumpStart.getTime() - 6 * 3600 * 1000);

    // Find wallets that bought this token in the pre-pump window
    const { rows: buyers } = await pg.query(`
      SELECT
        sa.beneficial_owner,
        wc.cluster_id,
        SUM(CASE WHEN sa.is_buy THEN sa.amount_usd ELSE 0 END) as buy_usd,
        SUM(CASE WHEN sa.is_buy THEN sa.amount_token ELSE 0 END) as buy_tokens,
        COUNT(*) as trade_count
      FROM swap_attributions sa
      JOIN wallet_clusters wc ON wc.root_address = sa.beneficial_owner
      WHERE sa.token_address = $1
        AND sa.swap_ts BETWEEN $2 AND $3
        AND sa.beneficial_owner IS NOT NULL
        AND sa.is_buy = true
        AND sa.attribution_class IN ('direct_eoa', 'trading_bot_proxy', 'unknown_contract_with_eoa_beneficiary')
      GROUP BY sa.beneficial_owner, wc.cluster_id
      HAVING SUM(CASE WHEN sa.is_buy THEN sa.amount_usd ELSE 0 END) >= 5000
         OR COUNT(*) >= 3
    `, [pump.token_address, windowStart, windowEnd]);

    for (const buyer of buyers) {
      // Check if they profited after the pump
      const { rows: [pnlRow] } = await pg.query(`
        SELECT COALESCE(SUM(realized_pnl_usd), 0) as pnl
        FROM wallet_trade_pnl
        WHERE cluster_id = $1 AND token_address = $2 AND sell_ts > $3
      `, [buyer.cluster_id, pump.token_address, pump.pump_start_ts]);

      const realizedPnl = parseFloat(pnlRow?.pnl || 0);

      await pg.query(`
        INSERT INTO pre_pump_accumulation (
          cluster_id, token_address, pump_event_id,
          accumulation_window_start_ts, position_size_usd,
          subsequent_realized_pnl_usd
        ) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT DO NOTHING
      `, [
        buyer.cluster_id, pump.token_address, pump.pump_event_id,
        windowStart, buyer.buy_usd, realizedPnl,
      ]);

      totalAccumulations++;
    }
  }

  console.log(`[insider] Found ${totalAccumulations} pre-pump accumulation events`);

  // Compute insider scores per wallet cluster
  console.log('[insider] Computing insider scores...');

  // Global base rate: % of all buys that happen to be in a pre-pump window
  const { rows: [globalRate] } = await pg.query(`
    SELECT
      (SELECT COUNT(*) FROM pre_pump_accumulation)::float /
      NULLIF((SELECT COUNT(DISTINCT wc.cluster_id)
              FROM swap_attributions sa
              JOIN wallet_clusters wc ON wc.root_address = sa.beneficial_owner
              WHERE sa.is_buy = true AND sa.beneficial_owner IS NOT NULL), 0)
      as base_rate
  `);
  const baseRate = parseFloat(globalRate?.base_rate || 0.05);

  // Per-cluster insider scoring
  const { rows: clusterStats } = await pg.query(`
    SELECT
      ppa.cluster_id,
      COUNT(DISTINCT ppa.pump_event_id) as pre_pump_count,
      COUNT(DISTINCT CASE WHEN ppa.subsequent_realized_pnl_usd > 0 THEN ppa.pump_event_id END) as profitable_count,
      (SELECT COUNT(DISTINCT sa.token_address) FROM swap_attributions sa
       JOIN wallet_clusters wc ON wc.root_address = sa.beneficial_owner
       WHERE wc.cluster_id = ppa.cluster_id AND sa.is_buy = true) as total_tokens_bought
    FROM pre_pump_accumulation ppa
    GROUP BY ppa.cluster_id
    HAVING COUNT(DISTINCT ppa.pump_event_id) >= 2
  `);

  let scored = 0;
  for (const cs of clusterStats) {
    const walletRate = cs.total_tokens_bought > 0
      ? cs.pre_pump_count / cs.total_tokens_bought
      : 0;
    const lift = baseRate > 0 ? walletRate / baseRate : 1;
    const profitRate = cs.pre_pump_count > 0 ? cs.profitable_count / cs.pre_pump_count : 0;

    // Insider score: combination of lift, count, and profit rate
    let score = 0;
    score += Math.min(30, lift * 10); // lift component (0-30)
    score += Math.min(30, cs.pre_pump_count * 5); // count component (0-30)
    score += profitRate * 40; // profit rate component (0-40)
    score = Math.min(100, Math.max(0, score));

    await pg.query(`
      UPDATE wallet_profiles SET insider_score = $1, computed_at_ts = NOW()
      WHERE cluster_id = $2
    `, [score, cs.cluster_id]);
    scored++;
  }

  // Store base rate
  await pg.query(`
    INSERT INTO global_base_rates (metric, value, computed_at_ts)
    VALUES ('insider_base_rate', $1, NOW())
    ON CONFLICT (metric) DO UPDATE SET value = $1, computed_at_ts = NOW()
  `, [baseRate]);

  console.log(`[insider] Scored ${scored} wallet clusters. Base rate: ${(baseRate * 100).toFixed(2)}%`);
  console.log('[insider] Done');

  await shutdown();
  process.exit(0);
}

main().catch(err => {
  console.error('[insider] FATAL:', err);
  process.exit(1);
});
