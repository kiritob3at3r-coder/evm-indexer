/**
 * Seed labeled_addresses table from:
 * 1. funding_sources.json (3,358 CEX/bridge/mixer/etc addresses)
 * 2. Known DEX routers (Uniswap V2/V3/V4, Sushi, etc)
 * 3. Known trading bot contracts (Banana Gun, Maestro, etc)
 * 4. Known MEV bots (jaredfromsubway, etc)
 * 5. Known aggregators (1inch, 0x, CowSwap, etc)
 * 6. Known bridges (Across, Stargate, etc)
 * 7. Burn/null addresses
 */
const fs = require('fs');
const config = require('../config');
const { getPg } = require('../src/lib/db');

// ---- Hardcoded known addresses ----

const DEX_ROUTERS = [
  // Uniswap
  ['0x7a250d5630b4cf539739df2c5dacb4c659f2488d', 'Uniswap V2 Router 02', 'dex_router'],
  ['0xf164fc0ec4e93095b804a4795bbe1e041497b92a', 'Uniswap V2 Router 01', 'dex_router'],
  ['0xe592427a0aece92de3edee1f18e0157c05861564', 'Uniswap V3 SwapRouter', 'dex_router'],
  ['0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45', 'Uniswap V3 SwapRouter02', 'dex_router'],
  ['0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad', 'Uniswap Universal Router V1', 'dex_router'],
  ['0x51c72848c68a965f66fa7a88855f9f7784502a7f', 'Uniswap Universal Router V2', 'dex_router'],
  ['0x66a9893cc07d91d95644aedd05d03f95e1dba8af', 'Uniswap V4 PoolManager', 'dex_router'],
  ['0x000000000004444c5dc75cb8d3f2c7a734d2b345', 'Uniswap V4 PositionManager', 'dex_router'],
  // SushiSwap
  ['0xd9e1ce17f2641f24ae83637ab66a2cca9c378b9f', 'SushiSwap Router', 'dex_router'],
  ['0x044b75f554b886a065b9567891e45c79542d7357', 'SushiSwap RouteProcessor3', 'dex_router'],
  // Curve
  ['0x99a58482bd75cbab83b27ec03ca68ff489b5788f', 'Curve Router', 'dex_router'],
  // Balancer
  ['0xba12222222228d8ba445958a75a0704d566bf2c8', 'Balancer Vault', 'dex_router'],
  // PancakeSwap
  ['0xefc0e701a824943b469a694ac564aa1eff7ab513', 'PancakeSwap SmartRouter', 'dex_router'],
  ['0x13f4ea83d0bd40e75c8222255bc855a974568dd4', 'PancakeSwap V3 Router', 'dex_router'],
];

const TRADING_BOTS = [
  // Banana Gun
  ['0x3328f7f4a1d1c57c35df56bbf0c9dcafca309c49', 'Banana Gun Router 2', 'trading_bot'],
  ['0xdb5889e35e379ef0498aae126fc2cce1fbd23216', 'Banana Gun Router 1', 'trading_bot'],
  ['0x22222222222222222222222222222222222222222', 'Banana Gun Router 3', 'trading_bot'],
  // Maestro
  ['0x80a64c6d7f12c47b7c66c5b4e20e72bc1fcd5d9e', 'Maestro Router 2', 'trading_bot'],
  ['0x4b8c0a0df725750aeb948816b4dffecd32ee9008', 'Maestro Router 1', 'trading_bot'],
  // Trojan
  ['0x29a2de950b6033e69707c80f2a4cef63db77213f', 'Trojan Router', 'trading_bot'],
  // BonkBot
  ['0xb0bababcd25b92ce1906b0e6221d4fce2a05e34c', 'BonkBot Router', 'trading_bot'],
  // Sigma
  ['0x4c82d1fbfe28c977cbb58d8c7ff8fcf9f70a2cca', 'Sigma Router', 'trading_bot'],
  // Photon
  ['0x9e16cb51c8689cc7fdd5e805c7d009e900bd6481', 'Photon Router', 'trading_bot'],
  // PepeBoost
  ['0x2570be6e5400b09c596c89dc2abdd68db00b3a7a', 'PepeBoost Router', 'trading_bot'],
  // Shuriken
  ['0x6747bcaf9bd5a5f0758cbe08903490e45ddfacb5', 'Shuriken Router', 'trading_bot'],
  // GMGN
  ['0x08baf37cfeaff1e8e2a8695ed9b7dc3cf96beb9d', 'GMGN Router', 'trading_bot'],
  // FlockTrader
  ['0x990636ecb3ff04d33d92e970d3d588bf5cd8d086', 'FlockTrader Router', 'trading_bot'],
  // Generic high-volume unverified bot routers (from top maker analysis)
  ['0xfbd4cdb413e45a52e2c8312f670e9ce67e794c37', 'Unknown Bot Router (high volume)', 'trading_bot'],
  ['0x63242a4ea82847b20e506b63b0e2e2eff0cc6cb0', 'Unknown Bot Router 2', 'trading_bot'],
  ['0xbdb3ba9ffe392549e1f8658dd2630c141fdf47b6', 'Unknown Bot Router 3', 'trading_bot'],
  ['0x4313c378cc91ea583c91387b9216e2c03096b27f', 'Unknown Bot Router 4', 'trading_bot'],
  ['0xf48a3f7c0575c85cf4529aa220caf3c055773f1c', 'Unknown Bot Router 5', 'trading_bot'],
  ['0x278d858f05b94576c1e6f73285886876ff6ef8d2', 'Unknown Bot Router 6', 'trading_bot'],
  ['0x75ab076a00d76478e5fcc21cfd95113802f06d23', 'Unknown Bot Router 7', 'trading_bot'],
  ['0x503972ee3a62480f66e7a1bd485dd5f7da754bec', 'Unknown Bot Router 8', 'trading_bot'],
  ['0xedabedf97715ec162b0f1664947eeec3e887349d', 'Unknown Bot Router 9', 'trading_bot'],
];

