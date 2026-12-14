-- ClickHouse: token_bucket_features
-- The core time-series table, partitioned monthly, ordered by (token, time)
-- ReplacingMergeTree allows idempotent re-inserts during backfill

CREATE DATABASE IF NOT EXISTS chart_fingerprint;

CREATE TABLE IF NOT EXISTS chart_fingerprint.token_bucket_features (
    token_address       LowCardinality(String),
    bucket_start_ts     DateTime('UTC'),

    -- Price (7)
    open_price_usd      Float64,
    high_price_usd      Float64,
    low_price_usd       Float64,
    close_price_usd     Float64,
    return_bucket       Nullable(Float64),
    return_from_launch  Nullable(Float64),
    realized_volatility_intra Nullable(Float64),

    -- Volume (8)
    vol_usd_bucket      Float64,
    vol_usd_bucket_pct_of_24h_avg Nullable(Float64),
    vol_usd_bucket_pct_of_7d_avg  Nullable(Float64),
    buy_vol_usd         Float64,
    sell_vol_usd        Float64,
    buy_sell_usd_ratio  Nullable(Float64),
    trade_count_bucket  UInt32,
    largest_trade_usd_bucket Float64,
    avg_trade_size_usd_bucket Float64,

    -- Wallet activity (4)
    unique_buyers_bucket  UInt32,
    unique_sellers_bucket UInt32,
    new_buyers_bucket     UInt32,
    buy_to_sell_wallet_ratio_bucket Nullable(Float64),

    -- Liquidity (4)
    lp_usd_close        Nullable(Float64),
    lp_usd_delta_bucket Nullable(Float64),
    lp_to_mcap_ratio    Nullable(Float64),
    mcap_usd_close      Nullable(Float64),

    -- Holder distribution (4)
    top10_concentration_pct    Nullable(Float64),
    holders_with_1k_usd_plus  Nullable(UInt32),
    holder_count_total         Nullable(UInt32),
    holders_delta_bucket       Nullable(Int32),

    -- Token age (2)
    token_age_minutes   UInt64,
    token_age_bucket    LowCardinality(String),

    -- Smart wallet placeholders (4, Phase 2)
    smart_buy_count_bucket  Nullable(UInt32),
    smart_sell_count_bucket Nullable(UInt32),
    smart_buy_usd_bucket    Nullable(Float64),
    smart_sell_usd_bucket   Nullable(Float64),

    -- Origin context (4, denormalized)
    deployer_address    Nullable(String),
    deployer_age_at_token_launch_days Nullable(Float64),
    deployer_prior_token_count        Nullable(UInt32),
    initial_lp_funding_source         LowCardinality(String) DEFAULT '',

    -- Metadata
    inserted_at         DateTime DEFAULT now()
)
ENGINE = ReplacingMergeTree(inserted_at)
PARTITION BY toYYYYMM(bucket_start_ts)
ORDER BY (token_address, bucket_start_ts)
SETTINGS index_granularity = 8192;
