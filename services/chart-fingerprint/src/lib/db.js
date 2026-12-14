/**
 * Database connections: MongoDB (read-only), ClickHouse (write), PostgreSQL (write).
 */
const mongoose = require('mongoose');
const { createClient } = require('@clickhouse/client');
const { Pool } = require('pg');
const config = require('../../config');

let mongoConn = null;
let chClient = null;
let pgPool = null;

async function connectMongo() {
  if (mongoConn) return mongoConn;
  mongoConn = await mongoose.createConnection(config.mongo.uri).asPromise();
  console.log('[DB] MongoDB connected (read-only)');
  return mongoConn;
}

function getClickhouse() {
  if (chClient) return chClient;
  chClient = createClient({
    url: config.clickhouse.url,
    database: config.clickhouse.database,
  });
  console.log('[DB] ClickHouse client created');
  return chClient;
}

function getPg() {
  if (pgPool) return pgPool;
  pgPool = new Pool({
    host: config.pg.host,
    port: config.pg.port,
    database: config.pg.database,
    user: config.pg.user,
    password: config.pg.password,
    max: 10,
  });
  console.log('[DB] PostgreSQL pool created');
  return pgPool;
}

// MongoDB collection accessors (read-only from indexer DB)
function getCollection(name) {
  if (!mongoConn) throw new Error('MongoDB not connected');
  return mongoConn.db.collection(name);
}

async function shutdown() {
  if (mongoConn) await mongoConn.close();
  if (chClient) await chClient.close();
  if (pgPool) await pgPool.end();
  console.log('[DB] All connections closed');
}

module.exports = { connectMongo, getClickhouse, getPg, getCollection, shutdown };
