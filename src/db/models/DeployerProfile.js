const mongoose = require('mongoose');

const deployerProfileSchema = new mongoose.Schema({
  chain:           { type: String, required: true },
  address:         { type: String, required: true },
  totalTokens:     { type: Number, default: 0 },
  ruggedTokens:    { type: Number, default: 0 },
  rugRate:         { type: Number, default: 0 },
  isKnownScammer:  { type: Boolean, default: false },
  lastRugAt:       { type: Date, default: null },
  tokens:          [{ type: String }],
  updatedAt:       { type: Date, default: Date.now },
});

deployerProfileSchema.index({ chain: 1, address: 1 }, { unique: true });
deployerProfileSchema.index({ chain: 1, isKnownScammer: 1 });
deployerProfileSchema.index({ chain: 1, rugRate: -1 });

module.exports = mongoose.model('DeployerProfile', deployerProfileSchema);
