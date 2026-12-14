const { Hono } = require('hono');
const { ethers } = require('ethers');
const { mongoose, Token, Pool, Swap, Candle, Holder, TokenRisk } = require('../db');
const { CHAIN } = require('../config');
const { parsePagination, paginationMeta, MAX_CANDLE_LIMIT } = require('../utils/pagination');
const { ok, err } = require('../utils/response');

const app = new Hono();

// Lazy RPC provider for on-the-fly totalSupply refresh
const RPC_URL = process.env.RPC_URL || 'http://78.46.80.172:8545';
let _provider = null;
function getProvider() {
  if (!_provider) _provider = new ethers.JsonRpcProvider(RPC_URL);
  return _provider;
}
const TOTAL_SUPPLY_IFACE = new ethers.Interface(['function totalSupply() view returns (uint256)']);

// Lazy accessor for tracker bot's alerted_tokens collection (cross-DB)
let _alertedTokensCol = null;
function getAlertedTokensCol() {
  if (!_alertedTokensCol) {
    _alertedTokensCol = mongoose.connection.client.db('baseAlertsDb').collection('alerted_tokens');
  }
  return _alertedTokensCol;
}

// GET /tokens — list/search tokens
app.get('/', async (c) => {
  const { page, limit, skip } = parsePagination(c);
  const search = c.req.query('search');
  const sortBy = c.req.query('sortBy') || 'lastPriceUsd';

  const filter = { chain: CHAIN };
  if (search) {
    if (/^0x[a-fA-F0-9]{40}$/.test(search)) {
      filter.address = search.toLowerCase();
    } else {
      const regex = new RegExp(search, 'i');
      filter.$or = [{ name: regex }, { symbol: regex }];
    }
  }

  const allowedSorts = { lastPriceUsd: -1, poolCount: -1, symbol: 1, firstSeenBlock: -1 };
  const sort = { [sortBy]: allowedSorts[sortBy] || -1 };

  const [data, total] = await Promise.all([
    Token.find(filter).sort(sort).skip(skip).limit(limit).lean(),
    Token.countDocuments(filter),
  ]);

  return ok(c, data, paginationMeta(total, page, limit));
});

// GET /tokens/trending — by swap volume
app.get('/trending', async (c) => {
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit')) || 20));
  const period = c.req.query('period') || '24h';
  const hours = { '1h': 1, '6h': 6, '24h': 24 }[period] || 24;
  const since = new Date(Date.now() - hours * 3600_000);

  // Exclude stablecoins from trending (they dominate volume but aren't interesting)
  const STABLES = [
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
    '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
    '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
  ];
  const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const ZERO = '0x0000000000000000000000000000000000000000';

  // Get volume from both token0 and token1 sides, then merge
  const pipeline = [
    { $match: { chain: CHAIN, timestamp: { $gte: since }, volumeUsd: { $gt: 0 } } },
    // Create two docs per swap — one for each token
    { $facet: {
      side0: [
        { $group: { _id: '$token0', volume: { $sum: '$volumeUsd' }, swapCount: { $sum: 1 } } },
      ],
      side1: [
        { $group: { _id: '$token1', volume: { $sum: '$volumeUsd' }, swapCount: { $sum: 1 } } },
      ],
    }},
    { $project: { all: { $concatArrays: ['$side0', '$side1'] } } },
    { $unwind: '$all' },
    { $replaceRoot: { newRoot: '$all' } },
    // Consolidate WETH + zero-address into one entry
    { $addFields: {
      _id: { $cond: [{ $eq: ['$_id', ZERO] }, WETH, '$_id'] },
    }},
    // Merge both sides
    { $group: { _id: '$_id', volume: { $sum: '$volume' }, swapCount: { $sum: '$swapCount' } } },
    // Exclude stablecoins
    { $match: { _id: { $nin: STABLES } } },
    { $sort: { volume: -1 } },
    { $limit: limit },
    { $lookup: { from: 'tokens', localField: '_id', foreignField: 'address', as: 'token' } },
    { $unwind: { path: '$token', preserveNullAndEmptyArrays: true } },
    { $project: {
      _id: 0,
      address: '$_id',
      volume: 1,
      swapCount: 1,
      name: '$token.name',
      symbol: '$token.symbol',
      lastPriceUsd: '$token.lastPriceUsd',
      totalSupply: '$token.totalSupply',
      decimals: '$token.decimals',
    }},
  ];

  const data = await Swap.aggregate(pipeline).allowDiskUse(true);
  return ok(c, data);
});

// GET /tokens/new — recently discovered
app.get('/new', async (c) => {
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit')) || 20));
  const since = c.req.query('since') ? new Date(c.req.query('since')) : null;

  const filter = { chain: CHAIN };
  if (since) filter.lastUpdated = { $gte: since };

  const data = await Token.find(filter).sort({ firstSeenBlock: -1 }).limit(limit).lean();
  return ok(c, data);
});

// GET /tokens/discovery — categorized token lists for dashboard
let discoveryCache = null;
let discoveryCacheAt = 0;
const DISCOVERY_TTL = 30_000; // 30s cache

