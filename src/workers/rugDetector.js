require('dotenv').config();

const mongoose = require('mongoose');
const { ethers } = require('ethers');
const { MONGODB_URI, chainName } = require('../config');

// Models (auto-register on require)
const Token = require('../db/models/Token');
const Pool = require('../db/models/Pool');
const Swap = require('../db/models/Swap');
const TokenRisk = require('../db/models/TokenRisk');
const DeployerProfile = require('../db/models/DeployerProfile');
const IndexerState = require('../db/models/IndexerState');

// hookAnalyzer modules — direct require from sibling project
const { analyzeBytecode } = require('/home/arisedev/hookAnalyzer/src/analyzer/bytecodeAnalyzer');
const { decodePermissions, getEnabledPermissions } = require('/home/arisedev/hookAnalyzer/src/analyzer/permissionDecoder');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CHAIN = chainName;
const RPC_URL = process.env.RPC_URL || 'http://78.46.80.172:8545';
const provider = new ethers.JsonRpcProvider(RPC_URL);

const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const STABLES = new Set([
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
  '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
  '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
]);

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO_TOPIC = '0x' + '0'.repeat(64);

// V4 LP status constants (mirrored from insights.js)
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
const V4_POS_MANAGER = '0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e';
const V4_POS_ABI = [
  'function ownerOf(uint256) view returns (address)',
];
const V4_POS_INFO_IFACE = new ethers.Interface([
  'function positionInfo(uint256 tokenId) view returns (bytes32)',
]);
// Uniswap V4 PoolManager (for direct ModifyLiquidity detection — Path B)
const V4_POOL_MANAGER = '0x000000000004444c5dc75cb358380d2e3de08a90';
const MOD_LIQ_TOPIC = ethers.id('ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)');
const MOD_LIQ_IFACE = new ethers.Interface(['event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)']);
const OWNER_IFACE = new ethers.Interface(['function owner() view returns (address)']);

// Hook model — registered by hookAnalyzer in same DB
let Hook;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(msg) { console.log(`[RugDetector] ${msg}`); }
function logErr(msg, err) { console.error(`[RugDetector] ${msg}`, err?.message || err); }

async function getEthPrice() {
  const weth = await Token.findOne({ chain: CHAIN, address: WETH }).select('lastPriceUsd').lean();
  return weth?.lastPriceUsd || 2500;
}

// Strip PUSH operands from EVM bytecode to get opcode skeleton.
// Two contracts from the same factory template will have the same skeleton hash.
function stripBytecodeData(bytecode) {
  if (!bytecode || bytecode === '0x') return null;
  const hex = bytecode.startsWith('0x') ? bytecode.slice(2) : bytecode;
  const bytes = Buffer.from(hex, 'hex');
  const opcodes = [];
  let i = 0;
  while (i < bytes.length) {
    const op = bytes[i];
    opcodes.push(op);
    // PUSH1 (0x60) through PUSH32 (0x7f) — skip operand bytes
    if (op >= 0x60 && op <= 0x7f) {
      i += (op - 0x60 + 1) + 1;
    } else {
      i++;
    }
  }
  // Also strip Solidity metadata suffix: last 2 bytes encode CBOR length,
  // and the preceding bytes are the metadata hash. Strip common 43-byte suffix.
  const buf = Buffer.from(opcodes);
  if (buf.length >= 43) {
    const metaLen = buf[buf.length - 1] * 256 + buf[buf.length - 2];
    if (metaLen > 0 && metaLen < buf.length && metaLen <= 100) {
      return ethers.keccak256(buf.subarray(0, buf.length - metaLen - 2));
    }
  }
  return ethers.keccak256(buf);
}

// Find deployer via first mint Transfer(from=0x0) log
async function findDeployer(tokenAddr, firstSeenBlock) {
  if (!firstSeenBlock || firstSeenBlock <= 0) return null;
  try {
    const logs = await provider.getLogs({
      address: tokenAddr,
      topics: [TRANSFER_TOPIC, ZERO_TOPIC],
      fromBlock: Math.max(firstSeenBlock - 500, 0),
      toBlock: firstSeenBlock + 5,
    });
    if (logs.length > 0 && logs[0].topics[2]) {
      const to = '0x' + logs[0].topics[2].slice(26).toLowerCase();
      // If recipient is a contract (factory), trace tx.from to find the EOA
      const code = await provider.getCode(to);
      if (code && code !== '0x' && code.length > 10) {
        // It's a contract — get tx.from (the EOA that called the factory)
        try {
          const tx = await provider.getTransaction(logs[0].transactionHash);
          return tx?.from?.toLowerCase() || to;
        } catch {
          return to;
        }
      }
      return to;
    }
  } catch {
    // RPC error
  }
  return null;
}

// ---------------------------------------------------------------------------
// V4 LP Status Check (ported from insights.js analyzeV4Liquidity)
// ---------------------------------------------------------------------------

async function checkV4LpStatus(tokenAddress) {
  const addr = tokenAddress.toLowerCase();
  const v4Pools = await Pool.find({
    chain: CHAIN, dexType: 'v4',
    $or: [{ token0: addr }, { token1: addr }],
  }).lean();

  if (v4Pools.length === 0) return null;

  // Sort: prefer pools with non-zero liquidity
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

  // For each pool (sorted by liquidity desc), try Path A then Path B before moving to next pool.
  for (const pool of topPools) {
    if (!pool.createdBlock) continue;
    const poolId = pool.address.toLowerCase();
    const poolIdPrefix = poolId.slice(0, 52);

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
        for (const mintLog of logs) {
          const tokenId = BigInt(mintLog.topics[3]);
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
            pathAResult = { status: 'drained', lockerName: null };
          } else {
            const owner = best.owner;
            if (!owner || DEAD_ADDRESSES.includes(owner)) {
              pathAResult = { status: 'burned', lockerName: null };
            } else if (LOCKER_ADDRESSES[owner]) {
              pathAResult = { status: 'locked', lockerName: LOCKER_ADDRESSES[owner] };
            } else {
              const ownerCode = await provider.getCode(owner).catch(() => '0x');
              if (ownerCode && ownerCode !== '0x' && (ownerCode.length - 2) / 2 > 200) {
                pathAResult = { status: 'locked', lockerName: 'Platform Locker' };
              } else {
                pathAResult = { status: 'unlocked', lockerName: null };
              }
            }
          }
        }
      }
    } catch { /* Path A failed */ }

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
          if (DEAD_ADDRESSES.includes(bestSender)) return { status: 'burned', lockerName: null };
          if (LOCKER_ADDRESSES[bestSender]) return { status: 'locked', lockerName: LOCKER_ADDRESSES[bestSender] };

          const senderCode = await provider.getCode(bestSender).catch(() => '0x');
          if (senderCode && senderCode !== '0x') {
            try {
              const ownerData = OWNER_IFACE.encodeFunctionData('owner');
              const ownerResult = await provider.call({ to: bestSender, data: ownerData });
              const [contractOwner] = OWNER_IFACE.decodeFunctionResult('owner', ownerResult);
              const ownerAddr = contractOwner.toLowerCase();
              if (ownerAddr === '0x0000000000000000000000000000000000000000' || DEAD_ADDRESSES.includes(ownerAddr)) {
                return { status: 'burned', lockerName: null };
              }
              return { status: 'unlocked', lockerName: null };
            } catch {
              return { status: 'burned', lockerName: null };
            }
          }

          return { status: 'unlocked', lockerName: null };
        }
      }
    } catch { /* Path B failed */ }
  }

  return null;
}

