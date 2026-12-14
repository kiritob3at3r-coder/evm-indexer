/**
 * Query library for the chart fingerprint system.
 *
 * Usage:
 *   const { getTokenFingerprint, findSimilarTokens, getAnchorMatches, getOutcomeStats } = require('./queries');
 */
const config = require('../../config');
const { getClickhouse, getPg } = require('./db');

/**
 * Get the most recent (or specified) bucket row for a token.
 * @param {string} tokenAddress
 * @param {Date|null} atTimestamp - optional specific timestamp
 * @returns {object|null} bucket feature row
 */
async function getTokenFingerprint(tokenAddress, atTimestamp = null) {
  const ch = getClickhouse();
  let query;

  if (atTimestamp) {
    const ts = new Date(atTimestamp).toISOString().slice(0, 19);
    query = `SELECT * FROM token_bucket_features
      WHERE token_address = '${tokenAddress}' AND bucket_start_ts <= '${ts}'
      ORDER BY bucket_start_ts DESC LIMIT 1`;
  } else {
    query = `SELECT * FROM token_bucket_features
      WHERE token_address = '${tokenAddress}'
      ORDER BY bucket_start_ts DESC LIMIT 1`;
  }

  const result = await ch.query({ query, format: 'JSONEachRow' });
  const rows = await result.json();
  return rows[0] || null;
}

/**
 * Find the K most similar tokens using pgvector cosine search.
 * @param {string} tokenAddress
 * @param {Date|null} atTimestamp
 * @param {string} windowSize - '6h', '24h', or '7d'
 * @param {number} k - number of results
 * @param {string|null} outcomeFilter - 'winner', 'big_winner', etc. (requires outcome labels)
 * @returns {Array} [{token_address, bucket_start_ts, distance, age_cohort, mcap_cohort}]
 */
async function findSimilarTokens(tokenAddress, atTimestamp = null, windowSize = '6h', k = 10, outcomeFilter = null) {
  const pg = getPg();

  // Build the reference vector subquery
  let refSubquery;
  const params = [tokenAddress, windowSize];
  if (atTimestamp) {
    refSubquery = `(SELECT vector FROM token_window_vectors
      WHERE token_address = $1 AND window_size = $2 AND bucket_start_ts <= $3
      ORDER BY bucket_start_ts DESC LIMIT 1)`;
    params.push(new Date(atTimestamp));
  } else {
    refSubquery = `(SELECT vector FROM token_window_vectors
      WHERE token_address = $1 AND window_size = $2
      ORDER BY bucket_start_ts DESC LIMIT 1)`;
  }

  const kIdx = params.length + 1;
  params.push(k);

  let searchQuery;
  if (outcomeFilter) {
    const filterIdx = params.length + 1;
    params.push(outcomeFilter);
    searchQuery = `
      SELECT t.token_address, t.bucket_start_ts, t.age_cohort, t.mcap_cohort,
             t.vector <=> ${refSubquery} as distance
      FROM token_window_vectors t
      JOIN token_bucket_outcomes o ON o.token_address = t.token_address
                                   AND o.bucket_start_ts = t.bucket_start_ts
      WHERE t.token_address != $1 AND t.window_size = $2
        AND o.outcome_label = $${filterIdx}
      ORDER BY distance
      LIMIT $${kIdx}`;
  } else {
    searchQuery = `
      SELECT t.token_address, t.bucket_start_ts, t.age_cohort, t.mcap_cohort,
             t.vector <=> ${refSubquery} as distance
      FROM token_window_vectors t
      WHERE t.token_address != $1 AND t.window_size = $2
      ORDER BY distance
      LIMIT $${kIdx}`;
  }

  // Check if reference vector exists first
  const refCheckParams = [tokenAddress, windowSize];
  let refCheckQuery = `SELECT 1 FROM token_window_vectors WHERE token_address = $1 AND window_size = $2`;
  if (atTimestamp) {
    refCheckQuery += ` AND bucket_start_ts <= $3`;
    refCheckParams.push(new Date(atTimestamp));
  }
  refCheckQuery += ` LIMIT 1`;
  const refCheck = await pg.query(refCheckQuery, refCheckParams);
  if (refCheck.rows.length === 0) return []; // no vector for this token

  // Use a transaction with SET LOCAL to disable HNSW index scan.
  // HNSW can return 0 results on small datasets; exact scan is reliable.
  // After full backfill, this can be removed for performance.
  await pg.query('BEGIN');
  await pg.query('SET LOCAL enable_indexscan = off');
  const result = await pg.query(searchQuery, params);
  await pg.query('COMMIT');

  // Filter out NULL/NaN distances, deduplicate by token_address (keep best)
  const seen = new Map();
  for (const r of result.rows) {
    const d = parseFloat(r.distance);
    if (d == null || isNaN(d)) continue;
    const existing = seen.get(r.token_address);
    if (!existing || d < existing.distance) {
      seen.set(r.token_address, {
        token_address: r.token_address,
        bucket_start_ts: r.bucket_start_ts,
        distance: d,
        similarity: 1 - d,
        age_cohort: r.age_cohort,
        mcap_cohort: r.mcap_cohort,
      });
    }
  }
  return Array.from(seen.values()).sort((a, b) => a.distance - b.distance);
}

