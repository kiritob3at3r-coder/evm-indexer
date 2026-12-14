const { ethers } = require("ethers");
const provider = new ethers.JsonRpcProvider("http://78.46.80.172:8545");

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO_TOPIC = "0x0000000000000000000000000000000000000000000000000000000000000000";

async function run() {
  const addr = "0x3c8e6f6becafa5c047cc65906cb8b740d051c044";
  const firstSeenBlock = 25079414;
  
  // 1. Try what the rug detector does (firstSeenBlock - 500)
  console.log("=== Rug detector search range ===");
  console.log(`Searching blocks ${firstSeenBlock - 500} to ${firstSeenBlock + 5}`);
  
  const logs = await provider.getLogs({
    address: addr,
    topics: [TRANSFER_TOPIC, ZERO_TOPIC],
    fromBlock: Math.max(firstSeenBlock - 500, 0),
    toBlock: firstSeenBlock + 5,
  });
  console.log("Mint logs found:", logs.length);
  
  // 2. Try a wider search — maybe token was deployed much earlier
  console.log("\n=== Wider search (last 50000 blocks) ===");
  const logs2 = await provider.getLogs({
    address: addr,
    topics: [TRANSFER_TOPIC, ZERO_TOPIC],
    fromBlock: firstSeenBlock - 50000,
    toBlock: firstSeenBlock + 5,
  });
  console.log("Mint logs found:", logs2.length);
  if (logs2.length > 0) {
    const firstLog = logs2[0];
    console.log("First mint block:", firstLog.blockNumber);
    console.log("Blocks before firstSeenBlock:", firstSeenBlock - firstLog.blockNumber);
    const to = "0x" + firstLog.topics[2].slice(26).toLowerCase();
    console.log("Minted to:", to);
    const tx = await provider.getTransaction(firstLog.transactionHash);
    console.log("Tx from (deployer):", tx?.from);
  }
  
  // 3. Also try getCode to check contract creation
  // Use etherscan-style: find the block where the contract was created
  // by binary searching for when code appeared
  const currentCode = await provider.getCode(addr, firstSeenBlock);
  const oldCode = await provider.getCode(addr, firstSeenBlock - 1000);
  console.log("\nCode at firstSeenBlock:", currentCode.length > 2 ? "EXISTS" : "NO");
  console.log("Code at firstSeenBlock-1000:", oldCode.length > 2 ? "EXISTS" : "NO");
}
run().catch(console.error);
