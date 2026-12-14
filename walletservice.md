Build the wallet intelligence subsystem — standalone PM2 service
Goal
Build a standalone subsystem that produces wallet-level intelligence for every Ethereum address that has traded in our 6-month indexed history and going forward. It runs as separate PM2 processes, with its own database, and reads (but never writes) from the existing indexer.
Standalone — no integration with the chart fingerprint subsystem at this stage. The wallet intel database will be consumed later. For now: build it, backfill it, keep it current.
What the subsystem produces
For every wallet (address or cluster of addresses operated by the same trader):

Identity: cluster membership, primary address, attribution context for their swaps
PnL: realized + unrealized USD PnL, win rate, average win vs loss, gas costs
Trading style: sniper / accumulator / whale / retail / bot; hold times; trade frequency; selectivity
Origin: when first seen, wallet age at that time, on-chain nonce at first appearance, funding source classification
Insider behavior: how often this wallet accumulated tokens before pump events, compared to base rate
Scam/rug exposure: fraction of bought tokens that subsequently rugged or died
Deployer relationship: did this wallet deploy tokens? did it fund a deployer?

For every deployer:

Deployment count, rug rate, pump rate, linked alt-deployer wallets, funding source class, deployer classification

Where things live

Existing indexer code: [FILL IN]
Existing indexer database: Postgres at [FILL IN] — read-only access
New subsystem code: [FILL IN, e.g. ./services/wallet-intel/]
New subsystem database: separate Postgres database wallet_intel
PM2 ecosystem: extend existing config or use new one in subsystem folder

Do not modify the indexer's database schema or code. Read from it; never write to it.
Critical design decisions — read carefully before any code
Decision 1: Who counts as the trader for a given swap?
Do not blindly use tx.from. The actual trader is the beneficial owner of the tokens after the swap — the address that ends up holding the tokens (for a buy) or that previously held them (for a sell). Often but not always tx.from.
Classify every swap into one of these attribution_class values:
ClassMeaningAttribute?direct_eoatx.from is an EOA, swap goes through standard router, tokens land in tx.fromYES — attribute to tx.fromaa_smart_wallettx.from is a bundler/relayer, beneficial owner is an ERC-4337 or Safe walletYES — attribute to the smart wallettrading_bot_proxytx.from is the user's EOA, but routed via a known trading bot contract (Banana Gun, Maestro, Sigma, BonkBot, Trojan, Photon, GMGN, etc.)YES — attribute to tx.frombridge_inflowtx.from is a known bridge contract; beneficial owner derived from the final transferYES — attribute to ultimate recipientcex_hot_wallettx.from is a known CEX hot walletNO — cannot attribute to a user, excludemev_searcherKnown MEV searcher contract or detected sandwich/JIT/arb patternNO — log separatelywash_or_sandwichHeuristically detected wash trade or sandwich victim/perpNO — log separatelyaggregator_internalInternal hop within a multi-hop aggregator routeNO — only count the user-facing legunknown_contracttx.from is a contract not in any known list, pattern doesn't match heuristicsLOG, do not attribute to a wallet profile
For each swap, write to swap_attributions(swap_id, beneficial_owner, attribution_class, classification_confidence, classification_reason). Only swaps with attribution_class IN ('direct_eoa', 'aa_smart_wallet', 'trading_bot_proxy', 'bridge_inflow') flow into wallet profiles.
Build a labeled_addresses table seeded with:

Known CEX hot wallets (Binance, Coinbase, OKX, Kraken, Bybit, Bitget, Kucoin, MEXC, Gate.io — top hot wallets, available from Etherscan labels or public lists)
Known MEV searchers (jaredfromsubway.eth, other public MEV addresses, common sandwich patterns)
Known trading bot proxies (Banana Gun, Maestro, Sigma, BonkBot, Trojan, Photon, GMGN, Bonkbot v2, Pepeboost, etc. — by router contract address)
Known bridge contracts (Across, Stargate, LayerZero endpoints, Hop, Synapse, Arbitrum/Optimism canonical bridges)
Known aggregator internals (0x, 1inch, CowSwap, Paraswap, Kyber)
Known DEX router contracts (Uniswap V2/V3/V4, Sushi, Maverick, Curve, Balancer)
Known burn/null addresses

