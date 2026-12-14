require('dotenv').config();

module.exports = {
  PORT: parseInt(process.env.PORT) || 4000,
  MONGODB_URI: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/evmIndexer',
  CHAIN: process.env.CHAIN || 'ethereum',
  API_KEYS: (process.env.API_KEYS || '').split(',').filter(Boolean),
  RATE_LIMIT: {
    PUBLIC_RPM: 30,
    KEYED_RPM: 300,
  },
  WS_POLL_INTERVAL: 2000,
  DEFAULT_LIMIT: 50,
  MAX_LIMIT: 500,
  MAX_CANDLE_LIMIT: 1500,
};