// DexScreener socials cache (in-memory, 10min TTL)
const dexSocialCache = new Map();
const DEX_SOCIAL_TTL = 600_000;

async function fetchDexSocials(addresses) {
  // DexScreener supports comma-separated addresses (max ~30 per call)
  const uncached = addresses.filter(a => {
    const c = dexSocialCache.get(a);
    return !c || (Date.now() - c.ts) > DEX_SOCIAL_TTL;
  });
  if (uncached.length > 0) {
    // Batch in groups of 30
    for (let i = 0; i < uncached.length; i += 30) {
      const batch = uncached.slice(i, i + 30);
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(`https://api.dexscreener.com/tokens/v1/ethereum/${batch.join(',')}`, { signal: controller.signal });
        clearTimeout(timeout);
        if (res.ok) {
          const pairs = await res.json();
          if (Array.isArray(pairs)) {
            // Group by base token address
            const byToken = {};
            for (const p of pairs) {
              const addr = p.baseToken?.address?.toLowerCase();
              if (addr && !byToken[addr]) byToken[addr] = p;
            }
            for (const addr of batch) {
              const p = byToken[addr];
              if (p?.info) {
                const websites = (p.info.websites || []).map(w => w.url).filter(Boolean);
                const twitter = (p.info.socials || []).find(s => s.type === 'twitter')?.url || null;
                const telegram = (p.info.socials || []).find(s => s.type === 'telegram')?.url || null;
                const discord = (p.info.socials || []).find(s => s.type === 'discord')?.url || null;
                dexSocialCache.set(addr, { ts: Date.now(), data: { websites, twitter, telegram, discord } });
              } else {
                dexSocialCache.set(addr, { ts: Date.now(), data: null });
              }
            }
          }
        }
      } catch {}
    }
  }
  const result = {};
  for (const a of addresses) {
    result[a] = dexSocialCache.get(a)?.data || null;
  }
  return result;
}

