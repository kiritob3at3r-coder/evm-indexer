const { Hono } = require('hono');
const { ok, err } = require('../utils/response');
const { getTokenInsights } = require('../utils/insights');

const app = new Hono();

app.get('/:address', async (c) => {
  const address = c.req.param('address');
  if (!address || !/^0x[a-fA-F0-9]{40}$/.test(address)) {
    return err(c, 'Invalid token address', 'INVALID_PARAM');
  }

  try {
    const data = await getTokenInsights(address);
    return ok(c, data);
  } catch (e) {
    console.error('[Insights] Error:', e.message);
    return err(c, 'Failed to fetch insights', 'ERROR', 500);
  }
});

module.exports = app;
