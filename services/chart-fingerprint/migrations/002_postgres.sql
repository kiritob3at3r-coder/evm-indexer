-- PostgreSQL: chart_fingerprint database
-- All tables except token_bucket_features (which lives in ClickHouse)

CREATE EXTENSION IF NOT EXISTS vector;

-- Window summary vectors for similarity search (pgvector)
CREATE TABLE IF NOT EXISTS token_window_vectors (
    token_address   TEXT NOT NULL,
    bucket_start_ts TIMESTAMPTZ NOT NULL,
    window_size     TEXT NOT NULL,  -- '6h', '24h', '7d'
    age_cohort      TEXT NOT NULL,  -- '0-6h', '6-24h', '1-7d', '7-30d', '30-90d', '90d+'
    mcap_cohort     TEXT NOT NULL,  -- '<100k', '100k-1M', '1M-10M', '10M-100M', '100M+'
    vector          vector(180),
    computed_at     TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (token_address, bucket_start_ts, window_size)
);

-- Partial HNSW indexes per window_size for fast cosine similarity
CREATE INDEX IF NOT EXISTS idx_vectors_6h_hnsw ON token_window_vectors
    USING hnsw (vector vector_cosine_ops)
    WHERE window_size = '6h';
CREATE INDEX IF NOT EXISTS idx_vectors_24h_hnsw ON token_window_vectors
    USING hnsw (vector vector_cosine_ops)
    WHERE window_size = '24h';
CREATE INDEX IF NOT EXISTS idx_vectors_7d_hnsw ON token_window_vectors
    USING hnsw (vector vector_cosine_ops)
    WHERE window_size = '7d';

-- Lookup indexes for filtering by cohort during queries
CREATE INDEX IF NOT EXISTS idx_vectors_cohort ON token_window_vectors(age_cohort, mcap_cohort, window_size);
CREATE INDEX IF NOT EXISTS idx_vectors_token ON token_window_vectors(token_address, window_size);

-- Cohort statistics for z-score normalization
CREATE TABLE IF NOT EXISTS cohort_statistics (
    age_bucket      TEXT NOT NULL,
    mcap_bucket     TEXT NOT NULL,
    feature_name    TEXT NOT NULL,
    window_size     TEXT NOT NULL,
    stat_type       TEXT NOT NULL,  -- 'mean', 'stddev'
    value           DOUBLE PRECISION NOT NULL,
    sample_count    INTEGER NOT NULL,
    updated_at      TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (age_bucket, mcap_bucket, feature_name, window_size, stat_type)
);

-- Outcome labels per bucket
CREATE TABLE IF NOT EXISTS token_bucket_outcomes (
    token_address       TEXT NOT NULL,
    bucket_start_ts     TIMESTAMPTZ NOT NULL,
    outcome_return_1h   DOUBLE PRECISION,
    outcome_return_6h   DOUBLE PRECISION,
    outcome_return_24h  DOUBLE PRECISION,
    outcome_return_7d   DOUBLE PRECISION,
    outcome_max_return_24h   DOUBLE PRECISION,
    outcome_max_drawdown_24h DOUBLE PRECISION,
    outcome_volume_24h_usd   DOUBLE PRECISION,
    outcome_label       TEXT,  -- 'big_winner', 'winner', 'flat', 'loser', 'rugged'
    computed_at         TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (token_address, bucket_start_ts)
);
CREATE INDEX IF NOT EXISTS idx_outcomes_label ON token_bucket_outcomes(outcome_label);

-- Anchor tokens (manually curated reference setups)
CREATE TABLE IF NOT EXISTS anchor_tokens (
    anchor_id       TEXT PRIMARY KEY,
    anchor_name     TEXT NOT NULL,
    anchor_description TEXT,
    token_address   TEXT NOT NULL,
    start_bucket_ts TIMESTAMPTZ NOT NULL,
    end_bucket_ts   TIMESTAMPTZ NOT NULL,
    category        TEXT NOT NULL,
    created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- Anchor match scores (populated by pattern-evaluator in future phase)
CREATE TABLE IF NOT EXISTS anchor_match_scores (
    token_address   TEXT NOT NULL,
    bucket_start_ts TIMESTAMPTZ NOT NULL,
    anchor_id       TEXT NOT NULL REFERENCES anchor_tokens(anchor_id),
    window_size     TEXT NOT NULL,
    similarity_score DOUBLE PRECISION NOT NULL,
    computed_at     TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (token_address, bucket_start_ts, anchor_id, window_size)
);

-- Backfill progress tracking
CREATE TABLE IF NOT EXISTS backfill_progress (
    token_address           TEXT PRIMARY KEY,
    last_completed_bucket_ts TIMESTAMPTZ,
    status                  TEXT DEFAULT 'pending',
    updated_at              TIMESTAMPTZ DEFAULT NOW()
);

-- Token metadata cache (deployer info, computed once)
CREATE TABLE IF NOT EXISTS token_metadata_cache (
    token_address                   TEXT PRIMARY KEY,
    deployer_address                TEXT,
    deployer_age_at_launch_days     DOUBLE PRECISION,
    deployer_prior_token_count      INTEGER,
    initial_lp_funding_source       TEXT,
    first_trade_ts                  TIMESTAMPTZ,
    computed_at                     TIMESTAMPTZ DEFAULT NOW()
);

-- First-time buyer tracking per token
CREATE TABLE IF NOT EXISTS token_buyer_first_seen (
    token_address   TEXT NOT NULL,
    wallet_address  TEXT NOT NULL,
    first_buy_ts    TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (token_address, wallet_address)
);
CREATE INDEX IF NOT EXISTS idx_buyer_token ON token_buyer_first_seen(token_address);
