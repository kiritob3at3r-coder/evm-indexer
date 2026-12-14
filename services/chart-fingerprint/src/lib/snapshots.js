/**
 * Snapshot helpers: fetch holder distribution, LP data, and token metadata
 * from the existing MongoDB indexer database (read-only).
 */
const config = require('../../config');
const { getCollection } = require('./db');
const fs = require('fs');

// Cache for funding sources
let fundingSources = null;
function loadFundingSources() {
  if (fundingSources) return fundingSources;
  try {
    const raw = fs.readFileSync(config.fundingSourcesPath, 'utf8');
    const data = JSON.parse(raw);
    fundingSources = data.addresses || {};
    console.log(`[Snapshots] Loaded ${Object.keys(fundingSources).length} funding source labels`);
  } catch (e) {
    console.warn('[Snapshots] Could not load funding_sources.json:', e.message);
    fundingSources = {};
  }
  return fundingSources;
}

// Token metadata cache (in-memory, populated on demand)
const tokenCache = new Map(); // addr → { decimals, totalSupply, symbol, firstSeenBlock }

async function getTokenInfo(tokenAddress) {
  if (tokenCache.has(tokenAddress)) return tokenCache.get(tokenAddress);
  const tokens = getCollection('tokens');
  const doc = await tokens.findOne({ chain: config.chain, address: tokenAddress });
  if (!doc) return null;
  const info = {
    decimals: doc.decimals || 18,
    totalSupply: parseFloat(doc.totalSupply || '0') / Math.pow(10, doc.decimals || 18),
    symbol: doc.symbol,
    name: doc.name,
    firstSeenBlock: doc.firstSeenBlock,
    lastPriceUsd: doc.lastPriceUsd || 0,
  };
  tokenCache.set(tokenAddress, info);
  return info;
}

/**
 * Get holder distribution snapshot for a token.
 * Returns { top10Pct, holdersWith1kPlus, totalHolders, holdersDelta }
 * holdersDelta is null here — must be computed by caller (diff vs previous bucket).
 */
async function getHolderSnapshot(tokenAddress, priceUsd) {
  const holders = getCollection('holders');
  const tokenInfo = await getTokenInfo(tokenAddress);
  if (!tokenInfo) return null;

  const { decimals, totalSupply } = tokenInfo;

  // Get total holder count
  const totalHolders = await holders.countDocuments({
    chain: config.chain,
    token: tokenAddress,
    balance: { $ne: '0', $exists: true },
  });

  if (totalHolders === 0) return { top10Pct: 0, holdersWith1kPlus: 0, totalHolders: 0, holdersDelta: null };

  // Get top 10 holders by balance (sorted desc by index)
  const top10 = await holders.find({
    chain: config.chain,
    token: tokenAddress,
  }).sort({ balance: -1 }).limit(10).toArray();

  let top10Balance = 0;
  for (const h of top10) {
    top10Balance += parseFloat(h.balance || '0') / Math.pow(10, decimals);
  }
  const top10Pct = totalSupply > 0 ? Math.min((top10Balance / totalSupply) * 100, 100) : 0;

  // Count holders with > $1000 position
  // balance_threshold = 1000 / priceUsd * 10^decimals
  let holdersWith1kPlus = 0;
  if (priceUsd > 0) {
    const threshold = (1000 / priceUsd) * Math.pow(10, decimals);
    const thresholdStr = BigInt(Math.floor(threshold)).toString();
    // MongoDB string comparison for numbers doesn't work well for varying lengths.
    // Use a pipeline for accurate numeric comparison.
    const result = await holders.aggregate([
      { $match: { chain: config.chain, token: tokenAddress } },
      { $addFields: { balNum: { $toDouble: '$balance' } } },
      { $match: { balNum: { $gte: threshold } } },
      { $count: 'count' },
    ]).toArray();
    holdersWith1kPlus = result[0]?.count || 0;
  }

  return { top10Pct, holdersWith1kPlus, totalHolders, holdersDelta: null };
}

