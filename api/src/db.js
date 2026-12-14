// Use the parent project's mongoose instance so models share the same connection
const mongoose = require('../../node_modules/mongoose');
const { MONGODB_URI } = require('./config');

// Import models — they register on this same mongoose instance
const Token = require('../../src/db/models/Token');
const Pool = require('../../src/db/models/Pool');
const Swap = require('../../src/db/models/Swap');
const Candle = require('../../src/db/models/Candle');
const Holder = require('../../src/db/models/Holder');
const IndexerState = require('../../src/db/models/IndexerState');
const TokenRisk = require('../../src/db/models/TokenRisk');
const DeployerProfile = require('../../src/db/models/DeployerProfile');

async function connectDB() {
  await mongoose.connect(MONGODB_URI);
  console.log(`[API] Connected to MongoDB: ${MONGODB_URI}`);
}

module.exports = { connectDB, mongoose, Token, Pool, Swap, Candle, Holder, IndexerState, TokenRisk, DeployerProfile };