app.get('/discovery', async (c) => {
  const now = Date.now();
  if (discoveryCache && (now - discoveryCacheAt) < DISCOVERY_TTL) {
    return ok(c, discoveryCache);
  }

  const STABLES = [
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    '0xdac17f958d2ee523a2206206994597c13d831ec7',
    '0x6b175474e89094c44da98b954eedeac495271d0f',
  ];
  const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const ZERO = '0x0000000000000000000000000000000000000000';
  const since24h = new Date(Date.now() - 24 * 3600_000);

  // Detect boring reference/stable/wrapped tokens
  const isStableLike = (meta) => {
    if (!meta) return false;
    if (meta.isReference) return true;
    const sym = (meta.symbol || '').toUpperCase();
    const nm = (meta.name || '').toLowerCase();
    if (/^(USD|EUR|GBP|JPY|AUD|CAD|CHF)/.test(sym) && sym.length <= 6) return true;
    if (/^W?(ST)?ETH$|^WBTC$|^CB?ETH$/i.test(sym)) return true;
    if (/^(R|W|ST|EZ|CB|RS|WE|APX)ETH$/i.test(sym)) return true;
    if (/^(PAXG|XAUT|MORPHO|AAVE|STONE|GYD)$/i.test(sym)) return true;
    if (nm.includes('wrapped') && (nm.includes('ether') || nm.includes('btc') || nm.includes('bitcoin'))) return true;
    if (nm.includes('staked') && nm.includes('eth')) return true;
    if (meta.lastPriceUsd > 0.98 && meta.lastPriceUsd < 1.02 && meta.totalSupply) {
      const supply = Number(meta.totalSupply) / (10 ** (meta.decimals || 18));
      if (supply * meta.lastPriceUsd > 50_000_000) return true;
    }
    return false;
  };

  // Reference token symbol resolver
  const REF_SYMBOLS = {
    [WETH]: 'ETH', [ZERO]: 'ETH',
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'USDC',
    '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT',
    '0x6b175474e89094c44da98b954eedeac495271d0f': 'DAI',
  };

  // Run all queries in parallel
  const [trendingRaw, newTokenDocs, recentRugDocs, honeypotDocs, topGainerRaw] = await Promise.all([
    Swap.aggregate([
      { $match: { chain: CHAIN, timestamp: { $gte: since24h }, volumeUsd: { $gt: 0 } } },
      { $facet: {
        side0: [{ $group: { _id: '$token0', volume: { $sum: '$volumeUsd' }, swapCount: { $sum: 1 } } }],
        side1: [{ $group: { _id: '$token1', volume: { $sum: '$volumeUsd' }, swapCount: { $sum: 1 } } }],
      }},
      { $project: { all: { $concatArrays: ['$side0', '$side1'] } } },
      { $unwind: '$all' },
      { $replaceRoot: { newRoot: '$all' } },
      { $addFields: { _id: { $cond: [{ $eq: ['$_id', ZERO] }, WETH, '$_id'] } } },
      { $group: { _id: '$_id', volume: { $sum: '$volume' }, swapCount: { $sum: '$swapCount' } } },
      { $match: { _id: { $nin: [...STABLES, WETH, ZERO] } } },
      { $sort: { volume: -1 } },
      { $limit: 60 },
    ]).allowDiskUse(true),

    Token.find({ chain: CHAIN, isReference: false, poolCount: { $gt: 0 } })
      .sort({ firstSeenBlock: -1 }).limit(60)
      .select('address name symbol decimals lastPriceUsd totalSupply firstSeenBlock poolCount').lean(),

    TokenRisk.find({ chain: CHAIN, isRugged: true })
      .sort({ rugDetectedAt: -1 }).limit(30)
      .select('token deployer peakLiquidityUsd rugDetectedAt riskScore lpStatus bytecodeHash').lean(),

    TokenRisk.find({ chain: CHAIN, isHoneypot: true, isRugged: false })
      .sort({ honeypotTestedAt: -1 }).limit(30)
      .select('token deployer honeypotReason buyTax sellTax riskScore honeypotTestedAt').lean(),

    Candle.aggregate([
      { $match: { chain: CHAIN, timeframe: '1m', timestamp: { $gte: since24h } } },
      { $sort: { timestamp: 1 } },
      { $group: {
        _id: '$token',
        firstClose: { $first: '$close' },
        lastClose: { $last: '$close' },
        volume: { $sum: '$volume' },
        txCount: { $sum: '$txCount' },
      }},
      { $match: {
        firstClose: { $gt: 0.0000001 }, lastClose: { $gt: 0 },
        _id: { $nin: [...STABLES, WETH, ZERO] },
        volume: { $gt: 500 }, txCount: { $gt: 5 },
      }},
      { $addFields: { priceChange: { $multiply: [{ $divide: [{ $subtract: ['$lastClose', '$firstClose'] }, '$firstClose'] }, 100] } } },
      { $match: { priceChange: { $gt: 5, $lt: 10000000 } } },
      { $sort: { priceChange: -1 } },
      { $limit: 30 },
    ]).allowDiskUse(true),
  ]);

  // Collect ALL addresses
  const allAddrs = new Set();
  for (const t of trendingRaw) allAddrs.add(t._id);
  for (const t of newTokenDocs) allAddrs.add(t.address);
  for (const t of recentRugDocs) allAddrs.add(t.token);
  for (const t of honeypotDocs) allAddrs.add(t.token);
  for (const t of topGainerRaw) allAddrs.add(t._id);
  const addrList = [...allAddrs];

  // Batch-fetch metadata, risk, pools (with pair info), and bytecode family stats
  const [tokenMetaDocs, riskDocs, poolFullDocs, familyStats] = await Promise.all([
    Token.find({ chain: CHAIN, address: { $in: addrList } })
      .select('address name symbol decimals lastPriceUsd totalSupply firstSeenBlock poolCount isReference').lean(),
    TokenRisk.find({ chain: CHAIN, token: { $in: addrList } })
      .select('token isRugged isHoneypot buyTax sellTax riskScore lpStatus hookRiskLevel deployer bytecodeHash').lean(),
    // Get primary pool with BOTH token addresses for pair resolution
    Pool.find({
      chain: CHAIN,
      $or: [{ token0: { $in: addrList } }, { token1: { $in: addrList } }],
    }).sort({ liquidityUsd: -1 }).select('token0 token1 dexType liquidityUsd').lean(),
    // Bytecode family stats for new launch tokens
    TokenRisk.aggregate([
      { $match: { chain: CHAIN, bytecodeHash: { $ne: null } } },
      { $group: {
        _id: '$bytecodeHash',
        total: { $sum: 1 },
        rugged: { $sum: { $cond: ['$isRugged', 1, 0] } },
        honeypots: { $sum: { $cond: ['$isHoneypot', 1, 0] } },
        topATH: { $max: { $cond: [{ $eq: ['$isRugged', false] }, '$peakLiquidityUsd', 0] } },
        bestLiveToken: { $max: { $cond: [{ $and: [{ $eq: ['$isRugged', false] }, { $gt: ['$peakLiquidityUsd', 0] }] }, '$token', null] } },
      }},
      { $match: { total: { $gt: 1 } } },
    ]),
  ]);

  const metaMap = {};
  for (const t of tokenMetaDocs) metaMap[t.address] = t;
  const riskMap = {};
  for (const r of riskDocs) riskMap[r.token] = r;
  const familyMap = {};
  for (const f of familyStats) familyMap[f._id] = f;

  // Build pool map with pair info: for each token, find the best pool's pair token symbol.
  // Strategy: prefer the pool with the highest liquidityUsd. When tied at 0 (common for
  // tokens that predate our indexer), prefer V2/V3 over V4 — V2/V3 pools represent the
  // "main" trading pair, and showing a V4 pool's drained lpStatus for a blue-chip token
  // like LINK is misleading. Also track whether the token has ONLY V4 pools (for lpStatus gating).
  const poolMap = {};
  const DEX_PRIORITY = { v2: 0, v3: 1, v4: 2 }; // lower = preferred when liquidityUsd tied
  const tokenHasNonV4Pool = {};
  for (const p of poolFullDocs) {
    for (const addr of addrList) {
      if (p.token0 !== addr && p.token1 !== addr) continue;
      if (p.dexType !== 'v4') tokenHasNonV4Pool[addr] = true;

      const existing = poolMap[addr];
      if (existing) {
        // Only replace if new pool has strictly more liquidity, OR same liquidity but
        // lower dex priority (prefer V2/V3 over V4 when liquidityUsd is tied/zero)
        const newLiq = p.liquidityUsd || 0;
        const oldLiq = existing.liquidityUsd || 0;
        if (newLiq < oldLiq) continue;
        if (newLiq === oldLiq && (DEX_PRIORITY[p.dexType] || 2) >= (DEX_PRIORITY[existing.dexType] || 2)) continue;
      }

      const pairAddr = p.token0 === addr ? p.token1 : p.token0;
      const pairMeta = metaMap[pairAddr];
      const pairSymbol = REF_SYMBOLS[pairAddr] || pairMeta?.symbol || '???';
      poolMap[addr] = {
        dexType: p.dexType,
        liquidityUsd: p.liquidityUsd || 0,
        pairToken: pairAddr,
        pairSymbol,
      };
    }
  }

  // Fetch DexScreener socials for trending + new launches + recent rugs
  const socialAddrs = [
    ...trendingRaw.slice(0, 20).map(t => t._id),
    ...newTokenDocs.slice(0, 25).map(t => t.address),
    ...recentRugDocs.slice(0, 15).map(t => t.token),
  ];
  const socialsMap = await fetchDexSocials([...new Set(socialAddrs)]);

  // Helper to enrich a token address
  function enrichToken(addr, extra = {}) {
    const meta = metaMap[addr] || {};
    const risk = riskMap[addr] || {};
    const pool = poolMap[addr] || {};
    // Only show lpStatus when primary pool is V4 AND the token has no V2/V3 pools.
    // Tokens with V2/V3 pools have their real liquidity there — a "drained" V4 LP
    // is misleading for blue-chip tokens where V4 is just a secondary pool.
    const isV4Only = pool.dexType === 'v4' && !tokenHasNonV4Pool[addr];
    const lpStatus = isV4Only ? (risk.lpStatus || null) : null;
    return {
      address: addr,
      symbol: meta.symbol || null,
      name: meta.name || null,
      lastPriceUsd: meta.lastPriceUsd || 0,
      totalSupply: meta.totalSupply || null,
      decimals: meta.decimals || 18,
      poolCount: meta.poolCount || 0,
      firstSeenBlock: meta.firstSeenBlock || null,
      riskScore: risk.riskScore || 0,
      isRugged: risk.isRugged || false,
      isHoneypot: risk.isHoneypot || false,
      buyTax: risk.buyTax ?? null,
      sellTax: risk.sellTax ?? null,
      lpStatus,
      dexType: pool.dexType || null,
      liquidityUsd: pool.liquidityUsd || 0,
      pairSymbol: pool.pairSymbol || null,
      deployer: risk.deployer || null,
      socials: socialsMap[addr] || null,
      ...extra,
    };
  }

  // --- Trending ---
  const trending = trendingRaw
    .filter(t => {
      const risk = riskMap[t._id]; const meta = metaMap[t._id];
      if (isStableLike(meta)) return false;
      if (risk?.isRugged || risk?.isHoneypot) return false;
      return true;
    })
    .slice(0, 20)
    .map(t => enrichToken(t._id, { volume: t.volume, swapCount: t.swapCount }));

  // --- New Launches: deduplicate by symbol, add pair + family stats ---
  const seenSymbols = new Set();
  const newLaunches = [];
  for (const t of newTokenDocs) {
    const key = (t.symbol || '').toLowerCase();
    if (key && seenSymbols.has(key)) continue;
    if (key) seenSymbols.add(key);
    const risk = riskMap[t.address] || {};
    const pool = poolMap[t.address] || {};
    const family = risk.bytecodeHash ? familyMap[risk.bytecodeHash] : null;
    newLaunches.push({
      address: t.address,
      symbol: t.symbol,
      name: t.name,
      lastPriceUsd: t.lastPriceUsd || 0,
      totalSupply: t.totalSupply || null,
      decimals: t.decimals || 18,
      poolCount: t.poolCount || 0,
      firstSeenBlock: t.firstSeenBlock || null,
      riskScore: risk.riskScore || 0,
      isRugged: risk.isRugged || false,
      isHoneypot: risk.isHoneypot || false,
      buyTax: risk.buyTax ?? null,
      sellTax: risk.sellTax ?? null,
      lpStatus: (pool.dexType === 'v4' && !tokenHasNonV4Pool[t.address]) ? (risk.lpStatus || null) : null,
      dexType: pool.dexType || null,
      liquidityUsd: pool.liquidityUsd || 0,
      pairSymbol: pool.pairSymbol || null,
      deployer: risk.deployer || null,
      socials: socialsMap[t.address] || null,
      family: family ? {
        total: family.total,
        rugged: family.rugged,
        live: family.total - family.rugged - family.honeypots,
        topATH: family.topATH || 0,
        bestLiveToken: family.bestLiveToken || null,
      } : null,
    });
    if (newLaunches.length >= 20) break;
  }

  // --- Top Gainers ---
  const topGainers = topGainerRaw
    .filter(t => {
      const risk = riskMap[t._id]; const meta = metaMap[t._id];
      if (risk?.isRugged || risk?.isHoneypot) return false;
      if (isStableLike(meta)) return false;
      return true;
    })
    .slice(0, 10)
    .map(t => enrichToken(t._id, {
      priceChange: Math.round(t.priceChange * 100) / 100,
      volume: t.volume,
    }));

  // --- Recent Rugs: deduplicate by symbol, add deployer + socials ---
  const seenRugSyms = new Set();
  const recentRugs = [];
  for (const t of recentRugDocs) {
    const meta = metaMap[t.token] || {};
    const sym = (meta.symbol || '').toLowerCase();
    if (sym && seenRugSyms.has(sym)) continue;
    if (sym) seenRugSyms.add(sym);
    const rugPool = poolMap[t.token] || {};
    recentRugs.push({
      address: t.token,
      symbol: meta.symbol || null,
      name: meta.name || null,
      deployer: t.deployer || null,
      peakLiquidityUsd: t.peakLiquidityUsd || 0,
      rugDetectedAt: t.rugDetectedAt || null,
      riskScore: t.riskScore || 0,
      lpStatus: (rugPool.dexType === 'v4' && !tokenHasNonV4Pool[t.token]) ? (t.lpStatus || null) : null,
      socials: socialsMap[t.token] || null,
    });
    if (recentRugs.length >= 10) break;
  }

  // --- Honeypots: deduplicate by symbol ---
  const seenHpSyms = new Set();
  const honeypots = [];
  for (const t of honeypotDocs) {
    const meta = metaMap[t.token] || {};
    const sym = (meta.symbol || '').toLowerCase();
    if (sym && seenHpSyms.has(sym)) continue;
    if (sym) seenHpSyms.add(sym);
    honeypots.push({
      address: t.token,
      symbol: meta.symbol || null,
      name: meta.name || null,
      deployer: t.deployer || null,
      honeypotReason: t.honeypotReason || null,
      buyTax: t.buyTax ?? null,
      sellTax: t.sellTax ?? null,
      riskScore: t.riskScore || 0,
      honeypotTestedAt: t.honeypotTestedAt || null,
    });
    if (honeypots.length >= 10) break;
  }

  const result = { trending, newLaunches, topGainers, recentRugs, honeypots };
  discoveryCache = result;
  discoveryCacheAt = now;

  return ok(c, result);
});

