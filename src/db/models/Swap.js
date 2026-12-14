const mongoose = require('mongoose');

const swapSchema = new mongoose.Schema({
  chain:          { type: String, required: true },
  pool:           { type: String, required: true },     // pool address or V4 poolId
  token0:         { type: String, required: true },
  token1:         { type: String, required: true },
  dexType:        { type: String, required: true },
  amount0:        { type: String, required: true },     // signed bigint as string
  amount1:        { type: String, required: true },
  priceToken0Usd: { type: Number, default: 0 },
  priceToken1Usd: { type: Number, default: 0 },
  volumeUsd:      { type: Number, default: 0 },
  maker:          { type: String, default: '' },        // event sender (usually router)
  txFrom:         { type: String, default: '' },        // actual tx originator (EOA)
  blockNumber:    { type: Number, required: true },
  txHash:         { type: String, required: true },
  logIndex:       { type: Number, required: true },
  timestamp:      { type: Date, required: true },
});

swapSchema.index({ chain: 1, blockNumber: 1, logIndex: 1 }, { unique: true });
swapSchema.index({ chain: 1, pool: 1, timestamp: -1 });
swapSchema.index({ chain: 1, token0: 1, timestamp: -1 }); // token tx history
swapSchema.index({ chain: 1, token1: 1, timestamp: -1 }); // token tx history

module.exports = mongoose.model('Swap', swapSchema);