const MEV_BOTS = [
  ['0x1f2f10d1c40777ae1da742455c65828ff36df387', 'jaredfromsubway MEV Bot 2', 'mev_bot'],
  ['0x6b75d8af000000e20b7a7ddf000ba900b4009a80', 'jaredfromsubway MEV Bot 1', 'mev_bot'],
  ['0xae2fc483527b8ef99eb5d9b44875f005ba1fae13', 'jaredfromsubway MEV Bot 3', 'mev_bot'],
  ['0x56e6fa0e461f92644c6ab8446ea1613f4d72a756', 'MEV Sandwich Bot (SandwichSwap)', 'mev_bot'],
  ['0x00000000000747d525e898424e8774f7eb317d00', 'Flashbots Protect Router', 'mev_bot'],
  ['0xa69babef1ca67a37ffaf7a485dfff3382056e78c', 'Wintermute MEV', 'mev_bot'],
];

const AGGREGATORS = [
  // 1inch
  ['0x1111111254eeb25477b68fb85ed929f73a960582', '1inch Router V5', 'aggregator'],
  ['0x111111125421ca6dc452d289314280a0f8842a65', '1inch Router V6', 'aggregator'],
  ['0x11111112542d85b3ef69ae05771c2dccff4faa26', '1inch Router V3', 'aggregator'],
  // 0x Protocol
  ['0xdef1c0ded9bec7f1a1670819833240f027b25eff', '0x Exchange Proxy', 'aggregator'],
  // CowSwap
  ['0x9008d19f58aabd9ed0d60971565aa8510560ab41', 'CowSwap GPv2Settlement', 'aggregator'],
  // Paraswap
  ['0xdef171fe48cf0115b1d80b88dc8eab59176fee57', 'Paraswap V5 AugustusSwapper', 'aggregator'],
  // Kyber
  ['0x6131b5fae19ea4f9d964eac0408e4408b66337b5', 'Kyber MetaAggregator', 'aggregator'],
  // Odos
  ['0xcf5540fffcdc3d510b18bfca6d2b9987b0772559', 'Odos Router V2', 'aggregator'],
  // OpenOcean
  ['0x6352a56caadc4f1e25cd6c75970fa768a3304e64', 'OpenOcean Exchange', 'aggregator'],
];

const BRIDGES = [
  // Across
  ['0x5c7bcd6e7de5005b46b9c230213d3c02c8e3d459', 'Across V2 SpokePool', 'bridge'],
  // Stargate
  ['0x8731d54e9d02c286767d56ac03e8037c07e01e98', 'Stargate Router', 'bridge'],
  // Hop Protocol
  ['0xb8901acb165ed027e32754e0ffe830802919727f', 'Hop Protocol ETH Bridge', 'bridge'],
  // Synapse
  ['0x2796317b0ff8538f253012862c06787adfb8ceb6', 'Synapse Bridge', 'bridge'],
  // Wormhole
  ['0x3ee18b2214aff97000d974cf647e7c347e8fa585', 'Wormhole Token Bridge', 'bridge'],
];