// GET /tokens/tracked-buys — fast-polling tracked wallet purchases
let trackedBuysCache = null;
let trackedBuysCacheAt = 0;
const TRACKED_BUYS_TTL = 5_000; // 5s cache

app.get('/tracked-buys', async (c) => {
  const now = Date.now();
  if (trackedBuysCache && (now - trackedBuysCacheAt) < TRACKED_BUYS_TTL) {
    return ok(c, trackedBuysCache);
  }

  const STABLES = [
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    '0xdac17f958d2ee523a2206206994597c13d831ec7',
    '0x6b175474e89094c44da98b954eedeac495271d0f',
  ];
  const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const ZERO = '0x0000000000000000000000000000000000000000';
  const since24h = new Date(Date.now() - 24 * 3600_000);

  const isStableLike = (meta) => {
    if (!meta) return false;
    if (meta.isReference) return true;
    const sym = (meta.symbol || '').toUpperCase();
    const nm = (meta.name || '').toLowerCase();
    if (/^(USD|EUR|GBP|JPY|AUD|CAD|CHF)/.test(sym) && sym.length <= 6) return true;
    if (/^W?(ST)?ETH$|^WBTC$|^CB?ETH$/i.test(sym)) return true;
    if (/^(R|W|ST|EZ|CB|RS|WE|APX)ETH$/i.test(sym)) return true;
    if (/^(PAXG|XAUT|MORPHO|AAVE|STONE|GYD)$/i.test(sym)) return true;
    if (nm.includes('wrapped') && (nm.includes('ether') || nm.includes('btc') || nm.includes('bitcoin'))) return true;
    if (nm.includes('staked') && nm.includes('eth')) return true;
    if (meta.lastPriceUsd > 0.98 && meta.lastPriceUsd < 1.02 && meta.totalSupply) {
      const supply = Number(meta.totalSupply) / (10 ** (meta.decimals || 18));
      if (supply * meta.lastPriceUsd > 50_000_000) return true;
    }
    return false;
  };

  const REF_SYMBOLS = {
    [WETH]: 'ETH', [ZERO]: 'ETH',
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'USDC',
    '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT',
    '0x6b175474e89094c44da98b954eedeac495271d0f': 'DAI',
  };

  // Phase 1: Get tracked buy alerts
  const trackedBuysDocs = await getAlertedTokensCol()
    .find({ chain: 'eth' })
    .sort({ alertedAt: -1 })
    .limit(30)
    .project({ tokenCA: 1, alertedAt: 1, source: 1, _id: 0 })
    .toArray()
    .catch(() => []);

  const addrs = [...new Set((trackedBuysDocs || []).map(t => t.tokenCA?.toLowerCase()).filter(Boolean))];
  if (addrs.length === 0) {
    trackedBuysCache = [];
    trackedBuysCacheAt = now;
    return ok(c, []);
  }

  // Phase 2: Batch fetch all enrichment data in parallel
  const [metas, risks, pools, candleStats] = await Promise.all([
    Token.find({ chain: CHAIN, address: { $in: addrs } })
      .select('address name symbol decimals lastPriceUsd totalSupply firstSeenBlock poolCount isReference').lean(),
    TokenRisk.find({ chain: CHAIN, token: { $in: addrs } })
      .select('token isRugged isHoneypot buyTax sellTax riskScore lpStatus deployer').lean(),
    Pool.find({ chain: CHAIN, $or: [{ token0: { $in: addrs } }, { token1: { $in: addrs } }] })
      .sort({ liquidityUsd: -1 }).select('token0 token1 dexType liquidityUsd').lean(),
    Candle.aggregate([
      { $match: { chain: CHAIN, token: { $in: addrs }, timeframe: '1m', timestamp: { $gte: since24h } } },
      { $sort: { timestamp: 1 } },
      { $group: {
        _id: '$token',
        firstClose: { $first: '$close' },
        lastClose: { $last: '$close' },
        volume: { $sum: '$volume' },
        txCount: { $sum: '$txCount' },
      }},
      { $match: { firstClose: { $gt: 0.0000001 }, lastClose: { $gt: 0 } } },
      { $addFields: { priceChange: { $multiply: [{ $divide: [{ $subtract: ['$lastClose', '$firstClose'] }, '$firstClose'] }, 100] } } },
    ]).allowDiskUse(true),
  ]);

  // Build maps
  const metaMap = {}; for (const m of metas) metaMap[m.address] = m;
  const riskMap = {}; for (const r of risks) riskMap[r.token] = r;
  const candleMap = {}; for (const c of candleStats) candleMap[c._id] = c;
  const DEX_PRI = { v2: 0, v3: 1, v4: 2 };
  const poolMap = {};
  const hasNonV4 = {};
  for (const p of pools) {
    for (const addr of addrs) {
      if (p.token0 !== addr && p.token1 !== addr) continue;
      if (p.dexType !== 'v4') hasNonV4[addr] = true;
      const existing = poolMap[addr];
      if (existing) {
        const newLiq = p.liquidityUsd || 0;
        const oldLiq = existing.liquidityUsd || 0;
        if (newLiq < oldLiq) continue;
        if (newLiq === oldLiq && (DEX_PRI[p.dexType] || 2) >= (DEX_PRI[existing.dexType] || 2)) continue;
      }
      const pairAddr = p.token0 === addr ? p.token1 : p.token0;
      const pairMeta = metaMap[pairAddr];
      const pairSymbol = REF_SYMBOLS[pairAddr] || pairMeta?.symbol || '???';
      poolMap[addr] = { dexType: p.dexType, liquidityUsd: p.liquidityUsd || 0, pairSymbol };
    }
  }

  // Fetch socials (has its own 10min cache)
  const socialsMap = await fetchDexSocials(addrs);

  // Build result — filter + enrich
  const seen = new Set();
  const result = [];
  for (const t of trackedBuysDocs) {
    const addr = t.tokenCA?.toLowerCase();
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);
    const meta = metaMap[addr];
    if (!meta || meta.poolCount === 0) continue;
    if (isStableLike(meta)) continue;
    const risk = riskMap[addr] || {};
    if (risk.isRugged || risk.isHoneypot) continue;
    const candle = candleMap[addr];
    if (!candle || candle.volume <= 0) continue;
    const pool = poolMap[addr] || {};
    const lpStatus = (pool.dexType === 'v4' && !hasNonV4[addr]) ? (risk.lpStatus || null) : null;
    result.push({
      address: addr,
      symbol: meta.symbol || null,
      name: meta.name || null,
      lastPriceUsd: meta.lastPriceUsd || 0,
      totalSupply: meta.totalSupply || null,
      decimals: meta.decimals || 18,
      poolCount: meta.poolCount || 0,
      riskScore: risk.riskScore || 0,
      isRugged: false,
      isHoneypot: false,
      buyTax: risk.buyTax ?? null,
      sellTax: risk.sellTax ?? null,
      lpStatus,
      dexType: pool.dexType || null,
      liquidityUsd: pool.liquidityUsd || 0,
      pairSymbol: pool.pairSymbol || null,
      socials: socialsMap[addr] || null,
      alertedAt: t.alertedAt ? t.alertedAt.toISOString() : null,
      source: t.source || null,
      priceChange: Math.round(candle.priceChange * 100) / 100,
      volume: candle.volume,
      swapCount: candle.txCount,
    });
  }

  trackedBuysCache = result;
  trackedBuysCacheAt = now;
  return ok(c, result);
});

