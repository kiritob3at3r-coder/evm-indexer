const { ethers } = require('ethers');
const { provider } = require('./rpc');

// Multicall3 deployed at the same address on all EVM chains
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

const MULTICALL_ABI = [
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])',
];

const ERC20_IFACE = new ethers.Interface([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
]);

/**
 * Fetch token metadata (name, symbol, decimals, totalSupply) for a batch of addresses.
 * Returns a map: address -> { name, symbol, decimals, totalSupply }
 */
async function batchTokenMetadata(tokenAddresses) {
  if (tokenAddresses.length === 0) return {};

  const multicall = new ethers.Contract(MULTICALL3, MULTICALL_ABI, provider);
  const results = {};

  // Process in chunks to avoid gas limits
  const CHUNK_SIZE = 50; // 50 tokens × 4 calls = 200 calls per multicall
  for (let i = 0; i < tokenAddresses.length; i += CHUNK_SIZE) {
    const chunk = tokenAddresses.slice(i, i + CHUNK_SIZE);
    const calls = [];

    for (const addr of chunk) {
      calls.push(
        { target: addr, allowFailure: true, callData: ERC20_IFACE.encodeFunctionData('name') },
        { target: addr, allowFailure: true, callData: ERC20_IFACE.encodeFunctionData('symbol') },
        { target: addr, allowFailure: true, callData: ERC20_IFACE.encodeFunctionData('decimals') },
        { target: addr, allowFailure: true, callData: ERC20_IFACE.encodeFunctionData('totalSupply') },
      );
    }

    try {
      const responses = await multicall.aggregate3(calls);

      for (let j = 0; j < chunk.length; j++) {
        const addr = chunk[j].toLowerCase();
        const base = j * 4;
        const meta = { name: '', symbol: '', decimals: 18, totalSupply: '0' };

        try {
          if (responses[base].success) {
            // Some tokens return bytes32 instead of string for name
            meta.name = decodeStringOrBytes32(responses[base].returnData);
          }
        } catch {}

        try {
          if (responses[base + 1].success) {
            meta.symbol = decodeStringOrBytes32(responses[base + 1].returnData);
          }
        } catch {}

        try {
          if (responses[base + 2].success) {
            const [dec] = ERC20_IFACE.decodeFunctionResult('decimals', responses[base + 2].returnData);
            meta.decimals = Number(dec);
          }
        } catch {}

        try {
          if (responses[base + 3].success) {
            const [supply] = ERC20_IFACE.decodeFunctionResult('totalSupply', responses[base + 3].returnData);
            meta.totalSupply = supply.toString();
          }
        } catch {}

        results[addr] = meta;
      }
    } catch (err) {
      console.warn(`[Multicall] Batch failed for chunk at index ${i}: ${err.message.slice(0, 100)}`);
      // Fallback: mark all tokens in this chunk with defaults
      for (const addr of chunk) {
        results[addr.toLowerCase()] = { name: '', symbol: '', decimals: 18, totalSupply: '0' };
      }
    }
  }

  return results;
}

/**
 * Decode a return value that might be string or bytes32.
 * Some old tokens (like MKR) return name/symbol as bytes32.
 */
function decodeStringOrBytes32(data) {
  try {
    const [str] = ERC20_IFACE.decodeFunctionResult('name', data);
    if (str && str.length > 0) return str;
  } catch {}

  // Try bytes32 decode
  try {
    const decoded = ethers.AbiCoder.defaultAbiCoder().decode(['bytes32'], data);
    const str = ethers.toUtf8String(decoded[0]).replace(/\0/g, '');
    if (str.length > 0) return str;
  } catch {}

  return '';
}

const POOL_IFACE = new ethers.Interface([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
]);

/**
 * Fetch token0, token1, and fee for a batch of pool/pair contract addresses.
 * Returns a map: address -> { token0, token1, fee (null if V2) }
 */
async function batchPoolTokens(poolAddresses) {
  if (poolAddresses.length === 0) return {};

  const multicall = new ethers.Contract(MULTICALL3, MULTICALL_ABI, provider);
  const results = {};

  const CHUNK_SIZE = 100; // 100 pools × 3 calls = 300 calls
  for (let i = 0; i < poolAddresses.length; i += CHUNK_SIZE) {
    const chunk = poolAddresses.slice(i, i + CHUNK_SIZE);
    const calls = [];

    for (const addr of chunk) {
      calls.push(
        { target: addr, allowFailure: true, callData: POOL_IFACE.encodeFunctionData('token0') },
        { target: addr, allowFailure: true, callData: POOL_IFACE.encodeFunctionData('token1') },
        { target: addr, allowFailure: true, callData: POOL_IFACE.encodeFunctionData('fee') },
      );
    }

    try {
      const responses = await multicall.aggregate3(calls);

      for (let j = 0; j < chunk.length; j++) {
        const addr = chunk[j].toLowerCase();
        const base = j * 3;
        const data = { token0: null, token1: null, fee: null };

        try {
          if (responses[base].success) {
            const [t0] = POOL_IFACE.decodeFunctionResult('token0', responses[base].returnData);
            data.token0 = t0.toLowerCase();
          }
        } catch {}

        try {
          if (responses[base + 1].success) {
            const [t1] = POOL_IFACE.decodeFunctionResult('token1', responses[base + 1].returnData);
            data.token1 = t1.toLowerCase();
          }
        } catch {}

        try {
          if (responses[base + 2].success) {
            const [f] = POOL_IFACE.decodeFunctionResult('fee', responses[base + 2].returnData);
            data.fee = Number(f);
          }
        } catch {}

        results[addr] = data;
      }
    } catch (err) {
      console.warn(`[Multicall] Pool batch failed at index ${i}: ${err.message.slice(0, 100)}`);
    }
  }

  return results;
}

module.exports = { batchTokenMetadata, batchPoolTokens };
