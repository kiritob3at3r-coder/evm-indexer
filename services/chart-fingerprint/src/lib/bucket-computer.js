/**
 * BucketComputer: Aggregates swap data into 5-minute feature buckets.
 *
 * Usage:
 *   const computer = new BucketComputer(tokenAddress, firstTradeTs);
 *   computer.addSwap(swap);          // feed swaps chronologically
 *   const row = computer.closeBucket(bucketTs, { holderSnapshot, lpSnapshot, metadata });
 */
const config = require('../../config');

const BUCKET_SEC = config.bucketSec;

class BucketComputer {
  constructor(tokenAddress, firstTradeTs = null) {
    this.tokenAddress = tokenAddress;
    this.firstTradeTs = firstTradeTs; // Date or null
    this.prevClose = null;            // previous bucket's close price
    this.firstPrice = null;           // first-ever observed price (for return_from_launch)
    this.currentBucket = null;        // current bucket timestamp (epoch seconds, UTC-aligned)
    this.agg = null;                  // current bucket aggregation
  }

  /** Align a timestamp to 5-min bucket boundary */
  static bucketTs(date) {
    const epoch = Math.floor(date.getTime() / 1000);
    return Math.floor(epoch / BUCKET_SEC) * BUCKET_SEC;
  }

  /** Determine if a swap is a buy or sell for our token */
  _classifySwap(swap) {
    const t0 = swap.token0;
    const t1 = swap.token1;
    const isRef0 = t0 === config.weth || t0 === config.zeroAddress || config.stablecoins.has(t0);
    const isRef1 = t1 === config.weth || t1 === config.zeroAddress || config.stablecoins.has(t1);

    let price = 0, volume = swap.volumeUsd || 0;
    let isBuy = false;

    if (t0 === this.tokenAddress) {
      price = swap.priceToken0Usd || 0;
      // token0 is our token. amount0 > 0 means token goes into pool = SELL
      const amt0 = BigInt(swap.amount0 || '0');
      isBuy = amt0 < 0n; // negative amount0 = token leaving pool = BUY
    } else if (t1 === this.tokenAddress) {
      price = swap.priceToken1Usd || 0;
      const amt1 = BigInt(swap.amount1 || '0');
      isBuy = amt1 < 0n;
    }

    // For V2 where amounts are always positive (net amounts), infer from reference side
    if (swap.dexType === 'v2') {
      if (t0 === this.tokenAddress && isRef1) {
        // token0 is ours, token1 is ref. If amount0 > 0 and amount1 < 0: token in, ref out = SELL
        // V2 net amounts: amount0 = amount0In - amount0Out
        const a0 = BigInt(swap.amount0 || '0');
        isBuy = a0 < 0n; // negative = more out than in = BUY (our token coming out of pool)
      } else if (t1 === this.tokenAddress && isRef0) {
        const a1 = BigInt(swap.amount1 || '0');
        isBuy = a1 < 0n;
      }
    }

    return { price, volume, isBuy };
  }

  /** Add a swap to the current bucket aggregation */
  addSwap(swap) {
    const { price, volume, isBuy } = this._classifySwap(swap);
    if (price <= 0) return;

    if (this.firstPrice === null) this.firstPrice = price;

    const ts = swap.timestamp instanceof Date ? swap.timestamp : new Date(swap.timestamp);
    const bucketTs = BucketComputer.bucketTs(ts);

    // Initialize aggregation if needed
    if (!this.agg || this.currentBucket !== bucketTs) {
      // If we had a previous bucket, it's now implicitly closed
      this.currentBucket = bucketTs;
      this.agg = {
        open: price, high: price, low: price, close: price,
        totalVolume: 0, buyVolume: 0, sellVolume: 0,
        tradeCount: 0, largestTrade: 0,
        prices: [], // for realized volatility
        buyers: new Set(), sellers: new Set(),
        newBuyers: 0, // populated externally
        txFrom: swap.txFrom || swap.maker || '',
      };
    }

    // Update OHLCV
    this.agg.high = Math.max(this.agg.high, price);
    this.agg.low = Math.min(this.agg.low, price);
    this.agg.close = price;
    this.agg.totalVolume += volume;
    this.agg.tradeCount++;
    this.agg.largestTrade = Math.max(this.agg.largestTrade, volume);
    this.agg.prices.push(price);

    if (isBuy) {
      this.agg.buyVolume += volume;
      const wallet = swap.txFrom || swap.maker;
      if (wallet) this.agg.buyers.add(wallet);
    } else {
      this.agg.sellVolume += volume;
      const wallet = swap.txFrom || swap.maker;
      if (wallet) this.agg.sellers.add(wallet);
    }
  }

