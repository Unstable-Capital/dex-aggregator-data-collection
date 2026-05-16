# KyberSwap Data Collection Summary

## Data Collected

16 months of KyberSwap MetaAggregationRouterV2 swap data across Ethereum mainnet and Base.

| Period | Records | Size | Hop Data |
|---|---|---|---|
| Jan-Mar 2025 | 2.3M | 940 MB | None |
| Apr-Jun 2025 | 3.5M | 1.4 GB | None |
| Jul-Sep 2025 | 3.5M | 1.4 GB | 15K mainnet only |
| Oct-Dec 2025 | 5.7M | 6.6 GB | 4.6M records |
| Jan-Mar 2026 | 5.0M | 6.1 GB | 5.0M records |
| Apr 2026 | 1.1M | 1.3 GB | 1.1M records |
| **Total** | **21.0M** | **17.7 GB** | **10.7M with hops** |

---

## Why No Hop Data Before October 2025

KyberSwap's executor contracts emit a per-hop `Exchange(address pool, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut)` event that provides full route detail. This event **did not exist before October 2025.**

Binary search across monthly samples confirmed:
- **Jan-Sep 2025**: Router emits `Swapped` events (top-level src/dst/amounts), but executor contracts emit **zero Exchange events**. The only on-chain data is pool-level Swap events from UniswapV3/V2/Curve in the transaction receipt — but our optimized collector uses `getLogs` instead of receipts, so these aren't captured.
- **Oct 2025**: Exchange events begin appearing. KyberSwap deployed new executor contracts (`0x63242A4E...`, `0xd3Cf26fd...`) that emit per-hop data.
- **Nov 2025 onward**: Full coverage — nearly all swaps have Exchange events.

The Jan-Sep 2025 data is still useful as **Swapped-level training labels** (token pair, input/output amounts, gas) but has no routing detail (pools, hops, splits).

To get route data for Jan-Sep 2025, the only option is the **receipt-based approach** — fetching `eth_getTransactionReceipt` for each swap and parsing underlying pool events. This is 100x more expensive (80 credits/receipt × ~10M swaps = 800M credits = 53 days of budget).

---

## Optimizations Applied

### V1 → V5 Evolution

| Version | Change | Credits/day | Wall time (24h) |
|---|---|---|---|
| V1 | Receipt per tx + individual eth_call | ~2,900,000 | ~192 min |
| V2 | **getLogs replaces receipts** — two topic queries + join by txHash | ~438,000 | ~63s |
| V3 | **Multicall3** batches token/pool lookups (150 sub-calls per RPC call) | ~33,000 | ~65s |
| V4 | **Parallel time windows** with shared enrichment per chain | ~18,575 | ~66s |
| V5 | **Manual ABI decode** (slice hex instead of ethers.js parseLog) + adaptive chunk sizes | ~18,575 | ~32s |

### Additional Optimizations for Multi-Month Runs

- **Streaming output**: Records written to disk per-window via `createWriteStream`, never accumulated in memory. Prevents OOM on 1M+ record runs.
- **Adaptive window count**: ~1 day per window (based on chain block time) instead of fixed worker count. Keeps memory bounded at ~50-75K records/window.
- **Per-window cache save**: Token/pool cache saved to disk after each window. Crash doesn't lose previous windows' lookups.
- **Base chunk size 3000**: Avoids auto-split overhead when unfiltered Exchange topic query exceeds 10K results per chunk.
- **getLogs concurrency 5**: 5 concurrent chunk fetches per topic, within Infura's 4000 credits/sec throughput limit.
- **Persistent disk cache**: 108K tokens and 51K pool fees cached across runs. Subsequent runs only look up new tokens (~200/month).
- **Date-range CLI**: `--from 2025-01-01 --to 2025-04-01` resolves dates to block numbers. Filenames encode the range for no-overlap guarantee.
- **Bundled tx partitioning**: When multiple `Swapped` events share a txHash, Exchange events are assigned by logIndex range (each Swapped owns the Exchange events immediately preceding it), not by txHash grouping.

### Cost Summary for Full 16-Month Collection