/**
 * Get LP snapshot for a token (sum across all pools).
 * Returns { lpUsdClose, lpUsdDelta: null }
 * lpUsdDelta must be computed by caller (diff vs previous bucket).
 */
async function getLpSnapshot(tokenAddress, ethPriceUsd) {
  const pools = getCollection('pools');
  const allPools = await pools.find({
    chain: config.chain,
    $or: [{ token0: tokenAddress }, { token1: tokenAddress }],
  }).toArray();

  let lpUsdTotal = 0;
  for (const pool of allPools) {
    if (pool.liquidityUsd && pool.liquidityUsd > 0) {
      lpUsdTotal += pool.liquidityUsd;
      continue;
    }
    // Estimate from reserves for V2
    if (pool.dexType === 'v2') {
      const { token0, token1, reserve0, reserve1 } = pool;
      const refSide = (token0 === config.weth || token0 === config.zeroAddress) ? 'token0'
        : (token1 === config.weth || token1 === config.zeroAddress) ? 'token1'
        : config.stablecoins.has(token0) ? 'token0'
        : config.stablecoins.has(token1) ? 'token1'
        : null;

      if (refSide === 'token0') {
        const refToken = token0;
        const refReserve = parseFloat(reserve0 || '0') / 1e18;
        if (refToken === config.weth || refToken === config.zeroAddress) {
          lpUsdTotal += refReserve * ethPriceUsd * 2;
        } else if (config.stablecoins.has(refToken)) {
          const decimals = refToken === '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' ? 6 : 18;
          lpUsdTotal += parseFloat(reserve0 || '0') / Math.pow(10, decimals) * 2;
        }
      } else if (refSide === 'token1') {
        const refToken = token1;
        const refReserve = parseFloat(reserve1 || '0') / 1e18;
        if (refToken === config.weth || refToken === config.zeroAddress) {
          lpUsdTotal += refReserve * ethPriceUsd * 2;
        } else if (config.stablecoins.has(refToken)) {
          const decimals = refToken === '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' ? 6 : 18;
          lpUsdTotal += parseFloat(reserve1 || '0') / Math.pow(10, decimals) * 2;
        }
      }
    }
  }

  return { lpUsdClose: lpUsdTotal, lpUsdDelta: null };
}

/**
 * Get deployer metadata for a token.
 */
async function getDeployerMetadata(tokenAddress) {
  const tokenrisks = getCollection('tokenrisks');
  const risk = await tokenrisks.findOne({ chain: config.chain, token: tokenAddress });
  if (!risk || !risk.deployer) return null;

  const deployer = risk.deployer;
  const deployerProfiles = getCollection('deployerprofiles');
  const profile = await deployerProfiles.findOne({ chain: config.chain, address: deployer });

  // Deployer age: approximate from first token's firstSeenBlock
  let deployerAgeDays = null;
  if (profile && profile.tokens && profile.tokens.length > 0) {
    // Use first token as proxy for deployer activity start
    // This is approximate — exact age would require checking deployer's first tx
    deployerAgeDays = null; // Leave as null for now; Phase 2 can compute precisely
  }

  // LP funding source
  const sources = loadFundingSources();
  let lpFundingSource = deployer; // default: show the address
  if (sources[deployer.toLowerCase()]) {
    const src = sources[deployer.toLowerCase()];
    lpFundingSource = `${src.category}:${src.label}`;
  }

  return {
    deployer,
    deployerAgeDays,
    deployerTokenCount: profile?.totalTokens || null,
    lpFundingSource,
  };
}

/**
 * Get current ETH/USD price from tokens collection.
 */
async function getEthPrice() {
  const tokens = getCollection('tokens');
  const weth = await tokens.findOne({ chain: config.chain, address: config.weth });
  return weth?.lastPriceUsd || 2500;
}

module.exports = {
  getTokenInfo,
  getHolderSnapshot,
  getLpSnapshot,
  getDeployerMetadata,
  getEthPrice,
  loadFundingSources,
};