// Compute liquidity in USD for a pool
function computePoolLiquidityUsd(pool, ethPrice) {
  if (pool.dexType === 'v2') {
    const isToken0Ref = pool.token0 === WETH || STABLES.has(pool.token0);
    const isToken1Ref = pool.token1 === WETH || STABLES.has(pool.token1);
    if (isToken0Ref) {
      const reserve = Number(pool.reserve0) / 1e18;
      if (pool.token0 === WETH) return 2 * reserve * ethPrice;
      // Stablecoin — check decimals
      const dec = STABLES.has(pool.token0) ? 6 : 18;
      return 2 * Number(pool.reserve0) / (10 ** dec);
    }
    if (isToken1Ref) {
      const reserve = Number(pool.reserve1) / 1e18;
      if (pool.token1 === WETH) return 2 * reserve * ethPrice;
      const dec = STABLES.has(pool.token1) ? 6 : 18;
      return 2 * Number(pool.reserve1) / (10 ** dec);
    }
    return 0;
  }
  // V3/V4: use stored liquidityUsd
  return pool.liquidityUsd || 0;
}

// ---------------------------------------------------------------------------
// Honeypot detection via on-chain swap simulation
// ---------------------------------------------------------------------------

const HP_INFO_ROUTER = '0x9df6A715D0db471DDf22de988c5f3ED6bAA96745';
const HP_SWAP_ROUTER = '0xDfeBBB631a8C7AF0D8Ada7c212c767dd5fea9493';

const UNISWAP_V2_ROUTER = '0x7a250d5630b4cf539739df2c5dacb4c659f2488d';
const SUSHISWAP_ROUTER  = '0xd9e1ce17f2641f24ae83637ab66a2cca9c378b9f';

const HP_INFO_ABI = [
  'function getBestPool(address token) view returns (address[] addresses, uint256[] values, uint256[] decimals, uint256 extra)',
];
const HP_SWAP_ABI = [
  'function testBuyV2(uint256 dexPriority, address[] calldata path) payable returns (uint256 taxBps)',
  'function testSellV2(uint256 dexPriority, address[] calldata path) payable returns (uint256 taxBps)',
];

const hpInfoIface = new ethers.Interface(HP_INFO_ABI);
const hpSwapIface = new ethers.Interface(HP_SWAP_ABI);

const HP_TEST_VALUE = ethers.parseEther('0.0001');
const HP_CALLER = '0x0000000000000000000000000000000000000ABC';
// State override: give the caller 10 ETH so testBuyV2/testSellV2 value works
const HP_STATE_OVERRIDE = {
  [HP_CALLER]: { balance: ethers.toBeHex(ethers.parseEther('10')) },
};

/**
 * Raw eth_call with state overrides so the caller has ETH for payable calls.
 */
async function hpCall(to, data, value) {
  const tx = { from: HP_CALLER, to, data };
  if (value) tx.value = ethers.toBeHex(value);
  return await provider.send('eth_call', [tx, 'latest', HP_STATE_OVERRIDE]);
}

function routerToDexPriority(routerAddr) {
  const r = routerAddr.toLowerCase();
  if (r === UNISWAP_V2_ROUTER) return 1;
  if (r === SUSHISWAP_ROUTER) return 2;
  return 1; // default to UniSwap V2
}

/**
 * Simulate buy+sell for a token via on-chain test contracts (eth_call, no gas spent).
 * Uses state overrides to give the caller ETH for the payable swap calls.
 * Returns { buyEnabled, sellEnabled, buyTax, sellTax } or null if no V2 pool.
 */
async function testHoneypot(tokenAddress) {
  try {
    // 1. Find best V2 pool via getBestPool → returns (address[], uint256[], uint256[], uint256)
    //    addresses: [pool, baseToken, router], values: [reserve0, reserve1, ...], decimals: [tokenDec, baseDec]
    const getBestPoolData = hpInfoIface.encodeFunctionData('getBestPool', [tokenAddress]);
    let poolRaw;
    try {
      poolRaw = await hpCall(HP_INFO_ROUTER, getBestPoolData);
    } catch {
      return null; // no pool / revert
    }
    const [addresses, values] = hpInfoIface.decodeFunctionResult('getBestPool', poolRaw);
    if (!addresses || addresses.length < 3) return null;

    const pool = addresses[0];
    const router = addresses[2];
    if (!pool || pool === ethers.ZeroAddress) return null;
    // Check reserves exist (values[0] = reserve0, values[1] = reserve1)
    if (!values || values.length < 2 || (values[0] === 0n && values[1] === 0n)) return null;

    const dexPriority = routerToDexPriority(router); // 1 = UniV2, 2 = Sushi
    const path = [WETH, tokenAddress.toLowerCase()];

    let buyEnabled = false, sellEnabled = false;
    let buyTax = null, sellTax = null;

    // 2. Test buy (callStatic with value — state override gives caller ETH)
    try {
      const buyData = hpSwapIface.encodeFunctionData('testBuyV2', [dexPriority, path]);
      const buyRaw = await hpCall(HP_SWAP_ROUTER, buyData, HP_TEST_VALUE);
      const [taxBps] = hpSwapIface.decodeFunctionResult('testBuyV2', buyRaw);
      buyEnabled = true;
      buyTax = Number(taxBps) / 10; // contract returns tax% × 10
    } catch {
      buyEnabled = false;
    }

    // 3. Test sell (callStatic with value)
    try {
      const sellData = hpSwapIface.encodeFunctionData('testSellV2', [dexPriority, path]);
      const sellRaw = await hpCall(HP_SWAP_ROUTER, sellData, HP_TEST_VALUE);
      const [taxBps] = hpSwapIface.decodeFunctionResult('testSellV2', sellRaw);
      sellEnabled = true;
      sellTax = Number(taxBps) / 10;
    } catch {
      sellEnabled = false;
    }

    return { buyEnabled, sellEnabled, buyTax, sellTax };
  } catch (err) {
    logErr(`Honeypot test failed for ${tokenAddress}`, err);
    return null;
  }
}

/**
 * Classify honeypot result into risk fields.
 */
function classifyHoneypot(hpResult) {
  if (!hpResult) return { isHoneypot: false, honeypotReason: null };

  if (!hpResult.buyEnabled) {
    return { isHoneypot: true, honeypotReason: 'buy_failed' };
  }
  if (!hpResult.sellEnabled) {
    return { isHoneypot: true, honeypotReason: 'sell_failed' };
  }
  if (hpResult.sellTax !== null && hpResult.sellTax > 50) {
    return { isHoneypot: true, honeypotReason: 'high_sell_tax' };
  }
  if (hpResult.buyTax !== null && hpResult.buyTax > 50) {
    return { isHoneypot: true, honeypotReason: 'high_buy_tax' };
  }
  return { isHoneypot: false, honeypotReason: null };
}

// ---------------------------------------------------------------------------
// Hook analysis helpers
// ---------------------------------------------------------------------------