// GET /tokens/gainers5m — fast-polling 5min top gainers
let gainers5mCache = null;
let gainers5mCacheAt = 0;
const GAINERS5M_TTL = 10_000; // 10s cache

app.get('/gainers5m', async (c) => {
  const now = Date.now();
  if (gainers5mCache && (now - gainers5mCacheAt) < GAINERS5M_TTL) {
    return ok(c, gainers5mCache);
  }

  const STABLES = [
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    '0xdac17f958d2ee523a2206206994597c13d831ec7',
    '0x6b175474e89094c44da98b954eedeac495271d0f',
  ];
  const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const ZERO = '0x0000000000000000000000000000000000000000';

  const isStableLike = (meta) => {
    if (!meta) return false;
    if (meta.isReference) return true;
    const sym = (meta.symbol || '').toUpperCase();
    const nm = (meta.name || '').toLowerCase();
    if (/^(USD|EUR|GBP|JPY|AUD|CAD|CHF)/.test(sym) && sym.length <= 6) return true;
    if (/^W?(ST)?ETH$|^WBTC$|^CB?ETH$/i.test(sym)) return true;
    if (/^(R|W|ST|EZ|CB|RS|WE|APX)ETH$/i.test(sym)) return true;
    if (/^(PAXG|XAUT|MORPHO|AAVE|STONE|GYD)$/i.test(sym)) return true;
    if (nm.includes('wrapped') && (nm.includes('ether') || nm.includes('btc') || nm.includes('bitcoin'))) return true;
    if (nm.includes('staked') && nm.includes('eth')) return true;
    if (meta.lastPriceUsd > 0.98 && meta.lastPriceUsd < 1.02 && meta.totalSupply) {
      const supply = Number(meta.totalSupply) / (10 ** (meta.decimals || 18));
      if (supply * meta.lastPriceUsd > 50_000_000) return true;
    }
    return false;
  };

  const since5m = new Date(Date.now() - 5 * 60_000);
  const topGainer5mRaw = await Candle.aggregate([
    { $match: { chain: CHAIN, timeframe: '1m', timestamp: { $gte: since5m } } },
    { $sort: { timestamp: 1 } },
    { $group: {
      _id: '$token',
      firstClose: { $first: '$close' },
      lastClose: { $last: '$close' },
      volume: { $sum: '$volume' },
      txCount: { $sum: '$txCount' },
    }},
    { $match: {
      firstClose: { $gt: 0.0000001 }, lastClose: { $gt: 0 },
      _id: { $nin: [...STABLES, WETH, ZERO] },
      volume: { $gt: 50 },
      txCount: { $gt: 2 },
    }},
    { $addFields: {
      priceChange: { $multiply: [
        { $divide: [{ $subtract: ['$lastClose', '$firstClose'] }, '$firstClose'] }, 100
      ]}
    }},
    { $match: { priceChange: { $gt: 1, $lt: 10000000 } } },
    { $sort: { priceChange: -1 } },
    { $limit: 20 },
  ]).allowDiskUse(true);

  const addrs = topGainer5mRaw.map(t => t._id);
  const [metas, risks] = await Promise.all([
    Token.find({ chain: CHAIN, address: { $in: addrs } })
      .select('address symbol name lastPriceUsd decimals totalSupply isReference').lean(),
    TokenRisk.find({ chain: CHAIN, token: { $in: addrs } })
      .select('token riskScore isRugged isHoneypot lpStatus').lean(),
  ]);
  const metaMap = {}; for (const m of metas) metaMap[m.address] = m;
  const riskMap = {}; for (const r of risks) riskMap[r.token] = r;

  const result = topGainer5mRaw
    .filter(t => {
      const r = riskMap[t._id]; const m = metaMap[t._id];
      if (r?.isRugged || r?.isHoneypot) return false;
      if (isStableLike(m)) return false;
      return true;
    })
    .slice(0, 10)
    .map(t => {
      const m = metaMap[t._id] || {};
      const r = riskMap[t._id] || {};
      return {
        address: t._id,
        symbol: m.symbol || null,
        name: m.name || null,
        lastPriceUsd: m.lastPriceUsd || 0,
        priceChange: Math.round(t.priceChange * 100) / 100,
        volume: Math.round(t.volume * 100) / 100,
        riskScore: r.riskScore || 0,
      };
    });

  gainers5mCache = result;
  gainers5mCacheAt = now;
  return ok(c, result);
});

