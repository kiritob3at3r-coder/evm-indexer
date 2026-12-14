const mongoose = require('mongoose');

const poolSchema = new mongoose.Schema({
  chain:           { type: String, required: true },
  address:         { type: String, required: true },      // pool/pair address (V2/V3) or poolId (V4)
  contractAddress: { type: String, default: null },       // V4: PoolManager address
  token0:          { type: String, required: true },
  token1:          { type: String, required: true },
  dexType:         { type: String, enum: ['v2', 'v3', 'v4'], required: true },
  dexName:         { type: String, default: 'unknown' },  // uniswap, sushiswap, etc.
  fee:             { type: Number, default: 0 },          // V3/V4 fee tier
  tickSpacing:     { type: Number, default: 0 },          // V3/V4
  hooks:           { type: String, default: null },       // V4 hooks address
  reserve0:        { type: String, default: '0' },        // V2: latest reserves from Sync
  reserve1:        { type: String, default: '0' },
  liquidity:       { type: String, default: '0' },        // V3/V4: liquidity from swap events
  liquidityUsd:    { type: Number, default: 0 },
  createdBlock:    { type: Number, required: true },
  createdAt:       { type: Date, default: Date.now },
});

poolSchema.index({ chain: 1, address: 1 }, { unique: true });
poolSchema.index({ chain: 1, token0: 1 });
poolSchema.index({ chain: 1, token1: 1 });

module.exports = mongoose.model('Pool', poolSchema);
