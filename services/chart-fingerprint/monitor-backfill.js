/**
 * Backfill progress monitor — reports status every interval.
 * Usage: node monitor-backfill.js
 */
const { connectMongo, getPg, getClickhouse, shutdown } = require('./src/lib/db');

const INTERVAL_MS = 60 * 60 * 1000; // 1 hour
let startTime = null;
let prevCompleted = 0;

async function report() {
  const pg = getPg();
  const ch = getClickhouse();

  const [complete, inProgress, errored, chRows] = await Promise.all([
    pg.query("SELECT count(*) FROM backfill_progress WHERE status = 'complete'"),
    pg.query("SELECT count(*) FROM backfill_progress WHERE status = 'in_progress'"),
    pg.query("SELECT count(*) FROM backfill_progress WHERE status = 'error'"),
    ch.query({ query: 'SELECT count() as cnt FROM token_bucket_features', format: 'JSONEachRow' }).then(r => r.json()),
  ]);

  const completed = parseInt(complete.rows[0].count);
  const running = parseInt(inProgress.rows[0].count);
  const errors = parseInt(errored.rows[0].count);
  const totalBuckets = chRows[0].cnt;
  const total = 129263; // pre-counted

  const elapsedMs = Date.now() - startTime;
  const elapsedH = (elapsedMs / 3600000).toFixed(1);
  const remaining = total - completed;
  const tokensThisHour = completed - prevCompleted;
  const ratePerHour = elapsedMs > 60000 ? (completed / (elapsedMs / 3600000)).toFixed(0) : '...';
  const etaH = ratePerHour > 0 ? (remaining / ratePerHour).toFixed(1) : '?';

  const now = new Date().toISOString().slice(0, 19);
  console.log(`\n===== BACKFILL PROGRESS — ${now} UTC =====`);
  console.log(`Elapsed:     ${elapsedH}h`);
  console.log(`Completed:   ${completed} / ${total} (${(completed / total * 100).toFixed(1)}%)`);
  console.log(`In progress: ${running}`);
  console.log(`Errors:      ${errors}`);
  console.log(`Remaining:   ${remaining}`);
  console.log(`Rate:        ${ratePerHour} tokens/hour`);
  console.log(`This hour:   ${tokensThisHour} tokens`);
  console.log(`ETA:         ${etaH}h`);
  console.log(`CH rows:     ${totalBuckets}`);
  console.log(`===========================================\n`);

  prevCompleted = completed;

  // Check for recent errors
  if (errors > 0) {
    const recentErrors = await pg.query(
      "SELECT token_address, updated_at FROM backfill_progress WHERE status = 'error' ORDER BY updated_at DESC LIMIT 5"
    );
    console.log('Recent errors:');
    for (const r of recentErrors.rows) {
      console.log(`  ${r.token_address} at ${r.updated_at.toISOString().slice(0, 19)}`);
    }
  }
}

async function main() {
  await connectMongo();
  getClickhouse();
  getPg();

  startTime = Date.now();

  // Get initial count
  const pg = getPg();
  const initial = await pg.query("SELECT count(*) FROM backfill_progress WHERE status = 'complete'");
  prevCompleted = parseInt(initial.rows[0].count);

  console.log('Backfill monitor started. Reporting every hour.');
  await report();

  setInterval(report, INTERVAL_MS);
}

process.on('SIGINT', async () => { await shutdown(); process.exit(0); });
main().catch(e => { console.error('Monitor error:', e); process.exit(1); });
