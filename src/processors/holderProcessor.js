const Holder = require('../db/models/Holder');
const { chainName } = require('../config');
const { decodeLog } = require('../indexer/decoder');
const { getTokenRegistry } = require('./poolProcessor');

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const MAX_DECIMAL128_DIGITS = 34;

/**
 * Truncate a numeric string to fit Decimal128's 34 significant digit limit.
 * Keeps the value approximately correct by zeroing trailing digits.
 */
function toSafeDecimalStr(numStr) {
  const negative = numStr.startsWith('-');
  const digits = negative ? numStr.slice(1) : numStr;
  if (digits.length <= MAX_DECIMAL128_DIGITS) return numStr;
  const truncated = digits.slice(0, MAX_DECIMAL128_DIGITS) + '0'.repeat(digits.length - MAX_DECIMAL128_DIGITS);
  return negative ? `-${truncated}` : truncated;
}

/**
 * Process a batch of ERC20 Transfer logs.
 * Only tracks tokens that are in our token registry (discovered via pool creation).
 * Uses MongoDB pipeline upserts ($toDecimal) to atomically update balances
 * without a read step.
 */
async function processTransferLogs(logs) {
  const tokenRegistry = getTokenRegistry();
  // Aggregate deltas in memory: "token:holder" → BigInt
  const balanceDeltas = new Map();

  for (const log of logs) {
    const tokenAddr = log.address.toLowerCase();
    if (!tokenRegistry.has(tokenAddr)) continue;

    const decoded = decodeLog(log);
    if (!decoded || decoded.type !== 'erc20Transfer') continue;

    const { from, to, value } = decoded.data;
    if (value === '0') continue;
    const amount = BigInt(value);

    if (from !== ZERO_ADDRESS) {
      const key = `${tokenAddr}:${from}`;
      balanceDeltas.set(key, (balanceDeltas.get(key) || 0n) - amount);
    }
    if (to !== ZERO_ADDRESS) {
      const key = `${tokenAddr}:${to}`;
      balanceDeltas.set(key, (balanceDeltas.get(key) || 0n) + amount);
    }
  }

  if (balanceDeltas.size === 0) return 0;

  // Build pipeline upserts — no read step needed.
  // Uses $toDecimal for arbitrary-precision arithmetic on balance strings.
  const ops = [];
  for (const [key, delta] of balanceDeltas) {
    if (delta === 0n) continue;
    const [token, holder] = key.split(':');
    const deltaStr = delta.toString(); // signed string e.g. "-500" or "1200"

    ops.push({
      updateOne: {
        filter: { chain: chainName, token, holder },
        update: [{
          $set: {
            chain: chainName,
            token,
            holder,
            balance: {
              $toString: {
                $add: [
                  { $cond: [
                    { $or: [
                      { $eq: [{ $type: '$balance' }, 'missing'] },
                      { $eq: ['$balance', null] },
                      { $eq: ['$balance', '0'] },
                    ]},
                    { $literal: require('mongoose').Types.Decimal128.fromString('0') },
                    { $toDecimal: '$balance' },
                  ]},
                  { $literal: require('mongoose').Types.Decimal128.fromString(toSafeDecimalStr(deltaStr)) },
                ],
              },
            },
          },
        }],
        upsert: true,
      },
    });
  }

  // Write in chunks to avoid oversized bulkWrite
  const CHUNK = 5000;
  for (let i = 0; i < ops.length; i += CHUNK) {
    await Holder.bulkWrite(ops.slice(i, i + CHUNK), { ordered: false });
  }

  return ops.length;
}

module.exports = { processTransferLogs };
