#!/bin/bash
# Monitor evm-indexer logs every 30 min for 24h
# Output: /home/arisedev/evmIndexer/monitor.log

LOG="/home/arisedev/evmIndexer/monitor.log"
CHECKS=48  # 48 x 30min = 24h
INTERVAL=1800  # 30 min in seconds

echo "=== EVM Indexer Monitor Started: $(date) ===" > "$LOG"
echo "Will run $CHECKS checks, every ${INTERVAL}s (24h total)" >> "$LOG"
echo "" >> "$LOG"

for i in $(seq 1 $CHECKS); do
  echo "--- Check $i/$CHECKS @ $(date) ---" >> "$LOG"

  # Process status
  pm2 show evm-indexer 2>&1 | grep -E "status|uptime|restarts|memory" >> "$LOG"

  # Last 5 output lines (progress)
  echo "" >> "$LOG"
  echo "[STDOUT]" >> "$LOG"
  pm2 logs evm-indexer --out --lines 5 --nostream 2>&1 | grep "evm-ind" >> "$LOG"

  # Last 5 error lines (if any new errors)
  echo "" >> "$LOG"
  echo "[STDERR]" >> "$LOG"
  pm2 logs evm-indexer --err --lines 5 --nostream 2>&1 | grep "evm-ind" >> "$LOG"

  # MongoDB collection counts
  echo "" >> "$LOG"
  echo "[DB STATS]" >> "$LOG"
  mongosh --quiet evmIndexer --eval '
    const pools = db.pools.estimatedDocumentCount();
    const tokens = db.tokens.estimatedDocumentCount();
    const swaps = db.swaps.estimatedDocumentCount();
    const holders = db.holders.estimatedDocumentCount();
    const candles = db.candles.estimatedDocumentCount();
    const state = db.indexerstates.find({}).toArray();
    print("pools=" + pools + " tokens=" + tokens + " swaps=" + swaps + " holders=" + holders + " candles=" + candles);
    state.forEach(s => print("  " + s.stage + ": lastBlock=" + s.lastBlock + " events=" + s.eventsProcessed));
  ' 2>/dev/null >> "$LOG"

  echo "" >> "$LOG"

  if [ $i -lt $CHECKS ]; then
    sleep $INTERVAL
  fi
done

echo "=== Monitor Complete: $(date) ===" >> "$LOG"
