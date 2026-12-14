const { chainConfig } = require('../config');

// Running reference prices updated as we process swaps chronologically
let ethUsdPrice = 0;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const weth = chainConfig.weth.toLowerCase();
const referenceTokens = {};
for (const [addr, info] of Object.entries(chainConfig.referenceTokens)) {
  referenceTokens[addr.toLowerCase()] = info;
}

const stablecoins = new Set([
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
  '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
  '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
]);

function isStablecoin(addr) {
  return stablecoins.has(addr.toLowerCase());
}

function isWeth(addr) {
  const a = addr.toLowerCase();
  return a === weth || a === ZERO_ADDRESS; // V4 uses native ETH (0x0) instead of WETH
}

function isReferenceToken(addr) {
  return !!referenceTokens[addr.toLowerCase()];
}

function getDecimals(addr, tokenRegistry) {
  const ref = referenceTokens[addr.toLowerCase()];
  if (ref) return ref.decimals;
  const token = tokenRegistry.get(addr.toLowerCase());
  if (token) return token.decimals;
  return 18;
}

/**
 * Derive price of token0 in terms of token1 from sqrtPriceX96.
 * sqrtPriceX96 = sqrt(price) * 2^96  where price = token1_per_token0 in raw units
 * Must adjust for decimal difference.
 */
function priceFromSqrtPriceX96(sqrtPriceX96Str, decimals0, decimals1) {
  const sqrtP = Number(sqrtPriceX96Str) / (2 ** 96);
  const rawPrice = sqrtP * sqrtP; // token1 per token0 in raw (wei) units
  // Adjust for decimals: multiply by 10^(decimals0 - decimals1)
  return rawPrice * (10 ** (decimals0 - decimals1));
}

/**
 * Resolve USD price from a swap.
 * sqrtPriceX96 (optional) — V3/V4 post-swap pool price, more accurate than amount ratios.
 * Returns { priceToken0Usd, priceToken1Usd, volumeUsd }
 */
function resolvePrice(token0, token1, amount0, amount1, decimals0, decimals1, sqrtPriceX96) {
  const t0 = token0.toLowerCase();
  const t1 = token1.toLowerCase();

  // Normalize amounts to human-readable (used for volume regardless of price source)
  const amt0 = Math.abs(Number(amount0)) / (10 ** decimals0);
  const amt1 = Math.abs(Number(amount1)) / (10 ** decimals1);

  if (amt0 === 0 && amt1 === 0) {
    return { priceToken0Usd: 0, priceToken1Usd: 0, volumeUsd: 0 };
  }

  // Price of token0 in terms of token1
  let price0in1, price1in0;

  if (sqrtPriceX96) {
    // V3/V4: Use post-swap pool price — reflects actual market state, not trade slippage/MEV
    price0in1 = priceFromSqrtPriceX96(sqrtPriceX96, decimals0, decimals1);
    price1in0 = price0in1 > 0 ? 1 / price0in1 : 0;
  } else {
    // V2: Use amount ratios (effective trade price)
    // Guard against dust/MEV trades that produce garbage ratios.
    // If either side is near-zero the ratio explodes (e.g. 1 wei → price $1e40).
    if (amt0 === 0 || amt1 === 0) {
      return { priceToken0Usd: 0, priceToken1Usd: 0, volumeUsd: 0 };
    }
    // Skip if either amount is dust (< $0.01 worth at any reasonable ETH price).
    // For WETH side: 0.000001 ETH (~$0.002) is dust. For token side: use relative ratio.
    const ratio = amt1 / amt0;
    if (!isFinite(ratio) || ratio > 1e20 || ratio < 1e-20) {
      return { priceToken0Usd: 0, priceToken1Usd: 0, volumeUsd: 0 };
    }
    price0in1 = ratio;
    price1in0 = amt0 / amt1;
  }

  let priceToken0Usd = 0;
  let priceToken1Usd = 0;
  let volumeUsd = 0;

  // Case 1: WETH/Stablecoin pair → update ETH/USD reference
  if (isWeth(t0) && isStablecoin(t1)) {
    ethUsdPrice = price0in1;
    priceToken0Usd = ethUsdPrice;
    priceToken1Usd = 1;
    volumeUsd = amt1; // stablecoin side is USD
  } else if (isWeth(t1) && isStablecoin(t0)) {
    ethUsdPrice = price1in0;
    priceToken0Usd = 1;
    priceToken1Usd = ethUsdPrice;
    volumeUsd = amt0;
  }
  // Case 2: Stablecoin/Stablecoin
  else if (isStablecoin(t0) && isStablecoin(t1)) {
    priceToken0Usd = 1;
    priceToken1Usd = 1;
    volumeUsd = amt0;
  }
  // Case 3: TOKEN/WETH pair
  else if (isWeth(t0) && ethUsdPrice > 0) {
    priceToken0Usd = ethUsdPrice;
    priceToken1Usd = price1in0 * ethUsdPrice;
    volumeUsd = amt0 * ethUsdPrice;
  } else if (isWeth(t1) && ethUsdPrice > 0) {
    priceToken1Usd = ethUsdPrice;
    priceToken0Usd = price0in1 * ethUsdPrice;
    volumeUsd = amt1 * ethUsdPrice;
  }
  // Case 4: TOKEN/Stablecoin pair
  else if (isStablecoin(t0)) {
    priceToken0Usd = 1;
    priceToken1Usd = price1in0;
    volumeUsd = amt0;
  } else if (isStablecoin(t1)) {
    priceToken1Usd = 1;
    priceToken0Usd = price0in1;
    volumeUsd = amt1;
  }
  // Case 5: Exotic pair — can't resolve USD
  // Leave as 0

  // Absolute price ceiling: no token should resolve above $1e10/unit.
  // Catches remaining garbage from MEV dust trades, decode errors, etc.
  const MAX_PRICE = 1e10;
  if (priceToken0Usd > MAX_PRICE) priceToken0Usd = 0;
  if (priceToken1Usd > MAX_PRICE) priceToken1Usd = 0;

  return { priceToken0Usd, priceToken1Usd, volumeUsd };
}

function getEthUsdPrice() {
  return ethUsdPrice;
}

function setEthUsdPrice(price) {
  ethUsdPrice = price;
}

module.exports = {
  resolvePrice,
  getEthUsdPrice,
  setEthUsdPrice,
  isReferenceToken,
  isStablecoin,
  isWeth,
  getDecimals,
};
