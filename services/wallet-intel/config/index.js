require('dotenv').config({ path: __dirname + '/../.env' });

module.exports = {
  // Indexer MongoDB (READ ONLY)
  mongo: {
    uri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/evmIndexer',
  },

  // ClickHouse (READ ONLY)
  clickhouse: {
    url: process.env.CLICKHOUSE_URL || 'http://127.0.0.1:8123',
    database: process.env.CLICKHOUSE_DB || 'chart_fingerprint',
  },

  // Chart fingerprint PostgreSQL (READ ONLY)
  cfPg: {
    host: process.env.CF_PG_HOST || '127.0.0.1',
    port: parseInt(process.env.CF_PG_PORT || '5432'),
    database: process.env.CF_PG_DB || 'chart_fingerprint',
    user: process.env.CF_PG_USER || 'chart_fp',
    password: process.env.CF_PG_PASSWORD || 'chart_fp_2026',
  },

  // Wallet intel PostgreSQL (READ/WRITE)
  pg: {
    host: process.env.PG_HOST || '127.0.0.1',
    port: parseInt(process.env.PG_PORT || '5432'),
    database: process.env.PG_DB || 'wallet_intel',
    user: process.env.PG_USER || 'wallet_intel',
    password: process.env.PG_PASSWORD || 'wallet_intel_2026',
  },

  ethRpc: process.env.ETH_RPC_URL || 'http://78.46.80.172:8545',
  fundingSourcesPath: process.env.FUNDING_SOURCES_PATH || '/home/arisedev/evmIndexer/funding_sources.json',
  chain: 'ethereum',

  // Tuning
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL_MS || '5000'),
  rpcBatchSize: parseInt(process.env.RPC_BATCH_SIZE || '20'),
  rpcConcurrency: parseInt(process.env.RPC_CONCURRENCY || '4'),
  backfillBatchSize: parseInt(process.env.BACKFILL_BATCH_SIZE || '5000'),

  // Token addresses
  weth: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  stablecoins: new Set([
    '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
    '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
    '0x4fabb145d64652a948d72533023f6e7a623c7c53', // BUSD
  ]),
};
