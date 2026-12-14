const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const config = require('../config');

async function run() {
  const client = new Client(config.pg);
  await client.connect();
  console.log('[migrate] Connected to wallet_intel database');

  const migrationsDir = __dirname;
  const files = fs.readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    console.log(`[migrate] Running ${file}...`);
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    await client.query(sql);
    console.log(`[migrate] ${file} done`);
  }

  await client.end();
  console.log('[migrate] All migrations complete');
}

run().catch(err => {
  console.error('[migrate] FATAL:', err.message);
  process.exit(1);
});
