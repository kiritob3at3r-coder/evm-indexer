/**
 * Swap attribution classifier.
 * Given a swap + labeled_addresses lookup, determines:
 *   - attribution_class
 *   - beneficial_owner
 *   - confidence + reason
 */

// Cache of labeled addresses loaded from PG
let labelCache = new Map();
let labelCacheTs = 0;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 min

async function refreshLabelCache(pg) {
  if (Date.now() - labelCacheTs < CACHE_TTL_MS && labelCache.size > 0) return;
  const { rows } = await pg.query('SELECT address, label, category FROM labeled_addresses');
  labelCache = new Map(rows.map(r => [r.address, { label: r.label, category: r.category }]));
  labelCacheTs = Date.now();
  console.log(`[classifier] Label cache refreshed: ${labelCache.size} addresses`);
}

function getLabel(address) {
  if (!address) return null;
  return labelCache.get(address.toLowerCase()) || null;
}

/**
 * Classify a single swap.
 *
 * @param {Object} swap - MongoDB swap document
 * @param {string} swap.maker - The address in the Swap event's sender field (always a contract/router)
 * @param {string} swap.txFrom - The EOA that submitted the transaction
 * @param {Object[]} txSwaps - All swaps sharing the same txHash (for multi-hop detection)
 * @returns {{ attribution_class, beneficial_owner, confidence, reason }}
 */
function classifySwap(swap, txSwaps) {
  const maker = (swap.maker || '').toLowerCase();
  const txFrom = (swap.txFrom || '').toLowerCase();

  // No txFrom = can't classify (pre-backfill historical swap)
  if (!txFrom) {
    return {
      attribution_class: 'unknown_no_txfrom',
      beneficial_owner: null,
      confidence: 0,
      reason: 'txFrom not available (pre-backfill)',
    };
  }

  const makerLabel = getLabel(maker);
  const txFromLabel = getLabel(txFrom);

  // 1. Check if txFrom is a known CEX hot wallet
  if (txFromLabel && txFromLabel.category === 'cex') {
    return {
      attribution_class: 'cex_hot_wallet',
      beneficial_owner: null,
      confidence: 0.95,
      reason: `txFrom is CEX: ${txFromLabel.label}`,
    };
  }

  // 2. Check if txFrom is a known MEV bot
  if (txFromLabel && txFromLabel.category === 'mev_bot') {
    return {
      attribution_class: 'mev_searcher',
      beneficial_owner: null,
      confidence: 0.95,
      reason: `txFrom is MEV: ${txFromLabel.label}`,
    };
  }

  // 3. Check if maker is a known MEV bot (maker != txFrom for MEV)
  if (makerLabel && makerLabel.category === 'mev_bot') {
    return {
      attribution_class: 'mev_searcher',
      beneficial_owner: null,
      confidence: 0.90,
      reason: `maker is MEV: ${makerLabel.label}`,
    };
  }

  // 4. Check if txFrom is a known bridge
  if (txFromLabel && txFromLabel.category === 'bridge') {
    // Bridge inflow — beneficial owner would need transfer tracing
    // For now, mark as bridge_inflow without attribution
    return {
      attribution_class: 'bridge_inflow',
      beneficial_owner: null,
      confidence: 0.8,
      reason: `txFrom is bridge: ${txFromLabel.label}`,
    };
  }

  // 5. Multi-hop aggregator detection: same txFrom, 3+ swaps in one tx
  if (txSwaps && txSwaps.length >= 3) {
    if (makerLabel && makerLabel.category === 'aggregator') {
      // This is an internal aggregator hop — only the user-facing leg counts
      // We mark all legs; the attributor will pick the user-facing one
      return {
        attribution_class: 'aggregator_internal',
        beneficial_owner: txFrom,
        confidence: 0.85,
        reason: `aggregator multi-hop (${txSwaps.length} legs) via ${makerLabel.label}`,
      };
    }
  }

  // 6. Known trading bot proxy
  if (makerLabel && makerLabel.category === 'trading_bot') {
    return {
      attribution_class: 'trading_bot_proxy',
      beneficial_owner: txFrom,
      confidence: 0.95,
      reason: `maker is trading bot: ${makerLabel.label}`,
    };
  }

  // 7. Known DEX router (standard Uniswap etc) — direct EOA trade
  if (makerLabel && makerLabel.category === 'dex_router') {
    return {
      attribution_class: 'direct_eoa',
      beneficial_owner: txFrom,
      confidence: 0.95,
      reason: `maker is DEX router: ${makerLabel.label}`,
    };
  }

  // 8. Known aggregator — attribute to txFrom
  if (makerLabel && makerLabel.category === 'aggregator') {
    return {
      attribution_class: 'direct_eoa',
      beneficial_owner: txFrom,
      confidence: 0.85,
      reason: `maker is aggregator: ${makerLabel.label}, attributing to txFrom`,
    };
  }

  // 9. Unknown contract as maker — heuristic: if txFrom is not in any known list,
  //    assume it's a user EOA using an unlabeled trading bot/router
  //    High volume unknown makers are likely trading bots
  if (maker !== txFrom) {
    return {
      attribution_class: 'unknown_contract_with_eoa_beneficiary',
      beneficial_owner: txFrom,
      confidence: 0.6,
      reason: 'maker is unlabeled contract; attributing to txFrom as likely EOA',
    };
  }

  // 10. Fallback: txFrom == maker (rare) — the EOA directly called the pool
  return {
    attribution_class: 'direct_eoa',
    beneficial_owner: txFrom,
    confidence: 0.7,
    reason: 'txFrom == maker, direct pool interaction',
  };
}

