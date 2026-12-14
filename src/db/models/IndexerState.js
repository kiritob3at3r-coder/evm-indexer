const mongoose = require('mongoose');

const indexerStateSchema = new mongoose.Schema({
  chain:           { type: String, required: true },
  stage:           { type: String, enum: ['pools', 'swaps', 'holders', 'realtime'], required: true },
  lastBlock:       { type: Number, default: 0 },
  startBlock:      { type: Number, default: 0 },
  targetBlock:     { type: Number, default: 0 },
  eventsProcessed: { type: Number, default: 0 },
  updatedAt:       { type: Date, default: Date.now },
});

indexerStateSchema.index({ chain: 1, stage: 1 }, { unique: true });

module.exports = mongoose.model('IndexerState', indexerStateSchema);
