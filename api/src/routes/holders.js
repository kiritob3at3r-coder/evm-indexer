const { Hono } = require('hono');
const { Holder, Token } = require('../db');
const { CHAIN } = require('../config');
const { parsePagination, paginationMeta } = require('../utils/pagination');
const { ok, err } = require('../utils/response');

const app = new Hono();

// GET /holders — top holders for a token
app.get('/', async (c) => {
  const token = c.req.query('token');
  if (!token) return err(c, 'token parameter is required', 'MISSING_PARAM');

  const address = token.toLowerCase();
  const { page, limit, skip } = parsePagination(c);
  const minBalance = c.req.query('minBalance');

  const filter = { chain: CHAIN, token: address };
  if (minBalance) filter.balance = { $gte: minBalance };

  const [data, total] = await Promise.all([
    Holder.find(filter).sort({ balance: -1 }).skip(skip).limit(limit)
      .select('holder balance lastBlock -_id').lean(),
    Holder.countDocuments(filter),
  ]);

  return ok(c, data, paginationMeta(total, page, limit));
});

// GET /holders/:address — all token balances for a wallet
app.get('/:address', async (c) => {
  const holder = c.req.param('address').toLowerCase();
  const { page, limit, skip } = parsePagination(c);

  const filter = { chain: CHAIN, holder };
  const [data, total] = await Promise.all([
    Holder.find(filter).sort({ balance: -1 }).skip(skip).limit(limit)
      .select('token balance lastBlock -_id').lean(),
    Holder.countDocuments(filter),
  ]);

  // Enrich with token metadata
  if (data.length) {
    const tokenAddrs = data.map(d => d.token);
    const tokens = await Token.find({ chain: CHAIN, address: { $in: tokenAddrs } })
      .select('address name symbol decimals lastPriceUsd').lean();
    const tokenMap = Object.fromEntries(tokens.map(t => [t.address, t]));
    for (const d of data) {
      d.tokenMeta = tokenMap[d.token] || null;
    }
  }

  return ok(c, data, paginationMeta(total, page, limit));
});

module.exports = app;