const BURN_NULL = [
  ['0x0000000000000000000000000000000000000000', 'Null Address', 'burn'],
  ['0x000000000000000000000000000000000000dead', 'Burn Address (dead)', 'burn'],
  ['0xdead000000000000000000000000000000000000', 'Burn Address (0xdead...)', 'burn'],
  ['0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'Native ETH Placeholder', 'burn'],
];

// Category mapping from funding_sources.json to our categories
const FUNDING_SOURCE_CATEGORY_MAP = {
  cex: 'cex',
  bridge: 'bridge',
  mixer: 'mixer',
  malicious: 'malicious',
  staking: 'staking',
  custody: 'custody',
  onramp: 'onramp',
  casino: 'casino',
  pool: 'dex_router',
  other: 'other',
};

async function seed() {
  const pg = getPg();

  // 1. Load funding_sources.json
  console.log('[seed] Loading funding_sources.json...');
  const raw = JSON.parse(fs.readFileSync(config.fundingSourcesPath, 'utf8'));
  const addresses = raw.addresses || raw; // handle nested or flat format
  const fundingEntries = [];
  for (const [addr, info] of Object.entries(addresses)) {
    if (!info || typeof info !== 'object' || !info.category) continue;
    const cat = FUNDING_SOURCE_CATEGORY_MAP[info.category] || 'other';
    fundingEntries.push([addr.toLowerCase(), info.label || `${info.category} ${addr.slice(0, 8)}`, cat, 'funding_sources_json']);
  }
  console.log(`[seed] Loaded ${fundingEntries.length} addresses from funding_sources.json`);

  // 2. Combine all hardcoded lists
  const hardcoded = [
    ...DEX_ROUTERS.map(([a, l, c]) => [a.toLowerCase(), l, c, 'hardcoded']),
    ...TRADING_BOTS.map(([a, l, c]) => [a.toLowerCase(), l, c, 'hardcoded']),
    ...MEV_BOTS.map(([a, l, c]) => [a.toLowerCase(), l, c, 'hardcoded']),
    ...AGGREGATORS.map(([a, l, c]) => [a.toLowerCase(), l, c, 'hardcoded']),
    ...BRIDGES.map(([a, l, c]) => [a.toLowerCase(), l, c, 'hardcoded']),
    ...BURN_NULL.map(([a, l, c]) => [a.toLowerCase(), l, c, 'hardcoded']),
  ];
  console.log(`[seed] ${hardcoded.length} hardcoded addresses`);

  // 3. Merge (hardcoded takes priority over funding_sources for overlapping addresses)
  const allMap = new Map();
  for (const [addr, label, cat, src] of fundingEntries) {
    allMap.set(addr, { label, category: cat, source: src });
  }
  for (const [addr, label, cat, src] of hardcoded) {
    allMap.set(addr, { label, category: cat, source: src });
  }

  console.log(`[seed] Total unique addresses: ${allMap.size}`);

  // 4. Bulk upsert
  const client = await pg.connect();
  try {
    await client.query('BEGIN');

    let inserted = 0;
    const batch = [];

    for (const [addr, info] of allMap) {
      batch.push([addr, info.label, info.category, info.source]);
      if (batch.length >= 500) {
        inserted += await upsertBatch(client, batch);
        batch.length = 0;
      }
    }
    if (batch.length > 0) {
      inserted += await upsertBatch(client, batch);
    }

    await client.query('COMMIT');
    console.log(`[seed] Upserted ${inserted} addresses`);

    // 5. Print summary by category
    const summary = await client.query(
      'SELECT category, COUNT(*) as count FROM labeled_addresses GROUP BY category ORDER BY count DESC'
    );
    console.log('\n[seed] Labels by category:');
    for (const row of summary.rows) {
      console.log(`  ${row.category}: ${row.count}`);
    }
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  await pg.end();
}

async function upsertBatch(client, batch) {
  const values = [];
  const placeholders = [];
  let idx = 1;
  for (const [addr, label, category, source] of batch) {
    placeholders.push(`($${idx}, $${idx+1}, $${idx+2}, $${idx+3})`);
    values.push(addr, label, category, source);
    idx += 4;
  }

  const result = await client.query(`
    INSERT INTO labeled_addresses (address, label, category, source)
    VALUES ${placeholders.join(',')}
    ON CONFLICT (address) DO UPDATE SET
      label = EXCLUDED.label,
      category = EXCLUDED.category,
      source = EXCLUDED.source,
      added_ts = NOW()
  `, values);

  return result.rowCount;
}

seed().catch(err => {
  console.error('[seed] FATAL:', err);
  process.exit(1);
});