async function analyzeHookForToken(hookAddr) {
  if (!hookAddr || hookAddr === '0x0000000000000000000000000000000000000000') return null;

  // Check if hookAnalyzer already has this hook in the hooks collection
  try {
    if (!Hook) {
      // Register the hook model on the default mongoose connection
      const hookSchema = new mongoose.Schema({}, { strict: false, collection: 'hooks' });
      try {
        Hook = mongoose.model('Hook');
      } catch {
        Hook = mongoose.model('Hook', hookSchema, 'hooks');
      }
    }

    let hookDoc = await Hook.findOne({ address: hookAddr.toLowerCase(), chain: CHAIN }).lean();

    if (!hookDoc) {
      // Hook not yet analyzed — run analysis ourselves
      const analysis = await analyzeBytecode(hookAddr, CHAIN);
      if (analysis) {
        hookDoc = analysis;
      }
    }

    if (!hookDoc) return null;

    const permissions = hookDoc.permissions || decodePermissions(hookAddr);
    const enabled = getEnabledPermissions(permissions);

    // Compute risk signals
    let riskLevel = 'low';
    let riskSignals = 0;

    if (permissions.beforeSwapReturnDelta) riskSignals += 2;
    if (permissions.afterSwapReturnDelta) riskSignals += 1;
    if (hookDoc.selfDestructed) riskSignals += 3;
    if (hookDoc.rugPercentage > 50) riskSignals += 3;
    else if (hookDoc.rugPercentage > 20) riskSignals += 1;

    if (riskSignals >= 3) riskLevel = 'high';
    else if (riskSignals >= 1) riskLevel = 'medium';

    // Rug rate from hook family (same behaviorHash)
    let hookRugRate = hookDoc.rugPercentage || 0;
    if (hookDoc.behaviorHash) {
      const family = await Hook.find({
        chain: CHAIN,
        behaviorHash: hookDoc.behaviorHash,
        tokenCount: { $gt: 0 },
      }).select('rugPercentage tokenCount').lean();
      if (family.length > 0) {
        const totalTokens = family.reduce((s, h) => s + (h.tokenCount || 0), 0);
        const totalRugs = family.reduce((s, h) => s + Math.round((h.rugPercentage || 0) * (h.tokenCount || 0) / 100), 0);
        hookRugRate = totalTokens > 0 ? (totalRugs / totalTokens) * 100 : 0;
      }
    }

    return {
      hookAddress: hookAddr.toLowerCase(),
      hookPermissions: permissions,
      hookRiskLevel: riskLevel,
      hookRugRate: Math.round(hookRugRate * 100) / 100,
    };
  } catch (err) {
    logErr(`Hook analysis failed for ${hookAddr}`, err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Risk score computation (0-100)
// ---------------------------------------------------------------------------

async function computeRiskScore(tokenRiskDoc, deployerProfile) {
  if (tokenRiskDoc.isRugged) return 100;

  let score = 0;

  // Deployer-based signals
  if (deployerProfile) {
    if (deployerProfile.isKnownScammer) score += 40;
    else if (deployerProfile.rugRate > 0.3) score += 25;
    else if (deployerProfile.ruggedTokens > 0) score += 10;
  }

  // Bytecode template rug rate
  if (tokenRiskDoc.bytecodeHash) {
    const siblings = await TokenRisk.find({
      chain: CHAIN,
      bytecodeHash: tokenRiskDoc.bytecodeHash,
      token: { $ne: tokenRiskDoc.token },
    }).select('isRugged').lean();

    if (siblings.length > 0) {
      const ruggedCount = siblings.filter(s => s.isRugged).length;
      const templateRugRate = ruggedCount / siblings.length;
      if (templateRugRate > 0.5) score += 30;
      else if (templateRugRate > 0.2) score += 15;
    }
  }

  // Small bytecode
  if (tokenRiskDoc.bytecodeSize > 0 && tokenRiskDoc.bytecodeSize < 2048) {
    score += 10;
  }

  // V4 hook signals
  if (tokenRiskDoc.hookPermissions) {
    if (tokenRiskDoc.hookPermissions.beforeSwapReturnDelta) score += 15;
    if (tokenRiskDoc.hookPermissions.afterSwapReturnDelta) score += 10;
  }
  if (tokenRiskDoc.hookRiskLevel === 'high' && tokenRiskDoc.hookRugRate > 50) {
    score += 20;
  }

  // LP lock status signals
  if (tokenRiskDoc.lpStatus === 'unlocked') score += 15;

  // Honeypot signals
  if (tokenRiskDoc.isHoneypot) {
    const reason = tokenRiskDoc.honeypotReason;
    if (reason === 'sell_failed' || reason === 'buy_failed') score += 50;
    else if (reason === 'high_sell_tax') score += 40;
    else if (reason === 'high_buy_tax') score += 30;
    else if (reason === 'bytecode_family') score += 35;
    else score += 50; // unknown honeypot reason, treat as severe
  } else if (tokenRiskDoc.sellTax !== null && tokenRiskDoc.sellTax > 20) {
    score += 20;
  }

  // Bytecode family honeypot rate
  if (tokenRiskDoc.bytecodeHash && !tokenRiskDoc.isHoneypot) {
    const siblings = await TokenRisk.find({
      chain: CHAIN,
      bytecodeHash: tokenRiskDoc.bytecodeHash,
      honeypotTestedAt: { $ne: null },
    }).select('isHoneypot').lean();

    if (siblings.length >= 3) {
      const hpCount = siblings.filter(s => s.isHoneypot).length;
      const hpRate = hpCount / siblings.length;
      if (hpRate > 0.5) score += 35;
    }
  }

  return Math.min(score, 100);
}

// ---------------------------------------------------------------------------
// Loop A: New Token Processor (every 30s)
// ---------------------------------------------------------------------------

async function processNewTokens() {
  // Find tokens with no TokenRisk entry
  const processedTokens = await TokenRisk.find({ chain: CHAIN }).distinct('token');
  const processedSet = new Set(processedTokens);

  const newTokens = await Token.find({
    chain: CHAIN,
    isReference: false,
    address: { $nin: processedTokens.length > 50000 ? [] : processedTokens },
  }).sort({ firstSeenBlock: -1 }).limit(50).lean();

  // Double-check against set for large collections
  const toProcess = processedTokens.length > 50000
    ? newTokens.filter(t => !processedSet.has(t.address))
    : newTokens;

  if (toProcess.length === 0) return;
  log(`Processing ${toProcess.length} new tokens...`);

  const riskDocs = [];
  const deployerUpdates = new Map(); // deployer -> { tokens: [], chain }

  for (const token of toProcess) {
    try {
      // 1. Bytecode hash
      let bytecodeHash = null;
      let bytecodeSize = 0;
      try {
        const code = await provider.getCode(token.address);
        if (code && code !== '0x') {
          bytecodeHash = stripBytecodeData(code);
          bytecodeSize = (code.length - 2) / 2;
        }
      } catch {}

      // 2. Deployer detection
      const deployer = await findDeployer(token.address, token.firstSeenBlock);

      // 3. V4 hook analysis
      let hookData = {};
      const v4Pool = await Pool.findOne({
        chain: CHAIN,
        $or: [{ token0: token.address }, { token1: token.address }],
        hooks: { $nin: [null, '0x0000000000000000000000000000000000000000'] },
        dexType: 'v4',
      }).lean();

      if (v4Pool?.hooks) {
        const hookResult = await analyzeHookForToken(v4Pool.hooks);
        if (hookResult) hookData = hookResult;
      }

      const riskDoc = {
        chain: CHAIN,
        token: token.address,
        deployer,
        bytecodeHash,
        bytecodeSize,
        isRugged: false,
        peakLiquidityUsd: 0,
        riskScore: 0,
        ...hookData,
        processedAt: new Date(),
        updatedAt: new Date(),
      };

      riskDocs.push(riskDoc);

      // Track deployer for profile updates
      if (deployer) {
        if (!deployerUpdates.has(deployer)) {
          deployerUpdates.set(deployer, []);
        }
        deployerUpdates.get(deployer).push(token.address);
      }
    } catch (err) {
      logErr(`Failed to process token ${token.address}`, err);
    }
  }

  // Bulk upsert TokenRisk docs
  if (riskDocs.length > 0) {
    const ops = riskDocs.map(doc => ({
      updateOne: {
        filter: { chain: doc.chain, token: doc.token },
        update: { $set: doc },
        upsert: true,
      },
    }));
    await TokenRisk.bulkWrite(ops, { ordered: false });
    log(`Upserted ${riskDocs.length} TokenRisk docs`);
  }

  // Honeypot testing for V2 tokens with real liquidity (5-concurrent, 200ms delay between groups)
  const v2Tokens = [];
  for (const doc of riskDocs) {
    const hasV2Pool = await Pool.findOne({
      chain: CHAIN,
      $or: [{ token0: doc.token }, { token1: doc.token }],
      dexType: 'v2',
      reserve0: { $exists: true, $nin: [null, '0', 0] },
      reserve1: { $exists: true, $nin: [null, '0', 0] },
    }).select('_id').lean();
    if (hasV2Pool) v2Tokens.push(doc);
  }

  if (v2Tokens.length > 0) {
    log(`Running honeypot tests on ${v2Tokens.length} V2 tokens...`);
    const hpOps = [];

    for (let i = 0; i < v2Tokens.length; i += 5) {
      const chunk = v2Tokens.slice(i, i + 5);
      const results = await Promise.allSettled(
        chunk.map(async (doc) => {
          const hpResult = await testHoneypot(doc.token);
          return { token: doc.token, hpResult };
        })
      );

      for (const r of results) {
        if (r.status !== 'fulfilled' || !r.value.hpResult) continue;
        const { token, hpResult } = r.value;
        const { isHoneypot, honeypotReason } = classifyHoneypot(hpResult);

        const updateFields = {
          buyTax: hpResult.buyTax,
          sellTax: hpResult.sellTax,
          isHoneypot,
          honeypotReason,
          honeypotTestedAt: new Date(),
          updatedAt: new Date(),
        };

        hpOps.push({
          updateOne: {
            filter: { chain: CHAIN, token },
            update: { $set: updateFields },
          },
        });

        // Update in-memory doc for risk score computation
        const memDoc = riskDocs.find(d => d.token === token);
        if (memDoc) Object.assign(memDoc, updateFields);

        if (isHoneypot) log(`HONEYPOT: ${token} (reason: ${honeypotReason}, buyTax: ${hpResult.buyTax}%, sellTax: ${hpResult.sellTax}%)`);
      }

      if (i + 5 < v2Tokens.length) await new Promise(r => setTimeout(r, 200));
    }

    if (hpOps.length > 0) {
      await TokenRisk.bulkWrite(hpOps, { ordered: false });
      log(`Updated ${hpOps.length} tokens with honeypot data`);
    }

    // Bytecode family honeypot detection
    const testedHashes = new Map(); // bytecodeHash -> { total, hpCount }
    for (const doc of riskDocs) {
      if (!doc.bytecodeHash || !doc.honeypotTestedAt) continue;
      if (!testedHashes.has(doc.bytecodeHash)) testedHashes.set(doc.bytecodeHash, { total: 0, hp: 0 });
      const entry = testedHashes.get(doc.bytecodeHash);
      entry.total++;
      if (doc.isHoneypot) entry.hp++;
    }

    for (const [hash, stats] of testedHashes) {
      // Also check existing siblings in DB
      const siblings = await TokenRisk.find({
        chain: CHAIN,
        bytecodeHash: hash,
        honeypotTestedAt: { $ne: null },
      }).select('isHoneypot').lean();

      const totalCount = siblings.length;
      const hpCount = siblings.filter(s => s.isHoneypot).length;

      if (totalCount >= 3 && (hpCount / totalCount) > 0.5) {
        // Flag all untested tokens with this hash
        const flagResult = await TokenRisk.updateMany(
          { chain: CHAIN, bytecodeHash: hash, honeypotTestedAt: null, isHoneypot: false },
          { $set: { isHoneypot: true, honeypotReason: 'bytecode_family', updatedAt: new Date() } }
        );
        if (flagResult.modifiedCount > 0) {
          log(`Bytecode family ${hash.slice(0, 10)}... flagged ${flagResult.modifiedCount} tokens as honeypot (${Math.round(hpCount/totalCount*100)}% HP rate)`);
        }
      }
    }
  }

  // Update DeployerProfiles
  for (const [deployer, tokens] of deployerUpdates) {
    await DeployerProfile.updateOne(
      { chain: CHAIN, address: deployer },
      {
        $inc: { totalTokens: tokens.length },
        $addToSet: { tokens: { $each: tokens } },
        $set: { updatedAt: new Date() },
      },
      { upsert: true }
    );
  }

  // V4 LP status check — only for tokens whose PRIMARY pool is V4
  const lpOps = [];
  for (const doc of riskDocs) {
    try {
      const primaryPool = await Pool.findOne({
        chain: CHAIN,
        $or: [{ token0: doc.token }, { token1: doc.token }],
      }).sort({ liquidityUsd: -1 }).select('dexType').lean();
      if (!primaryPool || primaryPool.dexType !== 'v4') continue;

      const result = await checkV4LpStatus(doc.token);
      if (result) {
        doc.lpStatus = result.status;
        doc.lpLockerName = result.lockerName;
        doc.lpCheckedAt = new Date();
        lpOps.push({
          updateOne: {
            filter: { chain: CHAIN, token: doc.token },
            update: { $set: { lpStatus: result.status, lpLockerName: result.lockerName, lpCheckedAt: new Date(), updatedAt: new Date() } },
          },
        });
        log(`LP status for ${doc.token}: ${result.status}${result.lockerName ? ` (${result.lockerName})` : ''}`);
      }
    } catch (err) {
      logErr(`LP status check failed for ${doc.token}`, err);
    }
  }
  if (lpOps.length > 0) {
    await TokenRisk.bulkWrite(lpOps, { ordered: false });
    log(`Updated ${lpOps.length} tokens with LP status`);
  }

  // Compute risk scores for newly created docs
  for (const doc of riskDocs) {
    const deployerProfile = doc.deployer
      ? await DeployerProfile.findOne({ chain: CHAIN, address: doc.deployer }).lean()
      : null;
    const score = await computeRiskScore(doc, deployerProfile);
    if (score > 0) {
      await TokenRisk.updateOne(
        { chain: CHAIN, token: doc.token },
        { $set: { riskScore: score } }
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Loop B: Rug Monitor (every 60s)
// ---------------------------------------------------------------------------

async function monitorRugs() {
  const ethPrice = await getEthPrice();

  // --- Part A: V2/V3 tokens with pool reserve data ---
  const reserveCandidates = await TokenRisk.find({
    chain: CHAIN,
    isRugged: false,
    peakLiquidityUsd: { $gt: 100 },
  }).select('token peakLiquidityUsd deployer hookAddress').lean();

  if (reserveCandidates.length === 0) {
    await updatePeakLiquidity(ethPrice);
  } else {
    log(`Monitoring ${reserveCandidates.length} tokens for rugs (reserve-based)...`);
  }

  let rugsDetected = 0;

  for (const candidate of reserveCandidates) {
    try {
      const pools = await Pool.find({
        chain: CHAIN,
        $or: [{ token0: candidate.token }, { token1: candidate.token }],
      }).lean();

      if (pools.length === 0) continue;

      const refPools = pools.filter(p =>
        p.token0 === WETH || p.token1 === WETH ||
        STABLES.has(p.token0) || STABLES.has(p.token1)
      );

      if (refPools.length === 0) continue;

      let totalCurrentLiq = 0;
      let allDrained = true;
      let hasAnyNonEmptyPool = false;

      for (const pool of refPools) {
        const liq = computePoolLiquidityUsd(pool, ethPrice);
        totalCurrentLiq += liq;
        if (liq >= 10) allDrained = false;

        const hasReserves = Number(pool.reserve0 || '0') > 0 || Number(pool.reserve1 || '0') > 0;
        const hasLiq = pool.liquidity && pool.liquidity !== '0';
        if (hasReserves || hasLiq || pool.liquidityUsd > 0) hasAnyNonEmptyPool = true;
      }

      const peak = candidate.peakLiquidityUsd;
      let isRug = false;

      if (hasAnyNonEmptyPool) {
        if (allDrained && peak > 100 && totalCurrentLiq < 10) {
          isRug = true;
        }
        if (!isRug && peak > 1000 && totalCurrentLiq < peak * 0.01 && totalCurrentLiq < 100) {
          isRug = true;
        }
      }

      if (isRug) {
        rugsDetected++;
        await markTokenAsRugged(candidate, refPools[0]?.address || null, peak, totalCurrentLiq);
      }
    } catch (err) {
      logErr(`Error monitoring ${candidate.token}`, err);
    }
  }

  // --- Part B: V4 tokens with NO reserve data (peakLiquidityUsd=0) ---
  // Use swap volume as proxy: V4 memecoins typically pump & rug in minutes.
  // Detect by checking for burst activity followed by silence.
  // Include ALL V4 tokens (not just hooked ones), but skip burned LP (safe).
  const v4Candidates = await TokenRisk.find({
    chain: CHAIN,
    isRugged: false,
    peakLiquidityUsd: 0,
    lpStatus: { $ne: 'burned' },
  }).select('token deployer hookAddress lpStatus').lean();

  if (v4Candidates.length > 0) {
    log(`Monitoring ${v4Candidates.length} V4 tokens for rugs (swap-based)...`);

    const now = new Date();
    const cutoff3h = new Date(now - 3 * 60 * 60 * 1000);
    const batchSize = 200;

    for (let i = 0; i < v4Candidates.length; i += batchSize) {
      const batch = v4Candidates.slice(i, i + batchSize);
      const tokenAddrs = batch.map(t => t.token);

      // Aggregate swap stats per token in one query
      const swapStats = await Swap.aggregate([
        {
          $match: {
            chain: CHAIN,
            $or: [
              { token0: { $in: tokenAddrs } },
              { token1: { $in: tokenAddrs } },
            ],
          },
        },
        {
          $group: {
            _id: {
              $cond: [{ $in: ['$token0', tokenAddrs] }, '$token0', '$token1'],
            },
            totalVolume: { $sum: '$volumeUsd' },
            swapCount: { $sum: 1 },
            firstSwapTime: { $min: '$timestamp' },
            lastSwapTime: { $max: '$timestamp' },
          },
        },
      ]);

      const statsMap = new Map(swapStats.map(s => [s._id, s]));

      for (const candidate of batch) {
        const stats = statsMap.get(candidate.token);
        if (!stats) continue;

        const activeWindowMin = (stats.lastSwapTime - stats.firstSwapTime) / 60000;
        const silentMs = now - stats.lastSwapTime;
        const silentHours = silentMs / 3600000;

        // Rug conditions for V4 (swap-based):
        // Must have real activity: > $500 volume AND >= 5 swaps
        // Then detect death via silence:
        //   - Short-lived tokens (active < 2h): dead if silent > 3h
        //   - Longer-lived tokens (active >= 2h): dead if silent > 24h
        const hadRealActivity = stats.totalVolume > 500 && stats.swapCount >= 5;
        const isShortLived = activeWindowMin < 120;
        const isDead = isShortLived ? silentHours > 3 : silentHours > 24;

        if (hadRealActivity && isDead) {
          rugsDetected++;
          const estimatedPeak = stats.totalVolume / 4;
          await TokenRisk.updateOne(
            { chain: CHAIN, token: candidate.token },
            { $set: { peakLiquidityUsd: estimatedPeak } }
          );
          await markTokenAsRugged(candidate, null, estimatedPeak, 0);
        }
      }
    }
  }

  // --- Part C: V4 LP status monitoring ---
  // Re-check LP status for unlocked V4 tokens; detect LP removal as rug
  const v4Unlocked = await TokenRisk.find({
    chain: CHAIN,
    isRugged: false,
    lpStatus: 'unlocked',
    lpCheckedAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) }, // Re-check every 5 min
  }).select('token deployer hookAddress peakLiquidityUsd').limit(50).lean();

  for (const candidate of v4Unlocked) {
    try {
      const result = await checkV4LpStatus(candidate.token);
      if (!result) continue;

      await TokenRisk.updateOne(
        { chain: CHAIN, token: candidate.token },
        { $set: { lpStatus: result.status, lpLockerName: result.lockerName, lpCheckedAt: new Date(), updatedAt: new Date() } }
      );

      // If LP NFT was burned/removed AND pool liquidity is now zero → rug
      if (result.status === 'burned' || result.status === null) {
        const pools = await Pool.find({
          chain: CHAIN, dexType: 'v4',
          $or: [{ token0: candidate.token }, { token1: candidate.token }],
        }).lean();

        const allEmpty = pools.every(p => !p.liquidity || p.liquidity === '0');
        if (allEmpty && candidate.peakLiquidityUsd > 0) {
          rugsDetected++;
          await markTokenAsRugged(candidate, pools[0]?.address || null, candidate.peakLiquidityUsd, 0);
        }
      }
    } catch (err) {
      logErr(`LP re-check failed for ${candidate.token}`, err);
    }
  }

  if (rugsDetected > 0) log(`Detected ${rugsDetected} new rugs`);

  // Also update peak liquidity for all non-rugged tokens
  await updatePeakLiquidity(ethPrice);
}

// Shared helper: mark a token as rugged + update deployer + hook stats
async function markTokenAsRugged(candidate, rugPool, peak, currentLiq) {
  await TokenRisk.updateOne(
    { chain: CHAIN, token: candidate.token },
    {
      $set: {
        isRugged: true,
        rugDetectedAt: new Date(),
        rugPool,
        riskScore: 100,
        updatedAt: new Date(),
      },
    }
  );

  // Update deployer profile
  if (candidate.deployer) {
    const profile = await DeployerProfile.findOneAndUpdate(
      { chain: CHAIN, address: candidate.deployer },
      {
        $inc: { ruggedTokens: 1 },
        $set: { lastRugAt: new Date(), updatedAt: new Date() },
      },
      { new: true }
    );

    if (profile) {
      const rugRate = profile.totalTokens > 0 ? profile.ruggedTokens / profile.totalTokens : 0;
      const isScammer = rugRate >= 0.5 && profile.totalTokens >= 3;
      await DeployerProfile.updateOne(
        { chain: CHAIN, address: candidate.deployer },
        { $set: { rugRate, isKnownScammer: isScammer } }
      );

      if (isScammer) {
        const deployerTokens = await TokenRisk.find({
          chain: CHAIN, deployer: candidate.deployer, isRugged: false,
        }).lean();
        for (const t of deployerTokens) {
          const score = await computeRiskScore(t, { ...profile, rugRate, isKnownScammer: isScammer });
          await TokenRisk.updateOne(
            { chain: CHAIN, token: t.token },
            { $set: { riskScore: score, updatedAt: new Date() } }
          );
        }
      }
    }
  }

  // Update hook rug count
  if (candidate.hookAddress && Hook) {
    try {
      await Hook.updateOne(
        { address: candidate.hookAddress, chain: CHAIN },
        { $inc: { rugCount: 1 } }
      );
      const hook = await Hook.findOne({ address: candidate.hookAddress, chain: CHAIN }).lean();
      if (hook && hook.tokenCount > 0) {
        await Hook.updateOne(
          { address: candidate.hookAddress, chain: CHAIN },
          { $set: { rugPercentage: (hook.rugCount / hook.tokenCount) * 100 } }
        );
      }
    } catch {}
  }

  log(`RUG DETECTED: ${candidate.token} (peak: $${Math.round(peak)}, current: $${Math.round(currentLiq)})`);
}

async function updatePeakLiquidity(ethPrice) {
  // Update peakLiquidityUsd for tokens where current > peak
  const nonRugged = await TokenRisk.find({
    chain: CHAIN,
    isRugged: false,
  }).select('token peakLiquidityUsd').lean();

  if (nonRugged.length === 0) return;

  // Process in batches
  const batchSize = 100;
  for (let i = 0; i < nonRugged.length; i += batchSize) {
    const batch = nonRugged.slice(i, i + batchSize);
    const tokenAddrs = batch.map(t => t.token);

    // Get all pools for these tokens at once
    const pools = await Pool.find({
      chain: CHAIN,
      $or: [
        { token0: { $in: tokenAddrs } },
        { token1: { $in: tokenAddrs } },
      ],
    }).lean();

    // Group pools by token
    const poolsByToken = new Map();
    for (const pool of pools) {
      for (const addr of tokenAddrs) {
        if (pool.token0 === addr || pool.token1 === addr) {
          if (!poolsByToken.has(addr)) poolsByToken.set(addr, []);
          poolsByToken.get(addr).push(pool);
        }
      }
    }

    const ops = [];
    for (const risk of batch) {
      const tokenPools = poolsByToken.get(risk.token) || [];
      let totalLiq = 0;
      for (const pool of tokenPools) {
        const isRef = pool.token0 === WETH || pool.token1 === WETH ||
                      STABLES.has(pool.token0) || STABLES.has(pool.token1);
        if (isRef) totalLiq += computePoolLiquidityUsd(pool, ethPrice);
      }

      if (totalLiq > risk.peakLiquidityUsd) {
        ops.push({
          updateOne: {
            filter: { chain: CHAIN, token: risk.token },
            update: { $set: { peakLiquidityUsd: totalLiq, updatedAt: new Date() } },
          },
        });
      }
    }

    if (ops.length > 0) {
      await TokenRisk.bulkWrite(ops, { ordered: false });
    }
  }
}

// ---------------------------------------------------------------------------
// Loop C: Backfill (runs once at startup)
// ---------------------------------------------------------------------------

async function backfill() {
  const stateKey = { chain: CHAIN, stage: 'rugDetector' };
  let state = await IndexerState.findOne(stateKey).lean();

  if (state && state.lastBlock === -1) {
    log('Backfill already completed, skipping');
    return;
  }

  const processedTokens = await TokenRisk.find({ chain: CHAIN }).distinct('token');
  const processedSet = new Set(processedTokens);

  const allTokens = await Token.find({
    chain: CHAIN,
    isReference: false,
  }).select('address firstSeenBlock').lean();

  const unprocessed = allTokens.filter(t => !processedSet.has(t.address));

  if (unprocessed.length === 0) {
    log('No tokens to backfill');
    await IndexerState.updateOne(stateKey, {
      $set: { lastBlock: -1, eventsProcessed: allTokens.length, updatedAt: new Date() },
    }, { upsert: true });
    return;
  }

  log(`Backfilling ${unprocessed.length} tokens...`);

  let processed = 0;
  const batchSize = 50;

  for (let i = 0; i < unprocessed.length; i += batchSize) {
    const batch = unprocessed.slice(i, i + batchSize);
    const riskDocs = [];
    const deployerUpdates = new Map();

    // Process bytecode in parallel (10 concurrent)
    const codeResults = [];
    for (let j = 0; j < batch.length; j += 10) {
      const chunk = batch.slice(j, j + 10);
      const results = await Promise.allSettled(
        chunk.map(async (token) => {
          try {
            const code = await provider.getCode(token.address);
            return { address: token.address, code };
          } catch {
            return { address: token.address, code: null };
          }
        })
      );
      codeResults.push(...results.map(r => r.status === 'fulfilled' ? r.value : null).filter(Boolean));
    }

    // Process deployers in parallel (10 concurrent)
    const deployerResults = [];
    for (let j = 0; j < batch.length; j += 10) {
      const chunk = batch.slice(j, j + 10);
      const results = await Promise.allSettled(
        chunk.map(async (token) => {
          const deployer = await findDeployer(token.address, token.firstSeenBlock);
          return { address: token.address, deployer };
        })
      );
      deployerResults.push(...results.map(r => r.status === 'fulfilled' ? r.value : null).filter(Boolean));
    }

    const codeMap = new Map(codeResults.map(r => [r.address, r.code]));
    const deployerMap = new Map(deployerResults.map(r => [r.address, r.deployer]));

    for (const token of batch) {
      const code = codeMap.get(token.address);
      let bytecodeHash = null;
      let bytecodeSize = 0;
      if (code && code !== '0x') {
        bytecodeHash = stripBytecodeData(code);
        bytecodeSize = (code.length - 2) / 2;
      }

      const deployer = deployerMap.get(token.address) || null;

      // Check for V4 hook
      let hookData = {};
      const v4Pool = await Pool.findOne({
        chain: CHAIN,
        $or: [{ token0: token.address }, { token1: token.address }],
        dexType: 'v4',
        hooks: { $ne: null },
      }).select('hooks').lean();

      if (v4Pool?.hooks && v4Pool.hooks !== '0x0000000000000000000000000000000000000000') {
        const hookResult = await analyzeHookForToken(v4Pool.hooks);
        if (hookResult) hookData = hookResult;
      }

      riskDocs.push({
        chain: CHAIN,
        token: token.address,
        deployer,
        bytecodeHash,
        bytecodeSize,
        isRugged: false,
        peakLiquidityUsd: 0,
        riskScore: 0,
        ...hookData,
        processedAt: new Date(),
        updatedAt: new Date(),
      });

      if (deployer) {
        if (!deployerUpdates.has(deployer)) deployerUpdates.set(deployer, []);
        deployerUpdates.get(deployer).push(token.address);
      }
    }

    // Bulk upsert
    if (riskDocs.length > 0) {
      const ops = riskDocs.map(doc => ({
        updateOne: {
          filter: { chain: doc.chain, token: doc.token },
          update: { $set: doc },
          upsert: true,
        },
      }));
      await TokenRisk.bulkWrite(ops, { ordered: false });
    }

    // Update deployer profiles
    for (const [deployer, tokens] of deployerUpdates) {
      await DeployerProfile.updateOne(
        { chain: CHAIN, address: deployer },
        {
          $inc: { totalTokens: tokens.length },
          $addToSet: { tokens: { $each: tokens } },
          $set: { updatedAt: new Date() },
        },
        { upsert: true }
      );
    }

    processed += batch.length;
    log(`Backfill progress: ${processed}/${unprocessed.length}`);

    // Save progress
    await IndexerState.updateOne(stateKey, {
      $set: { lastBlock: processed, targetBlock: unprocessed.length, eventsProcessed: processed, updatedAt: new Date() },
    }, { upsert: true });

    // Throttle to avoid RPC overload
    if (i + batchSize < unprocessed.length) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  // Mark backfill complete
  await IndexerState.updateOne(stateKey, {
    $set: { lastBlock: -1, eventsProcessed: processed, updatedAt: new Date() },
  }, { upsert: true });

  log(`Backfill complete: ${processed} tokens processed`);

  // Now compute risk scores for all backfilled tokens
  log('Computing risk scores...');
  const allRisks = await TokenRisk.find({ chain: CHAIN, riskScore: 0, isRugged: false }).lean();
  let scoreUpdates = 0;

  for (let i = 0; i < allRisks.length; i += 50) {
    const batch = allRisks.slice(i, i + 50);
    const ops = [];

    for (const risk of batch) {
      const deployerProfile = risk.deployer
        ? await DeployerProfile.findOne({ chain: CHAIN, address: risk.deployer }).lean()
        : null;
      const score = await computeRiskScore(risk, deployerProfile);
      if (score > 0) {
        ops.push({
          updateOne: {
            filter: { chain: CHAIN, token: risk.token },
            update: { $set: { riskScore: score, updatedAt: new Date() } },
          },
        });
        scoreUpdates++;
      }
    }

    if (ops.length > 0) {
      await TokenRisk.bulkWrite(ops, { ordered: false });
    }
  }

  log(`Risk scores computed: ${scoreUpdates} tokens scored`);
}

// ---------------------------------------------------------------------------
// Loop D: Honeypot Backfill (runs once after startup backfill)
// ---------------------------------------------------------------------------

async function honeypotBackfill() {
  const stateKey = { chain: CHAIN, stage: 'honeypotBackfill' };
  let state = await IndexerState.findOne(stateKey).lean();

  if (state && state.lastBlock === -1) {
    log('Honeypot backfill already completed, skipping');
    return;
  }

  // Clean up false positives from previous broken run (buy_failed with null taxes = bad test, not real honeypot)
  const cleanup = await TokenRisk.updateMany(
    {
      chain: CHAIN,
      isHoneypot: true,
      honeypotReason: 'buy_failed',
      buyTax: null,
      sellTax: null,
    },
    {
      $set: { isHoneypot: false, honeypotReason: null, honeypotTestedAt: null, riskScore: 0, updatedAt: new Date() },
    }
  );
  if (cleanup.modifiedCount > 0) {
    log(`Cleaned up ${cleanup.modifiedCount} false positive honeypot flags from previous run`);
  }

  // Find all TokenRisk docs without honeypot test that have a V2 pool
  const untested = await TokenRisk.find({
    chain: CHAIN,
    honeypotTestedAt: null,
    isRugged: false,
  }).select('token bytecodeHash').lean();

  if (untested.length === 0) {
    log('No tokens to honeypot-backfill');
    await IndexerState.updateOne(stateKey, {
      $set: { lastBlock: -1, eventsProcessed: 0, updatedAt: new Date() },
    }, { upsert: true });
    return;
  }

  // Filter to only tokens with V2 pools that have real liquidity (non-zero reserves)
  const v2Tokens = [];
  const batchCheckSize = 200;
  for (let i = 0; i < untested.length; i += batchCheckSize) {
    const batch = untested.slice(i, i + batchCheckSize);
    const tokenAddrs = batch.map(t => t.token);
    const v2Pools = await Pool.find({
      chain: CHAIN,
      $or: [
        { token0: { $in: tokenAddrs } },
        { token1: { $in: tokenAddrs } },
      ],
      dexType: 'v2',
      // Only pools with actual reserves — skip dead/unlaunched pools
      reserve0: { $exists: true, $nin: [null, '0', 0] },
      reserve1: { $exists: true, $nin: [null, '0', 0] },
    }).select('token0 token1').lean();

    const v2Set = new Set();
    for (const p of v2Pools) {
      v2Set.add(p.token0);
      v2Set.add(p.token1);
    }
    for (const t of batch) {
      if (v2Set.has(t.token)) v2Tokens.push(t);
    }
  }

  if (v2Tokens.length === 0) {
    log('No V2 tokens to honeypot-backfill');
    await IndexerState.updateOne(stateKey, {
      $set: { lastBlock: -1, eventsProcessed: 0, updatedAt: new Date() },
    }, { upsert: true });
    return;
  }

  log(`Honeypot backfilling ${v2Tokens.length} V2 tokens...`);
  let processed = 0;
  const batchSize = 20; // 3 RPC calls each = 60 calls per batch

  for (let i = 0; i < v2Tokens.length; i += batchSize) {
    const batch = v2Tokens.slice(i, i + batchSize);

    // Process 5 at a time within the batch
    const ops = [];
    for (let j = 0; j < batch.length; j += 5) {
      const chunk = batch.slice(j, j + 5);
      const results = await Promise.allSettled(
        chunk.map(async (doc) => {
          const hpResult = await testHoneypot(doc.token);
          return { token: doc.token, bytecodeHash: doc.bytecodeHash, hpResult };
        })
      );

      for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        const { token, hpResult } = r.value;

        if (hpResult) {
          const { isHoneypot, honeypotReason } = classifyHoneypot(hpResult);
          ops.push({
            updateOne: {
              filter: { chain: CHAIN, token },
              update: {
                $set: {
                  buyTax: hpResult.buyTax,
                  sellTax: hpResult.sellTax,
                  isHoneypot,
                  honeypotReason,
                  honeypotTestedAt: new Date(),
                  updatedAt: new Date(),
                },
              },
            },
          });
          if (isHoneypot) log(`HONEYPOT (backfill): ${token} (${honeypotReason}, buy: ${hpResult.buyTax}%, sell: ${hpResult.sellTax}%)`);
        } else {
          // No V2 pool found by on-chain contract, mark as tested with null taxes
          ops.push({
            updateOne: {
              filter: { chain: CHAIN, token },
              update: { $set: { honeypotTestedAt: new Date(), updatedAt: new Date() } },
            },
          });
        }
      }
    }

    if (ops.length > 0) {
      await TokenRisk.bulkWrite(ops, { ordered: false });
    }

    processed += batch.length;
    if (processed % 100 === 0 || processed === v2Tokens.length) {
      log(`Honeypot backfill progress: ${processed}/${v2Tokens.length}`);
    }

    await IndexerState.updateOne(stateKey, {
      $set: { lastBlock: processed, targetBlock: v2Tokens.length, eventsProcessed: processed, updatedAt: new Date() },
    }, { upsert: true });

    if (i + batchSize < v2Tokens.length) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  // Bytecode family detection pass over all backfilled data
  log('Running bytecode family honeypot detection...');
  const allHashes = await TokenRisk.aggregate([
    { $match: { chain: CHAIN, bytecodeHash: { $ne: null }, honeypotTestedAt: { $ne: null } } },
    { $group: {
      _id: '$bytecodeHash',
      total: { $sum: 1 },
      hpCount: { $sum: { $cond: ['$isHoneypot', 1, 0] } },
    }},
    { $match: { total: { $gte: 3 } } },
  ]);

  let familyFlagged = 0;
  for (const h of allHashes) {
    if ((h.hpCount / h.total) > 0.5) {
      const result = await TokenRisk.updateMany(
        { chain: CHAIN, bytecodeHash: h._id, honeypotTestedAt: null, isHoneypot: false },
        { $set: { isHoneypot: true, honeypotReason: 'bytecode_family', updatedAt: new Date() } }
      );
      familyFlagged += result.modifiedCount;
    }
  }
  if (familyFlagged > 0) log(`Bytecode family detection flagged ${familyFlagged} additional tokens`);

  // Recompute risk scores for all honeypot-affected tokens
  log('Recomputing risk scores for honeypot tokens...');
  const hpTokens = await TokenRisk.find({
    chain: CHAIN,
    isRugged: false,
    $or: [
      { isHoneypot: true },
      { sellTax: { $gt: 20 } },
    ],
  }).lean();

  const scoreOps = [];
  for (const risk of hpTokens) {
    const deployerProfile = risk.deployer
      ? await DeployerProfile.findOne({ chain: CHAIN, address: risk.deployer }).lean()
      : null;
    const score = await computeRiskScore(risk, deployerProfile);
    if (score !== risk.riskScore) {
      scoreOps.push({
        updateOne: {
          filter: { chain: CHAIN, token: risk.token },
          update: { $set: { riskScore: score, updatedAt: new Date() } },
        },
      });
    }
  }
  if (scoreOps.length > 0) {
    await TokenRisk.bulkWrite(scoreOps, { ordered: false });
    log(`Updated risk scores for ${scoreOps.length} tokens`);
  }

  // Mark complete
  await IndexerState.updateOne(stateKey, {
    $set: { lastBlock: -1, eventsProcessed: processed, updatedAt: new Date() },
  }, { upsert: true });

  log(`Honeypot backfill complete: ${processed} tokens tested, ${familyFlagged} family-flagged`);
}

// ---------------------------------------------------------------------------
// Loop E: LP Status Backfill (runs once after startup)
// ---------------------------------------------------------------------------

async function lpStatusBackfill() {
  const stateKey = { chain: CHAIN, stage: 'lpStatusBackfill' };
  let state = await IndexerState.findOne(stateKey).lean();

  if (state && state.lastBlock === -1) {
    log('LP status backfill already completed, skipping');
    return;
  }

  // Find TokenRisk docs with no LP status that have V4 pools
  const unchecked = await TokenRisk.find({
    chain: CHAIN, lpStatus: null, lpCheckedAt: null, isRugged: false,
  }).select('token').lean();

  if (unchecked.length === 0) {
    log('No tokens to LP-status-backfill');
    await IndexerState.updateOne(stateKey, {
      $set: { lastBlock: -1, eventsProcessed: 0, updatedAt: new Date() },
    }, { upsert: true });
    return;
  }

  // Filter to tokens whose PRIMARY pool (highest liquidity) is V4
  const v4Tokens = [];
  const batchCheckSize = 200;
  for (let i = 0; i < unchecked.length; i += batchCheckSize) {
    const batch = unchecked.slice(i, i + batchCheckSize);
    const tokenAddrs = batch.map(t => t.token);
    const allPools = await Pool.find({
      chain: CHAIN,
      $or: [
        { token0: { $in: tokenAddrs } },
        { token1: { $in: tokenAddrs } },
      ],
    }).select('token0 token1 dexType liquidityUsd').sort({ liquidityUsd: -1 }).lean();

    // For each token, find its primary (highest liq) pool
    const primaryPoolType = {};
    for (const p of allPools) {
      for (const addr of [p.token0, p.token1]) {
        if (!primaryPoolType[addr] && tokenAddrs.includes(addr)) {
          primaryPoolType[addr] = p.dexType;
        }
      }
    }
    for (const t of batch) {
      if (primaryPoolType[t.token] === 'v4') v4Tokens.push(t);
    }
  }

  if (v4Tokens.length === 0) {
    log('No V4 tokens to LP-status-backfill');
    await IndexerState.updateOne(stateKey, {
      $set: { lastBlock: -1, eventsProcessed: 0, updatedAt: new Date() },
    }, { upsert: true });
    return;
  }

  log(`LP status backfilling ${v4Tokens.length} V4 tokens...`);
  let processed = 0;
  const batchSize = 10;

  for (let i = 0; i < v4Tokens.length; i += batchSize) {
    const batch = v4Tokens.slice(i, i + batchSize);
    const ops = [];

    for (const doc of batch) {
      try {
        const result = await checkV4LpStatus(doc.token);
        const setFields = { lpCheckedAt: new Date(), updatedAt: new Date() };
        if (result) {
          setFields.lpStatus = result.status;
          setFields.lpLockerName = result.lockerName;
        }
        ops.push({
          updateOne: {
            filter: { chain: CHAIN, token: doc.token },
            update: { $set: setFields },
          },
        });
      } catch (err) {
        logErr(`LP status backfill failed for ${doc.token}`, err);
      }
    }

    if (ops.length > 0) {
      await TokenRisk.bulkWrite(ops, { ordered: false });
    }

    processed += batch.length;
    if (processed % 50 === 0 || processed === v4Tokens.length) {
      log(`LP status backfill progress: ${processed}/${v4Tokens.length}`);
    }

    if (i + batchSize < v4Tokens.length) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  // Recompute risk scores for tokens with unlocked LP
  const unlockedTokens = await TokenRisk.find({
    chain: CHAIN, lpStatus: 'unlocked', isRugged: false,
  }).lean();

  const scoreOps = [];
  for (const risk of unlockedTokens) {
    const deployerProfile = risk.deployer
      ? await DeployerProfile.findOne({ chain: CHAIN, address: risk.deployer }).lean()
      : null;
    const score = await computeRiskScore(risk, deployerProfile);
    if (score !== risk.riskScore) {
      scoreOps.push({
        updateOne: {
          filter: { chain: CHAIN, token: risk.token },
          update: { $set: { riskScore: score, updatedAt: new Date() } },
        },
      });
    }
  }
  if (scoreOps.length > 0) {
    await TokenRisk.bulkWrite(scoreOps, { ordered: false });
    log(`Updated risk scores for ${scoreOps.length} LP-unlocked tokens`);
  }

  await IndexerState.updateOne(stateKey, {
    $set: { lastBlock: -1, eventsProcessed: processed, updatedAt: new Date() },
  }, { upsert: true });

  log(`LP status backfill complete: ${processed} tokens checked`);
}

// ---------------------------------------------------------------------------
// Main loop orchestrator
// ---------------------------------------------------------------------------

let running = false;

async function runNewTokenLoop() {
  if (running) return;
  try {
    await processNewTokens();
  } catch (err) {
    logErr('New token processor error', err);
  }
}

async function runRugMonitorLoop() {
  try {
    await monitorRugs();
  } catch (err) {
    logErr('Rug monitor error', err);
  }
}

async function main() {
  log('Starting rug detector worker...');

  await mongoose.connect(MONGODB_URI);
  log(`Connected to MongoDB: ${MONGODB_URI}`);

  // Run backfills first
  await backfill();
  await honeypotBackfill();
  await lpStatusBackfill();

  // Start periodic loops
  log('Starting monitoring loops...');

  // New token processor every 30s
  setInterval(runNewTokenLoop, 30000);
  runNewTokenLoop();

  // Rug monitor every 60s
  setInterval(runRugMonitorLoop, 60000);
  setTimeout(runRugMonitorLoop, 5000); // Delay first run by 5s to avoid overlap with new token processor
}

main().catch(err => {
  logErr('Fatal error', err);
  process.exit(1);
});