This list is critical and shapes everything downstream. Seed it from publicly available labels at startup. Provide a CLI command for me to add labels manually as we encounter new contracts.
Decision 2: Wallet clustering — multi-address traders
Many traders use multiple addresses. Score them as a unit (cluster), not per-address.
Build clusters via these rules, in order:

Direct funding (high confidence, auto-merge): Address B's first ETH came from Address A within 24h, and A funded B with > 0.05 ETH. Cluster them.
Common funding source (medium confidence, auto-merge if strict criteria met): Addresses A and B were both funded within a 1h window from the same source address C, AND C is not a CEX/aggregator/bridge/MEV/mixer, AND C has funded fewer than 5 addresses total. Cluster A, B, C.
Behavioral correlation (low confidence, propose only): Addresses trade the same tokens within 5 minutes of each other > 5 times. Create a cluster suggestion; do not auto-merge.
Manual override: CLI for me to confirm, reject, split, or merge clusters.

Cap auto-clustering at 20 addresses per cluster. Beyond that, mark needs_review and stop auto-merging. This prevents mixer-output mega-clusters.
Maintain wallet_clusters(cluster_id, root_address, member_addresses[], confidence, manual_confirmed, created_ts, last_updated_ts). Every wallet belongs to exactly one cluster (default: cluster of one containing just itself).
All profile metrics get computed at the cluster level. Lookups indexed by both individual address and cluster_id.
Decision 3: PnL accounting
Use FIFO cost basis. Compute realized PnL only on completed sales.
For each (cluster_id, token_address) pair, maintain:

open_lots — {quantity, cost_per_unit_usd, acquired_ts} array
realized_pnl_usd — running total
total_gas_paid_usd — sum across all swaps for this token
last_activity_ts

On buy: append a new lot.
On sell: pop FIFO from open_lots, compute (sell_price - lot_cost_per_unit) × lot_quantity for each consumed lot. Track partial lot consumption.
Pricing: derive USD price from the swap itself when paired against USDT/USDC/DAI/WETH-with-known-USD-price. For other pairings, look up the priced leg in the indexer at the swap timestamp. If no USD price is derivable, mark trade as price_unknown and exclude from PnL math (log for later review).
Tokens received via transfer/mint (not swap): cost basis is zero. Tag received_via_transfer = true. Their eventual sale contributes 100% gain to PnL but the wallet didn't "trade" them.
Failed transactions: do not contribute to PnL, but DO contribute gas cost to total_gas_paid_usd. Frequent-fail wallets show up later as bots.
Token-to-token swaps: when wallet swaps token A → token B (no USD in path), the "sale" of A realizes PnL based on the USD value of B received, and the "buy" of B creates a lot with cost_per_unit equal to USD value of A spent. Both legs need USD pricing at the swap moment.
Rugged-but-still-held positions: don't count unrealized PnL on positions in tokens with no liquidity. Tag these positions as dead_holding; report them separately, not in PnL totals.
Decision 4: Sniper classification
Per-trade signal aggregating to per-wallet trait.
For every buy:

entry_rank_in_token — was this the Nth distinct buyer of this token? (Use beneficial_owner; ignore non-attributable swaps.)
block_offset_from_first_trade — blocks between this buy and the token's first DEX trade
is_snipe — true if entry_rank_in_token ≤ 10 AND block_offset_from_first_trade ≤ 3

Per wallet cluster aggregates:

snipe_count
snipe_success_rate — % of snipes exited profitably (or still holds at unrealized gain on a non-dead token)
snipe_avg_hold_minutes — median across snipes
snipe_selectivity — snipe_count / number_of_new_token_launches_during_active_window. <1% strategic, >20% bot.

Wallet sniper classification:

pure_snipe_bot — selectivity > 30%, avg_hold < 30min, snipe_count > 50
strategic_sniper — selectivity < 5%, snipe_count > 5, snipe_success_rate > 50%
occasional_sniper — snipe_count between 2 and 5
not_a_sniper — snipe_count < 2

Decision 5: Fresh wallet + funding source profiling
When a wallet first appears in our data as an attributable buyer, capture its origin context. Write-once: never update after first capture.
Fields per address (not per cluster):

