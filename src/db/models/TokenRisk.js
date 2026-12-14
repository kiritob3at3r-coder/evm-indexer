const mongoose = require('mongoose');

const tokenRiskSchema = new mongoose.Schema({
  chain:             { type: String, required: true },
  token:             { type: String, required: true },
  deployer:          { type: String, default: null },
  bytecodeHash:      { type: String, default: null },
  bytecodeSize:      { type: Number, default: 0 },
  isRugged:          { type: Boolean, default: false },
  rugDetectedAt:     { type: Date, default: null },
  rugBlock:          { type: Number, default: null },
  rugPool:           { type: String, default: null },
  peakLiquidityUsd:  { type: Number, default: 0 },
  riskScore:         { type: Number, default: 0 },
  // V4 hook info (from hookAnalyzer)
  hookAddress:       { type: String, default: null },
  hookRiskLevel:     { type: String, enum: ['low', 'medium', 'high', null], default: null },
  hookPermissions:   { type: mongoose.Schema.Types.Mixed, default: {} },
  hookRugRate:       { type: Number, default: 0 },
  // Honeypot detection (on-chain swap simulation)
  isHoneypot:        { type: Boolean, default: false },
  honeypotReason:    { type: String, default: null },  // 'sell_failed' | 'high_sell_tax' | 'high_buy_tax' | 'buy_failed' | 'bytecode_family'
  buyTax:            { type: Number, default: null },   // percentage (0-100), null = not tested
  sellTax:           { type: Number, default: null },   // percentage (0-100), null = not tested
  honeypotTestedAt:  { type: Date, default: null },
  // V4 LP status (from PositionManager NFT owner check)
  lpStatus:          { type: String, enum: ['burned', 'locked', 'unlocked', 'drained', null], default: null },
  lpLockerName:      { type: String, default: null },   // 'Unicrypt', 'Team.Finance', 'PinkSale', 'Platform Locker'
  lpCheckedAt:       { type: Date, default: null },
  processedAt:       { type: Date, default: null },
  updatedAt:         { type: Date, default: Date.now },
});

tokenRiskSchema.index({ chain: 1, token: 1 }, { unique: true });
tokenRiskSchema.index({ chain: 1, deployer: 1 });
tokenRiskSchema.index({ chain: 1, bytecodeHash: 1 });
tokenRiskSchema.index({ chain: 1, isRugged: 1 });
tokenRiskSchema.index({ chain: 1, hookAddress: 1 });
tokenRiskSchema.index({ chain: 1, riskScore: -1 });
tokenRiskSchema.index({ chain: 1, isHoneypot: 1 });
tokenRiskSchema.index({ chain: 1, lpStatus: 1 });

module.exports = mongoose.model('TokenRisk', tokenRiskSchema);
