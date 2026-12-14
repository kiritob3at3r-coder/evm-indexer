const { WebSocketServer } = require('ws');
const broadcaster = require('./broadcaster');
const { getPrimaryPool } = require('../utils/primaryPool');

let subCounter = 0;

function attachWebSocket(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    ws.isAlive = true;

    ws.send(JSON.stringify({
      type: 'welcome',
      message: 'EVM Indexer WebSocket API',
      channels: ['swaps', 'prices', 'pools', 'blocks'],
      timestamp: new Date().toISOString(),
    }));

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON' }));
        return;
      }

      switch (msg.type) {
        case 'ping':
          ws.send(JSON.stringify({ type: 'pong', timestamp: new Date().toISOString() }));
          break;

        case 'subscribe': {
          const channel = msg.channel;
          if (!['swaps', 'prices', 'pools', 'blocks'].includes(channel)) {
            ws.send(JSON.stringify({ type: 'error', error: `Unknown channel: ${channel}` }));
            return;
          }

          const id = `sub_${++subCounter}`;
          const filters = {};

          // Normalize filter addresses to lowercase
          if (msg.filters) {
            for (const [k, v] of Object.entries(msg.filters)) {
              if (typeof v === 'string' && v.startsWith('0x')) {
                filters[k] = v.toLowerCase();
              } else if (Array.isArray(v)) {
                filters[k] = v.map(x => typeof x === 'string' && x.startsWith('0x') ? x.toLowerCase() : x);
              } else {
                filters[k] = v;
              }
            }
          }

          // Remove any existing subscriptions to this channel before adding new one
          // Prevents duplicate events when client re-subscribes (e.g., timeframe change)
          broadcaster.removeChannelSubscriptions(ws, channel);

          // For swap subscriptions with a token filter, resolve primary pool
          // so we only stream swaps from the main pool (not all pools)
          if (channel === 'swaps' && filters.token && !filters.pool) {
            getPrimaryPool(filters.token).then(primary => {
              if (primary) filters._primaryPool = primary;
              broadcaster.addSubscription(ws, { id, channel, filters });
            }).catch(() => {
              broadcaster.addSubscription(ws, { id, channel, filters });
            });
          } else {
            broadcaster.addSubscription(ws, { id, channel, filters });
          }
          ws.send(JSON.stringify({ type: 'subscribed', channel, id, filters, timestamp: new Date().toISOString() }));
          break;
        }

        case 'unsubscribe': {
          const removed = msg.id
            ? broadcaster.removeSubscription(ws, msg.id)
            : false;
          ws.send(JSON.stringify({
            type: 'unsubscribed',
            id: msg.id || null,
            success: removed,
            timestamp: new Date().toISOString(),
          }));
          break;
        }

        default:
          ws.send(JSON.stringify({ type: 'error', error: `Unknown message type: ${msg.type}` }));
      }
    });

    ws.on('close', () => {
      broadcaster.removeClient(ws);
    });

    ws.on('pong', () => {
      ws.isAlive = true;
    });
  });

  // Heartbeat — close dead connections every 30s
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30_000);

  wss.on('close', () => clearInterval(heartbeat));

  // Start the broadcaster polling loop
  broadcaster.start();

  console.log('[WS] WebSocket server attached at /ws');
  return wss;
}

module.exports = { attachWebSocket };
