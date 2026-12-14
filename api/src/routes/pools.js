const { Hono } = require('hono');
const { Pool, Token, Swap, TokenRisk, DeployerProfile } = require('../db');
const { CHAIN } = require('../config');
const { parsePagination, paginationMeta } = require('../utils/pagination');
const { ok, err } = require('../utils/response');

const app = new Hono();

// GET /pools — list pools
app.get('/', async (c) => {
  const { page, limit, skip } = parsePagination(c);
  const token = c.req.query('token');
  const token0 = c.req.query('token0');
  const token1 = c.req.query('token1');
  const pair = c.req.query('pair'); // "addr0,addr1" shorthand
  const dexName = c.req.query('dexName');
  const dexType = c.req.query('dexType');
  const minLiquidity = parseFloat(c.req.query('minLiquidity'));
  const sortBy = c.req.query('sortBy') || 'liquidityUsd';

  const filter = { chain: CHAIN };

  if (token) {
    const addr = token.toLowerCase();
    filter.$or = [{ token0: addr }, { token1: addr }];
  }
  if (token0) filter.token0 = token0.toLowerCase();
  if (token1) filter.token1 = token1.toLowerCase();
  if (pair) {
    const [a, b] = pair.split(',').map(s => s.trim().toLowerCase());
    if (a && b) {
      filter.$or = [
        { token0: a, token1: b },
        { token0: b, token1: a },
      ];
    }
  }
  if (dexName) filter.dexName = dexName;
  if (dexType) filter.dexType = dexType;
  if (!isNaN(minLiquidity) && minLiquidity > 0) filter.liquidityUsd = { $gte: minLiquidity };

  const allowedSorts = { liquidityUsd: -1, createdBlock: -1, fee: 1 };
  const sort = { [sortBy]: allowedSorts[sortBy] || -1 };

  const [data, total] = await Promise.all([
    Pool.find(filter).sort(sort).skip(skip).limit(limit).lean(),
    Pool.countDocuments(filter),
  ]);

  return ok(c, data, paginationMeta(total, page, limit));
});

// GET /pools/top — top by liquidity
app.get('/top', async (c) => {
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit')) || 20));
  const dexName = c.req.query('dexName');
  const dexType = c.req.query('dexType');

  const filter = { chain: CHAIN };
  if (dexName) filter.dexName = dexName;
  if (dexType) filter.dexType = dexType;

  const data = await Pool.find(filter).sort({ liquidityUsd: -1 }).limit(limit).lean();
  return ok(c, data);
});

// GET /pools/new — recently created with token metadata + risk data
app.get('/new', async (c) => {
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit')) || 20));
  const since = c.req.query('since') ? parseInt(c.req.query('since')) : null;
  const hideScams = c.req.query('hideScams') === '1';

  const filter = { chain: CHAIN };
  if (since) filter.createdBlock = { $gte: since };

  // Fetch more than needed if filtering scams, so we still return enough results
  const fetchLimit = hideScams ? limit * 3 : limit;
  const data = await Pool.find(filter).sort({ createdBlock: -1 }).limit(fetchLimit).lean();

  // Collect unique token addresses and batch-fetch metadata
  const tokenAddrs = new Set();
  for (const p of data) {
    tokenAddrs.add(p.token0);
    tokenAddrs.add(p.token1);
  }
  const addrList = [...tokenAddrs];

  const [tokenDocs, riskDocs] = await Promise.all([
    Token.find({ chain: CHAIN, address: { $in: addrList } })
      .select('address name symbol decimals lastPriceUsd totalSupply isReference').lean(),
    TokenRisk.find({ chain: CHAIN, token: { $in: addrList } })
      .select('token isRugged isHoneypot buyTax sellTax riskScore deployer hookRiskLevel lpStatus').lean(),
  ]);

  const tokenMap = {};
  for (const t of tokenDocs) tokenMap[t.address] = t;

  const riskMap = {};
  for (const r of riskDocs) riskMap[r.token] = r;

  // Batch-fetch deployer rug rates for all relevant deployers
  const deployerAddrs = [...new Set(riskDocs.filter(r => r.deployer).map(r => r.deployer))];
  const deployerDocs = deployerAddrs.length > 0
    ? await DeployerProfile.find({ chain: CHAIN, address: { $in: deployerAddrs } })
        .select('address rugRate').lean()
    : [];
  const deployerMap = {};
  for (const d of deployerDocs) deployerMap[d.address] = d;

  // Attach token metadata + risk data to each pool
  for (const p of data) {
    p.token0Meta = tokenMap[p.token0] || null;
    p.token1Meta = tokenMap[p.token1] || null;

    // Determine non-reference token for risk data
    const isRef0 = tokenMap[p.token0]?.isReference;
    const nonRefToken = isRef0 ? p.token1 : p.token0;
    const risk = riskMap[nonRefToken];

    if (risk) {
      p.riskScore = risk.riskScore;
      p.isRugged = risk.isRugged;
      p.isHoneypot = risk.isHoneypot || false;
      p.buyTax = risk.buyTax ?? null;
      p.sellTax = risk.sellTax ?? null;
      p.hookRiskLevel = risk.hookRiskLevel || null;
      p.lpStatus = risk.lpStatus || null;
      const deployer = risk.deployer ? deployerMap[risk.deployer] : null;
      p.deployerRugRate = deployer?.rugRate || 0;
    } else {
      p.riskScore = 0;
      p.isRugged = false;
      p.isHoneypot = false;
      p.buyTax = null;
      p.sellTax = null;
      p.hookRiskLevel = null;
      p.lpStatus = null;
      p.deployerRugRate = 0;
    }
  }

  // Filter scams if requested
  let result = data;
  if (hideScams) {
    result = data.filter(p => !p.isRugged && !p.isHoneypot && p.riskScore < 80);
  }

  return ok(c, result.slice(0, limit));
});

// GET /pools/:address — pool detail with token metadata
app.get('/:address', async (c) => {
  const address = c.req.param('address').toLowerCase();
  const pool = await Pool.findOne({ chain: CHAIN, address }).lean();
  if (!pool) return err(c, 'Pool not found', 'NOT_FOUND', 404);

  // Resolve token metadata
  const [t0, t1] = await Promise.all([
    Token.findOne({ chain: CHAIN, address: pool.token0 }).select('name symbol decimals lastPriceUsd').lean(),
    Token.findOne({ chain: CHAIN, address: pool.token1 }).select('name symbol decimals lastPriceUsd').lean(),
  ]);
  pool.token0Meta = t0 || null;
  pool.token1Meta = t1 || null;

  return ok(c, pool);
});

// GET /pools/:address/swaps — pool swap history
app.get('/:address/swaps', async (c) => {
  const address = c.req.param('address').toLowerCase();
  const { page, limit, skip } = parsePagination(c);
  const from = c.req.query('from');
  const to = c.req.query('to');
  const minVolume = parseFloat(c.req.query('minVolume'));
  const maker = c.req.query('maker');

  const filter = { chain: CHAIN, pool: address };
  if (from || to) {
    filter.timestamp = {};
    if (from) filter.timestamp.$gte = new Date(from);
    if (to) filter.timestamp.$lte = new Date(to);
  }
  if (!isNaN(minVolume) && minVolume > 0) filter.volumeUsd = { $gte: minVolume };
  if (maker) filter.maker = maker.toLowerCase();

  const [data, total] = await Promise.all([
    Swap.find(filter).sort({ timestamp: -1 }).skip(skip).limit(limit)
      .select('-__v').lean(),
    Swap.countDocuments(filter),
  ]);

  return ok(c, data, paginationMeta(total, page, limit));
});

module.exports = app;
