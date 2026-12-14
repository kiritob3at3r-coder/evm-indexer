const mongoose = require("mongoose");
const { MONGODB_URI } = require("./src/config");

async function run() {
  await mongoose.connect(MONGODB_URI);
  const TokenRisk = require("./src/db/models/TokenRisk");
  const Token = require("./src/db/models/Token");

  const addr = "0x3c8e6f6becafa5c047cc65906cb8b740d051c044";

  const risk = await TokenRisk.findOne({ chain: "ethereum", token: addr }).lean();
  const token = await Token.findOne({ chain: "ethereum", address: addr }).lean();

  console.log("Token:", token?.symbol, "-", token?.name);
  console.log("Bytecode hash:", risk?.bytecodeHash || "NONE");
  console.log("Deployer:", risk?.deployer);
  console.log("isHoneypot:", risk?.isHoneypot, "| isRugged:", risk?.isRugged);
  console.log("buyTax:", risk?.buyTax, "| sellTax:", risk?.sellTax);
  console.log("riskScore:", risk?.riskScore);

  if (risk?.bytecodeHash) {
    const siblings = await TokenRisk.find({ chain: "ethereum", bytecodeHash: risk.bytecodeHash })
      .select("token isRugged isHoneypot honeypotReason buyTax sellTax riskScore peakLiquidityUsd deployer processedAt")
      .sort({ processedAt: -1 }).lean();

    const total = siblings.length;
    const rugged = siblings.filter(s => s.isRugged).length;
    const honeypots = siblings.filter(s => s.isHoneypot).length;
    const live = total - rugged - honeypots;
    const topATH = Math.max(...siblings.map(s => s.peakLiquidityUsd || 0));
    const uniqueDeployers = [...new Set(siblings.map(s => s.deployer).filter(Boolean))];

    console.log("\n=== Bytecode Family ===");
    console.log("Hash:", risk.bytecodeHash);
    console.log("Total tokens:", total);
    console.log("Rugged:", rugged, `(${(rugged/total*100).toFixed(1)}%)`);
    console.log("Honeypots:", honeypots, `(${(honeypots/total*100).toFixed(1)}%)`);
    console.log("Live:", live);
    console.log("Top ATH liquidity: $" + Math.round(topATH));
    console.log("Unique deployers:", uniqueDeployers.length);

    // Show token names for first 25
    const tokenAddrs = siblings.slice(0, 25).map(s => s.token);
    const tokens = await Token.find({ chain: "ethereum", address: { $in: tokenAddrs } }).select("address symbol name").lean();
    const nameMap = {};
    for (const t of tokens) nameMap[t.address] = t;

    console.log("\nRecent tokens with same bytecode:");
    for (const s of siblings.slice(0, 25)) {
      const t = nameMap[s.token];
      const flags = [];
      if (s.isRugged) flags.push("RUG");
      if (s.isHoneypot) flags.push("HP:" + (s.honeypotReason || "?"));
      if (s.sellTax != null) flags.push(`sell:${s.sellTax}%`);
      if (s.buyTax != null) flags.push(`buy:${s.buyTax}%`);
      console.log(`  ${s.token} | ${(t?.symbol || "?").padEnd(12)} | ${flags.join(" | ") || "clean"} | ATH $${Math.round(s.peakLiquidityUsd || 0)}`);
    }
  } else {
    console.log("\nNo bytecode hash found for this token.");
  }

  await mongoose.disconnect();
}
run().catch(e => { console.error(e); process.exit(1); });
