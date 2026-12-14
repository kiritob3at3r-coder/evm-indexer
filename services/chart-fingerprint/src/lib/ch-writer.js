/**
 * ClickHouse batch writer for token_bucket_features.
 */
const { getClickhouse } = require('./db');

const COLUMNS = [
  'token_address', 'bucket_start_ts',
  'open_price_usd', 'high_price_usd', 'low_price_usd', 'close_price_usd',
  'return_bucket', 'return_from_launch', 'realized_volatility_intra',
  'vol_usd_bucket', 'vol_usd_bucket_pct_of_24h_avg', 'vol_usd_bucket_pct_of_7d_avg',
  'buy_vol_usd', 'sell_vol_usd', 'buy_sell_usd_ratio',
  'trade_count_bucket', 'largest_trade_usd_bucket', 'avg_trade_size_usd_bucket',
  'unique_buyers_bucket', 'unique_sellers_bucket', 'new_buyers_bucket',
  'buy_to_sell_wallet_ratio_bucket',
  'lp_usd_close', 'lp_usd_delta_bucket', 'lp_to_mcap_ratio', 'mcap_usd_close',
  'top10_concentration_pct', 'holders_with_1k_usd_plus', 'holder_count_total', 'holders_delta_bucket',
  'token_age_minutes', 'token_age_bucket',
  'smart_buy_count_bucket', 'smart_sell_count_bucket', 'smart_buy_usd_bucket', 'smart_sell_usd_bucket',
  'deployer_address', 'deployer_age_at_token_launch_days', 'deployer_prior_token_count',
  'initial_lp_funding_source',
];

function rowToValues(row) {
  return COLUMNS.map(col => {
    const v = row[col];
    if (col === 'bucket_start_ts') return v; // epoch seconds, ClickHouse will handle DateTime
    if (v === null || v === undefined) return null;
    return v;
  });
}

async function writeBatch(rows, retries = 3) {
  if (!rows.length) return;
  const ch = getClickhouse();
  const values = rows.map(r => {
    const obj = {};
    for (const col of COLUMNS) {
      let v = r[col];
      if (col === 'bucket_start_ts') {
        v = Math.floor(v);
      }
      obj[col] = v === null || v === undefined ? null : v;
    }
    return obj;
  });

  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await ch.insert({ table: 'token_bucket_features', values, format: 'JSONEachRow' });
      return;
    } catch (e) {
      if (attempt === retries - 1) throw e;
      await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

module.exports = { writeBatch, COLUMNS };