// GET /tokens/:address — single token
app.get('/:address', async (c) => {
  const address = c.req.param('address').toLowerCase();
  const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const ZERO = '0x0000000000000000000000000000000000000000';
  const addrs = (address === WETH || address === ZERO) ? [WETH, ZERO] : [address];
  const token = await Token.findOne({ chain: CHAIN, address: { $in: addrs } }).sort({ symbol: -1 }).lean();
  if (!token) return err(c, 'Token not found', 'NOT_FOUND', 404);

  // On-the-fly totalSupply refresh if stored as "0" (failed multicall at discovery time)
  if (token.totalSupply === '0' && !token.isReference) {
    try {
      const data = TOTAL_SUPPLY_IFACE.encodeFunctionData('totalSupply');
      const result = await getProvider().call({ to: token.address, data });
      const supply = TOTAL_SUPPLY_IFACE.decodeFunctionResult('totalSupply', result)[0].toString();
      if (supply !== '0') {
        token.totalSupply = supply;
        Token.updateOne({ _id: token._id }, { $set: { totalSupply: supply } }).catch(() => {});
      }
    } catch {}
  }

  return ok(c, token);
});

// GET /tokens/:address/pools
app.get('/:address/pools', async (c) => {
  const address = c.req.param('address').toLowerCase();
  const { page, limit, skip } = parsePagination(c);
  const dexName = c.req.query('dexName');
  const dexType = c.req.query('dexType');

  const filter = { chain: CHAIN, $or: [{ token0: address }, { token1: address }] };
  if (dexName) filter.dexName = dexName;
  if (dexType) filter.dexType = dexType;

  const [data, total] = await Promise.all([
    Pool.find(filter).sort({ liquidityUsd: -1 }).skip(skip).limit(limit).lean(),
    Pool.countDocuments(filter),
  ]);

  return ok(c, data, paginationMeta(total, page, limit));
});

