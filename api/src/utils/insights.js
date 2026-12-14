const { ethers } = require('../../../node_modules/ethers');
const { Pool, Swap, Holder, Token } = require('../db');
const { CHAIN } = require('../config');
const { getPrimaryPool } = require('./primaryPool');

// ---------------------------------------------------------------------------
// RPC provider (same URL as indexer)
// ---------------------------------------------------------------------------

const RPC_URL = process.env.RPC_URL || 'http://78.46.80.172:8545';
const provider = new ethers.JsonRpcProvider(RPC_URL);

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const ZERO = '0x0000000000000000000000000000000000000000';
const STABLES = new Set([
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  '0xdac17f958d2ee523a2206206994597c13d831ec7',
  '0x6b175474e89094c44da98b954eedeac495271d0f',
]);

// Known router/contract addresses to exclude from sniper detection
const KNOWN_ROUTERS = new Set([
  '0x7a250d5630b4cf539739df2c5dacb4c659f2488d', // Uniswap V2 Router
  '0xe592427a0aece92de3edee1f18e0157c05861564', // Uniswap V3 Router
  '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45', // Uniswap Universal Router (old)
  '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad', // Uniswap Universal Router
  '0xef1c6e67703c7bd7107eed8303fbe6ec2554bf6b', // Uniswap Universal Router (older)
  '0x000000000022d473030f116ddee9f6b43ac78ba3', // Permit2
  '0xd9e1ce17f2641f24ae83637ab66a2cca9c378b9f', // SushiSwap Router
]);

const DEAD_ADDRESSES = [
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000000',
  '0x0000000000000000000000000000000000000001',
];

const LOCKER_ADDRESSES = {
  '0x663a5c229c09b049e36dcc11a9b0d4a8eb9db214': 'Unicrypt',
  '0xe2fe530c047f2d85298b07d9333c05737f1435fb': 'Team.Finance',
  '0x71b5759d73262fbb223956913ecf4ecc51057641': 'PinkSale',
};

const ERC20_ABI = [
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function owner() view returns (address)',
];

// Transfer event topic0 — keccak256("Transfer(address,address,uint256)")
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO_TOPIC = '0x' + '0'.repeat(64); // address(0) as topic

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

const cache = new Map();
const CACHE_TTL = 2 * 60 * 1000;       // 2 min for full response
const DEX_CACHE_TTL = 5 * 60 * 1000;   // 5 min for DexScreener

function getCached(key, ttl) {
  const entry = cache.get(key);
  if (entry && Date.now() - entry.ts < ttl) return entry.data;
  return null;
}

