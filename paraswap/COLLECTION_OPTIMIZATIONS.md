# ParaSwap V6 Collection: Optimization Results

## Benchmark: 24h Base Chain (~4,035 swaps, 43,200 blocks)

### Optimization Progression

| Version | Approach | Wall time | RPC calls | Credits | Budget% |
|---|---|---|---|---|---|
| V1 | Block scanning (`getBlock` ×43K) | ~972s (16 min) | ~43,200 | ~3,456,000 | 23.0% |
| V2 | getLogs + individual `getTx` | 20.9s | 4,668 | 376,065 | 2.5% |
| **V3** | **getLogs + JSON-RPC batch `getTx`** | **6.4s** | **4,667** | **375,985** | **2.5%** |

**V1 → V3: 152x faster wall time, 9.2x cheaper credits, 0 errors.**

### Phase Breakdown (V3)

| Phase | Time | RPC Calls | Credits | Description |
|---|---|---|---|---|
| 1. Find txs (getLogs) | 2.0s | 15 | 3,825 | Query Transfer events to/from Augustus V6 |
| 2. Fetch calldata | 2.3s | 4,651 | 372,080 | JSON-RPC batch `eth_getTransactionByHash` (batch=200) |
| 3. Decode calldata | 2.0s | 0 | 0 | Parse executor bytecode, extract hops |
| 4. Enrich tokens | 0.0s | 1 | 80 | Multicall3 (warm cache from KyberSwap) |

### JSON-RPC Batching Impact (V2 → V3)

Batching multiple `eth_getTransactionByHash` calls into single HTTP requests reduces network round trips but does **not** reduce credit cost — providers bill per sub-call regardless of batching.

| Batch size | Time (666 txs) | ms/tx | HTTP requests |
|---|---|---|---|
| Individual (concurrency=10) | 275ms | 2.7 | 67 |
| batch=100 | 62ms | 0.6 | 7 |
| **batch=200** | **41ms** | **0.3** | **4** |
| batch=500 | 41ms | 0.4 | 2 |

Batch=200 is the sweet spot. Larger batches hit response size limits without additional speed gain.

## Optimizations Applied (from KyberSwap playbook)

### 1. getLogs replaces block scanning

**Before:** `getBlock(b, true)` for every block in the range (43,200 calls for 24h on Base), downloading all transactions in each block to find the ~5 that target Augustus V6.

**After:** Single `eth_getLogs` query for Transfer events where Augustus V6 is a recipient (`topic2 = Augustus V6 padded address`). This returns ~4,652 unique txHashes in 15 calls. Then fetch only those specific tx calldatas.

**Why Transfer events:** ParaSwap V6 emits no swap events (gas-optimized assembly). But every swap involves ERC20 transfers through the router, and Transfer is an indexed event with `to` as `topic2`. This is a cheap signal for "which transactions touched Augustus V6."

**Cost comparison:**
- Block scanning: 43,200 × 80 credits = 3,456,000 credits
- getLogs + getTx: 15 × 255 + 4,652 × 80 = 376,085 credits

### 2. Multicall3 for token enrichment

Shared `cache/tokens.json` with KyberSwap collector. On warm cache: 1 multicall (80 credits) for any new tokens. On cold cache: ~20-50 multicalls for the initial batch.

### 3. Persistent disk cache

Token metadata (`symbol`, `decimals`) cached in `cache/tokens.json` (shared with KyberSwap). Cache currently holds ~27,000 tokens across chains. New tokens per day on Base: ~50-100 (mostly memecoins).

### 4. Adaptive chunk sizes

| Chain | Block time | Chunk size | Chunks for 24h |
|---|---|---|---|
| Ethereum | 12s | 5,000 | 2 |
| Base | 2s | 3,000 | 15 |
| Arbitrum | 0.25s | 50,000 | 7 |

Auto-split on 10K log overflow with recursive binary split.

### 5. Retry with backoff

Both getLogs and tx fetch have retry logic:
- getLogs: up to 3 retries with 1s/2s/3s backoff for TIMEOUT/429
- tx fetch: up to 3 retries with 2s/4s/6s backoff for rate limits
- Auto-split (not retry) for "query returned more than 10000 results"

### 6. RPC cost tracking

Per-method credit tracking printed at end of run. Uses Infura credit table (also works with Alchemy which has similar pricing).

### 7. Gzip for large collections

Auto-gzip output for `--hours >= 24`. 24h Base data: ~4.2MB uncompressed, ~0.8MB gzipped.

## Scaling Projections (Base only, V3 batch approach)

| Period | Estimated txs | Credits | Wall time | Storage (gzip) |
|---|---|---|---|---|
| 1 hour | ~170 | ~15,000 | ~1s | 0.2 MB |
| 24 hours | ~4,000 | ~376,000 | ~6s | 0.8 MB |
| 1 week | ~28,000 | ~2.6M | ~45s | 6 MB |
| 1 month | ~120,000 | ~11.3M | ~3 min | 24 MB |
| **1 year** | **~1.7M** | **~137M (~9 days budget)** | **~39 min** | **~500 MB** |

Credits dominated by `eth_getTransactionByHash` (99% of total). This is the inherent cost of ParaSwap's approach — no per-hop events means we must fetch full tx calldata.

### Credit Reduction: The Only Path Forward

JSON-RPC batching reduces wall time but NOT credits (providers bill per sub-call). The only way to reduce the 99% credit cost is to avoid `getTransactionByHash` entirely:

**Option A: Approach D (event-based reconstruction)**
Replace calldata decoding with underlying DEX event scanning (UniV3 `Swap`, UniV2 `Swap`, etc.). Costs ~2-4 `getLogs` calls total (255 credits each) instead of ~4,600 `getTx` calls (80 each). Reduces credits from ~376K to ~1K per day — a 375x reduction. Trade-off: lose executor-level structure (split percentages, exact routing intent).

**Option B: Archive node / local indexer**
Run a local Erigon/Reth node and query directly. Zero credit cost, sub-second latency. Trade-off: ~2-4 TB disk, hardware cost.

**Option C: Hybrid (getLogs for common, getTx for complex)**
Use DEX events to reconstruct simple routes (1-2 hops, no splits). Only fetch calldata for txs where event reconstruction is ambiguous. Could reduce getTx calls by 60-70%.

## Comparison with KyberSwap Collection

| Metric (24h, 3 chains) | KyberSwap | ParaSwap | Reason for difference |
|---|---|---|---|
| Collection approach | getLogs (2 event topics) | getLogs (Transfer) + getTx | No per-hop events in ParaSwap |
| RPC calls | ~125 | ~4,700 | Must fetch individual tx calldata |
| Credits | ~18,000 | ~376,000 | eth_getTransactionByHash is 80 credits each |
| Wall time | ~32s | ~21s | Fewer total bytes (calldata < full blocks) |
| Decode cost | Negligible | 2s | Executor bytecode parsing is CPU-bound |

The fundamental cost difference is architectural: KyberSwap's executor emits per-hop events (queryable via getLogs), while ParaSwap's executor emits nothing (requires individual tx calldata fetch). This is a ~20x credit multiplier that cannot be optimized away without ParaSwap adding events.
