/**
 * Shared analysis module — extracted from tg-bot/bot.js.
 *
 * Every function receives its DB clients explicitly (no globals).
 * Returns plain objects suitable for JSON serialisation.
 */
const { findSimilarTokens, getOutcomeStats } = require('./queries');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmt$(v) {
  if (v == null || isNaN(v)) return '$0';
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

function shortAddr(addr) {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function fmtAge(minutes) {
  if (minutes < 60) return `${Math.round(minutes)} min`;
  if (minutes < 1440) return `${(minutes / 60).toFixed(1)} hrs`;
  return `${(minutes / 1440).toFixed(1)} days`;
}

// ─── ClickHouse: get all buckets ──────────────────────────────────────────────

async function getAllBuckets(chClient, tokenAddress) {
  const query = `
    SELECT *
    FROM token_bucket_features
    WHERE token_address = {addr:String}
    ORDER BY bucket_start_ts ASC
  `;
  const result = await chClient.query({
    query,
    query_params: { addr: tokenAddress.toLowerCase() },
    format: 'JSONEachRow',
  });
  return result.json();
}

// ─── Contract Info (tokenrisks + pools) ───────────────────────────────────────

async function getContractInfo(mongoGetCollection, config, getTokenInfo, tokenAddress, buckets) {
  try {
    const tokenrisks = mongoGetCollection('tokenrisks');
    const pools = mongoGetCollection('pools');

    const [risk, allPools] = await Promise.all([
      tokenrisks.findOne({ chain: config.chain, token: tokenAddress }),
      pools.find({
        chain: config.chain,
        $or: [{ token0: tokenAddress }, { token1: tokenAddress }],
      }).toArray(),
    ]);

    let mainPool = null;
    if (allPools.length > 0) {
      const scored = allPools.map(p => {
        let score = 0;
        const isWeth = p.token0 === config.weth || p.token1 === config.weth;
        const isStable = config.stablecoins.has(p.token0) || config.stablecoins.has(p.token1);
        if (isWeth) score += 100;
        else if (isStable) score += 50;
        if ((p.dexType || '').toLowerCase() === 'v3') score += 30;
        if ((p.dexType || '').toLowerCase() === 'v2') score += 20;
        const fee = p.fee ?? 0;
        if (fee > 0 && fee <= 10000) score += 10;
        if (fee > 100000) score -= 50;
        if ((p.reserve0 ?? 0) > 0 || (p.reserve1 ?? 0) > 0) score += 20;
        if ((p.liquidityUsd ?? 0) > 0) score += 15;
        return { pool: p, score };
      });
      scored.sort((a, b) => b.score - a.score);
      mainPool = scored[0].pool;
    }

    let pairSymbol = null;
    if (mainPool) {
      const pairAddr = mainPool.token0 === tokenAddress ? mainPool.token1 : mainPool.token0;
      if (pairAddr === config.weth) pairSymbol = 'WETH';
      else if (config.stablecoins.has(pairAddr)) {
        if (pairAddr === '0xdac17f958d2ee523a2206206994597c13d831ec7') pairSymbol = 'USDT';
        else if (pairAddr === '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48') pairSymbol = 'USDC';
        else pairSymbol = 'Stablecoin';
      } else {
        try {
          const pairInfo = await getTokenInfo(pairAddr);
          pairSymbol = pairInfo?.symbol || shortAddr(pairAddr);
        } catch { pairSymbol = shortAddr(pairAddr); }
      }
    }

    let lpStatus = risk?.lpStatus || null;
    let isRugged = risk?.isRugged || false;

    if ((lpStatus === 'drained' || isRugged) && buckets && buckets.length > 0) {
      const now = Date.now();
      const recentBuckets = buckets.filter(b => {
        const ts = new Date(b.bucket_start_ts).getTime();
        return (now - ts) < 24 * 60 * 60 * 1000 && (b.vol_usd_bucket ?? 0) > 50;
      });
      const mainIsV3 = mainPool && (mainPool.dexType || '').toLowerCase() === 'v3';
      const hasRecentVolume = recentBuckets.length >= 2;

      if (hasRecentVolume) {
        if (lpStatus === 'drained') lpStatus = mainIsV3 ? 'active (V3)' : 'active';
        isRugged = false;
      }
    }

    return {
      lpStatus,
      lpLockerName: risk?.lpLockerName || null,
      isHoneypot: risk?.isHoneypot ?? null,
      honeypotReason: risk?.honeypotReason || null,
      buyTax: risk?.buyTax ?? null,
      sellTax: risk?.sellTax ?? null,
      isRugged,
      riskScore: risk?.riskScore ?? null,
      bytecodeHash: risk?.bytecodeHash || null,
      hookRiskLevel: risk?.hookRiskLevel || null,
      hookRugRate: risk?.hookRugRate ?? null,
      peakLiquidityUsd: risk?.peakLiquidityUsd ?? null,
      poolCount: allPools.length,
      mainDex: mainPool ? `${mainPool.dexName || 'unknown'}` : null,
      mainDexType: mainPool?.dexType || null,
      mainFee: mainPool?.fee ?? null,
      pairSymbol,
      hookAddress: mainPool?.hooks || null,
    };
  } catch (err) {
    console.error('[Analysis] Error fetching contract info:', err.message);
    return null;
  }
}

// ─── Contract Template Clones ─────────────────────────────────────────────────

async function getTemplateInfo(mongoGetCollection, chClient, config, getTokenInfo, tokenAddress, bytecodeHash) {
  if (!bytecodeHash) return null;
  try {
    const tokenrisks = mongoGetCollection('tokenrisks');

    const [totalClones, ruggedClones] = await Promise.all([
      tokenrisks.countDocuments({ chain: config.chain, bytecodeHash }),
      tokenrisks.countDocuments({ chain: config.chain, bytecodeHash, isRugged: true }),
    ]);

    if (totalClones <= 1) return { unique: true, totalClones: 1 };

    const topClone = await tokenrisks.find({
      chain: config.chain,
      bytecodeHash,
      token: { $ne: tokenAddress },
      isRugged: { $ne: true },
      peakLiquidityUsd: { $gt: 0 },
    }).sort({ peakLiquidityUsd: -1 }).limit(1).toArray();

    let topCloneInfo = null;
    if (topClone.length > 0) {
      const addr = topClone[0].token;
      let info = null;
      try { info = await getTokenInfo(addr); } catch {}

      const res = await chClient.query({
        query: `SELECT max(mcap_usd_close) AS peak_mcap, argMax(mcap_usd_close, bucket_start_ts) AS current_mcap FROM token_bucket_features WHERE token_address = {addr:String}`,
        query_params: { addr: addr.toLowerCase() },
        format: 'JSONEachRow',
      });
      const rows = await res.json();
      const stats = rows[0] || {};

      topCloneInfo = {
        address: addr,
        name: info?.name || null,
        symbol: info?.symbol || null,
        peakMcap: stats.peak_mcap || 0,
        currentMcap: stats.current_mcap || 0,
        peakLiquidity: topClone[0].peakLiquidityUsd,
      };
    }

    return {
      unique: false,
      totalClones,
      ruggedClones,
      rugRate: totalClones > 0 ? ruggedClones / totalClones : 0,
      topClone: topCloneInfo,
    };
  } catch (err) {
    console.error('[Analysis] Error fetching template info:', err.message);
    return null;
  }
}

// ─── Chart Pattern Matching (pgvector) ────────────────────────────────────────

async function getChartMatches(getTokenInfo, tokenAddress) {
  try {
    const matches = await findSimilarTokens(tokenAddress, null, '6h', 10);
    if (!matches || matches.length === 0) return null;

    const outcomes = await getOutcomeStats(matches);

    const topMatches = [];
    for (const m of matches.slice(0, 3)) {
      let info = null;
      try { info = await getTokenInfo(m.token_address); } catch {}
      topMatches.push({
        address: m.token_address,
        name: info?.name || null,
        symbol: info?.symbol || null,
        similarity: m.similarity,
      });
    }

    return { totalMatches: matches.length, outcomes, topMatches };
  } catch (err) {
    if (!err.message?.includes('could not find')) {
      console.error('[Analysis] Error fetching chart matches:', err.message);
    }
    return null;
  }
}

// ─── Deployer History ─────────────────────────────────────────────────────────

async function getDeployerHistory(mongoGetCollection, chClient, config, getTokenInfo, tokenAddress) {
  try {
    const tokenrisks = mongoGetCollection('tokenrisks');
    const risk = await tokenrisks.findOne({ chain: config.chain, token: tokenAddress });
    if (!risk || !risk.deployer) return null;

    const deployer = risk.deployer;
    const profiles = mongoGetCollection('deployerprofiles');
    const profile = await profiles.findOne({ chain: config.chain, address: deployer });
    if (!profile || !profile.tokens || profile.tokens.length <= 1) return null;

    const priorAddrs = profile.tokens
      .filter(t => t.toLowerCase() !== tokenAddress.toLowerCase())
      .slice(0, 5);

    if (priorAddrs.length === 0) return null;

    const priorTokens = [];
    for (const addr of priorAddrs) {
      let info = null;
      try { info = await getTokenInfo(addr); } catch {}

      const result = await chClient.query({
        query: `SELECT max(mcap_usd_close) AS peak_mcap, argMax(mcap_usd_close, bucket_start_ts) AS current_mcap FROM token_bucket_features WHERE token_address = {addr:String}`,
        query_params: { addr: addr.toLowerCase() },
        format: 'JSONEachRow',
      });
      const rows = await result.json();
      const stats = rows[0] || {};

      priorTokens.push({
        address: addr,
        name: info?.name || null,
        symbol: info?.symbol || null,
        peakMcap: stats.peak_mcap || 0,
        currentMcap: stats.current_mcap || 0,
      });
    }

    return {
      deployer,
      totalTokens: profile.totalTokens,
      rugRate: profile.rugRate || 0,
      ruggedTokens: profile.ruggedTokens || 0,
      isKnownScammer: profile.isKnownScammer || false,
      priorTokens,
    };
  } catch (err) {
    console.error('[Analysis] Error fetching deployer history:', err.message);
    return null;
  }
}

// ─── Wallet Intelligence ─────────────────────────────────────────────────────

async function getWalletIntel(wiPool, mongoGetCollection, tokenAddress) {
  try {
    const [attrRes, pnlRes, freshRes, topPnlRes, profileRes] = await Promise.all([
      wiPool.query(`
        SELECT attribution_class,
               count(*) as swaps,
               count(DISTINCT beneficial_owner) as wallets,
               round(sum(CASE WHEN is_buy THEN amount_usd ELSE 0 END)::numeric, 0) as buy_vol,
               round(sum(CASE WHEN NOT is_buy THEN amount_usd ELSE 0 END)::numeric, 0) as sell_vol
        FROM swap_attributions
        WHERE token_address = $1
        GROUP BY attribution_class ORDER BY buy_vol DESC
      `, [tokenAddress]),

      wiPool.query(`
        SELECT count(*) as total_sells,
               count(*) FILTER (WHERE realized_pnl_usd > 0) as profitable,
               count(*) FILTER (WHERE realized_pnl_usd < 0) as unprofitable,
               round(sum(realized_pnl_usd)::numeric, 0) as total_pnl,
               round(max(realized_pnl_usd)::numeric, 0) as max_profit,
               round(min(realized_pnl_usd)::numeric, 0) as max_loss
        FROM wallet_trade_pnl WHERE token_address = $1
      `, [tokenAddress]),

      wiPool.query(`
        SELECT count(*) as total,
               count(*) FILTER (WHERE freshness_score >= 60) as very_fresh,
               count(*) FILTER (WHERE freshness_score >= 40 AND freshness_score < 60) as moderate,
               count(*) FILTER (WHERE freshness_score < 40) as not_fresh,
               round(avg(freshness_score)::numeric, 0) as avg_freshness,
               round(avg(nonce_at_first_seen)::numeric, 0) as avg_nonce
        FROM wallet_origin
        WHERE address IN (
          SELECT DISTINCT beneficial_owner FROM swap_attributions
          WHERE token_address = $1 AND is_buy = true
        )
      `, [tokenAddress]),

      wiPool.query(`
        SELECT cluster_id, round(sum(realized_pnl_usd)::numeric, 0) as pnl, count(*) as sells
        FROM wallet_trade_pnl WHERE token_address = $1
        GROUP BY cluster_id ORDER BY pnl DESC LIMIT 3
      `, [tokenAddress]),

      // Wallet profiles for buyers of this token (with holding status)
      wiPool.query(`
        SELECT wp.tags, wp.sniper_class, wp.insider_score,
               wp.realized_pnl_usd_alltime, wp.win_rate,
               wp.rug_exposure_ratio, wp.trade_count,
               CASE WHEN wtp.current_quantity > 0 THEN true ELSE false END AS holding
        FROM wallet_profiles wp
        LEFT JOIN wallet_token_positions wtp
          ON wtp.cluster_id = wp.cluster_id AND wtp.token_address = $1
        WHERE wp.cluster_id IN (
          SELECT DISTINCT wc.cluster_id
          FROM swap_attributions sa
          JOIN wallet_clusters wc ON wc.root_address = sa.beneficial_owner
          WHERE sa.token_address = $1 AND sa.is_buy = true AND sa.beneficial_owner IS NOT NULL
        )
        AND array_length(wp.tags, 1) > 0
      `, [tokenAddress]),
    ]);

    const attr = attrRes.rows;
    const pnl = pnlRes.rows[0] || {};
    const fresh = freshRes.rows[0] || {};
    const topPnl = topPnlRes.rows;
    const profiles = profileRes.rows;

    if (attr.length === 0) return null;

    // Aggregate wallet classifications from profiles (total + holding)
    const tagCounts = {};
    const tagHolding = {};
    let totalTaggedBuyers = profiles.length;
    let totalInsiderScore = 0;
    let insiderCount = 0;
    for (const p of profiles) {
      if (p.tags && Array.isArray(p.tags)) {
        for (const tag of p.tags) {
          tagCounts[tag] = (tagCounts[tag] || 0) + 1;
          if (p.holding) tagHolding[tag] = (tagHolding[tag] || 0) + 1;
        }
      }
      if (p.insider_score) {
        totalInsiderScore += parseFloat(p.insider_score);
        insiderCount++;
      }
    }

    const totalSwaps = attr.reduce((s, r) => s + parseInt(r.swaps), 0);
    const totalWallets = attr.reduce((s, r) => s + parseInt(r.wallets), 0);
    const totalBuyVol = attr.reduce((s, r) => s + parseFloat(r.buy_vol || 0), 0);
    const totalSellVol = attr.reduce((s, r) => s + parseFloat(r.sell_vol || 0), 0);

    let coveragePct = null;
    try {
      const swaps = mongoGetCollection('swaps');
      const mongoTotal = await swaps.countDocuments({
        chain: 'ethereum',
        $or: [{ token0: tokenAddress }, { token1: tokenAddress }],
      });
      if (mongoTotal > 0) coveragePct = Math.min(100, Math.round((totalSwaps / mongoTotal) * 100));
    } catch {}

    let tradingBots = [];
    try {
      const swaps = mongoGetCollection('swaps');
      const botLabelRes = await wiPool.query(
        "SELECT address, label FROM labeled_addresses WHERE category = 'trading_bot'"
      );
      const botLabels = new Map(botLabelRes.rows.map(r => [r.address, r.label]));
      const botAddrs = Array.from(botLabels.keys());

      if (botAddrs.length > 0) {
        const botAgg = await swaps.aggregate([
          { $match: { chain: 'ethereum', $or: [{ token0: tokenAddress }, { token1: tokenAddress }], maker: { $in: botAddrs } } },
          { $group: { _id: '$maker', swaps: { $sum: 1 }, vol: { $sum: { $ifNull: ['$volumeUsd', 0] } } } },
          { $sort: { swaps: -1 } },
          { $limit: 5 },
        ]).toArray();
        tradingBots = botAgg
          .slice(0, 5)
          .map(r => {
            let label = botLabels.get(r._id) || shortAddr(r._id);
            if (label.startsWith('Unknown')) label = `Bot ${r._id.slice(0, 4)}...${r._id.slice(-4)}`;
            return { address: r._id, label, swaps: r.swaps, buyVol: r.vol };
          });
      }
    } catch {}

    return {
      totalSwaps, totalWallets, totalBuyVol, totalSellVol, coveragePct,
      attribution: attr.map(r => ({
        class: r.attribution_class,
        swaps: parseInt(r.swaps),
        wallets: parseInt(r.wallets),
        buyVol: parseFloat(r.buy_vol || 0),
        sellVol: parseFloat(r.sell_vol || 0),
      })),
      pnl: {
        totalSells: parseInt(pnl.total_sells || 0),
        profitable: parseInt(pnl.profitable || 0),
        unprofitable: parseInt(pnl.unprofitable || 0),
        totalPnl: parseFloat(pnl.total_pnl || 0),
        maxProfit: parseFloat(pnl.max_profit || 0),
        maxLoss: parseFloat(pnl.max_loss || 0),
      },
      freshness: {
        total: parseInt(fresh.total || 0),
        veryFresh: parseInt(fresh.very_fresh || 0),
        moderate: parseInt(fresh.moderate || 0),
        notFresh: parseInt(fresh.not_fresh || 0),
        avgFreshness: parseInt(fresh.avg_freshness || 0),
        avgNonce: parseInt(fresh.avg_nonce || 0),
      },
      topProfitable: topPnl.map(r => ({
        clusterId: r.cluster_id,
        pnl: parseFloat(r.pnl),
        sells: parseInt(r.sells),
      })),
      tradingBots,
      classifications: {
        totalTaggedBuyers,
        whales: tagCounts.whale || 0,
        whalesHolding: tagHolding.whale || 0,
        smartMoney: tagCounts.smart || 0,
        smartMoneyHolding: tagHolding.smart || 0,
        insiders: tagCounts.insider || 0,
        insidersHolding: tagHolding.insider || 0,
        strategicSnipers: tagCounts.sniper_strategic || 0,
        strategicSnipersHolding: tagHolding.sniper_strategic || 0,
        snipeBots: tagCounts.sniper_bot || 0,
        snipeBotsHolding: tagHolding.sniper_bot || 0,
        degens: tagCounts.degen || 0,
        degensHolding: tagHolding.degen || 0,
        scammerAdjacent: tagCounts.scammer_adjacent || 0,
        scammerAdjacentHolding: tagHolding.scammer_adjacent || 0,
        avgInsiderScore: insiderCount > 0 ? Math.round(totalInsiderScore / insiderCount) : null,
      },
    };
  } catch (err) {
    console.error('[Analysis] Error fetching wallet intel:', err.message);
    return null;
  }
}

// ─── Scoring ──────────────────────────────────────────────────────────────────

function computeScores(buckets) {
  if (!buckets || buckets.length === 0) return null;

  const latest = buckets[buckets.length - 1];

  const firstTs = new Date(buckets[0].bucket_start_ts).getTime();
  const lastTs = new Date(latest.bucket_start_ts).getTime();
  const ageMinutes = Math.max((lastTs - firstTs) / 60000, latest.token_age_minutes ?? 0);

  const activeBuckets = buckets.filter(b => (b.vol_usd_bucket ?? 0) > 50);
  const recentActive = activeBuckets.slice(-6);
  let effectiveBuyRatio = null;
  if (recentActive.length > 0) {
    let totalBuyVol = 0, totalVol = 0;
    for (const b of recentActive) {
      totalBuyVol += (b.buy_vol_usd ?? 0);
      totalVol += (b.vol_usd_bucket ?? 0);
    }
    effectiveBuyRatio = totalVol > 0 ? totalBuyVol / totalVol : null;
  }

  const top10 = latest.top10_concentration_pct ?? null;
  const deployerPriorCount = (latest.deployer_prior_token_count ?? 1) - 1;

  const volValues = buckets
    .map(b => b.realized_volatility_intra)
    .filter(v => v != null && v > 0);
  const volatility = volValues.length > 0
    ? volValues.sort((a, b) => a - b)[Math.floor(volValues.length / 2)]
    : null;

  const launchPrice = buckets[0].open_price_usd || buckets[0].close_price_usd || 0;

  let peakClosePrice = 0;
  for (const b of buckets) {
    const p = b.close_price_usd ?? 0;
    if (p > peakClosePrice) peakClosePrice = p;
  }

  let currentClosePrice = 0;
  for (let i = buckets.length - 1; i >= 0; i--) {
    if ((buckets[i].close_price_usd ?? 0) > 0) {
      currentClosePrice = buckets[i].close_price_usd;
      break;
    }
  }

  const peakMultiplier = launchPrice > 0 ? peakClosePrice / launchPrice : 1;
  const currentMultiplier = launchPrice > 0 ? currentClosePrice / launchPrice : 1;
  const heldPct = peakMultiplier > 1.5 ? Math.max(0, (currentMultiplier - 1) / (peakMultiplier - 1)) : 0;

  let peakMcap = 0;
  for (const b of buckets) {
    const m = b.mcap_usd_close ?? 0;
    if (m > peakMcap) peakMcap = m;
  }
  const crashPct = peakClosePrice > 0 ? Math.max(0, 1 - (currentClosePrice / peakClosePrice)) : 0;

  const recentWithVol = activeBuckets.slice(-3);
  let volumeDeclining = false;
  if (recentWithVol.length >= 3) {
    const vols = recentWithVol.map(b => b.vol_usd_bucket ?? 0);
    volumeDeclining = vols[2] < vols[1] && vols[1] < vols[0] && vols[0] > 0;
  }

  let totalVolume = 0;
  for (const b of buckets) totalVolume += (b.vol_usd_bucket ?? 0);

  // ── Risk Score (0-100) ──
  let risk = 0;
  const riskSignals = [];

  if (effectiveBuyRatio != null && effectiveBuyRatio >= 0.6 && effectiveBuyRatio <= 0.8) {
    risk += 35;
    riskSignals.push(`Buy ratio in danger zone (${effectiveBuyRatio.toFixed(2)})`);
  }
  if (top10 != null && top10 >= 50 && top10 <= 70) {
    risk += 30;
    riskSignals.push(`High top10 concentration (${top10.toFixed(0)}%)`);
  } else if (top10 != null && top10 >= 30 && top10 < 50) {
    risk += 15;
    riskSignals.push(`Moderate top10 concentration (${top10.toFixed(0)}%)`);
  }
  if (volatility != null && volatility > 0.30) {
    risk += 20;
    riskSignals.push(`High volatility (${(volatility * 100).toFixed(0)}%)`);
  }
  if (deployerPriorCount >= 1 && deployerPriorCount <= 3) {
    risk += 15;
    riskSignals.push(`Deployer has ${deployerPriorCount} prior token(s)`);
  }
  if (crashPct > 0.50) {
    risk += 15;
    riskSignals.push(`Price crashed ${(crashPct * 100).toFixed(0)}% from peak`);
  }
  if (volumeDeclining) {
    risk += 10;
    riskSignals.push('Volume declining over last 3 buckets');
  }
  risk = Math.min(risk, 100);

  // ── Winner Score (0-100) ──
  let winner = 0;
  const winnerSignals = [];

  if (volatility != null && volatility < 0.10) {
    winner += 20;
    winnerSignals.push(`Low volatility (${(volatility * 100).toFixed(0)}%)`);
  }
  if (effectiveBuyRatio != null && effectiveBuyRatio < 0.4) {
    winner += 15;
    winnerSignals.push(`Organic buy ratio (${effectiveBuyRatio.toFixed(2)})`);
  }
  if (top10 != null && top10 < 20) {
    winner += 15;
    winnerSignals.push(`Low top10 concentration (${top10.toFixed(0)}%)`);
  }
  if (peakMultiplier > 1.5 && heldPct > 0.30) {
    winner += 25;
    winnerSignals.push(`Holding ${(heldPct * 100).toFixed(0)}% of peak gain`);
  }
  if (currentMultiplier < 1) {
    winner -= 20;
    winnerSignals.push(`Below launch price (${currentMultiplier.toFixed(2)}x)`);
  }
  if (crashPct > 0.70) {
    winner -= 15;
    winnerSignals.push(`Crashed ${(crashPct * 100).toFixed(0)}% from ATH`);
  }
  const bucketsWithVol = buckets.filter(b => (b.vol_usd_bucket ?? 0) > 100).length;
  if (bucketsWithVol > buckets.length * 0.5) {
    winner += 10;
    winnerSignals.push('Sustained volume across buckets');
  }
  if (ageMinutes > 120) {
    winner += 10;
    winnerSignals.push(`Active for ${fmtAge(ageMinutes)}`);
  }
  if (buckets.length >= 4) {
    const earlyHolders = buckets[Math.floor(buckets.length * 0.25)]?.holder_count_total ?? 0;
    const lateHolders = latest.holder_count_total ?? 0;
    if (lateHolders > earlyHolders && earlyHolders > 0) {
      winner += 5;
      winnerSignals.push('Holder count growing');
    }
  }
  winner = Math.max(0, Math.min(winner, 100));

  return {
    risk, winner, riskSignals, winnerSignals,
    metrics: {
      buyRatio: effectiveBuyRatio, top10, volatility,
      peakMultiplier, currentMultiplier, heldPct, crashPct,
      totalVolume, ageMinutes, totalBuckets: buckets.length,
      currentPrice: currentClosePrice,
      mcap: latest.mcap_usd_close ?? null, peakMcap,
      holderCount: latest.holder_count_total ?? null,
    },
  };
}

function getVerdict(risk, winner) {
  if (risk >= 70) return { text: 'LIKELY RUG', level: 'danger' };
  if (risk >= 50) return { text: 'CAUTION', level: 'warning' };
  if (winner >= 70) return { text: 'STRONG WINNER SIGNALS', level: 'success' };
  if (winner >= 50) return { text: 'LOOKS PROMISING', level: 'success' };
  if (risk >= 30 && winner < 30) return { text: 'NEUTRAL', level: 'neutral' };
  return { text: 'NEUTRAL', level: 'neutral' };
}

module.exports = {
  getAllBuckets,
  getContractInfo,
  getTemplateInfo,
  getChartMatches,
  getDeployerHistory,
  getWalletIntel,
  computeScores,
  getVerdict,
};