/**
 * Get anchor matches for a token.
 * @param {string} tokenAddress
 * @param {Date|null} atTimestamp
 * @param {number} minScore - minimum similarity score (0-1)
 * @returns {Array} [{anchor_id, anchor_name, category, similarity_score}]
 */
async function getAnchorMatches(tokenAddress, atTimestamp = null, minScore = 0.7) {
  const pg = getPg();

  let query;
  const params = [tokenAddress, minScore];

  if (atTimestamp) {
    query = `
      SELECT a.anchor_id, a.anchor_name, a.category, m.similarity_score, m.window_size
      FROM anchor_match_scores m
      JOIN anchor_tokens a ON a.anchor_id = m.anchor_id
      WHERE m.token_address = $1 AND m.similarity_score >= $2 AND m.bucket_start_ts <= $3
      ORDER BY m.similarity_score DESC`;
    params.push(new Date(atTimestamp));
  } else {
    query = `
      SELECT a.anchor_id, a.anchor_name, a.category, m.similarity_score, m.window_size
      FROM anchor_match_scores m
      JOIN anchor_tokens a ON a.anchor_id = m.anchor_id
      WHERE m.token_address = $1 AND m.similarity_score >= $2
      ORDER BY m.similarity_score DESC`;
  }

  const result = await pg.query(query, params);
  return result.rows;
}

/**
 * Given matched token-buckets, compute aggregate outcome statistics.
 * @param {Array} matches - [{token_address, bucket_start_ts}]
 * @returns {object} {total, winners, losers, big_winners, rugged, median_return_24h, win_rate}
 */
async function getOutcomeStats(matches) {
  if (matches.length === 0) return { total: 0, winners: 0, losers: 0, win_rate: 0 };

  const pg = getPg();

  // Build IN clause
  const conditions = matches.map((m, i) =>
    `(token_address = $${i * 2 + 1} AND bucket_start_ts = $${i * 2 + 2})`
  );
  const params = matches.flatMap(m => [m.token_address, new Date(m.bucket_start_ts)]);

  const query = `
    SELECT outcome_label, outcome_return_24h, outcome_max_return_24h, outcome_max_drawdown_24h
    FROM token_bucket_outcomes
    WHERE ${conditions.join(' OR ')}
  `;

  const result = await pg.query(query, params);

  const stats = {
    total: result.rows.length,
    big_winners: 0,
    winners: 0,
    flat: 0,
    losers: 0,
    rugged: 0,
    returns_24h: [],
    win_rate: 0,
    median_return_24h: null,
  };

  for (const r of result.rows) {
    if (r.outcome_label === 'big_winner') stats.big_winners++;
    else if (r.outcome_label === 'winner') stats.winners++;
    else if (r.outcome_label === 'flat') stats.flat++;
    else if (r.outcome_label === 'loser') stats.losers++;
    else if (r.outcome_label === 'rugged') stats.rugged++;

    if (r.outcome_return_24h !== null) stats.returns_24h.push(r.outcome_return_24h);
  }

  if (stats.total > 0) {
    stats.win_rate = (stats.big_winners + stats.winners) / stats.total;
  }

  if (stats.returns_24h.length > 0) {
    stats.returns_24h.sort((a, b) => a - b);
    const mid = Math.floor(stats.returns_24h.length / 2);
    stats.median_return_24h = stats.returns_24h.length % 2 === 0
      ? (stats.returns_24h[mid - 1] + stats.returns_24h[mid]) / 2
      : stats.returns_24h[mid];
  }

  delete stats.returns_24h; // don't return the raw array
  return stats;
}

module.exports = {
  getTokenFingerprint,
  findSimilarTokens,
  getAnchorMatches,
  getOutcomeStats,
};
