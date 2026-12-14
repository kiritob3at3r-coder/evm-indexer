require('dotenv').config();

const { Hono } = require('hono');
const { cors } = require('hono/cors');
const { serve } = require('@hono/node-server');
const { connectDB } = require('./db');
const { PORT } = require('./config');
const { auth } = require('./middleware/auth');
const { rateLimit } = require('./middleware/rateLimit');
const { attachWebSocket } = require('./ws/handler');

// Routes
const tokensRoute = require('./routes/tokens');
const poolsRoute = require('./routes/pools');
const swapsRoute = require('./routes/swaps');
const candlesRoute = require('./routes/candles');
const holdersRoute = require('./routes/holders');
const statsRoute = require('./routes/stats');
const searchRoute = require('./routes/search');
const insightsRoute = require('./routes/insights');
const riskRoute = require('./routes/risk');
const ogRoute = require('./routes/og');

const app = new Hono();

// OG meta tags for social previews (no auth/rate-limit — bots need direct access)
app.route('/og', ogRoute);

// Global middleware
app.use('*', cors());
app.use('/api/*', auth());
app.use('/api/*', rateLimit());

// Health check
app.get('/', (c) => c.json({ status: 'ok', service: 'evm-indexer-api' }));

// Mount routes
app.route('/api/v1/tokens', tokensRoute);
app.route('/api/v1/pools', poolsRoute);
app.route('/api/v1/swaps', swapsRoute);
app.route('/api/v1/candles', candlesRoute);
app.route('/api/v1/holders', holdersRoute);
app.route('/api/v1/stats', statsRoute);
app.route('/api/v1/search', searchRoute);
app.route('/api/v1/insights', insightsRoute);
app.route('/api/v1/risk', riskRoute);

// 404 handler
app.notFound((c) => c.json({ success: false, error: 'Not found', code: 'NOT_FOUND' }, 404));

// Error handler
app.onError((e, c) => {
  console.error('[API Error]', e);
  return c.json({ success: false, error: 'Internal server error', code: 'INTERNAL_ERROR' }, 500);
});

async function main() {
  await connectDB();

  const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
    console.log(`[API] EVM Indexer API running on http://0.0.0.0:${info.port}`);
  });

  // Attach WebSocket to the underlying HTTP server
  attachWebSocket(server);
}

main().catch((e) => {
  console.error('[FATAL]', e);
  process.exit(1);
});
