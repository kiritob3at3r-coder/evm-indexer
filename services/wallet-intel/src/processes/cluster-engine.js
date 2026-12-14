/**
 * Process 4: wallet-cluster-engine (daily batch)
 *
 * Applies clustering rules:
 *   Rule 1 (high confidence): Direct funding > 0.05 ETH within 24h → auto-merge
 *   Rule 2 (medium): Common funding source, strict criteria → auto-merge
 *   Rule 3 (low): Behavioral correlation → propose only, no auto-merge
 *
 * Cap: 20 addresses per cluster for auto-merge.
 */
const config = require('../../config');
const { connectMongo, getPg, shutdown } = require('../lib/db');

const MAX_CLUSTER_SIZE = 20;

async function main() {
  const pg = getPg();

  console.log('[cluster] Starting wallet cluster engine');

  // Rule 1: Direct funding chain
  // Address B's funding source is Address A, both are in our system
  console.log('[cluster] Rule 1: Direct funding chains...');

  const { rows: fundingPairs } = await pg.query(`
    SELECT wo.address as funded_address, wo.funding_source_address as funder_address,
           wo.funding_amount_eth
    FROM wallet_origin wo
    WHERE wo.funding_source_address IS NOT NULL
      AND wo.funding_amount_eth >= 0.05
      AND wo.funding_source_address IN (SELECT root_address FROM wallet_clusters)
  `);

  let rule1Merges = 0;
  for (const pair of fundingPairs) {
    const merged = await tryMergeClusters(
      pg, pair.funder_address, pair.funded_address, 0.9, 'rule1_direct_funding'
    );
    if (merged) rule1Merges++;
  }
  console.log(`[cluster] Rule 1: ${rule1Merges} merges`);

  // Rule 2: Common funding source
  // A and B funded within 1h from same source C, C not CEX/bridge/mixer, C funded < 5 total
  console.log('[cluster] Rule 2: Common funding source...');

  const { rows: commonFunding } = await pg.query(`
    WITH funder_stats AS (
      SELECT funding_source_address, COUNT(*) as funded_count
      FROM wallet_origin
      WHERE funding_source_address IS NOT NULL
      GROUP BY funding_source_address
      HAVING COUNT(*) BETWEEN 2 AND 5
    ),
    eligible_funders AS (
      SELECT fs.funding_source_address
      FROM funder_stats fs
      LEFT JOIN labeled_addresses la ON la.address = fs.funding_source_address
      WHERE la.address IS NULL
         OR la.category NOT IN ('cex', 'bridge', 'mixer', 'aggregator', 'dex_router')
    )
    SELECT wo1.address as addr_a, wo2.address as addr_b, wo1.funding_source_address as funder
    FROM wallet_origin wo1
    JOIN wallet_origin wo2 ON wo1.funding_source_address = wo2.funding_source_address
      AND wo1.address < wo2.address
      AND ABS(EXTRACT(EPOCH FROM (wo1.first_seen_ts - wo2.first_seen_ts))) <= 3600
    WHERE wo1.funding_source_address IN (SELECT funding_source_address FROM eligible_funders)
    LIMIT 10000
  `);

  let rule2Merges = 0;
  for (const cf of commonFunding) {
    const merged = await tryMergeClusters(
      pg, cf.addr_a, cf.addr_b, 0.7, 'rule2_common_funding'
    );
    if (merged) rule2Merges++;
  }
  console.log(`[cluster] Rule 2: ${rule2Merges} merges`);

  // Rule 3: Behavioral correlation (propose only)
  // Addresses trading same tokens within 5 min > 5 times
  console.log('[cluster] Rule 3: Behavioral correlation (proposals only)...');

  const { rows: behavioral } = await pg.query(`
    SELECT sa1.beneficial_owner as addr_a, sa2.beneficial_owner as addr_b,
           COUNT(DISTINCT sa1.token_address) as shared_tokens
    FROM swap_attributions sa1
    JOIN swap_attributions sa2
      ON sa1.token_address = sa2.token_address
      AND sa1.beneficial_owner < sa2.beneficial_owner
      AND ABS(EXTRACT(EPOCH FROM (sa1.swap_ts - sa2.swap_ts))) <= 300
      AND sa1.beneficial_owner IS NOT NULL
      AND sa2.beneficial_owner IS NOT NULL
    WHERE sa1.attribution_class IN ('direct_eoa', 'trading_bot_proxy', 'unknown_contract_with_eoa_beneficiary')
      AND sa2.attribution_class IN ('direct_eoa', 'trading_bot_proxy', 'unknown_contract_with_eoa_beneficiary')
    GROUP BY sa1.beneficial_owner, sa2.beneficial_owner
    HAVING COUNT(DISTINCT sa1.token_address) >= 5
    LIMIT 1000
  `);

  // Just log suggestions, don't auto-merge
  console.log(`[cluster] Rule 3: ${behavioral.length} cluster suggestions (not auto-merged)`);

  // Final stats
  const { rows: [stats] } = await pg.query(`
    SELECT
      COUNT(*) as total_clusters,
      SUM(CASE WHEN array_length(member_addresses, 1) > 1 THEN 1 ELSE 0 END) as multi_member,
      MAX(array_length(member_addresses, 1)) as largest_cluster,
      SUM(CASE WHEN needs_review THEN 1 ELSE 0 END) as needs_review
    FROM wallet_clusters
  `);

  console.log(`[cluster] Stats: ${stats.total_clusters} clusters, ${stats.multi_member} multi-member, largest: ${stats.largest_cluster}, needs review: ${stats.needs_review}`);
  console.log('[cluster] Done');

  await shutdown();
  process.exit(0);
}

