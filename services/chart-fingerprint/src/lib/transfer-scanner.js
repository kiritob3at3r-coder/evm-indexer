/**
 * Transfer event scanner: fetches ERC20 Transfer events from the blockchain
 * for a specific token and builds a running balance map to reconstruct
 * historical holder distributions.
 *
 * Uses ethers.js JsonRpcProvider (same as the main indexer) for reliable log fetching.
 */
const { ethers } = require('ethers');
const config = require('../../config');

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const BATCH_SIZE = 50000; // blocks per getLogs call (increased from 10K for faster scanning)
const CONCURRENCY = 4;    // parallel RPC requests within a scan
const MAX_RETRIES = 3;
const RETRY_DELAY = 2000;

// Shared provider singleton
let _provider = null;
function getProvider(rpcUrl) {
  if (!_provider) {
    _provider = new ethers.JsonRpcProvider(rpcUrl || config.ethRpc);
  }
  return _provider;
}

class TransferScanner {
  constructor(tokenAddress, rpcUrl) {
    this.tokenAddress = tokenAddress;
    this.provider = getProvider(rpcUrl);
    this.balances = new Map(); // wallet → BigInt balance
    this.lastProcessedBlock = 0;
  }

  /**
   * Fetch logs with retries.
   */
  async _getLogs(filter) {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        return await this.provider.getLogs(filter);
      } catch (e) {
        if (attempt === MAX_RETRIES - 1) throw e;
        await new Promise(r => setTimeout(r, RETRY_DELAY * (attempt + 1)));
      }
    }
  }

  /**
   * Fetch logs for a single block range and return them (for concurrent use).
   */
  async _fetchBatch(start, end) {
    try {
      return await this._getLogs({
        address: this.tokenAddress,
        topics: [TRANSFER_TOPIC],
        fromBlock: start,
        toBlock: end,
      });
    } catch (e) {
      // Split on "too many results" errors
      if (e.message && (e.message.includes('too many') || e.message.includes('limit') || e.message.includes('10000') || e.message.includes('query returned'))) {
        const mid = Math.floor((start + end) / 2);
        if (mid === start && mid === end) throw e;
        const [logsA, logsB] = await Promise.all([
          this._fetchBatch(start, mid),
          this._fetchBatch(mid + 1, end),
        ]);
        return [...logsA, ...logsB];
      }
      throw e;
    }
  }

  /**
   * Apply a batch of logs to the balance map (must be applied in block order).
   */
  _applyLogs(logs) {
    for (const log of logs) {
      if (!log.topics || log.topics.length < 3) continue;
      const from = '0x' + log.topics[1].slice(26).toLowerCase();
      const to = '0x' + log.topics[2].slice(26).toLowerCase();
      const value = BigInt(log.data);

      if (from !== '0x0000000000000000000000000000000000000000') {
        const prev = this.balances.get(from) || 0n;
        const newBal = prev - value;
        if (newBal <= 0n) this.balances.delete(from);
        else this.balances.set(from, newBal);
      }
      if (to !== '0x0000000000000000000000000000000000000000') {
        const prev = this.balances.get(to) || 0n;
        this.balances.set(to, prev + value);
      }
    }
  }

  /**
   * Fetch all Transfer events for this token from fromBlock to toBlock
   * and update the running balance map.
   * Uses concurrent batch requests for speed.
   */
  async scanRange(fromBlock, toBlock) {
    // Build list of batch ranges
    const batches = [];
    for (let start = fromBlock; start <= toBlock; start += BATCH_SIZE) {
      const end = Math.min(start + BATCH_SIZE - 1, toBlock);
      batches.push({ start, end });
    }

    // Process batches in concurrent groups, then apply logs in order
    for (let i = 0; i < batches.length; i += CONCURRENCY) {
      const group = batches.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        group.map(b => this._fetchBatch(b.start, b.end))
      );
      // Apply in order (important for correct balance tracking)
      for (const logs of results) {
        this._applyLogs(logs);
      }
    }

    this.lastProcessedBlock = toBlock;
  }

  /**
   * Get a holder distribution snapshot from the current balance map.
   * @param {number} decimals - token decimals
   * @param {number} totalSupply - total supply (normalized, not raw)
   * @param {number} priceUsd - current price
   * @returns {object} { top10Pct, holdersWith1kPlus, totalHolders }
   */
  getSnapshot(decimals, totalSupply, priceUsd) {
    const holders = [...this.balances.entries()]
      .filter(([_, bal]) => bal > 0n)
      .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0));

    const totalHolders = holders.length;
    if (totalHolders === 0) {
      return { top10Pct: 0, holdersWith1kPlus: 0, totalHolders: 0 };
    }

    // Top 10 concentration
    const top10 = holders.slice(0, 10);
    let top10Balance = 0;
    for (const [_, bal] of top10) {
      top10Balance += Number(bal) / Math.pow(10, decimals);
    }
    const top10Pct = totalSupply > 0 ? Math.min((top10Balance / totalSupply) * 100, 100) : 0;

    // Holders with > $1000
    let holdersWith1kPlus = 0;
    if (priceUsd > 0) {
      const threshold = (1000 / priceUsd) * Math.pow(10, decimals);
      const thresholdBigInt = BigInt(Math.floor(threshold));
      for (const [_, bal] of holders) {
        if (bal >= thresholdBigInt) holdersWith1kPlus++;
        else break; // sorted desc, so we can break early
      }
    }

    return { top10Pct, holdersWith1kPlus, totalHolders };
  }
}

module.exports = TransferScanner;