first_seen_ts — timestamp of first attributable swap
nonce_at_first_seen — the EOA's nonce at the time of that first swap
wallet_age_days_at_first_seen — days between wallet's first-ever outbound tx and first_seen_ts
funding_source_address — address that sent the wallet's first ETH
funding_source_class — categorical:

cex_withdrawal — funding source is a labeled CEX hot wallet
mixer — Tornado Cash or similar
known_scammer — funding source has scammer_score > threshold in our system
linked_to_other_wallets — funding source has funded > N other wallets in a short window (sybil pattern); N = 5 in 1h
another_indexed_wallet — funded by another wallet already in our database
direct_bridge_inflow — first ETH came from a bridge
unknown_eoa — funded by an EOA with no profile data


funding_amount_eth — initial funding size
nonces_used_before_first_token_buy — count of pre-trading nonces (other transactions before the first token buy)

Freshness score 0-100 combining the above. High freshness = young wallet, low nonce, suspicious funding. Low freshness = mature, varied activity, CEX-funded.
Freshness is contextual, not inherently good or bad:

Fresh + mixer-funded + sniped a token → likely team/insider
Fresh + CEX-funded + bought based on hype → likely new retail

Decision 6: Insider detection
For each token in the history, identify pump events: timestamps where the token had a > 2x price move over a < 24h window on > $50k volume in that window. One token can have multiple pump events.
For each pump event, define pre-pump accumulation window: 6-72h before pump start.
Identify wallets (clusters) that accumulated in that window meeting ANY of:

Position size > 0.5% of supply
Position size > $5k USD
Among top-50 buyers of the token in that window by quantity

Tag those (cluster_id, token_address, pump_event_id) as pre_pump_accumulation events.
Per wallet:

pre_pump_accumulation_count
pre_pump_accumulation_with_profit_count — exited the position profitably after the pump
pre_pump_base_rate — control: of all tokens this wallet bought, what % were in some token's pre-pump window? Compare to the global base rate (which you compute quarterly).
insider_score 0-100, computed as a function of count, profitability, and lift over the global base rate.

The base rate comparison is what separates real insider signal from luck. A wallet that buys 500 tokens and 25 of them pump (~5%) is at base rate. A wallet that buys 20 tokens and 8 of them pump (40%) is genuine signal.
Decision 7: Rug/scam exposure
For each wallet cluster:

tokens_bought_count — distinct tokens bought
tokens_rugged_count — bought tokens that subsequently rugged. A rug = LP removed, owner privilege abuse, or > 95% drawdown with no recovery within 7 days
tokens_died_count — flatlined, no meaningful trading for > 14 days after their purchase
rug_exposure_ratio — tokens_rugged_count / tokens_bought_count
scammer_proximity_score — separate metric: how many wallets this cluster has funded or been funded by have themselves been flagged as serial-rugger or scammer-funded

Two distinct profiles emerge from the combination:

High rug_exposure_ratio + high realized_pnl_usd → likely scammer (made money on rugs, often deployer-adjacent)
High rug_exposure_ratio + negative realized_pnl_usd → just a degen who picks badly

Neither metric alone is conclusive; the combination matters.
Decision 8: Deployer profiling
Separate but related. For each address that has deployed a token contract:

tokens_deployed_count
tokens_pumped_2x_count
tokens_rugged_count
tokens_died_count
deployer_age_days_at_first_deployment
funding_source_class — same categorical as wallet funding
linked_deployers — addresses funded by this deployer that themselves deployed tokens. BFS up to 3 hops with cycle detection.
deployer_class:

serial_rugger — > 5 deployments, > 50% rug rate
mass_dev_neutral — > 5 deployments, balanced rug/winner ratio (memecoin grinder)
legit_dev — < 3 deployments, all live or pumping, low rug rate, funding from CEX, deployer wallet has personal-use history
one_shot — exactly 1 deployment
unknown — not enough data



