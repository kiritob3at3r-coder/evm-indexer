const { MongoClient } = require('mongodb');
const { Pool } = require('pg');
const config = require('../../config');

// --- MongoDB (read-only) ---
let mongoClient = null;
let mongoDB = null;

async function connectMongo() {
  if (mongoDB) return mongoDB;
  mongoClient = new MongoClient(config.mongo.uri);
  await mongoClient.connect();
  mongoDB = mongoClient.db();
  console.log('[DB] MongoDB connected (read-only)');
  return mongoDB;
}

function getCollection(name) {
  if (!mongoDB) throw new Error('MongoDB not connected — call connectMongo() first');
  return mongoDB.collection(name);
}

// --- Wallet Intel PostgreSQL (read/write) ---
let pgPool = null;

function getPg() {
  if (!pgPool) {
    pgPool = new Pool({ ...config.pg, max: 10 });
    console.log('[DB] PostgreSQL pool created (wallet_intel)');
  }
  return pgPool;
}

// --- Chart Fingerprint PostgreSQL (read-only) ---
let cfPgPool = null;

function getCfPg() {
  if (!cfPgPool) {
    cfPgPool = new Pool({ ...config.cfPg, max: 3 });
    console.log('[DB] PostgreSQL pool created (chart_fingerprint, read-only)');
  }
  return cfPgPool;
}

// --- Shutdown ---
async function shutdown() {
  const tasks = [];
  if (mongoClient) tasks.push(mongoClient.close());
  if (pgPool) tasks.push(pgPool.end());
  if (cfPgPool) tasks.push(cfPgPool.end());
  await Promise.allSettled(tasks);
  console.log('[DB] All connections closed');
}

module.exports = { connectMongo, getCollection, getPg, getCfPg, shutdown };