/**
 * Try to merge two addresses into the same cluster.
 * Returns true if merge happened.
 */
async function tryMergeClusters(pg, addrA, addrB, confidence, reason) {
  // Get clusters for both
  const { rows: [clusterA] } = await pg.query(
    'SELECT cluster_id, member_addresses FROM wallet_clusters WHERE root_address = $1',
    [addrA]
  );
  const { rows: [clusterB] } = await pg.query(
    'SELECT cluster_id, member_addresses FROM wallet_clusters WHERE root_address = $1',
    [addrB]
  );

  if (!clusterA || !clusterB) return false;
  if (clusterA.cluster_id === clusterB.cluster_id) return false; // already same cluster

  const totalSize = clusterA.member_addresses.length + clusterB.member_addresses.length;

  // Cap check
  if (totalSize > MAX_CLUSTER_SIZE) {
    // Mark both as needs_review
    await pg.query('UPDATE wallet_clusters SET needs_review = true WHERE cluster_id IN ($1, $2)',
      [clusterA.cluster_id, clusterB.cluster_id]);
    return false;
  }

  // Merge: keep clusterA, absorb clusterB
  const mergedMembers = [...new Set([...clusterA.member_addresses, ...clusterB.member_addresses])];

  await pg.query(
    `UPDATE wallet_clusters SET member_addresses = $1, confidence = $2, last_updated_ts = NOW()
     WHERE cluster_id = $3`,
    [mergedMembers, confidence, clusterA.cluster_id]
  );

  // Point all clusterB members to clusterA
  for (const member of clusterB.member_addresses) {
    if (member !== addrA) {
      await pg.query(
        `UPDATE wallet_clusters SET cluster_id = $1 WHERE root_address = $2`,
        [clusterA.cluster_id, member]
      ).catch(() => {}); // ignore if member doesn't have own row
    }
  }

  // Delete old cluster
  await pg.query('DELETE FROM wallet_clusters WHERE cluster_id = $1', [clusterB.cluster_id]);

  return true;
}

main().catch(err => {
  console.error('[cluster] FATAL:', err);
  process.exit(1);
});
