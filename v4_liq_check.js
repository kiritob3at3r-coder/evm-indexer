const { ethers } = require("/home/arisedev/evmIndexer/node_modules/ethers");
const provider = new ethers.JsonRpcProvider(process.env.ETH_RPC || "http://127.0.0.1:8545");
const V4_POS_MANAGER = "0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e";
const Pool = require("/home/arisedev/evmIndexer/src/db/models/Pool");
const mongoose = require("mongoose");

const DEAD_ADDRESSES = [
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
  "0x0000000000000000000000000000000000000001",
  "0xdead000000000000000000000000000000000000",
];

mongoose.connect("mongodb://127.0.0.1:27017/evmIndexer").then(async () => {
  const token = "0x0cdb0458285a2f0966196f5f863f22f3cd4d6954";
  const pools = await Pool.find({ chain: "ethereum", dexType: "v4", $or: [{ token0: token }, { token1: token }] }).lean();

  console.log("V4 pools:", pools.length);
  const pool = pools.find(p => p.liquidity && p.liquidity !== "0");
  if (!pool) { console.log("No active V4 pool"); process.exit(0); }
  console.log("Active pool:", pool.address.slice(0, 20), "block:", pool.createdBlock, "fee:", pool.fee);

  // Search for ERC721 mint events (Transfer from 0x0) on PositionManager
  const transferTopic = ethers.id("Transfer(address,address,uint256)");
  const zeroAddr = ethers.zeroPadValue("0x0000000000000000000000000000000000000000", 32);

  const fromBlock = pool.createdBlock;
  const toBlock = pool.createdBlock + 50;
  console.log("Searching mint events block", fromBlock, "to", toBlock);

  const logs = await provider.getLogs({
    address: V4_POS_MANAGER,
    topics: [transferTopic, zeroAddr],
    fromBlock,
    toBlock,
  });

  console.log("Found", logs.length, "mint events");

  const posContract = new ethers.Contract(V4_POS_MANAGER, [
    "function ownerOf(uint256) view returns (address)",
    "function getPositionLiquidity(uint256 tokenId) view returns (uint128)",
  ], provider);

  for (const log of logs.slice(0, 15)) {
    const tokenId = BigInt(log.topics[3]);
    const mintedTo = "0x" + log.topics[2].slice(26);
    try {
      const owner = await posContract.ownerOf(tokenId);
      let liq = "?";
      try { liq = (await posContract.getPositionLiquidity(tokenId)).toString(); } catch {}
      const isDead = DEAD_ADDRESSES.includes(owner.toLowerCase());
      const isContract = (await provider.getCode(owner)) !== "0x";
      console.log(`ID:${tokenId} | minted:${mintedTo.slice(0,10)} | owner:${owner.slice(0,10)} | liq:${liq} | dead:${isDead} | contract:${isContract}`);
    } catch (e) {
      console.log(`ID:${tokenId} | minted:${mintedTo.slice(0,10)} | BURNED (ownerOf reverted)`);
    }
  }

  process.exit(0);
}).catch(e => { console.error(e.message); process.exit(1); });