linked_deployers is the critical field — a serial scammer cycles wallets (main → alt → deploy → funds back to main → fund alt2 → deploy → ...). The chain reveals the actor.
Architecture: PM2 processes
Define all processes in ecosystem.config.js in the subsystem folder. All processes connect to the wallet_intel Postgres database. All have read-only access to the indexer.
Process 1: swap-attributor (continuous, real-time)
Tails the indexer's swap stream (find the mechanism in Step 0 — Redis pub/sub, Kafka, or polling). For each new swap:

Classify into attribution_class using labeled_addresses + heuristics
Resolve beneficial_owner
Write to swap_attributions
Publish event to internal queue for downstream consumers

Performance: 99% of swaps classified within 2 seconds of arrival.
Process 2: wallet-balance-tracker (continuous, real-time)
Consumes attributable swap events. For each:

Resolve beneficial_owner to its cluster_id (default: own address if no cluster yet)
Update wallet_token_lots with FIFO logic
If a sell: compute realized PnL, write to wallet_trade_pnl
Update wallet_token_positions denormalized snapshot

Idempotent: re-processing the same swap (by swap_id) must not double-count.
Process 3: fresh-wallet-tracker (continuous, real-time)
Consumes attributable swap events. For each:

Check if beneficial_owner is being seen as an attributable buyer for the first time
If yes: capture origin context (nonce, age, funding source, funding class) by querying the indexer's transactions and transfers
Write to wallet_origin (write-once, never update)

Heavy on indexer reads for new wallets. Cache aggressively — most swaps come from already-known wallets.
Process 4: wallet-cluster-engine (daily batch)

Apply Rule 1 (direct funding > 0.05 ETH within 24h) auto-merge
Apply Rule 2 (common funding source, strict criteria) auto-merge
Apply Rule 3 (behavioral correlation) generate cluster suggestions; do not auto-merge
Recompute cluster membership lists
CLI commands: confirm, reject, split, merge for manual cluster management
Re-aggregate cluster-level metrics from per-address state where applicable

Cap at 20 addresses per cluster for auto-merge. Above that → needs_review.
Process 5: pump-event-detector (daily batch)
Scan all token price history. Identify pump events. Write to pump_events. Idempotent.
Process 6: rug-event-detector (daily batch)
Scan all tokens. Detect rug events (LP removal, owner privilege abuse via tracked contract events like mint/blacklist/feeChange calls, sustained >95% drawdown, >14d flatline). Write to token_lifecycle_events. Idempotent.
Process 7: insider-detector (daily batch, depends on Processes 5 and 6)
For each pump event:

Identify pre-pump accumulators (cluster-level)
Write to pre_pump_accumulation

Per wallet cluster:

Compute insider_score with base rate lift
Update wallet_profiles.insider_score

Process 8: deployer-profiler (daily batch, depends on Processes 5 and 6)
For each deployer EOA:

Recompute deployment metrics
Trace linked_deployers (BFS up to 3 hops, cycle detection)
Classify into deployer_class
Write to deployer_profiles

Process 9: wallet-profile-builder (daily batch)
For each wallet cluster, recompute aggregate profile metrics from underlying data:

Realized PnL (all-time, 30d, 60d, 90d)
Win rate per round-trip
Average win / average loss
Hold time statistics
Sniper classification fields
Rug exposure fields
Token diversity (distinct tokens traded)
Activity level (trades per week, distinct days active)
Final tags (an array): smart, sniper_strategic, sniper_bot, whale, insider, scammer, mass_dev, serial_rugger, etc.

Write to wallet_profiles. Bulk recompute nightly — don't try to maintain incrementally.
Process 10: backfill-orchestrator (one-shot, then exits)
Coordinates the 6-month historical backfill. Runs Processes 1, 2, 3 logic against historical swaps in time-ordered batches. Then runs Processes 4-9 in sequence over the backfilled data.
Resumable: track progress in backfill_progress table per phase, per swap_id checkpoint. If killed and restarted, resumes from last checkpoint.
After backfill completes, this process exits. Real-time processes (1, 2, 3) continue running. Daily batch processes (4-9) run on their schedules.
Tables to create
In wallet_intel Postgres database:

