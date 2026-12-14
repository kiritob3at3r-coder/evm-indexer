const mongoose = require("mongoose");
const { MONGODB_URI } = require("./src/config");

async function run() {
  await mongoose.connect(MONGODB_URI);
  const TokenRisk = require("./src/db/models/TokenRisk");
  const Pool = require("./src/db/models/Pool");
  const Token = require("./src/db/models/Token");

  const addr = "0x3c8e6f6becafa5c047cc65906cb8b740d051c044";

  // Check all pools for this token
  const pools = await Pool.find({ chain: "ethereum", $or: [{token0: addr}, {token1: addr}] }).lean();
  console.log("=== Pools ===");
  for (const p of pools) {
    console.log(`  ${p.address.slice(0,20)}... | ${p.dexName} ${p.dexType} | t0: ${p.token0.slice(0,10)} t1: ${p.token1.slice(0,10)} | liq: ${p.liquidityUsd || '?'} | reserve0: ${p.reserve0 || 'null'} | reserve1: ${p.reserve1 || 'null'}`);
  }

  // Check TokenRisk
  const risk = await TokenRisk.findOne({ chain: "ethereum", token: addr }).lean();
  console.log("\n=== TokenRisk ===");
  console.log("deployer:", risk?.deployer);
  console.log("deployTx:", risk?.deployTx);
  console.log("bytecodeHash:", risk?.bytecodeHash);
  console.log("hookAddress:", risk?.hookAddress);
  console.log("honeypotTestedAt:", risk?.honeypotTestedAt);
  console.log("processedAt:", risk?.processedAt);

  // Check what the insights endpoint returns
  console.log("\n=== Token doc ===");
  const token = await Token.findOne({ chain: "ethereum", address: addr }).lean();
  console.log("firstSeenBlock:", token?.firstSeenBlock);
  console.log("poolCount:", token?.poolCount);

  await mongoose.disconnect();
}
run().catch(e => { console.error(e); process.exit(1); });
