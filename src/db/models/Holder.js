const mongoose = require('mongoose');

const holderSchema = new mongoose.Schema({
  chain:     { type: String, required: true },
  token:     { type: String, required: true },
  holder:    { type: String, required: true },
  balance:   { type: String, default: '0' },   // bigint as string (token units)
  lastBlock: { type: Number, default: 0 },
});

holderSchema.index({ chain: 1, token: 1, holder: 1 }, { unique: true });
holderSchema.index({ chain: 1, token: 1, balance: -1 }); // for top holders query

module.exports = mongoose.model('Holder', holderSchema);