labeled_addresses(address, label, category, source, confidence, added_ts) — seeded + manual
swap_attributions(swap_id, swap_ts, beneficial_owner, attribution_class, classification_confidence, classification_reason) — partitioned by month on swap_ts
wallet_clusters(cluster_id, root_address, member_addresses, confidence, manual_confirmed, created_ts, last_updated_ts) — GIN index on member_addresses
wallet_origin(address, first_seen_ts, nonce_at_first_seen, wallet_age_days_at_first_seen, funding_source_address, funding_source_class, funding_amount_eth, nonces_used_before_first_token_buy, freshness_score) — write-once
wallet_token_lots(cluster_id, token_address, lot_id, quantity_remaining, cost_per_unit_usd, acquired_ts)
wallet_token_positions(cluster_id, token_address, current_quantity, total_cost_basis_usd, unrealized_pnl_usd, dead_holding, last_updated_ts) — denormalized current state
wallet_trade_pnl(cluster_id, token_address, sell_swap_id, realized_pnl_usd, lots_consumed_json, sold_qty, sold_at_usd_price, sell_ts)
wallet_profiles(cluster_id, primary_address, realized_pnl_usd_alltime, realized_pnl_usd_90d, realized_pnl_usd_30d, win_rate, avg_win_usd, avg_loss_usd, median_hold_minutes, trade_count, distinct_tokens_count, snipe_count, snipe_success_rate, snipe_selectivity, sniper_class, tokens_rugged_count, tokens_died_count, rug_exposure_ratio, insider_score, scammer_proximity_score, freshness_score_aggregate, tags, computed_at_ts)
pump_events(pump_event_id, token_address, pump_start_ts, pump_end_ts, peak_price_usd, multiplier, volume_during_usd)
pre_pump_accumulation(cluster_id, token_address, pump_event_id, accumulation_window_start_ts, position_size_pct, position_size_usd, subsequent_realized_pnl_usd)
token_lifecycle_events(token_address, event_type, event_ts, severity, evidence_json)
deployer_profiles(deployer_address, tokens_deployed_count, tokens_pumped_count, tokens_rugged_count, tokens_died_count, deployer_age_days_at_first_deployment, funding_source_class, linked_deployers_json, deployer_class, computed_at_ts)
backfill_progress(phase, last_processed_swap_id, last_processed_ts, status)
global_base_rates(metric, value, computed_at_ts) — for insider score normalization

Indexes:

swap_attributions on (beneficial_owner, swap_ts), (swap_ts, attribution_class), partitioned by month
wallet_clusters GIN on member_addresses
wallet_token_lots on (cluster_id, token_address, acquired_ts)
wallet_profiles on (insider_score DESC), (realized_pnl_usd_90d DESC), (rug_exposure_ratio DESC)
pump_events on (token_address, pump_start_ts)
deployer_profiles on (deployer_class), (tokens_rugged_count DESC)

Step 0 — Read first, plan second, code third
Before writing any code:

Read the indexer's Postgres schema. Identify and document: swap/transaction table, transfers table, contract metadata, gas/fee columns, block timestamps. Confirm what's available and flag what's missing.
Confirm how the swap stream is exposed for real-time tailing. Don't guess — verify. If there's no streaming mechanism, the attributor will need to poll. Acceptable, but flag it.
Pick 20 random swaps from the last 24h of indexed data, manually classify each into attribution_class, and show your reasoning. This validates the classifier design against real data before coding.
Propose the initial labeled_addresses seed list with sources (Etherscan label JSON exports, public scripts, well-known address lists).
Estimate hardware requirements and backfill time. The 6-month history may have hundreds of millions of swaps depending on indexer scope. Surface concerns.
Produce a written design plan covering all of the above plus DDL outline for the 14 tables.

Stop. Wait for approval before writing migrations.
Workflow with explicit stop points

