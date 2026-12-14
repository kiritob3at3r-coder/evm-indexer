/**
 * Process 9: wallet-profile-builder (daily batch)
 *
 * For each wallet cluster, computes aggregate profile metrics:
 *   - Realized PnL (all-time, 90d, 30d)
 *   - Win rate per round-trip
 *   - Sniper classification
 *   - Rug exposure
 *   - Final tags
 *
 * Optimized: uses bulk SQL queries instead of per-cluster loops.
 */
const config = require('../../config');
const { connectMongo, getPg, getCfPg, shutdown } = require('../lib/db');

async function main() {
  const pg = getPg();

  console.log('[profile] Starting wallet profile builder');

  // Load all clusters
  const { rows: clusters } = await pg.query(
    'SELECT cluster_id, root_address FROM wallet_clusters'
  );
  console.log(`[profile] Building profiles for ${clusters.length} clusters`);

  const now = new Date();
  const d30 = new Date(now.getTime() - 30 * 86400000);
  const d90 = new Date(now.getTime() - 90 * 86400000);

  // ── Phase 1: PnL stats from wallet_trade_pnl (643K rows, indexed) ──
  console.log('[profile] Phase 1: PnL stats...');
  const pnlMap = new Map();
  const { rows: pnlRows } = await pg.query(`
    SELECT cluster_id,
      SUM(realized_pnl_usd) as pnl_all,
      SUM(realized_pnl_usd) FILTER (WHERE sell_ts >= $1) as pnl_90d,
      SUM(realized_pnl_usd) FILTER (WHERE sell_ts >= $2) as pnl_30d
    FROM wallet_trade_pnl
    GROUP BY cluster_id
  `, [d90, d30]);
  for (const r of pnlRows) pnlMap.set(r.cluster_id, r);
  console.log(`[profile]   PnL computed for ${pnlRows.length} clusters`);

  // ── Phase 2: Win rate per token round-trip ──
  console.log('[profile] Phase 2: Win rates...');
  const winMap = new Map();
  const { rows: winRows } = await pg.query(`
    SELECT cluster_id,
      COUNT(*) FILTER (WHERE token_pnl > 0) as wins,
      COUNT(*) FILTER (WHERE token_pnl <= 0) as losses,
      AVG(token_pnl) FILTER (WHERE token_pnl > 0) as avg_win,
      AVG(token_pnl) FILTER (WHERE token_pnl <= 0) as avg_loss
    FROM (
      SELECT cluster_id, token_address, SUM(realized_pnl_usd) as token_pnl
      FROM wallet_trade_pnl
      GROUP BY cluster_id, token_address
    ) sub
    GROUP BY cluster_id
  `);
  for (const r of winRows) winMap.set(r.cluster_id, r);
  console.log(`[profile]   Win rates for ${winRows.length} clusters`);

  // ── Phase 3: Prep temp tables for sniper & rug detection ──
  console.log('[profile] Phase 3: Building temp tables...');

  // First block per token (for sniper detection)
  await pg.query(`
    CREATE TEMP TABLE token_first_block AS
    SELECT token_address, MIN(block_number) as first_block
    FROM swap_attributions
    WHERE is_buy = true
    GROUP BY token_address
  `);
  await pg.query('CREATE INDEX ON token_first_block (token_address)');
  console.log('[profile]   token_first_block ready');

  // Lifecycle summary (for rug detection) — 1 row per token
  await pg.query(`
    CREATE TEMP TABLE token_lifecycle_summary AS
    SELECT token_address,
      bool_or(event_type IN ('rug_detected', 'rug_drawdown')) as is_rugged,
      bool_or(event_type = 'died_flatline') as is_died
    FROM token_lifecycle_events
    GROUP BY token_address
  `);
  await pg.query('CREATE INDEX ON token_lifecycle_summary (token_address)');
  console.log('[profile]   token_lifecycle_summary ready');

  // ── Phase 4: Combined swap_attributions scan (trade counts + sniper + rug) ──
  console.log('[profile] Phase 4: Swap attribution stats (single scan)...');
  const swapMap = new Map();
  const { rows: swapRows } = await pg.query(`
    SELECT wc.cluster_id,
      COUNT(*) FILTER (WHERE sa.attribution_class IN ('direct_eoa', 'trading_bot_proxy', 'unknown_contract_with_eoa_beneficiary')) as trade_count,
      COUNT(DISTINCT sa.token_address) as distinct_tokens,
      COUNT(DISTINCT sa.token_address) FILTER (WHERE sa.is_buy) as tokens_bought,
      COUNT(DISTINCT sa.token_address) FILTER (WHERE sa.is_buy AND tls.is_rugged) as tokens_rugged,
      COUNT(DISTINCT sa.token_address) FILTER (WHERE sa.is_buy AND tls.is_died) as tokens_died,
      COUNT(*) FILTER (WHERE sa.is_buy AND tfb.first_block IS NOT NULL AND sa.block_number <= tfb.first_block + 3) as snipe_count
    FROM swap_attributions sa
    JOIN wallet_clusters wc ON wc.root_address = sa.beneficial_owner
    LEFT JOIN token_lifecycle_summary tls ON tls.token_address = sa.token_address
    LEFT JOIN token_first_block tfb ON tfb.token_address = sa.token_address
    WHERE sa.beneficial_owner IS NOT NULL
    GROUP BY wc.cluster_id
  `);
  for (const r of swapRows) swapMap.set(r.cluster_id, r);
  console.log(`[profile]   Swap stats for ${swapRows.length} clusters`);

  // Clean up temp tables
  await pg.query('DROP TABLE IF EXISTS token_first_block');
  await pg.query('DROP TABLE IF EXISTS token_lifecycle_summary');

  // ── Phase 5: Existing insider scores & freshness ──
  console.log('[profile] Phase 5: Existing scores & freshness...');
  const insiderMap = new Map();
  const { rows: insiderRows } = await pg.query(
    'SELECT cluster_id, insider_score FROM wallet_profiles WHERE insider_score IS NOT NULL'
  );
  for (const r of insiderRows) insiderMap.set(r.cluster_id, parseFloat(r.insider_score));

  const freshnessMap = new Map();
  const { rows: freshnessRows } = await pg.query(`
    SELECT wc.cluster_id, wo.freshness_score
    FROM wallet_clusters wc
    JOIN wallet_origin wo ON wo.address = wc.root_address
  `);
  for (const r of freshnessRows) freshnessMap.set(r.cluster_id, parseFloat(r.freshness_score));
  console.log(`[profile]   Freshness for ${freshnessRows.length} clusters`);

  // ── Phase 6: Build and upsert profiles ──
  console.log('[profile] Phase 6: Inserting profiles...');

  // Use transaction + deferred sync for faster inserts
  await pg.query('SET synchronous_commit = off');

  let processed = 0;
  const BATCH_SIZE = 500;

  for (let i = 0; i < clusters.length; i += BATCH_SIZE) {
    const batch = clusters.slice(i, i + BATCH_SIZE);
    await pg.query('BEGIN');

    for (const cluster of batch) {
      const cid = cluster.cluster_id;
      const pnl = pnlMap.get(cid);
      const win = winMap.get(cid);
      const sw = swapMap.get(cid);
      const insiderScore = insiderMap.get(cid) || null;
      const freshnessScore = freshnessMap.get(cid) || null;

      const pnlAll = parseFloat(pnl?.pnl_all || 0);
      const pnl90d = parseFloat(pnl?.pnl_90d || 0);
      const pnl30d = parseFloat(pnl?.pnl_30d || 0);

      const wins = parseInt(win?.wins || 0);
      const losses = parseInt(win?.losses || 0);
      const winRate = (wins + losses) > 0 ? wins / (wins + losses) : null;
      const avgWin = win?.avg_win ? parseFloat(win.avg_win) : null;
      const avgLoss = win?.avg_loss ? parseFloat(win.avg_loss) : null;

      const tradeCount = parseInt(sw?.trade_count || 0);
      const distinctTokens = parseInt(sw?.distinct_tokens || 0);
      const snipeCount = parseInt(sw?.snipe_count || 0);
      const tokensBought = parseInt(sw?.tokens_bought || 0);
      const tokensRugged = parseInt(sw?.tokens_rugged || 0);
      const tokensDied = parseInt(sw?.tokens_died || 0);

      const snipeSelectivity = tradeCount > 0 ? snipeCount / tradeCount : 0;
      const rugExposure = tokensBought > 0 ? tokensRugged / tokensBought : 0;

      let sniperClass = 'not_a_sniper';
      if (snipeCount >= 50 && snipeSelectivity > 0.3) sniperClass = 'pure_snipe_bot';
      else if (snipeCount >= 5 && snipeSelectivity < 0.05) sniperClass = 'strategic_sniper';
      else if (snipeCount >= 2 && snipeCount < 5) sniperClass = 'occasional_sniper';

      // Build tags
      const tags = [];
      if (pnlAll > 100000) tags.push('whale');
      if (pnlAll > 10000 && winRate > 0.6) tags.push('smart');
      if (sniperClass === 'strategic_sniper') tags.push('sniper_strategic');
      if (sniperClass === 'pure_snipe_bot') tags.push('sniper_bot');
      if (rugExposure > 0.5 && pnlAll > 0) tags.push('scammer_adjacent');
      if (rugExposure > 0.5 && pnlAll < 0) tags.push('degen');
      if ((insiderScore || 0) > 50) tags.push('insider');

      await pg.query(`
        INSERT INTO wallet_profiles (
          cluster_id, primary_address,
          realized_pnl_usd_alltime, realized_pnl_usd_90d, realized_pnl_usd_30d,
          win_rate, avg_win_usd, avg_loss_usd,
          median_hold_minutes, trade_count, distinct_tokens_count,
          snipe_count, snipe_success_rate, snipe_selectivity, sniper_class,
          tokens_rugged_count, tokens_died_count, rug_exposure_ratio,
          insider_score, scammer_proximity_score, freshness_score_aggregate,
          tags, computed_at_ts
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
          $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, NOW()
        )
        ON CONFLICT (cluster_id) DO UPDATE SET
          primary_address = EXCLUDED.primary_address,
          realized_pnl_usd_alltime = EXCLUDED.realized_pnl_usd_alltime,
          realized_pnl_usd_90d = EXCLUDED.realized_pnl_usd_90d,
          realized_pnl_usd_30d = EXCLUDED.realized_pnl_usd_30d,
          win_rate = EXCLUDED.win_rate,
          avg_win_usd = EXCLUDED.avg_win_usd,
          avg_loss_usd = EXCLUDED.avg_loss_usd,
          median_hold_minutes = EXCLUDED.median_hold_minutes,
          trade_count = EXCLUDED.trade_count,
          distinct_tokens_count = EXCLUDED.distinct_tokens_count,
          snipe_count = EXCLUDED.snipe_count,
          snipe_success_rate = EXCLUDED.snipe_success_rate,
          snipe_selectivity = EXCLUDED.snipe_selectivity,
          sniper_class = EXCLUDED.sniper_class,
          tokens_rugged_count = EXCLUDED.tokens_rugged_count,
          tokens_died_count = EXCLUDED.tokens_died_count,
          rug_exposure_ratio = EXCLUDED.rug_exposure_ratio,
          insider_score = COALESCE(EXCLUDED.insider_score, wallet_profiles.insider_score),
          scammer_proximity_score = EXCLUDED.scammer_proximity_score,
          freshness_score_aggregate = EXCLUDED.freshness_score_aggregate,
          tags = EXCLUDED.tags,
          computed_at_ts = NOW()
      `, [
        cid, cluster.root_address,
        pnlAll, pnl90d, pnl30d,
        winRate, avgWin, avgLoss,
        null, tradeCount, distinctTokens,
        snipeCount, null, snipeSelectivity, sniperClass,
        tokensRugged, tokensDied, rugExposure,
        insiderScore, null, freshnessScore,
        tags,
      ]);
    }

    await pg.query('COMMIT');
    processed += batch.length;
    if (processed % 5000 === 0 || processed === clusters.length) {
      console.log(`[profile] Inserted ${processed}/${clusters.length}`);
    }
  }

  await pg.query('SET synchronous_commit = on');

  console.log(`[profile] Built ${processed} profiles`);
  console.log('[profile] Done');

  await shutdown();
  process.exit(0);
}

main().catch(err => {
  console.error('[profile] FATAL:', err);
  process.exit(1);
});
