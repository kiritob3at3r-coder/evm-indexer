const { ethers } = require('ethers');
const { EVENT_TOPICS } = require('../config');

// ABI fragments for decoding
const V2_PAIR_CREATED_ABI = ['event PairCreated(address indexed token0, address indexed token1, address pair, uint256)'];
const V3_POOL_CREATED_ABI = ['event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)'];
const V4_INITIALIZE_ABI  = ['event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)'];

const V2_SWAP_ABI = ['event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)'];
const V3_SWAP_ABI = ['event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)'];
const V4_SWAP_ABI = ['event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)'];

const V2_SYNC_ABI = ['event Sync(uint112 reserve0, uint112 reserve1)'];
const ERC20_TRANSFER_ABI = ['event Transfer(address indexed from, address indexed to, uint256 value)'];

const ifaces = {
  v2PairCreated: new ethers.Interface(V2_PAIR_CREATED_ABI),
  v3PoolCreated: new ethers.Interface(V3_POOL_CREATED_ABI),
  v4Initialize:  new ethers.Interface(V4_INITIALIZE_ABI),
  v2Swap:        new ethers.Interface(V2_SWAP_ABI),
  v3Swap:        new ethers.Interface(V3_SWAP_ABI),
  v4Swap:        new ethers.Interface(V4_SWAP_ABI),
  v2Sync:        new ethers.Interface(V2_SYNC_ABI),
  erc20Transfer: new ethers.Interface(ERC20_TRANSFER_ABI),
};

/**
 * Decode a raw log based on its topic0.
 * Returns { type, data } or null if unrecognized.
 */
function decodeLog(log) {
  const topic0 = log.topics[0];

  try {
    switch (topic0) {
      case EVENT_TOPICS.V2_PAIR_CREATED: {
        const parsed = ifaces.v2PairCreated.parseLog({ topics: log.topics, data: log.data });
        return {
          type: 'v2PairCreated',
          data: {
            token0: parsed.args.token0.toLowerCase(),
            token1: parsed.args.token1.toLowerCase(),
            pair: parsed.args.pair.toLowerCase(),
          },
        };
      }

      case EVENT_TOPICS.V3_POOL_CREATED: {
        const parsed = ifaces.v3PoolCreated.parseLog({ topics: log.topics, data: log.data });
        return {
          type: 'v3PoolCreated',
          data: {
            token0: parsed.args.token0.toLowerCase(),
            token1: parsed.args.token1.toLowerCase(),
            fee: Number(parsed.args.fee),
            tickSpacing: Number(parsed.args.tickSpacing),
            pool: parsed.args.pool.toLowerCase(),
          },
        };
      }

      case EVENT_TOPICS.V4_INITIALIZE: {
        const parsed = ifaces.v4Initialize.parseLog({ topics: log.topics, data: log.data });
        return {
          type: 'v4Initialize',
          data: {
            poolId: parsed.args.id,
            currency0: parsed.args.currency0.toLowerCase(),
            currency1: parsed.args.currency1.toLowerCase(),
            fee: Number(parsed.args.fee),
            tickSpacing: Number(parsed.args.tickSpacing),
            hooks: parsed.args.hooks.toLowerCase(),
            sqrtPriceX96: parsed.args.sqrtPriceX96.toString(),
            tick: Number(parsed.args.tick),
          },
        };
      }

      case EVENT_TOPICS.V2_SWAP: {
        const parsed = ifaces.v2Swap.parseLog({ topics: log.topics, data: log.data });
        return {
          type: 'v2Swap',
          data: {
            sender: parsed.args.sender.toLowerCase(),
            amount0In: parsed.args.amount0In.toString(),
            amount1In: parsed.args.amount1In.toString(),
            amount0Out: parsed.args.amount0Out.toString(),
            amount1Out: parsed.args.amount1Out.toString(),
            to: parsed.args.to.toLowerCase(),
          },
        };
      }

      case EVENT_TOPICS.V3_SWAP: {
        const parsed = ifaces.v3Swap.parseLog({ topics: log.topics, data: log.data });
        return {
          type: 'v3Swap',
          data: {
            sender: parsed.args.sender.toLowerCase(),
            recipient: parsed.args.recipient.toLowerCase(),
            amount0: parsed.args.amount0.toString(),
            amount1: parsed.args.amount1.toString(),
            sqrtPriceX96: parsed.args.sqrtPriceX96.toString(),
            liquidity: parsed.args.liquidity.toString(),
            tick: Number(parsed.args.tick),
          },
        };
      }

      case EVENT_TOPICS.V4_SWAP: {
        const parsed = ifaces.v4Swap.parseLog({ topics: log.topics, data: log.data });
        return {
          type: 'v4Swap',
          data: {
            poolId: parsed.args.id,
            sender: parsed.args.sender.toLowerCase(),
            amount0: parsed.args.amount0.toString(),
            amount1: parsed.args.amount1.toString(),
            sqrtPriceX96: parsed.args.sqrtPriceX96.toString(),
            liquidity: parsed.args.liquidity.toString(),
            tick: Number(parsed.args.tick),
            fee: Number(parsed.args.fee),
          },
        };
      }

      case EVENT_TOPICS.V2_SYNC: {
        const parsed = ifaces.v2Sync.parseLog({ topics: log.topics, data: log.data });
        return {
          type: 'v2Sync',
          data: {
            reserve0: parsed.args.reserve0.toString(),
            reserve1: parsed.args.reserve1.toString(),
          },
        };
      }

      case EVENT_TOPICS.ERC20_TRANSFER: {
        const parsed = ifaces.erc20Transfer.parseLog({ topics: log.topics, data: log.data });
        return {
          type: 'erc20Transfer',
          data: {
            from: parsed.args.from.toLowerCase(),
            to: parsed.args.to.toLowerCase(),
            value: parsed.args.value.toString(),
          },
        };
      }

      default:
        return null;
    }
  } catch (err) {
    // Some logs may not match expected ABI (proxy contracts, etc.)
    return null;
  }
}

module.exports = { decodeLog };
