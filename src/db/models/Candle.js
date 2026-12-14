const mongoose = require('mongoose');

const candleSchema = new mongoose.Schema({
  chain:     { type: String, required: true },
  token:     { type: String, required: true },
  timeframe: { type: String, default: '1m' },
  timestamp: { type: Date, required: true },
  open:      { type: Number, required: true },
  high:      { type: Number, required: true },
  low:       { type: Number, required: true },
  close:     { type: Number, required: true },
  volume:    { type: Number, default: 0 },     // USD
  txCount:   { type: Number, default: 0 },
});

candleSchema.index({ chain: 1, token: 1, timeframe: 1, timestamp: 1 }, { unique: true });

module.exports = mongoose.model('Candle', candleSchema);
