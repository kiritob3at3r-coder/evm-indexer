const mongoose = require('mongoose');

const tokenSchema = new mongoose.Schema({
  chain:          { type: String, required: true },
  address:        { type: String, required: true },
  name:           { type: String, default: '' },
  symbol:         { type: String, default: '' },
  decimals:       { type: Number, default: 18 },
  totalSupply:    { type: String, default: '0' },
  poolCount:      { type: Number, default: 0 },
  firstSeenBlock: { type: Number, default: 0 },
  isReference:    { type: Boolean, default: false },
  lastPriceUsd:   { type: Number, default: 0 },
  lastUpdated:    { type: Date, default: Date.now },
});

tokenSchema.index({ chain: 1, address: 1 }, { unique: true });

module.exports = mongoose.model('Token', tokenSchema);