  /**
   * Close the current bucket and produce a feature row.
   * @param {number} bucketTs - epoch seconds of the bucket
   * @param {object} extras - { holderSnapshot, lpSnapshot, metadata, newBuyersCount, rollingVols }
   * @returns {object} feature row for ClickHouse insertion
   */
  closeBucket(bucketTs, extras = {}) {
    const agg = this.agg;
    if (!agg || this.currentBucket !== bucketTs) return null;

    const {
      holderSnapshot = null,   // { top10Pct, holdersWith1kPlus, totalHolders, holdersDelta }
      lpSnapshot = null,       // { lpUsdClose, lpUsdDelta }
      metadata = null,         // { deployer, deployerAgeDays, deployerTokenCount, lpFundingSource }
      newBuyersCount = 0,
      rollingVols = null,      // { avg24h, avg7d } - rolling avg volume per bucket
      totalSupply = 0,
    } = extras;

    // Price features
    const returnBucket = this.prevClose ? (agg.close - this.prevClose) / this.prevClose : null;
    const returnFromLaunch = this.firstPrice ? (agg.close - this.firstPrice) / this.firstPrice : null;

    // Realized volatility (stddev of prices / mean price)
    let realizedVol = null;
    if (agg.prices.length >= 2) {
      const mean = agg.prices.reduce((a, b) => a + b, 0) / agg.prices.length;
      if (mean > 0) {
        const variance = agg.prices.reduce((s, p) => s + (p - mean) ** 2, 0) / agg.prices.length;
        realizedVol = Math.sqrt(variance) / mean;
      }
    }

    // Volume features
    const buySellRatio = (agg.buyVolume + agg.sellVolume) > 0
      ? agg.buyVolume / (agg.buyVolume + agg.sellVolume) : null;
    const avgTradeSize = agg.tradeCount > 0 ? agg.totalVolume / agg.tradeCount : 0;
    const volPct24h = rollingVols?.avg24h > 0 ? agg.totalVolume / rollingVols.avg24h : null;
    const volPct7d = rollingVols?.avg7d > 0 ? agg.totalVolume / rollingVols.avg7d : null;

    // Wallet features
    const uniqueBuyers = agg.buyers.size;
    const uniqueSellers = agg.sellers.size;
    const buyToSellWalletRatio = (uniqueBuyers + uniqueSellers) > 0
      ? uniqueBuyers / (uniqueBuyers + uniqueSellers) : null;

    // Market cap
    const mcapClose = totalSupply > 0 ? agg.close * totalSupply : null;

    // LP/mcap ratio
    const lpToMcapRatio = (lpSnapshot?.lpUsdClose > 0 && mcapClose > 0)
      ? lpSnapshot.lpUsdClose / mcapClose : null;

    // Token age
    const bucketDate = new Date(bucketTs * 1000);
    const ageMinutes = this.firstTradeTs
      ? Math.max(0, Math.floor((bucketDate.getTime() - this.firstTradeTs.getTime()) / 60000))
      : 0;
    let ageBucket = 'mature';
    if (ageMinutes < 360) ageBucket = 'fresh';
    else if (ageMinutes < 10080) ageBucket = 'young';

    const row = {
      token_address: this.tokenAddress,
      bucket_start_ts: bucketTs,

      // Price
      open_price_usd: agg.open,
      high_price_usd: agg.high,
      low_price_usd: agg.low,
      close_price_usd: agg.close,
      return_bucket: returnBucket,
      return_from_launch: returnFromLaunch,
      realized_volatility_intra: realizedVol,

      // Volume
      vol_usd_bucket: agg.totalVolume,
      vol_usd_bucket_pct_of_24h_avg: volPct24h,
      vol_usd_bucket_pct_of_7d_avg: volPct7d,
      buy_vol_usd: agg.buyVolume,
      sell_vol_usd: agg.sellVolume,
      buy_sell_usd_ratio: buySellRatio,
      trade_count_bucket: agg.tradeCount,
      largest_trade_usd_bucket: agg.largestTrade,
      avg_trade_size_usd_bucket: avgTradeSize,

      // Wallet
      unique_buyers_bucket: uniqueBuyers,
      unique_sellers_bucket: uniqueSellers,
      new_buyers_bucket: newBuyersCount,
      buy_to_sell_wallet_ratio_bucket: buyToSellWalletRatio,

      // Liquidity
      lp_usd_close: lpSnapshot?.lpUsdClose ?? null,
      lp_usd_delta_bucket: lpSnapshot?.lpUsdDelta ?? null,
      lp_to_mcap_ratio: lpToMcapRatio,
      mcap_usd_close: mcapClose,

      // Holders
      top10_concentration_pct: holderSnapshot?.top10Pct ?? null,
      holders_with_1k_usd_plus: holderSnapshot?.holdersWith1kPlus ?? null,
      holder_count_total: holderSnapshot?.totalHolders ?? null,
      holders_delta_bucket: holderSnapshot?.holdersDelta ?? null,

      // Age
      token_age_minutes: ageMinutes,
      token_age_bucket: ageBucket,

      // Smart wallet placeholders
      smart_buy_count_bucket: null,
      smart_sell_count_bucket: null,
      smart_buy_usd_bucket: null,
      smart_sell_usd_bucket: null,

      // Origin context
      deployer_address: metadata?.deployer ?? null,
      deployer_age_at_token_launch_days: metadata?.deployerAgeDays ?? null,
      deployer_prior_token_count: metadata?.deployerTokenCount ?? null,
      initial_lp_funding_source: metadata?.lpFundingSource ?? '',
    };

    // Advance state
    this.prevClose = agg.close;
    this.agg = null;
    this.currentBucket = null;

    return row;
  }
}

module.exports = BucketComputer;
