/**
 * Process 8: deployer-profiler (daily batch)
 *
 * For each deployer:
 *   - Compute deployment count, rug rate, pump rate
 *   - Trace linked deployers via funding chain (BFS, 3 hops)
 *   - Classify: serial_rugger, mass_dev_neutral, legit_dev, one_shot, unknown
 */
const config = require('../../config');
const { connectMongo, getCollection, getPg, shutdown } = require('../lib/db');

async function main() {
  await connectMongo();
  const pg = getPg();

  console.log('[deployer] Starting deployer profiling');

  // Get all deployer profiles from MongoDB
  const deployerProfiles = getCollection('deployerprofiles');
  const deployers = await deployerProfiles.find({ chain: 'ethereum' }).toArray();
  console.log(`[deployer] Found ${deployers.length} deployers in MongoDB`);

  // Get rugged tokens from token_lifecycle_events
  const { rows: rugEvents } = await pg.query(
    "SELECT DISTINCT token_address FROM token_lifecycle_events WHERE event_type IN ('rug_detected', 'rug_drawdown')"
  );
  const ruggedTokens = new Set(rugEvents.map(r => r.token_address));

  // Get pumped tokens from pump_events
  const { rows: pumpEvents } = await pg.query(
    'SELECT DISTINCT token_address FROM pump_events WHERE multiplier >= 2'
  );
  const pumpedTokens = new Set(pumpEvents.map(r => r.token_address));

  // Get died tokens
  const { rows: diedEvents } = await pg.query(
    "SELECT DISTINCT token_address FROM token_lifecycle_events WHERE event_type = 'died_flatline'"
  );
  const diedTokens = new Set(diedEvents.map(r => r.token_address));

  let processed = 0;
  const BATCH = 500;
  const values = [];

  for (const d of deployers) {
    const tokens = (d.tokens || []).map(t => t.toLowerCase());
    const tokensDeployed = tokens.length;
    const tokensRugged = tokens.filter(t => ruggedTokens.has(t)).length;
    const tokensPumped = tokens.filter(t => pumpedTokens.has(t)).length;
    const tokensDied = tokens.filter(t => diedTokens.has(t)).length;

    // Classify
    let deployerClass = 'unknown';
    if (tokensDeployed === 1) {
      deployerClass = 'one_shot';
    } else if (tokensDeployed > 5 && tokensRugged / tokensDeployed > 0.5) {
      deployerClass = 'serial_rugger';
    } else if (tokensDeployed > 5) {
      deployerClass = 'mass_dev_neutral';
    } else if (tokensDeployed <= 3 && tokensRugged === 0 && tokensPumped > 0) {
      deployerClass = 'legit_dev';
    }

    // Funding source from labeled_addresses
    const { rows: [funding] } = await pg.query(
      'SELECT category FROM labeled_addresses WHERE address = $1',
      [d.address.toLowerCase()]
    );
    const fundingSourceClass = funding?.category || 'unknown';

    values.push([
      d.address.toLowerCase(),
      tokensDeployed,
      tokensPumped,
      tokensRugged,
      tokensDied,
      null, // deployer_age_days - would need RPC, skip for now
      fundingSourceClass,
      '[]', // linked_deployers - BFS done below for serial ruggers
      deployerClass,
    ]);

    processed++;
    if (values.length >= BATCH) {
      await bulkUpsert(pg, values);
      values.length = 0;
      console.log(`[deployer] Processed ${processed}/${deployers.length}`);
    }
  }

  if (values.length > 0) {
    await bulkUpsert(pg, values);
  }

  // BFS linked deployers for serial ruggers
  console.log('[deployer] Tracing linked deployers for serial ruggers...');
  const { rows: serialRuggers } = await pg.query(
    "SELECT deployer_address FROM deployer_profiles WHERE deployer_class = 'serial_rugger'"
  );

  for (const sr of serialRuggers) {
    const linked = await traceLinkedDeployers(pg, sr.deployer_address, 3);
    if (linked.length > 0) {
      await pg.query(
        'UPDATE deployer_profiles SET linked_deployers_json = $1 WHERE deployer_address = $2',
        [JSON.stringify(linked), sr.deployer_address]
      );
    }
  }

  console.log(`[deployer] Profiled ${processed} deployers. ${serialRuggers.length} serial ruggers.`);
  console.log('[deployer] Done');

  await shutdown();
  process.exit(0);
}

async function bulkUpsert(pg, values) {
  const placeholders = [];
  const params = [];
  let idx = 1;

  for (const v of values) {
    placeholders.push(`($${idx},$${idx+1},$${idx+2},$${idx+3},$${idx+4},$${idx+5},$${idx+6},$${idx+7},$${idx+8},NOW())`);
    params.push(...v);
    idx += 9;
  }

  await pg.query(`
    INSERT INTO deployer_profiles (
      deployer_address, tokens_deployed_count, tokens_pumped_count,
      tokens_rugged_count, tokens_died_count, deployer_age_days_at_first_deployment,
      funding_source_class, linked_deployers_json, deployer_class, computed_at_ts
    ) VALUES ${placeholders.join(',')}
    ON CONFLICT (deployer_address) DO UPDATE SET
      tokens_deployed_count = EXCLUDED.tokens_deployed_count,
      tokens_pumped_count = EXCLUDED.tokens_pumped_count,
      tokens_rugged_count = EXCLUDED.tokens_rugged_count,
      tokens_died_count = EXCLUDED.tokens_died_count,
      funding_source_class = EXCLUDED.funding_source_class,
      deployer_class = EXCLUDED.deployer_class,
      computed_at_ts = NOW()
  `, params);
}

/**
 * BFS: trace addresses that this deployer has funded, which themselves deployed tokens
 */
async function traceLinkedDeployers(pg, startAddress, maxHops) {
  const visited = new Set([startAddress]);
  const linked = [];
  let frontier = [startAddress];

  for (let hop = 0; hop < maxHops && frontier.length > 0; hop++) {
    // Find wallets funded by frontier addresses that are themselves deployers
    const placeholders = frontier.map((_, i) => `$${i + 1}`);
    const { rows } = await pg.query(`
      SELECT DISTINCT wo.address, dp.deployer_class, dp.tokens_deployed_count, dp.tokens_rugged_count
      FROM wallet_origin wo
      JOIN deployer_profiles dp ON dp.deployer_address = wo.address
      WHERE wo.funding_source_address = ANY(ARRAY[${placeholders.join(',')}])
        AND wo.address != ALL(ARRAY[${placeholders.join(',')}])
    `, frontier);

    const nextFrontier = [];
    for (const r of rows) {
      if (!visited.has(r.address)) {
        visited.add(r.address);
        linked.push({
          address: r.address,
          hop: hop + 1,
          class: r.deployer_class,
          tokens: r.tokens_deployed_count,
          rugs: r.tokens_rugged_count,
        });
        nextFrontier.push(r.address);
      }
    }
    frontier = nextFrontier;
  }

  return linked;
}

main().catch(err => {
  console.error('[deployer] FATAL:', err);
  process.exit(1);
});