function setCache(key, data, ttl) {
  cache.set(key, { data, ts: Date.now() });
  // Evict old entries periodically
  if (cache.size > 500) {
    const now = Date.now();
    for (const [k, v] of cache) {
      if (now - v.ts > ttl * 2) cache.delete(k);
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Bundle / Sniper Analysis
// ---------------------------------------------------------------------------

async function analyzeBundles(tokenAddr) {
  const addr = tokenAddr.toLowerCase();
  const empty = { bundledWallets: 0, sniperCount: 0, supplyPctSniped: 0, supplyPctHeld: 0, totalPnlUsd: 0, snipers: [] };

  // Get primary pool to find creation block
  const poolAddr = await getPrimaryPool(addr);
  if (!poolAddr) return null;

  const pool = await Pool.findOne({ chain: CHAIN, address: poolAddr }).lean();
  if (!pool) return null;

  const createdBlock = pool.createdBlock;
  if (!createdBlock) return null;

  // Get token meta for supply calculations
  const tokenDoc = await Token.findOne({ chain: CHAIN, address: addr }).lean();
  const decimals = tokenDoc?.decimals || 18;
  const totalSupply = tokenDoc?.totalSupply ? Number(tokenDoc.totalSupply) / (10 ** decimals) : 0;
  if (totalSupply <= 0) return empty;

  // Find early swaps (within first 2 blocks of pool creation)
  const earlySwaps = await Swap.find({
    chain: CHAIN,
    pool: poolAddr,
    blockNumber: { $gte: createdBlock, $lte: createdBlock + 2 },
  }).lean();

  if (earlySwaps.length === 0) return empty;

  // Determine which side is the selected token
  const isToken0 = pool.token0 === addr;

  // Filter to buy-direction swaps
  const rawBuySwaps = earlySwaps.filter(s => {
    const amt = parseFloat(isToken0 ? s.amount0 : s.amount1);
    if (amt === 0) return false;
    if (s.dexType === 'v4') return amt > 0;
    return amt < 0; // V2/V3: negative = pool sent out = buyer received
  });

  if (rawBuySwaps.length === 0) return empty;

  // Resolve txFrom via RPC for swaps that are missing it
  const needsResolve = rawBuySwaps.filter(s => !s.txFrom);
  if (needsResolve.length > 0) {
    const uniqueHashes = [...new Set(needsResolve.map(s => s.txHash))];
    const CHUNK = 10;
    for (let i = 0; i < uniqueHashes.length; i += CHUNK) {
      const chunk = uniqueHashes.slice(i, i + CHUNK);
      const txResults = await Promise.all(
        chunk.map(async hash => {
          try {
            const tx = await provider.getTransaction(hash);
            return { hash, from: tx?.from?.toLowerCase() || '' };
          } catch {
            return { hash, from: '' };
          }
        })
      );
      const resolved = {};
      for (const r of txResults) resolved[r.hash] = r.from;
      // Patch the swaps in-place
      for (const s of needsResolve) {
        if (!s.txFrom && resolved[s.txHash]) {
          s.txFrom = resolved[s.txHash];
        }
      }
    }
  }

  // Now filter: must have txFrom, exclude known routers
  const buySwaps = rawBuySwaps.filter(s => {
    if (!s.txFrom) return false;
    if (KNOWN_ROUTERS.has(s.txFrom.toLowerCase())) return false;
    return true;
  });

  // Collect ALL unique EOA wallet addresses from txFrom
  const wallets = [...new Set(buySwaps.map(s => s.txFrom.toLowerCase()))];
  if (wallets.length === 0) return empty;

  // Batch check nonces AT the pool creation block (not current nonce!)
  // Fresh wallet at snipe time (nonce ≤ 5) = likely bundled
  const CHUNK = 10;
  const walletNonces = {};
  for (let i = 0; i < wallets.length; i += CHUNK) {
    const chunk = wallets.slice(i, i + CHUNK);
    const results = await Promise.all(
      chunk.map(async w => {
        try {
          const nonce = await provider.getTransactionCount(w, createdBlock);
          return { wallet: w, nonce };
        } catch {
          return { wallet: w, nonce: -1 };
        }
      })
    );
    for (const r of results) walletNonces[r.wallet] = r.nonce;
  }

  // Pre-compute: what each wallet sniped in the early blocks
  const earlyByWallet = {};
  for (const s of buySwaps) {
    const w = s.txFrom.toLowerCase();
    const amt = parseFloat(isToken0 ? s.amount0 : s.amount1);
    const tokenAmt = Math.abs(amt) / (10 ** decimals);
    earlyByWallet[w] = (earlyByWallet[w] || 0) + tokenAmt;
  }

  // For each sniper wallet, compute full PnL from ALL their swaps of this token
  // Limit to top 20 wallets to avoid excessive DB queries
  const currentPrice = tokenDoc?.lastPriceUsd || 0;
  const snipers = [];
  let totalSupplyPctSniped = 0;
  let totalSupplyPctHeld = 0;
  let totalPnlUsd = 0;
  let bundledWallets = 0;

  const walletsToProcess = wallets.slice(0, 20);

  for (const wallet of walletsToProcess) {
    // Query only by txFrom — never match on maker (which is the router)
    const walletSwaps = await Swap.find({
      chain: CHAIN,
      txFrom: wallet,
      $or: [{ token0: addr }, { token1: addr }],
    }).lean();

    let boughtUsd = 0;
    let soldUsd = 0;

    for (const ws of walletSwaps) {
      const wsIsToken0 = ws.token0 === addr;
      const amt = parseFloat(wsIsToken0 ? ws.amount0 : ws.amount1);
      const price = wsIsToken0 ? ws.priceToken0Usd : ws.priceToken1Usd;
      const tokenAmt = Math.abs(amt) / (10 ** decimals);

      const isBuy = ws.dexType === 'v4' ? amt > 0 : amt < 0;

      if (isBuy) {
        boughtUsd += tokenAmt * price;
      } else {
        soldUsd += tokenAmt * price;
      }
    }

    // Current holdings from Holder collection
    const holder = await Holder.findOne({ chain: CHAIN, token: addr, holder: wallet }).lean();
    const currentBalance = holder ? Number(holder.balance) / (10 ** decimals) : 0;
    const currentValueUsd = currentBalance * currentPrice;
    const pnlUsd = (soldUsd + currentValueUsd) - boughtUsd;

    // supplyPctSniped = what they sniped at launch (from early blocks only), capped at 100%
    const snipedTokens = earlyByWallet[wallet] || 0;
    const supplyPctSniped = Math.min((snipedTokens / totalSupply) * 100, 100);
    const supplyPctHeld = Math.min((currentBalance / totalSupply) * 100, 100);

    const nonce = walletNonces[wallet];
    const isFresh = nonce >= 0 && nonce <= 5;
    if (isFresh) bundledWallets++;

    totalSupplyPctSniped += supplyPctSniped;
    totalSupplyPctHeld += supplyPctHeld;
    totalPnlUsd += pnlUsd;

    snipers.push({
      address: wallet,
      nonce: nonce >= 0 ? nonce : null,
      isFresh,
      boughtUsd: Math.round(boughtUsd * 100) / 100,
      soldUsd: Math.round(soldUsd * 100) / 100,
      currentValueUsd: Math.round(currentValueUsd * 100) / 100,
      pnlUsd: Math.round(pnlUsd * 100) / 100,
      supplyPctSniped: Math.round(supplyPctSniped * 100) / 100,
      supplyPctHeld: Math.round(supplyPctHeld * 100) / 100,
    });
  }

  // Filter out noise: snipers with < $1 spent and < 0.01% supply sniped are dust/MEV bots
  const meaningful = snipers.filter(s => s.boughtUsd >= 1 || s.supplyPctSniped >= 0.01);

  // Recompute totals from meaningful snipers only
  let filteredPctSniped = 0;
  let filteredPctHeld = 0;
  let filteredPnl = 0;
  let filteredBundled = 0;
  for (const s of meaningful) {
    filteredPctSniped += s.supplyPctSniped;
    filteredPctHeld += s.supplyPctHeld;
    filteredPnl += s.pnlUsd;
    if (s.isFresh) filteredBundled++;
  }

  // Sort: fresh wallets first, then by supply sniped descending
  meaningful.sort((a, b) => (b.isFresh ? 1 : 0) - (a.isFresh ? 1 : 0) || b.supplyPctSniped - a.supplyPctSniped);

  return {
    bundledWallets: filteredBundled,
    sniperCount: meaningful.length,
    supplyPctSniped: Math.min(Math.round(filteredPctSniped * 100) / 100, 100),
    supplyPctHeld: Math.min(Math.round(filteredPctHeld * 100) / 100, 100),
    totalPnlUsd: Math.round(filteredPnl * 100) / 100,
    poolCreatedBlock: createdBlock,
    snipers: meaningful,
  };
}

// ---------------------------------------------------------------------------
// 2. Liquidity Analysis (V2 + V3 + V4)
//    V2: check LP token balanceOf dead/locker addresses
//    V3: check NonfungiblePositionManager positions + ownerOf
//    V4: check PositionManager ERC721 mints + positionInfo poolId match + ownerOf
// ---------------------------------------------------------------------------

// Uniswap V3 NonfungiblePositionManager
const V3_NFT_MANAGER = '0xC36442b4a4522E871399CD717aBDD847Ab11FE88';
const V3_NFT_ABI = [
  'function positions(uint256) view returns (uint96, address, address, address, uint24, int24, int24, uint128, uint256, uint256, uint128, uint128)',
  'function ownerOf(uint256) view returns (address)',
];
// IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
const INCREASE_LIQUIDITY_TOPIC = ethers.id('IncreaseLiquidity(uint256,uint128,uint256,uint256)');

// Uniswap V4 PositionManager
const V4_POS_MANAGER = '0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e';
// Uniswap V4 PoolManager (for direct ModifyLiquidity detection)
const V4_POOL_MANAGER = '0x000000000004444c5dc75cb358380d2e3de08a90';
const MOD_LIQ_TOPIC = ethers.id('ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)');
const MOD_LIQ_IFACE = new ethers.Interface(['event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)']);
const OWNER_IFACE = new ethers.Interface(['function owner() view returns (address)']);
const V4_POS_ABI = [
  'function ownerOf(uint256) view returns (address)',
  'function getPositionLiquidity(uint256 tokenId) view returns (uint128)',
];
// positionInfo returns a packed bytes32 — first 25 bytes are the poolId prefix
const V4_POS_INFO_IFACE = new ethers.Interface([
  'function positionInfo(uint256 tokenId) view returns (bytes32)',
]);

async function analyzeV3Liquidity(tokenAddr) {
  const addr = tokenAddr.toLowerCase();

  const v3Pools = await Pool.find({
    chain: CHAIN,
    dexType: 'v3',
    $or: [{ token0: addr }, { token1: addr }],
  }).sort({ liquidityUsd: -1 }).limit(3).lean();

  if (v3Pools.length === 0) return null;

  const nftContract = new ethers.Contract(V3_NFT_MANAGER, V3_NFT_ABI, provider);
  const allCheckAddrs = [...DEAD_ADDRESSES, ...Object.keys(LOCKER_ADDRESSES)];

  for (const pool of v3Pools) {
    if (!pool.createdBlock) continue;

    // Find IncreaseLiquidity events near pool creation (deployer adds initial LP)
    let logs;
    try {
      logs = await provider.getLogs({
        address: V3_NFT_MANAGER,
        topics: [INCREASE_LIQUIDITY_TOPIC],
        fromBlock: pool.createdBlock,
        toBlock: pool.createdBlock + 20,
      });
    } catch {
      continue;
    }

    if (!logs || logs.length === 0) continue;

    // For each event, check if the position matches our pool
    for (const log of logs) {
      const tokenId = BigInt(log.topics[1]);
      try {
        const pos = await nftContract.positions(tokenId);
        const posToken0 = pos[2].toLowerCase();
        const posToken1 = pos[3].toLowerCase();
        const posFee = Number(pos[4]);

        if (posToken0 !== pool.token0 || posToken1 !== pool.token1 || posFee !== pool.fee) continue;

        // Matching position found — check NFT owner
        let owner;
        try {
          owner = (await nftContract.ownerOf(tokenId)).toLowerCase();
        } catch {
          // ownerOf reverted → NFT was burned via ERC721._burn()
          return {
            pool: pool.address,
            dexName: pool.dexName,
            liquidityUsd: pool.liquidityUsd || 0,
            burnedPct: 100,
            lockedPct: 0,
            lockerName: null,
            status: 'burned',
            lpEthValue: null,
            allPools: [],
          };
        }

        if (DEAD_ADDRESSES.includes(owner)) {
          return {
            pool: pool.address,
            dexName: pool.dexName,
            liquidityUsd: pool.liquidityUsd || 0,
            burnedPct: 100,
            lockedPct: 0,
            lockerName: null,
            status: 'burned',
            lpEthValue: null,
            allPools: [],
          };
        }

        if (LOCKER_ADDRESSES[owner]) {
          return {
            pool: pool.address,
            dexName: pool.dexName,
            liquidityUsd: pool.liquidityUsd || 0,
            burnedPct: 0,
            lockedPct: 100,
            lockerName: LOCKER_ADDRESSES[owner],
            status: 'locked',
            lpEthValue: null,
            allPools: [],
          };
        }

        // If owner is a contract (not EOA), it's a platform locker/burner
        const ownerCode = await provider.getCode(owner).catch(() => '0x');
        if (ownerCode && ownerCode !== '0x') {
          return {
            pool: pool.address,
            dexName: pool.dexName,
            liquidityUsd: pool.liquidityUsd || 0,
            burnedPct: 0,
            lockedPct: 100,
            lockerName: 'Platform Locker',
            status: 'locked',
            lpEthValue: null,
            allPools: [],
          };
        }

        // Owner is an EOA — unlocked
        return {
          pool: pool.address,
          dexName: pool.dexName,
          liquidityUsd: pool.liquidityUsd || 0,
          burnedPct: 0,
          lockedPct: 0,
          lockerName: null,
          status: 'unlocked',
          lpEthValue: null,
          allPools: [],
        };
      } catch {
        // positions() call failed, skip this tokenId
      }
    }
  }

  return null;
}

async function analyzeV4Liquidity(tokenAddr) {
  const addr = tokenAddr.toLowerCase();

  const v4Pools = await Pool.find({
    chain: CHAIN,
    dexType: 'v4',
    $or: [{ token0: addr }, { token1: addr }],
  }).lean();

  if (v4Pools.length === 0) return null;

  // Sort: prefer pools with non-zero liquidity, then by liquidity magnitude desc
  v4Pools.sort((a, b) => {
    const liqA = BigInt(a.liquidity || '0');
    const liqB = BigInt(b.liquidity || '0');
    if (liqA > 0n && liqB === 0n) return -1;
    if (liqB > 0n && liqA === 0n) return 1;
    if (liqA > liqB) return -1;
    if (liqB > liqA) return 1;
    return 0;
  });
  const topPools = v4Pools.slice(0, 3);

  const posContract = new ethers.Contract(V4_POS_MANAGER, V4_POS_ABI, provider);
  const liqIface = new ethers.Interface(['function getPositionLiquidity(uint256 tokenId) view returns (uint128)']);

  // For each pool (sorted by liquidity desc), try Path A (PositionManager NFTs) then Path B (ModifyLiquidity).
  // Return the first successful result from the highest-liquidity pool.
  for (const pool of topPools) {
    if (!pool.createdBlock) continue;
    const poolId = pool.address.toLowerCase();
    const poolIdPrefix = poolId.slice(0, 52); // 25 bytes = poolId prefix for positionInfo matching

    // --- Path A: PositionManager NFT scan ---
    let pathAResult = null;
    try {
      const logs = await provider.getLogs({
        address: V4_POS_MANAGER,
        topics: [TRANSFER_TOPIC, ZERO_TOPIC],
        fromBlock: pool.createdBlock,
        toBlock: pool.createdBlock + 50,
      });

      if (logs && logs.length > 0) {
        const positions = [];
        for (const log of logs) {
          const tokenId = BigInt(log.topics[3]);
          let rawInfo;
          try {
            const callData = V4_POS_INFO_IFACE.encodeFunctionData('positionInfo', [tokenId]);
            rawInfo = await provider.call({ to: V4_POS_MANAGER, data: callData });
          } catch { continue; }
          if (rawInfo.slice(0, 52) !== poolIdPrefix) continue;

          let posLiquidity = 0n;
          try {
            const liqData = liqIface.encodeFunctionData('getPositionLiquidity', [tokenId]);
            const liqResult = await provider.call({ to: V4_POS_MANAGER, data: liqData });
            posLiquidity = BigInt(liqResult);
          } catch {}

          let owner = null;
          try { owner = (await posContract.ownerOf(tokenId)).toLowerCase(); } catch {}
          positions.push({ tokenId, liquidity: posLiquidity, owner });
        }

        if (positions.length > 0) {
          positions.sort((a, b) => (a.liquidity > b.liquidity ? -1 : a.liquidity < b.liquidity ? 1 : 0));
          const best = positions[0];
          const allDrained = positions.every(p => p.liquidity === 0n);

          if (allDrained) {
            pathAResult = { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: 0,
              burnedPct: 0, lockedPct: 0, lockerName: null, status: 'drained', lpEthValue: null, allPools: [] };
          } else {
            const owner = best.owner;
            if (!owner || DEAD_ADDRESSES.includes(owner)) {
              pathAResult = { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: pool.liquidityUsd || 0,
                burnedPct: 100, lockedPct: 0, lockerName: null, status: 'burned', lpEthValue: null, allPools: [] };
            } else if (LOCKER_ADDRESSES[owner]) {
              pathAResult = { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: pool.liquidityUsd || 0,
                burnedPct: 0, lockedPct: 100, lockerName: LOCKER_ADDRESSES[owner], status: 'locked', lpEthValue: null, allPools: [] };
            } else {
              const ownerCode = await provider.getCode(owner).catch(() => '0x');
              if (ownerCode && ownerCode !== '0x' && (ownerCode.length - 2) / 2 > 200) {
                pathAResult = { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: pool.liquidityUsd || 0,
                  burnedPct: 0, lockedPct: 100, lockerName: 'Platform Locker', status: 'locked', lpEthValue: null, allPools: [] };
              } else {
                pathAResult = { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: pool.liquidityUsd || 0,
                  burnedPct: 0, lockedPct: 0, lockerName: null, status: 'unlocked', lpEthValue: null, allPools: [] };
              }
            }
          }
        }
      }
    } catch { /* Path A failed, try Path B */ }

    if (pathAResult) return pathAResult;

    // --- Path B: ModifyLiquidity fallback (direct PoolManager LP) ---
    try {
      const modLogs = await provider.getLogs({
        address: V4_POOL_MANAGER,
        topics: [MOD_LIQ_TOPIC, poolId],
        fromBlock: pool.createdBlock,
        toBlock: pool.createdBlock + 10,
      });

      if (modLogs && modLogs.length > 0) {
        const senderDeltas = {};
        for (const log of modLogs) {
          const parsed = MOD_LIQ_IFACE.parseLog({ topics: log.topics, data: log.data });
          const sender = parsed.args.sender.toLowerCase();
          const delta = parsed.args.liquidityDelta;
          senderDeltas[sender] = (senderDeltas[sender] || 0n) + delta;
        }

        let bestSender = null;
        let bestDelta = 0n;
        for (const [sender, delta] of Object.entries(senderDeltas)) {
          if (delta > bestDelta) { bestSender = sender; bestDelta = delta; }
        }

        if (bestSender) {
          if (DEAD_ADDRESSES.includes(bestSender)) {
            return { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: pool.liquidityUsd || 0,
              burnedPct: 100, lockedPct: 0, lockerName: null, status: 'burned', lpEthValue: null, allPools: [] };
          }
          if (LOCKER_ADDRESSES[bestSender]) {
            return { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: pool.liquidityUsd || 0,
              burnedPct: 0, lockedPct: 100, lockerName: LOCKER_ADDRESSES[bestSender], status: 'locked', lpEthValue: null, allPools: [] };
          }

          const senderCode = await provider.getCode(bestSender).catch(() => '0x');
          if (senderCode && senderCode !== '0x') {
            // Contract manages LP directly — check owner() for governance
            try {
              const ownerData = OWNER_IFACE.encodeFunctionData('owner');
              const ownerResult = await provider.call({ to: bestSender, data: ownerData });
              const [contractOwner] = OWNER_IFACE.decodeFunctionResult('owner', ownerResult);
              const ownerAddr = contractOwner.toLowerCase();
              if (ownerAddr === ZERO || DEAD_ADDRESSES.includes(ownerAddr)) {
                return { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: pool.liquidityUsd || 0,
                  burnedPct: 100, lockedPct: 0, lockerName: null, status: 'burned', lpEthValue: null, allPools: [] };
              }
              return { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: pool.liquidityUsd || 0,
                burnedPct: 0, lockedPct: 0, lockerName: null, status: 'unlocked', lpEthValue: null, allPools: [] };
            } catch {
              // No owner() → autonomous contract → burned
              return { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: pool.liquidityUsd || 0,
                burnedPct: 100, lockedPct: 0, lockerName: null, status: 'burned', lpEthValue: null, allPools: [] };
            }
          }

          // EOA added LP directly → unlocked
          return { pool: poolId, dexName: pool.dexName || 'uniswap', liquidityUsd: pool.liquidityUsd || 0,
            burnedPct: 0, lockedPct: 0, lockerName: null, status: 'unlocked', lpEthValue: null, allPools: [] };
        }
      }
    } catch { /* Path B failed for this pool */ }
  }

  return null;
}

async function analyzeLiquidity(tokenAddr) {
  const addr = tokenAddr.toLowerCase();

  // --- V2 check ---
  const v2Pools = await Pool.find({
    chain: CHAIN,
    dexType: 'v2',
    $or: [{ token0: addr }, { token1: addr }],
  }).sort({ liquidityUsd: -1 }).limit(3).lean();

  if (v2Pools.length === 0) {
    // No V2 pools — try V3, then V4
    const v3Result = await analyzeV3Liquidity(addr);
    if (v3Result) return v3Result;
    return analyzeV4Liquidity(addr);
  }

  const allCheckAddrs = [...DEAD_ADDRESSES, ...Object.keys(LOCKER_ADDRESSES)];
  const results = [];

  for (const pool of v2Pools) {
    const lpToken = pool.address; // V2 pair IS the LP token

    // Use RPC for everything — the Holder collection doesn't track LP pair tokens
    let lpTotalSupply;
    let contract;
    try {
      contract = new ethers.Contract(lpToken, ERC20_ABI, provider);
      lpTotalSupply = await contract.totalSupply();
    } catch {
      continue;
    }

    if (lpTotalSupply === 0n) continue;

    // Batch RPC balanceOf for all dead + locker addresses
    const balanceResults = await Promise.all(
      allCheckAddrs.map(async a => {
        try {
          const bal = await contract.balanceOf(a);
          return { address: a, balance: bal };
        } catch {
          return { address: a, balance: 0n };
        }
      })
    );

    // Compute burned %
    let burnedBalance = 0n;
    for (const r of balanceResults) {
      if (DEAD_ADDRESSES.includes(r.address)) {
        burnedBalance += r.balance;
      }
    }
    const burnedPct = Number((burnedBalance * 10000n) / lpTotalSupply) / 100;

    // Compute locked %
    let lockedBalance = 0n;
    let lockerName = null;
    for (const r of balanceResults) {
      if (LOCKER_ADDRESSES[r.address] && r.balance > 0n) {
        lockedBalance += r.balance;
        lockerName = LOCKER_ADDRESSES[r.address];
      }
    }
    const lockedPct = Number((lockedBalance * 10000n) / lpTotalSupply) / 100;

    // Determine status
    let status;
    if (burnedPct >= 95) status = 'burned';
    else if (lockedPct >= 50) status = 'locked';
    else if (burnedPct + lockedPct >= 30) status = 'partial';
    else status = 'unlocked';

    // Compute LP ETH value from reserves (no extra DB query)
    let lpEthValue = null;
    if (pool.token0 === WETH && pool.reserve0) {
      lpEthValue = Number(pool.reserve0) / 1e18;
    } else if (pool.token1 === WETH && pool.reserve1) {
      lpEthValue = Number(pool.reserve1) / 1e18;
    }

    results.push({
      pool: pool.address,
      dexName: pool.dexName,
      liquidityUsd: pool.liquidityUsd,
      burnedPct: Math.round(burnedPct * 100) / 100,
      lockedPct: Math.round(lockedPct * 100) / 100,
      lockerName,
      status,
      lpEthValue: lpEthValue != null ? Math.round(lpEthValue * 1000) / 1000 : null,
    });
  }

  if (results.length === 0) {
    // V2 pools existed but none had valid LP data — try V3, then V4
    const v3Result = await analyzeV3Liquidity(addr);
    if (v3Result) return v3Result;
    return analyzeV4Liquidity(addr);
  }

  // Return the primary (highest liquidity) result
  const primary = results[0];
  return {
    ...primary,
    allPools: results,
  };
}

// ---------------------------------------------------------------------------
// 3. Ownership & Dev Wallet Analysis
// ---------------------------------------------------------------------------

async function analyzeOwnership(tokenAddr) {
  const addr = tokenAddr.toLowerCase();

  const tokenDoc = await Token.findOne({ chain: CHAIN, address: addr }).lean();
  const decimals = tokenDoc?.decimals || 18;
  const totalSupply = tokenDoc?.totalSupply ? Number(tokenDoc.totalSupply) / (10 ** decimals) : 0;

  const contract = new ethers.Contract(addr, ERC20_ABI, provider);

  // --- 1. Check owner() ---
  let ownerAddr = null;
  let ownerStatus = 'none'; // 'renounced' | 'owned' | 'none' (no owner function)
  try {
    ownerAddr = (await contract.owner()).toLowerCase();
    if (ownerAddr === ZERO || ownerAddr === DEAD_ADDRESSES[0]) {
      ownerStatus = 'renounced';
      ownerAddr = null;
    } else {
      ownerStatus = 'owned';
    }
  } catch {
    // owner() reverted or doesn't exist — no ownership concept
    ownerStatus = 'none';
  }

  // --- 2. Find deployer via first mint Transfer log ---
  // Transfer(from=0x0, to=deployer) is the initial mint
  let deployer = null;
  const firstBlock = tokenDoc?.firstSeenBlock || 0;
  if (firstBlock > 0) {
    try {
      // Search a wide range before firstSeenBlock — the token contract is often
      // deployed many blocks before the first swap the indexer picks up.
      const logs = await provider.getLogs({
        address: addr,
        topics: [TRANSFER_TOPIC, ZERO_TOPIC],
        fromBlock: Math.max(firstBlock - 500, 0),
        toBlock: firstBlock + 5,
      });
      if (logs.length > 0) {
        // topic[2] is the `to` address (the initial mint recipient = deployer)
        const toTopic = logs[0].topics[2];
        if (toTopic) {
          deployer = '0x' + toTopic.slice(26).toLowerCase();
        }
      }
    } catch {
      // RPC error, skip deployer detection
    }
  }

  // --- 3. Check dev wallet holdings ---
  let devHoldingPct = 0;
  let devBalanceUsd = 0;
  if (deployer && totalSupply > 0) {
    try {
      const bal = await contract.balanceOf(deployer);
      const devBalance = Number(bal) / (10 ** decimals);
      devHoldingPct = Math.min((devBalance / totalSupply) * 100, 100);
      devBalanceUsd = devBalance * (tokenDoc?.lastPriceUsd || 0);
    } catch {
      // balanceOf failed
    }
  }

  return {
    ownerStatus,
    owner: ownerAddr,
    deployer,
    devHoldingPct: Math.round(devHoldingPct * 100) / 100,
    devBalanceUsd: Math.round(devBalanceUsd * 100) / 100,
  };
}

// ---------------------------------------------------------------------------
// 4. Top Holders Analysis
// ---------------------------------------------------------------------------

async function analyzeHolders(tokenAddr) {
  const addr = tokenAddr.toLowerCase();

  // Get token metadata
  const tokenDoc = await Token.findOne({ chain: CHAIN, address: addr }).lean();
  const decimals = tokenDoc?.decimals || 18;
  const totalSupply = tokenDoc?.totalSupply ? Number(tokenDoc.totalSupply) / (10 ** decimals) : 0;
  const lastPriceUsd = tokenDoc?.lastPriceUsd || 0;

  if (totalSupply <= 0) return null;

  // Build exclusion set: pools + dead addresses + lockers + protocol contracts
  const pools = await Pool.find({
    chain: CHAIN,
    $or: [{ token0: addr }, { token1: addr }],
  }).select('address contractAddress').lean();

  const excludeSet = new Set([
    ...pools.map(p => p.address),
    ...pools.map(p => p.contractAddress).filter(Boolean),
    ...DEAD_ADDRESSES,
    ...Object.keys(LOCKER_ADDRESSES),
    // V4 PoolManager holds tokens for all V4 pools
    '0x000000000004444c5dc75cb358380d2e3de08a90',
    // V4 PositionManager
    V4_POS_MANAGER.toLowerCase(),
    // V3 NonfungiblePositionManager
    '0xc36442b4a4522e871399cd717abdd847ab11fe88',
  ]);

  // Fetch top holders and total count (excluding pools/dead/lockers and zero balances)
  const excludeArray = [...excludeSet];
  const holderFilter = { chain: CHAIN, token: addr, holder: { $nin: excludeArray }, balance: { $gt: '0' } };

  // Sort by string length desc then lexicographic desc (correct numeric ordering for uint strings)
  const [rawHolders, totalHolders] = await Promise.all([
    Holder.aggregate([
      { $match: holderFilter },
      { $addFields: { _balLen: { $strLenCP: '$balance' } } },
      { $sort: { _balLen: -1, balance: -1 } },
      { $limit: 10 },
    ]),
    Holder.countDocuments(holderFilter),
  ]);

  // Compute combined top 10 %
  let top10PctSum = 0;
  for (const h of rawHolders) {
    const balance = Number(h.balance) / (10 ** decimals);
    const pct = Math.min((balance / totalSupply) * 100, 100);
    top10PctSum += pct;
  }

  return {
    totalHolders,
    top10Pct: Math.round(top10PctSum * 100) / 100,
  };
}

// ---------------------------------------------------------------------------
// 5. DexScreener Data
// ---------------------------------------------------------------------------

async function fetchDexScreenerData(tokenAddr) {
  const addr = tokenAddr.toLowerCase();
  const cacheKey = `dex:${addr}`;
  const cached = getCached(cacheKey, DEX_CACHE_TTL);
  if (cached) return cached;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const pairsRes = await fetch(`https://api.dexscreener.com/tokens/v1/ethereum/${addr}`, { signal: controller.signal });
    clearTimeout(timeout);

    if (!pairsRes.ok) return null;

    const pairs = await pairsRes.json();
    if (!Array.isArray(pairs) || pairs.length === 0) return null;

    // Use the first pair (highest volume)
    const pair = pairs[0];

    const websites = pair.info?.websites || [];
    const socials = pair.info?.socials || [];
    const boosts = pair.boosts?.active || 0;

    // Paid detection: if token has socials or websites on DexScreener, it's paid
    const dexPaid = websites.length > 0 || socials.length > 0;

    const result = {
      websites: websites.map(w => ({ label: w.label || 'Website', url: w.url })),
      socials: socials.map(s => ({ type: s.type, url: s.url })),
      dexPaid,
      boostCount: boosts,
      imageUrl: pair.info?.imageUrl || null,
      priceChange: pair.priceChange || null,
      volume: pair.volume || null,
      txns: pair.txns || null,
      liquidity: pair.liquidity || null,
    };

    setCache(cacheKey, result, DEX_CACHE_TTL);
    return result;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 7. Contract Verification (Etherscan)
// ---------------------------------------------------------------------------

async function checkContractVerified(tokenAddr) {
  const addr = tokenAddr.toLowerCase();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(
      `https://api.etherscan.io/v2/api?chainid=1&module=contract&action=getsourcecode&address=${addr}&apikey=${encodeURIComponent(process.env.ETHERSCAN_API_KEY ?? "")}`,
      { signal: controller.signal }
    );
    clearTimeout(timeout);
    if (!res.ok) return null;
    const data = await res.json();
    // status "0" usually means rate limit or API error — don't report false negative
    if (data.status !== '1') return null;
    const verified = data.result?.[0]?.ContractName !== '';
    return { verified };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Composed: getTokenInsights
// ---------------------------------------------------------------------------

async function getTokenInsights(tokenAddr) {
  const addr = tokenAddr.toLowerCase();
  const cacheKey = `insights:${addr}`;
  const cached = getCached(cacheKey, CACHE_TTL);
  if (cached) return cached;

  const [bundleResult, liquidityResult, dexResult, ownerResult, holdersResult, verifiedResult] = await Promise.allSettled([
    analyzeBundles(addr),
    analyzeLiquidity(addr),
    fetchDexScreenerData(addr),
    analyzeOwnership(addr),
    analyzeHolders(addr),
    checkContractVerified(addr),
  ]);

  const result = {
    bundles: bundleResult.status === 'fulfilled' ? bundleResult.value : null,
    liquidity: liquidityResult.status === 'fulfilled' ? liquidityResult.value : null,
    dexScreener: dexResult.status === 'fulfilled' ? dexResult.value : null,
    ownership: ownerResult.status === 'fulfilled' ? ownerResult.value : null,
    holders: holdersResult.status === 'fulfilled' ? holdersResult.value : null,
    contractVerified: verifiedResult.status === 'fulfilled' ? verifiedResult.value : null,
  };

  setCache(cacheKey, result, CACHE_TTL);
  return result;
}

module.exports = { getTokenInsights };
