-- Wallet Intelligence Subsystem — Initial Schema
-- All tables in wallet_intel database

-- 1. labeled_addresses — seeded + manual + auto-detected
CREATE TABLE IF NOT EXISTS labeled_addresses (
  address       TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  category      TEXT NOT NULL,
  source        TEXT NOT NULL DEFAULT 'seed',
  confidence    REAL DEFAULT 1.0,
  added_ts      TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_la_category ON labeled_addresses (category);

-- 2. swap_attributions — partitioned by month on swap_ts
CREATE TABLE IF NOT EXISTS swap_attributions (
  swap_id               TEXT NOT NULL,
  swap_ts               TIMESTAMPTZ NOT NULL,
  tx_hash               TEXT NOT NULL,
  tx_from               TEXT,
  beneficial_owner      TEXT,
  token_address         TEXT NOT NULL,
  counterpart_token     TEXT,
  is_buy                BOOLEAN NOT NULL,
  amount_token          NUMERIC,
  amount_usd            NUMERIC,
  price_usd             NUMERIC,
  pool                  TEXT,
  block_number          BIGINT NOT NULL,
  log_index             INTEGER NOT NULL,
  attribution_class     TEXT NOT NULL,
  classification_confidence REAL DEFAULT 1.0,
  classification_reason TEXT
) PARTITION BY RANGE (swap_ts);

-- Monthly partitions Nov 2025 through Dec 2026
CREATE TABLE IF NOT EXISTS swap_attributions_2025_11 PARTITION OF swap_attributions
  FOR VALUES FROM ('2025-11-01') TO ('2025-12-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2025_12 PARTITION OF swap_attributions
  FOR VALUES FROM ('2025-12-01') TO ('2026-01-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_01 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_02 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-02-01') TO ('2026-03-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_03 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-03-01') TO ('2026-04-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_04 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-04-01') TO ('2026-05-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_05 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-05-01') TO ('2026-06-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_06 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-06-01') TO ('2026-07-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_07 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-07-01') TO ('2026-08-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_08 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-08-01') TO ('2026-09-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_09 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-09-01') TO ('2026-10-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_10 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-10-01') TO ('2026-11-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_11 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-11-01') TO ('2026-12-01');
CREATE TABLE IF NOT EXISTS swap_attributions_2026_12 PARTITION OF swap_attributions
  FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');

-- Indexes on parent (propagate to partitions)
CREATE INDEX IF NOT EXISTS idx_sa_owner_ts ON swap_attributions (beneficial_owner, swap_ts);
CREATE INDEX IF NOT EXISTS idx_sa_ts_class ON swap_attributions (swap_ts, attribution_class);
CREATE INDEX IF NOT EXISTS idx_sa_block ON swap_attributions (block_number, log_index);
CREATE INDEX IF NOT EXISTS idx_sa_token_owner ON swap_attributions (token_address, beneficial_owner);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sa_dedup ON swap_attributions (swap_id, swap_ts);

-- 3. wallet_clusters
CREATE TABLE IF NOT EXISTS wallet_clusters (
  cluster_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  root_address      TEXT NOT NULL UNIQUE,
  member_addresses  TEXT[] NOT NULL DEFAULT '{}',
  confidence        REAL DEFAULT 1.0,
  manual_confirmed  BOOLEAN DEFAULT FALSE,
  needs_review      BOOLEAN DEFAULT FALSE,
  created_ts        TIMESTAMPTZ DEFAULT NOW(),
  last_updated_ts   TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wc_members ON wallet_clusters USING GIN (member_addresses);

-- 4. wallet_origin (write-once per address)
CREATE TABLE IF NOT EXISTS wallet_origin (
  address                         TEXT PRIMARY KEY,
  first_seen_ts                   TIMESTAMPTZ,
  nonce_at_first_seen             INTEGER,
  wallet_age_days_at_first_seen   REAL,
  funding_source_address          TEXT,
  funding_source_class            TEXT,
  funding_amount_eth              NUMERIC,
  nonces_used_before_first_buy    INTEGER,
  freshness_score                 REAL
);

-- 5. wallet_token_lots (FIFO cost basis tracking)
CREATE TABLE IF NOT EXISTS wallet_token_lots (
  lot_id              BIGSERIAL PRIMARY KEY,
  cluster_id          UUID NOT NULL,
  token_address       TEXT NOT NULL,
  quantity_remaining  NUMERIC NOT NULL,
  cost_per_unit_usd   NUMERIC,
  acquired_ts         TIMESTAMPTZ NOT NULL,
  swap_id             TEXT
);
CREATE INDEX IF NOT EXISTS idx_wtl_cluster_token ON wallet_token_lots (cluster_id, token_address, acquired_ts);

-- 6. wallet_token_positions (denormalized current state)
CREATE TABLE IF NOT EXISTS wallet_token_positions (
  cluster_id          UUID NOT NULL,
  token_address       TEXT NOT NULL,
  current_quantity    NUMERIC DEFAULT 0,
  total_cost_basis_usd NUMERIC DEFAULT 0,
  unrealized_pnl_usd NUMERIC DEFAULT 0,
  dead_holding        BOOLEAN DEFAULT FALSE,
  last_updated_ts     TIMESTAMPTZ,
  PRIMARY KEY (cluster_id, token_address)
);

-- 7. wallet_trade_pnl
CREATE TABLE IF NOT EXISTS wallet_trade_pnl (
  id                  BIGSERIAL PRIMARY KEY,
  cluster_id          UUID NOT NULL,
  token_address       TEXT NOT NULL,
  sell_swap_id        TEXT NOT NULL,
  realized_pnl_usd   NUMERIC,
  lots_consumed_json  JSONB,
  sold_qty            NUMERIC,
  sold_at_usd_price   NUMERIC,
  sell_ts             TIMESTAMPTZ NOT NULL,
  gas_cost_usd        NUMERIC DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_wtp_cluster ON wallet_trade_pnl (cluster_id, sell_ts);
CREATE INDEX IF NOT EXISTS idx_wtp_token ON wallet_trade_pnl (token_address, sell_ts);

-- 8. wallet_profiles
CREATE TABLE IF NOT EXISTS wallet_profiles (
  cluster_id                    UUID PRIMARY KEY,
  primary_address               TEXT NOT NULL,
  realized_pnl_usd_alltime      NUMERIC DEFAULT 0,
  realized_pnl_usd_90d          NUMERIC DEFAULT 0,
  realized_pnl_usd_30d          NUMERIC DEFAULT 0,
  win_rate                      REAL,
  avg_win_usd                   NUMERIC,
  avg_loss_usd                  NUMERIC,
  median_hold_minutes           REAL,
  trade_count                   INTEGER DEFAULT 0,
  distinct_tokens_count         INTEGER DEFAULT 0,
  snipe_count                   INTEGER DEFAULT 0,
  snipe_success_rate            REAL,
  snipe_selectivity             REAL,
  sniper_class                  TEXT,
  tokens_rugged_count           INTEGER DEFAULT 0,
  tokens_died_count             INTEGER DEFAULT 0,
  rug_exposure_ratio            REAL,
  insider_score                 REAL,
  scammer_proximity_score       REAL,
  freshness_score_aggregate     REAL,
  tags                          TEXT[] DEFAULT '{}',
  computed_at_ts                TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_wp_insider ON wallet_profiles (insider_score DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_wp_pnl90 ON wallet_profiles (realized_pnl_usd_90d DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_wp_rug ON wallet_profiles (rug_exposure_ratio DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_wp_address ON wallet_profiles (primary_address);

-- 9. pump_events
CREATE TABLE IF NOT EXISTS pump_events (
  pump_event_id       BIGSERIAL PRIMARY KEY,
  token_address       TEXT NOT NULL,
  pump_start_ts       TIMESTAMPTZ NOT NULL,
  pump_end_ts         TIMESTAMPTZ,
  peak_price_usd      NUMERIC,
  multiplier          REAL,
  volume_during_usd   NUMERIC
);
CREATE INDEX IF NOT EXISTS idx_pe_token ON pump_events (token_address, pump_start_ts);

-- 10. pre_pump_accumulation
CREATE TABLE IF NOT EXISTS pre_pump_accumulation (
  id                              BIGSERIAL PRIMARY KEY,
  cluster_id                      UUID NOT NULL,
  token_address                   TEXT NOT NULL,
  pump_event_id                   BIGINT REFERENCES pump_events(pump_event_id),
  accumulation_window_start_ts    TIMESTAMPTZ,
  position_size_pct               REAL,
  position_size_usd               NUMERIC,
  subsequent_realized_pnl_usd     NUMERIC
);
CREATE INDEX IF NOT EXISTS idx_ppa_cluster ON pre_pump_accumulation (cluster_id);
CREATE INDEX IF NOT EXISTS idx_ppa_pump ON pre_pump_accumulation (pump_event_id);

-- 11. token_lifecycle_events
CREATE TABLE IF NOT EXISTS token_lifecycle_events (
  id                BIGSERIAL PRIMARY KEY,
  token_address     TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  event_ts          TIMESTAMPTZ NOT NULL,
  severity          TEXT,
  evidence_json     JSONB
);
CREATE INDEX IF NOT EXISTS idx_tle_token ON token_lifecycle_events (token_address, event_ts);

-- 12. deployer_profiles
CREATE TABLE IF NOT EXISTS deployer_profiles (
  deployer_address                    TEXT PRIMARY KEY,
  tokens_deployed_count               INTEGER DEFAULT 0,
  tokens_pumped_count                 INTEGER DEFAULT 0,
  tokens_rugged_count                 INTEGER DEFAULT 0,
  tokens_died_count                   INTEGER DEFAULT 0,
  deployer_age_days_at_first_deployment REAL,
  funding_source_class                TEXT,
  linked_deployers_json               JSONB DEFAULT '[]',
  deployer_class                      TEXT DEFAULT 'unknown',
  computed_at_ts                      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_dp_class ON deployer_profiles (deployer_class);
CREATE INDEX IF NOT EXISTS idx_dp_rugs ON deployer_profiles (tokens_rugged_count DESC);

-- 13. backfill_progress
CREATE TABLE IF NOT EXISTS backfill_progress (
  phase                     TEXT PRIMARY KEY,
  last_processed_swap_id    TEXT,
  last_processed_ts         TIMESTAMPTZ,
  last_processed_block      BIGINT DEFAULT 0,
  total_processed           BIGINT DEFAULT 0,
  status                    TEXT DEFAULT 'pending'
);

-- 14. global_base_rates
CREATE TABLE IF NOT EXISTS global_base_rates (
  metric          TEXT PRIMARY KEY,
  value           NUMERIC,
  computed_at_ts  TIMESTAMPTZ
);