Step 0 — read indexer, classify sample swaps, propose plan. Stop. Show me.
DDL migrations for all 14 tables. Stop. Show me before applying.
Implement labeled_addresses seeding script. Run it. Stop. Show me the seeded labels by category.
Implement swap-attributor. Run against the last 10,000 swaps. Stop. Show me classification distribution + 5 examples per class.
Implement wallet-balance-tracker + fresh-wallet-tracker. Run live for 4 hours. Stop. Pick one wallet manually and show its FIFO lots, PnL math, and origin profile. I'll verify by hand.
Implement wallet-cluster-engine. Run on 30 days of data. Stop. Show me 10 random proposed clusters so I can sanity-check for over-merging.
Implement pump-event-detector and rug-event-detector. Run on 6-month history. Stop. Show me detected events — I'll cross-check against my memory of recent pumps and rugs.
Implement insider-detector. Run. Stop. Show me top-20 wallets by insider score with their full pump-window history.
Implement deployer-profiler. Run. Stop. Show me top-20 deployers in each class.
Implement wallet-profile-builder. Backfill all profiles. Stop. Show me 10 random profiles + the top-50 by realized PnL.
Implement backfill-orchestrator. Run full 6-month backfill end-to-end. Monitor for memory/disk/lag issues. Expect this to take hours to days.
Verify real-time processes are caught up to live and processing within latency targets.
PM2 ecosystem entries for all continuous and daily batch processes. Verify lifecycle: clean restarts, log rotation, memory limits.
README in the subsystem folder documenting every process, every table, every query pattern, the CLI commands for cluster management, and how to consume the data from other systems.

Do not skip stop points. The attribution logic (Step 4) and the clustering logic (Step 6) are the two places where subtle bugs propagate to every downstream metric.
Specific implementation guidance
Attribution heuristics for unlabeled contracts: if tx.from is a contract not in labeled_addresses, examine the swap trace. If exactly one EOA address appears as recipient of bought tokens (or sender of sold tokens), attribute to that EOA with attribution_class = 'unknown_contract_with_eoa_beneficiary' and confidence = medium. If tokens stay in the contract, classify as unknown_contract with no attribution.
Wash trade detection: flag swap pairs where the same beneficial_owner buys and sells the same token within 60 seconds on the same pool with <5% price drift between legs. These are internal MEV-share fills or self-trades. Tag as wash_or_sandwich, exclude from PnL and activity counts.
Sandwich detection: for any swap, look at the same pool's other swaps in the same block. Classic sandwich pattern: [searcher_buy, victim_swap, searcher_sell] with searcher net positive. Detect and tag searcher as mev_searcher; add to labeled_addresses dynamically.
Funding chain tracing: to find a wallet's funding source, query the indexer's transfers table for the first inbound ETH transfer to the wallet. Optionally recurse one level (was the funder itself in our database?). Cap recursion at 3 hops. Cache funding source per address — never changes.
Cluster merge conflicts: if rules suggest merging two existing clusters that both already have multiple members, mark as pending_cluster_merge and require manual approval via CLI. Don't auto-merge clusters; only auto-create them.
Pricing tokens at trade time: the indexer should have token prices per block or per pool reserves snapshot. Use these. If the indexer doesn't have pricing for some tokens, attempt to derive via WETH/USDC reference paths at swap timestamp. Failing that, mark trade as price_unknown.
Pump event multiplicity: one token can have multiple pump events. Detect all. Each pre-pump accumulation event is per-pump.
Insider score lift calculation: global base rate = (count of all "buy in pre-pump window" events across all wallets and tokens) / (count of all attributable buys across all tokens). Compute quarterly and store in global_base_rates. Lift = wallet's rate / global rate.
Cost of indexer reads during backfill: indexer queries can be expensive at scale. Batch them. The fresh-wallet-tracker should pre-batch nonce and first-tx lookups for unknown wallets in groups of 1000.
Resumability: every batch process must support kill-and-restart without redoing work. Use backfill_progress for swap-level checkpoints; use computed_at_ts columns to filter already-processed rows on retry.
Performance targets:

swap-attributor: 99% within 2 seconds of swap arrival
wallet-balance-tracker: balance updates within 5 seconds of swap arrival
fresh-wallet-tracker: 95% of new wallets profiled within 30 seconds of first swap
Daily batch jobs: complete in under their daily window (so under ~6 hours each)
Insider score query: P99 under 50ms

If targets are unrealistic given the hardware, surface in the design plan with alternatives.
What's out of scope

Multi-chain support (Ethereum only)
Integration with the chart fingerprint subsystem (separate phase later)
Real-time wallet profile updates (daily is enough)
Public-facing wallet labels (this is internal)
Token metadata enrichment beyond what the indexer has
Alerts, dashboards, UI
Any external API endpoints

These come in later phases.