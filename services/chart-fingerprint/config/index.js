require('dotenv').config({ path: __dirname + '/../.env' });

module.exports = {
  mongo: {
    uri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/evmIndexer',
  },
  clickhouse: {
    url: process.env.CLICKHOUSE_URL || 'http://127.0.0.1:8123',
    database: process.env.CLICKHOUSE_DB || 'chart_fingerprint',
  },
  pg: {
    host: process.env.PG_HOST || '127.0.0.1',
    port: parseInt(process.env.PG_PORT || '5432'),
    database: process.env.PG_DB || 'chart_fingerprint',
    user: process.env.PG_USER || 'chart_fp',
    password: process.env.PG_PASSWORD || 'chart_fp_2026',
  },
  ethRpc: process.env.ETH_RPC_URL || 'http://78.46.80.172:8545',
  fundingSourcesPath: process.env.FUNDING_SOURCES_PATH || '/home/arisedev/evmIndexer/funding_sources.json',
  chain: 'ethereum',
  bucketSec: 300, // 5 minutes
  pollIntervalMs: 3000,

  // WETH and stablecoin addresses (Ethereum mainnet)
  weth: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  stablecoins: new Set([
    '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
    '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
    '0x4fabb145d64652a948d72533023f6e7a623c7c53', // BUSD
  ]),
  zeroAddress: '0x0000000000000000000000000000000000000000',

  // Cohort definitions
  ageCohorts: [
    { label: '0-6h', maxMinutes: 360 },
    { label: '6-24h', maxMinutes: 1440 },
    { label: '1-7d', maxMinutes: 10080 },
    { label: '7-30d', maxMinutes: 43200 },
    { label: '30-90d', maxMinutes: 129600 },
    { label: '90d+', maxMinutes: Infinity },
  ],
  mcapCohorts: [
    { label: '<100k', maxUsd: 100_000 },
    { label: '100k-1M', maxUsd: 1_000_000 },
    { label: '1M-10M', maxUsd: 10_000_000 },
    { label: '10M-100M', maxUsd: 100_000_000 },
    { label: '100M+', maxUsd: Infinity },
  ],

  windowSizes: {
    '6h': 72,     // 72 x 5min buckets
    '24h': 288,   // 288 x 5min buckets
    '7d': 2016,   // 2016 x 5min buckets
  },

  // Feature names for vector assembly (30 numeric features × 6 stats = 180 dimensions)
  featureNames: [
    'return_bucket', 'return_from_launch', 'realized_volatility_intra',
    'vol_usd_bucket', 'vol_usd_bucket_pct_of_24h_avg', 'vol_usd_bucket_pct_of_7d_avg',
    'buy_sell_usd_ratio', 'trade_count_bucket', 'largest_trade_usd_bucket', 'avg_trade_size_usd_bucket',
    'unique_buyers_bucket', 'unique_sellers_bucket', 'new_buyers_bucket', 'buy_to_sell_wallet_ratio_bucket',
    'lp_usd_close', 'lp_usd_delta_bucket', 'lp_to_mcap_ratio', 'mcap_usd_close',
    'top10_concentration_pct', 'holders_with_1k_usd_plus', 'holder_count_total', 'holders_delta_bucket',
    'token_age_minutes',
    'open_price_usd', 'high_price_usd', 'low_price_usd', 'close_price_usd',
    'buy_vol_usd', 'sell_vol_usd',
    // 29 features × 6 stats = 174 dimensions (padded to 180 with 6 zeros)
  ],
};
