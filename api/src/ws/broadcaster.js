const { Swap, Pool, Token, IndexerState } = require('../db');
const { CHAIN, WS_POLL_INTERVAL } = require('../config');

class Broadcaster {
  constructor() {
    this.subscribers = new Map(); // ws -> Set<subscription>
    this.lastSeenBlock = 0;
    this.lastSeenPoolBlock = 0;
    this.polling = false;
  }

  addSubscription(ws, sub) {
    if (!this.subscribers.has(ws)) this.subscribers.set(ws, new Set());
    this.subscribers.get(ws).add(sub);
  }

  removeSubscription(ws, subId) {
    const subs = this.subscribers.get(ws);
    if (!subs) return false;
    for (const sub of subs) {
      if (sub.id === subId) { subs.delete(sub); return true; }
    }
    return false;
  }

  removeChannelSubscriptions(ws, channel) {
    const subs = this.subscribers.get(ws);
    if (!subs) return;
    for (const sub of subs) {
      if (sub.channel === channel) subs.delete(sub);
    }
  }

  removeClient(ws) {
    this.subscribers.delete(ws);
  }

  start() {
    if (this.polling) return;
    this.polling = true;
    this._poll();
  }

  stop() {
    this.polling = false;
  }

  async _poll() {
    if (!this.polling) return;

    try {
      // Initialize lastSeenBlock from IndexerState if needed
      if (!this.lastSeenBlock) {
        const state = await IndexerState.findOne({ chain: CHAIN, stage: 'realtime' }).lean();
        if (state) this.lastSeenBlock = Math.max(0, state.lastBlock - 10);
      }

      // Check for new swaps
      if (this.lastSeenBlock) {
        const newSwaps = await Swap.find({
          chain: CHAIN,
          blockNumber: { $gt: this.lastSeenBlock },
        }).sort({ blockNumber: 1, logIndex: 1 }).limit(500).lean();

        if (newSwaps.length) {
          this.lastSeenBlock = newSwaps[newSwaps.length - 1].blockNumber;

          for (const swap of newSwaps) {
            this._broadcast('swaps', swap);
            // Derive price ticks from swaps
            this._broadcastPriceTick(swap);
          }

          // Broadcast block summary
          const blocks = [...new Set(newSwaps.map(s => s.blockNumber))];
          for (const block of blocks) {
            const blockSwaps = newSwaps.filter(s => s.blockNumber === block);
            this._broadcast('blocks', {
              blockNumber: block,
              swapCount: blockSwaps.length,
              totalVolumeUsd: blockSwaps.reduce((sum, s) => sum + (s.volumeUsd || 0), 0),
            });
          }
        }
      }

      // Check for new pools
      if (!this.lastSeenPoolBlock) this.lastSeenPoolBlock = this.lastSeenBlock;
      const newPools = await Pool.find({
        chain: CHAIN,
        createdBlock: { $gt: this.lastSeenPoolBlock },
      }).sort({ createdBlock: 1 }).limit(100).lean();

      if (newPools.length) {
        this.lastSeenPoolBlock = newPools[newPools.length - 1].createdBlock;
        // Batch-fetch token metadata for new pools
        const tokenAddrs = new Set();
        for (const p of newPools) { tokenAddrs.add(p.token0); tokenAddrs.add(p.token1); }
        const tokenDocs = await Token.find({ chain: CHAIN, address: { $in: [...tokenAddrs] } })
          .select('address name symbol decimals lastPriceUsd totalSupply').lean();
        const tokenMap = {};
        for (const t of tokenDocs) tokenMap[t.address] = t;
        for (const pool of newPools) {
          pool.token0Meta = tokenMap[pool.token0] || null;
          pool.token1Meta = tokenMap[pool.token1] || null;
          this._broadcast('pools', pool);
        }
      }
    } catch (e) {
      console.error('[WS Broadcaster] Poll error:', e.message);
    }

    setTimeout(() => this._poll(), WS_POLL_INTERVAL);
  }

  _broadcast(channel, data) {
    const now = new Date().toISOString();
    for (const [ws, subs] of this.subscribers) {
      for (const sub of subs) {
        if (sub.channel !== channel) continue;
        if (!this._matchFilters(channel, sub.filters, data)) continue;

        try {
          ws.send(JSON.stringify({
            type: 'event',
            channel,
            id: sub.id,
            data,
            timestamp: now,
          }));
        } catch { /* client disconnected */ }
      }
    }
  }

  _broadcastPriceTick(swap) {
    const now = new Date().toISOString();
    for (const [ws, subs] of this.subscribers) {
      for (const sub of subs) {
        if (sub.channel !== 'prices') continue;
        const f = sub.filters || {};
        const tokens = f.tokens || (f.token ? [f.token] : []);
        if (tokens.length && !tokens.includes(swap.token0) && !tokens.includes(swap.token1)) continue;

        const ticks = [];
        if (swap.priceToken0Usd > 0 && (!tokens.length || tokens.includes(swap.token0))) {
          ticks.push({ token: swap.token0, priceUsd: swap.priceToken0Usd, pool: swap.pool, blockNumber: swap.blockNumber });
        }
        if (swap.priceToken1Usd > 0 && (!tokens.length || tokens.includes(swap.token1))) {
          ticks.push({ token: swap.token1, priceUsd: swap.priceToken1Usd, pool: swap.pool, blockNumber: swap.blockNumber });
        }

        for (const tick of ticks) {
          try {
            ws.send(JSON.stringify({ type: 'event', channel: 'prices', id: sub.id, data: tick, timestamp: now }));
          } catch { /* disconnected */ }
        }
      }
    }
  }

  _matchFilters(channel, filters, data) {
    if (!filters || !Object.keys(filters).length) return true;

    const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
    const ZERO = '0x0000000000000000000000000000000000000000';

    if (channel === 'swaps') {
      if (filters.pool && data.pool !== filters.pool) return false;
      if (filters.token) {
        // Handle WETH/zero-address equivalence
        const isEthFilter = filters.token === WETH || filters.token === ZERO;
        const matchAddrs = isEthFilter ? [WETH, ZERO] : [filters.token];
        const matches = matchAddrs.includes(data.token0) || matchAddrs.includes(data.token1);
        if (!matches) return false;
        // Filter to primary pool only (skip swaps from secondary pools)
        if (!filters.pool && filters._primaryPool && data.pool !== filters._primaryPool) return false;
      }
      if (filters.dexType && data.dexType !== filters.dexType) return false;
      if (filters.dexName && data.dexName !== filters.dexName) return false;
      if (filters.minVolume && (data.volumeUsd || 0) < filters.minVolume) return false;
      if (filters.maker && data.maker !== filters.maker) return false;
    }

    if (channel === 'pools') {
      if (filters.dexName && data.dexName !== filters.dexName) return false;
      if (filters.dexType && data.dexType !== filters.dexType) return false;
      if (filters.token && data.token0 !== filters.token && data.token1 !== filters.token) return false;
    }

    return true;
  }
}

module.exports = new Broadcaster();