| Metric | Value |
|---|---|
| Total RPC calls | ~18,700 |
| Total Infura credits | ~4.3M (29% of one day's 15M budget) |
| Total wall time | ~3.5 hours |
| Cache built | 108K tokens, 51K pool fees (12 MB) |

---

## Validation Rules

Three severity levels: **Error** (structural data problem), **Warning** (known fee/tax pattern), **Info** (normal routing behavior).

### Errors

| Rule | What it checks |
|---|---|
| INPUT_MISMATCH | `Σ hop.amountIn(srcToken) != swap.spentAmount` by >0.5%, positive direction (hops consumed MORE than user sent) |
| OUTPUT_MISMATCH | `Σ hop.amountOut(dstToken) != swap.returnAmount` by >25% |
| IMBALANCE | Intermediate token: produced vs consumed differs by >5% |
| ORPHAN | Intermediate token consumed but never produced by any hop |
| NO_SRC_INPUT | srcToken never appears as a hop tokenIn |
| NO_DST_OUTPUT | dstToken never appears as a hop tokenOut |

### Warnings (known patterns, not bugs)

| Rule | What it detects |
|---|---|
| PROTOCOL_FEE | Hops produce 0-25% more output than user received — KyberSwap's fee deduction |
| FEE_ON_TRANSFER_IN | Hops consumed less input than user sent — tax token takes % on transfer |
| FEE_ON_TRANSFER_OUT | Hops produced less output than expected — tax on output token |
| ZERO_IN | Hop has 0 amountIn — token arrived via flash loan callback or internal transfer |
| ZERO_OUT | Hop has 0 amountOut — deflationary token or exhausted pool |
| LEAK | Intermediate token produced but never consumed — wrapping outside Exchange events |

### Info (normal routing behavior)

| Rule | What it detects |
|---|---|
| SELF_SWAP | tokenIn == tokenOut after normalization — USDC arbitrage between pools |
| DUP_POOL_EDGE | Same pool+direction used multiple times — price-impact splitting |
| INPUT_DUST | Input conservation off by <0.5% |
| OUTPUT_DUST | Output conservation off by <0.5% |
| IMBALANCE_DUST | Intermediate balance off by <5% |

### Normalization Applied Before Validation

- **ETH → WETH**: `0xEeee...` mapped to chain-specific WETH address (applied in collector at write time)
- **USDbC → USDC**: Base bridged USDC mapped to native USDC (applied in collector at write time)

---

## Validation Results by Period

| Period | With Hops | Pass | Warn | Fail | Pass Rate |
|---|---|---|---|---|---|
| Oct-Dec 2025 | 4,623,960 | 3,637,652 | 893,443 | 92,865 | 78.7% |
| Jan-Mar 2026 | 4,981,362 | 4,087,588 | 835,416 | 58,358 | 82.1% |
| Apr 2026 | 43,668 | 38,605 | 3,250 | 1,813 | 88.4% |

### Validation Issues Found Across Batches

**1. Bundled transactions (discovered in 24h data)**
Multiple KyberSwap swaps in a single Ethereum transaction (bot/contract batching). Initially caused Exchange events from all swaps to be attributed to each Swapped event. Fixed by partitioning Exchange events by logIndex range between consecutive Swapped events.

**2. ETH/WETH address mismatch (discovered in 1h data)**
Swapped event uses `0xEeee...` (native ETH) but hops use WETH. Fixed by normalizing in the collector at write time.

**3. USDbC/USDC on Base (discovered in 1-month data)**
Bridged USDC (`USDbC`) treated as different token from native USDC, causing LEAK errors. Fixed by adding to normalization map.

**4. SELF_SWAP pattern (discovered in Q1 2026 data)**
114K hops where USDC→USDC through different pools — arbitrage between USDC pools at slightly different prices. Downgraded from warning to info.

**5. Executor transition (discovered when going back to 2025)**
Exchange events don't exist before Oct 2025. No fix possible — this is a KyberSwap deployment timeline constraint.

**6. Collision increase in late 2025 (discovered in Oct-Dec data)**
~2K Exchange events on Base from non-KyberSwap transactions matching the same topic hash. Already handled by txHash join — only Exchange events from known KyberSwap transactions are included.

**7. Fee-on-transfer tokens (consistent across all periods)**
Tax tokens (memecoins on Base) cause INPUT_MISMATCH and OUTPUT_MISMATCH. Reclassified from error to warning (`FEE_ON_TRANSFER_IN`, `FEE_ON_TRANSFER_OUT`) for mismatches under 25%. Remaining errors are extreme cases (>25% mismatch) from exotic tokens.

---

## Executor Addresses Seen

| Executor | Chains | Period |
|---|---|---|
| `0x63242A4Ea82847b20E506b63B0e2e2eFF0CC6cB0` | Mainnet, Base | Jul 2025 – Apr 2026 |
| `0x8F10B468b06c6FD214B65F87778827F7D113f996` | Mainnet, Base | Oct 2025 – Apr 2026 |
| `0x160AC9CF35903960Ed493264B16Ca6Dc3e308F8c` | Mainnet | Jul-Sep 2025 |
| `0xd3Cf26fdbb282F4C7A851552228ce9B6001E0F12` | Base | Oct-Dec 2025 |
| `0xF2F09544418B6D93120DF844c60Dd56F7349514e` | Base | Oct 2025 – Mar 2026 |
| `0xeC28F4b572bA7170fB78958a2c11685E5b114a66` | Base | Jan-Mar 2026 |
| `0x34ab5ad8b6D735D83EDdb5B0E859A75Dea362E0F` | Mainnet | Apr 2026 |
| `0x2DC5392c35e6682ed27EDE187AC159BA020a5eda` | Arbitrum | Apr 2026 |

All executors emit the same `Exchange(address,address,address,uint256,uint256)` event with topic `0xa6fee24309b1d83d9ec7b9e4dbb73c6f882746efbfb26db7b7d9e9f2fb6dc95a`. The collector queries by topic without filtering by executor address, so new executor deployments are captured automatically.