// GET /tokens/:address/swaps
app.get('/:address/swaps', async (c) => {
  const address = c.req.param('address').toLowerCase();
  const { page, limit, skip } = parsePagination(c);
  const from = c.req.query('from');
  const to = c.req.query('to');

  // ETH: match both WETH and zero address
  const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const ZERO = '0x0000000000000000000000000000000000000000';
  const addrs = (address === WETH || address === ZERO) ? [WETH, ZERO] : [address];

  const filter = { chain: CHAIN, $or: [{ token0: { $in: addrs } }, { token1: { $in: addrs } }] };
  if (from || to) {
    filter.timestamp = {};
    if (from) filter.timestamp.$gte = new Date(from);
    if (to) filter.timestamp.$lte = new Date(to);
  }

  const [data, total] = await Promise.all([
    Swap.find(filter).sort({ timestamp: -1 }).skip(skip).limit(limit)
      .select('-__v').lean(),
    Swap.countDocuments(filter),
  ]);

  return ok(c, data, paginationMeta(total, page, limit));
});

// GET /tokens/:address/candles
app.get('/:address/candles', async (c) => {
  let address = c.req.param('address').toLowerCase();
  const timeframe = c.req.query('timeframe') || '1m';
  const from = c.req.query('from');
  const to = c.req.query('to');
  const limit = Math.min(MAX_CANDLE_LIMIT, Math.max(1, parseInt(c.req.query('limit')) || 500));
  const sort = c.req.query('sort') === 'asc' ? 1 : -1;

  // ETH: always use WETH candles
  const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
  const ZERO = '0x0000000000000000000000000000000000000000';
  if (address === ZERO) address = WETH;

  if (timeframe === '1m') {
    const filter = { chain: CHAIN, token: address, timeframe: '1m' };
    if (from || to) {
      filter.timestamp = {};
      if (from) filter.timestamp.$gte = new Date(from);
      if (to) filter.timestamp.$lte = new Date(to);
    }
    const data = await Candle.find(filter).sort({ timestamp: sort }).limit(limit)
      .select('timestamp open high low close volume txCount -_id').lean();
    return ok(c, data);
  }

  // Aggregate higher timeframes from 1m candles
  const tfMinutes = { '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1d': 1440 }[timeframe];
  if (!tfMinutes) return err(c, 'Invalid timeframe. Use: 1m, 5m, 15m, 1h, 4h, 1d', 'INVALID_PARAM');

  const match = { chain: CHAIN, token: address, timeframe: '1m' };
  if (from || to) {
    match.timestamp = {};
    if (from) match.timestamp.$gte = new Date(from);
    if (to) match.timestamp.$lte = new Date(to);
  }

  const pipeline = [
    { $match: match },
    { $sort: { timestamp: 1 } },
    { $group: {
      _id: {
        $dateTrunc: { date: '$timestamp', unit: 'minute', binSize: tfMinutes },
      },
      open: { $first: '$open' },
      high: { $max: '$close' },
      low: { $min: '$close' },
      close: { $last: '$close' },
      volume: { $sum: '$volume' },
      txCount: { $sum: '$txCount' },
    }},
    { $sort: { _id: sort } },
    { $limit: limit },
    { $project: { _id: 0, timestamp: '$_id', open: 1, high: 1, low: 1, close: 1, volume: 1, txCount: 1 } },
  ];

  const data = await Candle.aggregate(pipeline);
  return ok(c, data);
});

// GET /tokens/:address/holders
app.get('/:address/holders', async (c) => {
  const address = c.req.param('address').toLowerCase();
  const { page, limit, skip } = parsePagination(c);

  const filter = { chain: CHAIN, token: address };
  const [data, total] = await Promise.all([
    Holder.find(filter).sort({ balance: -1 }).skip(skip).limit(limit)
      .select('holder balance lastBlock -_id').lean(),
    Holder.countDocuments(filter),
  ]);

  return ok(c, data, paginationMeta(total, page, limit));
});

module.exports = app;
