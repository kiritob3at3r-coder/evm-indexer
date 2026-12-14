require('dotenv').config();

const CHAINS = {
  ethereum: {
    name: 'ethereum',
    rpcUrl: process.env.RPC_URL || 'http://78.46.80.172:8545',
    startBlock: parseInt(process.env.START_BLOCK) || 21079565,
    batchSize: parseInt(process.env.BATCH_SIZE) || 2000,
    blockTime: 12000, // 12 seconds
    weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    referenceTokens: {
      '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2': { symbol: 'WETH', decimals: 18 },
      '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48': { symbol: 'USDC', decimals: 6 },
      '0xdAC17F958D2ee523a2206206994597C13D831ec7': { symbol: 'USDT', decimals: 6 },
      '0x6B175474E89094C44Da98b954EedeAC495271d0F': { symbol: 'DAI', decimals: 18 },
    },
    // Key reference pool: USDC/WETH 0.05% on Uniswap V3
    ethUsdPool: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640',
    v4PoolManager: '0x000000000004444c5dc75cB358380D2e3dE08A90',
    factories: {
      // Uniswap
      '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f': { name: 'uniswap', type: 'v2' },
      '0x1F98431c8aD98523631AE4a59f267346ea31F984': { name: 'uniswap', type: 'v3' },
      // Sushiswap
      '0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac': { name: 'sushiswap', type: 'v2' },
      // Pancakeswap
      '0x1097053Fd2ea711dad45caCcc45EfF7548fCB362': { name: 'pancakeswap', type: 'v2' },
      '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865': { name: 'pancakeswap', type: 'v3' },
    },
  },
};

const EVENT_TOPICS = {
  V2_PAIR_CREATED: '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9',
  V3_POOL_CREATED: '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118',
  V4_INITIALIZE:   '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438',
  V2_SWAP:         '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822',
  V3_SWAP:         '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67',
  V4_SWAP:         '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f',
  V2_SYNC:         '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1',
  ERC20_TRANSFER:  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
};

// Topics grouped by stage
const POOL_TOPICS = [
  EVENT_TOPICS.V2_PAIR_CREATED,
  EVENT_TOPICS.V3_POOL_CREATED,
  EVENT_TOPICS.V4_INITIALIZE,
];

const SWAP_TOPICS = [
  EVENT_TOPICS.V2_SWAP,
  EVENT_TOPICS.V3_SWAP,
  EVENT_TOPICS.V4_SWAP,
  EVENT_TOPICS.V2_SYNC,
];

const TRANSFER_TOPICS = [
  EVENT_TOPICS.ERC20_TRANSFER,
];

const chainName = process.env.CHAIN || 'ethereum';
const chainConfig = CHAINS[chainName];
if (!chainConfig) throw new Error(`Unknown chain: ${chainName}`);

module.exports = {
  chainConfig,
  chainName,
  EVENT_TOPICS,
  POOL_TOPICS,
  SWAP_TOPICS,
  TRANSFER_TOPICS,
  MONGODB_URI: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/evmIndexer',
};
