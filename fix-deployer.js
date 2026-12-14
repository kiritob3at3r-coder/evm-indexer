const mongoose = require("mongoose");
const { MONGODB_URI } = require("./src/config");

async function run() {
  await mongoose.connect(MONGODB_URI);
  const TokenRisk = require("./src/db/models/TokenRisk");
  const DeployerProfile = require("./src/db/models/DeployerProfile");

  const addr = "0x3c8e6f6becafa5c047cc65906cb8b740d051c044";
  const deployer = "0xbe622cd037e7415dcee5af46293853458ab4a832";

  // Fix the deployer on this token
  await TokenRisk.updateOne(
    { chain: "ethereum", token: addr },
    { $set: { deployer } }
  );
  console.log("Fixed deployer for", addr);

  // Upsert deployer profile
  await DeployerProfile.updateOne(
    { chain: "ethereum", address: deployer },
    { $setOnInsert: { chain: "ethereum", address: deployer, totalTokens: 0, ruggedTokens: 0, rugRate: 0, tokens: [] }, $addToSet: { tokens: addr }, $inc: { totalTokens: 1 } },
    { upsert: true }
  );
  console.log("Updated deployer profile for", deployer);

  // Also: count how many tokens have deployer: null that could be fixed
  const nullDeployers = await TokenRisk.countDocuments({ chain: "ethereum", deployer: null });
  console.log("\nTokens with null deployer:", nullDeployers);

  await mongoose.disconnect();
}
run().catch(e => { console.error(e); process.exit(1); });
