const { Hono } = require('hono');
const { TokenRisk, DeployerProfile } = require('../db');
const { CHAIN } = require('../config');
const { parsePagination, paginationMeta } = require('../utils/pagination');
const { ok, err } = require('../utils/response');

const app = new Hono();

// GET /risk/rugs — recently rugged tokens (must be before /:tokenAddress)
app.get('/rugs', async (c) => {
  const { page, limit, skip } = parsePagination(c);

  const [data, total] = await Promise.all([
    TokenRisk.find({ chain: CHAIN, isRugged: true })
      .sort({ rugDetectedAt: -1 }).skip(skip).limit(limit)
      .select('-__v').lean(),
    TokenRisk.countDocuments({ chain: CHAIN, isRugged: true }),
  ]);

  return ok(c, data, paginationMeta(total, page, limit));
});

// GET /risk/deployer/:address — all tokens by a deployer
app.get('/deployer/:address', async (c) => {
  const address = c.req.param('address').toLowerCase();
  const { page, limit, skip } = parsePagination(c);

  const profile = await DeployerProfile.findOne({ chain: CHAIN, address }).lean();
  if (!profile) return err(c, 'Deployer not found', 'NOT_FOUND', 404);

  const [tokens, total] = await Promise.all([
    TokenRisk.find({ chain: CHAIN, deployer: address })
      .sort({ processedAt: -1 }).skip(skip).limit(limit)
      .select('-__v').lean(),
    TokenRisk.countDocuments({ chain: CHAIN, deployer: address }),
  ]);

  return ok(c, { profile, tokens }, paginationMeta(total, page, limit));
});

// GET /risk/bytecode/:hash — all tokens sharing same contract template
app.get('/bytecode/:hash', async (c) => {
  const hash = c.req.param('hash');
  const { page, limit, skip } = parsePagination(c);

  // Get aggregate stats across ALL siblings (not just current page)
  const [tokens, allSiblings, total] = await Promise.all([
    TokenRisk.find({ chain: CHAIN, bytecodeHash: hash })
      .sort({ processedAt: -1 }).skip(skip).limit(limit)
      .select('-__v').lean(),
    TokenRisk.find({ chain: CHAIN, bytecodeHash: hash })
      .select('isRugged isHoneypot peakLiquidityUsd').lean(),
    TokenRisk.countDocuments({ chain: CHAIN, bytecodeHash: hash }),
  ]);

  if (total === 0) return err(c, 'No tokens with this bytecode hash', 'NOT_FOUND', 404);

  const rugged = allSiblings.filter(s => s.isRugged).length;
  const honeypots = allSiblings.filter(s => s.isHoneypot).length;
  const live = allSiblings.filter(s => !s.isRugged && !s.isHoneypot).length;
  const topATH = Math.max(...allSiblings.map(s => s.peakLiquidityUsd || 0));

  return ok(c, {
    bytecodeHash: hash,
    totalTokens: total,
    rugged,
    honeypots,
    live,
    rugRate: total > 0 ? Math.round((rugged / total) * 10000) / 100 : 0,
    honeypotRate: total > 0 ? Math.round((honeypots / total) * 10000) / 100 : 0,
    topATH: Math.round(topATH),
    tokens,
  }, paginationMeta(total, page, limit));
});

// GET /risk/:tokenAddress — risk profile for a single token (catch-all, must be last)
app.get('/:tokenAddress', async (c) => {
  const token = c.req.param('tokenAddress').toLowerCase();

  const risk = await TokenRisk.findOne({ chain: CHAIN, token }).lean();
  if (!risk) return err(c, 'No risk data for this token', 'NOT_FOUND', 404);

  // Enrich with deployer profile
  let deployerProfile = null;
  if (risk.deployer) {
    deployerProfile = await DeployerProfile.findOne({ chain: CHAIN, address: risk.deployer })
      .select('-tokens -_id -__v').lean();
  }

  // Bytecode family statistics (same contract template)
  let bytecodeFamily = null;
  if (risk.bytecodeHash) {
    const siblings = await TokenRisk.find({
      chain: CHAIN,
      bytecodeHash: risk.bytecodeHash,
    }).select('token isRugged isHoneypot honeypotReason peakLiquidityUsd buyTax sellTax').lean();

    const total = siblings.length;
    const rugged = siblings.filter(s => s.isRugged).length;
    const honeypots = siblings.filter(s => s.isHoneypot).length;
    const live = siblings.filter(s => !s.isRugged && !s.isHoneypot).length;
    const topATH = Math.max(...siblings.map(s => s.peakLiquidityUsd || 0));

    bytecodeFamily = {
      bytecodeHash: risk.bytecodeHash,
      total,
      rugged,
      honeypots,
      live,
      rugRate: total > 0 ? Math.round((rugged / total) * 10000) / 100 : 0,
      honeypotRate: total > 0 ? Math.round((honeypots / total) * 10000) / 100 : 0,
      topATH: Math.round(topATH),
    };
  }

  // Honeypot alerts — build human-readable warnings
  const alerts = [];
  if (risk.isHoneypot) {
    if (risk.honeypotReason === 'sell_failed') alerts.push('Possible honeypot: sell transaction reverts — you may not be able to sell this token');
    else if (risk.honeypotReason === 'high_sell_tax') alerts.push(`Possible honeypot: ${risk.sellTax}% sell tax detected — most of your sell value is taken`);
    else if (risk.honeypotReason === 'high_buy_tax') alerts.push(`Possible honeypot: ${risk.buyTax}% buy tax detected — heavy tax on purchase`);
    else if (risk.honeypotReason === 'buy_failed') alerts.push('Possible honeypot: buy transaction reverts — token is not tradeable');
    else if (risk.honeypotReason === 'bytecode_family') alerts.push('Possible honeypot: same contract code as known honeypot tokens');
  } else {
    if (risk.sellTax !== null && risk.sellTax > 10) alerts.push(`Elevated sell tax: ${risk.sellTax}%`);
    if (risk.buyTax !== null && risk.buyTax > 10) alerts.push(`Elevated buy tax: ${risk.buyTax}%`);
  }
  if (deployerProfile?.isKnownScammer) alerts.push('Serial rugger: deployer has rugged multiple tokens');
  else if (deployerProfile?.rugRate > 0.3 && deployerProfile?.totalTokens >= 3) alerts.push(`Deployer rug rate: ${Math.round(deployerProfile.rugRate * 100)}% across ${deployerProfile.totalTokens} tokens`);
  if (bytecodeFamily && bytecodeFamily.total >= 3 && bytecodeFamily.rugRate > 50) alerts.push(`Contract template: ${bytecodeFamily.rugRate}% rug rate across ${bytecodeFamily.total} tokens`);
  if (bytecodeFamily && bytecodeFamily.total >= 3 && bytecodeFamily.honeypotRate > 50) alerts.push(`Contract template: ${bytecodeFamily.honeypotRate}% honeypot rate across ${bytecodeFamily.total} tokens`);

  return ok(c, {
    ...risk,
    deployerProfile,
    bytecodeFamily,
    alerts,
  });
});

module.exports = app;