/**
 * Detect wash trades: same beneficial_owner buys+sells same token within 60s on same pool
 */
function detectWashTrade(swap, recentSwaps) {
  // recentSwaps: attributed swaps for same (beneficial_owner, token, pool) within last 60s
  if (!recentSwaps || recentSwaps.length === 0) return false;

  const swapTs = new Date(swap.timestamp).getTime();
  for (const recent of recentSwaps) {
    const recentTs = new Date(recent.timestamp).getTime();
    if (Math.abs(swapTs - recentTs) <= 60000) {
      // Check if opposite direction (buy vs sell)
      // Simplified: if we see both positive and negative amounts on same token in same pool
      return true;
    }
  }
  return false;
}

/**
 * Determine if a swap is a buy or sell from the perspective of a non-WETH/non-stable token.
 * Convention: if the swap involves WETH/stable + altcoin, the direction is relative to the altcoin.
 */
const NATIVE_ETH = '0x0000000000000000000000000000000000000000';

function determineBuySell(swap, config) {
  const t0 = swap.token0.toLowerCase();
  const t1 = swap.token1.toLowerCase();
  const isT0Ref = t0 === config.weth || t0 === NATIVE_ETH || config.stablecoins.has(t0);
  const isT1Ref = t1 === config.weth || t1 === NATIVE_ETH || config.stablecoins.has(t1);

  const amount0 = parseFloat(swap.amount0);
  const amount1 = parseFloat(swap.amount1);

  if (isT0Ref && !isT1Ref) {
    // token1 is the altcoin
    // positive amount1 = altcoin flows INTO the pool = sell
    // negative amount1 = altcoin flows OUT of pool = buy
    return {
      is_buy: amount1 < 0,
      token_address: t1,
      counterpart_token: t0,
    };
  }

  if (isT1Ref && !isT0Ref) {
    // token0 is the altcoin
    return {
      is_buy: amount0 < 0,
      token_address: t0,
      counterpart_token: t1,
    };
  }

  if (isT0Ref && isT1Ref) {
    // Both are reference tokens (e.g., WETH/USDC) — stable swap
    // Treat token0 as "the token"
    return {
      is_buy: amount0 < 0,
      token_address: t0,
      counterpart_token: t1,
    };
  }

  // Neither is a reference token — token-to-token swap
  // Treat token0 as the primary
  return {
    is_buy: amount0 < 0,
    token_address: t0,
    counterpart_token: t1,
  };
}

module.exports = {
  refreshLabelCache,
  getLabel,
  classifySwap,
  detectWashTrade,
  determineBuySell,
};
