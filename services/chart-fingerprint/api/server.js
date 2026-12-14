/**
 * Chart Fingerprint Analysis API
 *
 * Lightweight Express server that exposes the same analysis the TG bot produces
 * as a JSON endpoint for the Nexus AIO frontend.
 *
 * GET /api/analysis/:address → full risk/winner report
 */
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const config = require('../config');
const { connectMongo, getClickhouse, getPg, getCollection, shutdown } = require('../src/lib/db');
const { getTokenInfo } = require('../src/lib/snapshots');
const {
  getAllBuckets,
  getContractInfo,
  getTemplateInfo,
  getChartMatches,
  getDeployerHistory,
  getWalletIntel,
  computeScores,
  getVerdict,
} = require('../src/lib/analysis');

const PORT = process.env.CF_API_PORT || 3457;

// Wallet Intel DB (read-only)
const wiPool = new Pool({
  host: '127.0.0.1', port: 5432,
  database: 'wallet_intel', user: 'wallet_intel', password: 'replace_me',
  max: 3,
});

// ─── In-memory cache (5 min TTL) ─────────────────────────────────────────────

const cache = new Map(); // address → { ts, data }
const CACHE_TTL = 5 * 60 * 1000;

function getCached(address) {
  const entry = cache.get(address);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) {
    cache.delete(address);
    return null;
  }
  return entry.data;
}

function setCache(address, data) {
  cache.set(address, { ts: Date.now(), data });
  // Evict old entries every 100 writes
  if (cache.size > 200) {
    const now = Date.now();
    for (const [k, v] of cache) {
      if (now - v.ts > CACHE_TTL) cache.delete(k);
    }
  }
}

// ─── Express App ──────────────────────────────────────────────────────────────

const app = express();

app.use(cors({
  origin: [
    'https://nexus-aio.com',
    'https://www.nexus-aio.com',
    /^http:\/\/localhost(:\d+)?$/,
  ],
}));

app.get('/api/analysis/:address', async (req, res) => {
  const address = req.params.address.toLowerCase();

  // Validate ETH address format
  if (!/^0x[a-f0-9]{40}$/.test(address)) {
    return res.status(400).json({ success: false, error: 'Invalid Ethereum address' });
  }

  // Check cache
  const cached = getCached(address);
  if (cached) {
    return res.json({ success: true, data: cached, cached: true });
  }

  try {
    const ch = getClickhouse();

    // 1. Get bucket data from ClickHouse
    const buckets = await getAllBuckets(ch, address);
    if (!buckets || buckets.length === 0) {
      return res.json({
        success: false,
        error: 'No data found for this token. It may not be indexed yet.',
      });
    }

    // 2. Compute scores
    const scores = computeScores(buckets);

    // 3. Fetch all enrichment data in parallel
    const [tokenRes, contractRes, deployerRes, chartRes, walletRes] = await Promise.allSettled([
      getTokenInfo(address),
      getContractInfo(getCollection, config, getTokenInfo, address, buckets),
      getDeployerHistory(getCollection, ch, config, getTokenInfo, address),
      getChartMatches(getTokenInfo, address),
      getWalletIntel(wiPool, getCollection, address),
    ]);

    const tokenInfo = tokenRes.status === 'fulfilled' ? tokenRes.value : null;
    const contractInfo = contractRes.status === 'fulfilled' ? contractRes.value : null;
    const deployerHistory = deployerRes.status === 'fulfilled' ? deployerRes.value : null;
    const chartMatches = chartRes.status === 'fulfilled' ? chartRes.value : null;
    const walletIntel = walletRes.status === 'fulfilled' ? walletRes.value : null;

    // 4. Template info (needs bytecodeHash from contractInfo)
    let templateInfo = null;
    if (contractInfo?.bytecodeHash) {
      try {
        templateInfo = await getTemplateInfo(getCollection, ch, config, getTokenInfo, address, contractInfo.bytecodeHash);
      } catch {}
    }

    // 5. Build verdict
    const verdict = scores ? getVerdict(scores.risk, scores.winner) : null;

    const data = {
      address,
      tokenInfo: tokenInfo ? {
        name: tokenInfo.name,
        symbol: tokenInfo.symbol,
        decimals: tokenInfo.decimals,
        lastPriceUsd: tokenInfo.lastPriceUsd,
      } : null,
      scores,
      verdict,
      contractInfo,
      templateInfo,
      chartMatches,
      deployerHistory,
      walletIntel,
    };

    setCache(address, data);
    res.json({ success: true, data });
  } catch (err) {
    console.error(`[API] Error analyzing ${address}:`, err);
    res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// ─── Startup ──────────────────────────────────────────────────────────────────

async function main() {
  console.log('[API] Connecting to databases...');
  await connectMongo();
  getPg(); // init pg pool

  app.listen(PORT, () => {
    console.log(`[API] Chart Fingerprint Analysis API listening on port ${PORT}`);
  });
}

main().catch((err) => {
  console.error('[API] Fatal error:', err);
  process.exit(1);
});

// Graceful shutdown
const stop = async (signal) => {
  console.log(`[API] ${signal} received, shutting down...`);
  await wiPool.end().catch(() => {});
  await shutdown();
  process.exit(0);
};
process.once('SIGINT', () => stop('SIGINT'));
process.once('SIGTERM', () => stop('SIGTERM'));
