# DEX Aggregator Data Collection: Optimization Guide

Lessons learned from building the KyberSwap route data collector. Applicable to any aggregator (0x, Odos, 1inch, ParaSwap).

## Problem

Collect per-hop routing data (pool, protocol, tokenIn/Out, amountIn/Out) from executed aggregator swaps across Ethereum, Base, and Arbitrum. Target: full year of historical data at minimal RPC cost.

## Optimization Journey

| Version | Approach | Credits/day | Wall time (24h data) | RPC calls |
|---|---|---|---|---|
| V1 | Receipt per tx + individual eth_call | ~2,900,000 | ~192 min | ~54,000 |
| V2 | getLogs replaces receipts | ~438,000 | ~63s | ~10,600 |
| V3 | Multicall3 batches eth_calls | ~33,000 | ~65s | ~130 |
| V4 | Parallel time windows + shared enrichment | ~18,575 | ~66s | ~125 |
| V5 | Manual ABI decode + adaptive chunk sizes | ~18,575 (cold) / ~13,000 (warm) | ~32s | ~125 (cold) / ~58 (warm) |

**Total reduction: 99.4% cost, 99.7% time.**

---

## Optimization 1: Replace Receipts with getLogs

**Before:** For each swap, call `eth_getTransactionReceipt` to get all events in the tx, then parse hop events from the receipt.

**After:** Two `eth_getLogs` queries over the same block range:
1. `eth_getLogs(address=ROUTER, topic=SwappedTopic)` → summary events with txHash
2. `eth_getLogs(topic=ExecutorExchangeTopic)` → per-hop events with txHash

Join by `transactionHash` in memory. No receipts needed.

**Why it works:** The aggregator's executor contract emits a per-hop event with all the data we need (pool, tokenIn, tokenOut, amountIn, amountOut). The event topic is specific enough that querying without an address filter produces minimal collisions (1 collision in 86K events over 24h on Arbitrum).

**Savings:** Eliminates ~43,000 receipt calls (80 credits each = 3.4M credits). Replaced by ~2 additional getLogs calls (255 credits each).

**Tradeoff:** We lose receipt-level data (pool-native Swap events for protocol identification). Protocol ID must come from other sources (known address map, pool fee() check, or post-processing).

### When this works for other aggregators

The optimization requires that the aggregator (or its executor) emits a per-hop event containing pool address and amounts. From our research:

| Aggregator | Per-hop event? | Approach |
|---|---|---|
| **KyberSwap** | Yes — executor `Exchange(pool, tokenIn, tokenOut, amountIn, amountOut)` | getLogs on executor Exchange topic |
| **0x** | Yes — `BridgeFill(source, inputToken, outputToken, inputAmount, outputAmount)` emitted by Flash Wallet via delegatecall | getLogs on BridgeFill topic, filter by Flash Wallet address |
| **Odos** | No — executor emits zero events | Must use receipts (parse pool-native Swap events) or calldata decoding |
| **1inch V6** | No — router and executor emit zero swap events | Must use receipts or calldata decoding |
| **ParaSwap V6.2** | No — gas-optimized assembly, no events | Must use receipts or calldata decoding |
| **Uniswap Universal Router** | No — router emits nothing | Must use receipts (pool-native events only) |

For aggregators without per-hop events, the receipt approach is unavoidable. But Multicall and caching optimizations still apply to the enrichment phase.

---

## Optimization 2: Multicall3 for Token/Pool Lookups

**Before:** Individual `eth_call` for each unique token (`symbol()`, `decimals()`) and pool (`fee()`). 24h of data = ~3,400 tokens × 2 calls + ~3,400 pools × 1 call = ~10,200 calls × 80 credits = 816,000 credits.

**After:** Batch via [Multicall3](https://www.multicall3.com/) (`0xcA11bde05977b3631167028862bE2a173976CA11`, deployed on all chains). Pack 150 sub-calls into one `tryAggregate()` call. 10,200 sub-calls → 68 multicalls × 80 credits = 5,440 credits.

**Implementation details:**
- Use `tryAggregate(false, ...)` so one failing sub-call (e.g., non-ERC20 contract) doesn't revert the batch.
- Some tokens return `bytes32` for `symbol()` instead of `string` (e.g., MKR). Handle both ABI decodings.
- Batch size 150 is safe for all providers. Larger batches risk hitting response size limits.

**Savings:** 99% reduction in eth_call credits.

---

## Optimization 3: Persistent Disk Cache

Token metadata (`symbol`, `decimals`) and pool fees are immutable — they never change after deployment. Cache them to disk across runs.

```
cache/tokens.json    — {chainId:address → {symbol, decimals}}
cache/pool_fees.json — {chainId:address → fee|null}
```

**Impact on repeat runs:** After the first cold run caches ~3,400 tokens and ~3,400 pools, subsequent runs only look up NEW tokens/pools. Typical daily delta is ~50-100 new tokens (mostly Base memecoins). This reduces enrichment from 70 multicalls to ~2.

**Cache coverage:** Top 20 tokens cover 78% of all hops. Top 200 cover 93%. The cache saturates quickly.

---

## Optimization 4: Adaptive getLogs Chunk Sizes

Different chains have vastly different block production rates:

| Chain | Block time | Blocks/day | Optimal chunk size |
|---|---|---|---|
| Ethereum | 12s | 7,200 | 5,000 (2 chunks/day) |
| Base | 2s | 43,200 | 5,000 (9 chunks/day) |
| Arbitrum | 0.25s | 345,600 | 50,000 (7 chunks/day) |

**Before:** Fixed 2,000-block chunks → 173 sequential getLogs calls for Arbitrum alone.
**After:** 50,000-block chunks on Arbitrum → 7 calls. Infura has no hard block range limit — only a 10,000 log result cap and 10s timeout. Use large chunks and handle the `-32005` error (too many results) by binary-splitting.

**Auto-split on overflow:**
```js
try {
  return await provider.getLogs(filter);
} catch (err) {
  if (err.message.includes('10000')) {
    const mid = Math.floor((filter.fromBlock + filter.toBlock) / 2);
    const [a, b] = await Promise.all([
      getLogs({...filter, toBlock: mid}),
      getLogs({...filter, fromBlock: mid + 1}),
    ]);
    return [...a, ...b];
  }
}
```

---

## Optimization 5: Parallel Time Windows with Shared Enrichment

**Problem:** A single getLogs call for 24h of Base data takes ~8s because of response size. Splitting into 4 windows and fetching in parallel cuts this to ~3s.

**Naive parallelism fails:** If each window independently does getLogs + enrichment, 4 workers × multicall floods the RPC provider and causes timeouts.

**Solution:** Two-phase architecture:
1. **Phase 1 (parallel):** All windows fetch getLogs concurrently. Collect raw log data.
2. **Phase 2 (single):** Deduplicate all token/pool addresses across all windows. Run one shared enrichment pass via multicall.
3. **Phase 3 (CPU only):** Build records from logs + enriched cache. No RPC.

This keeps RPC concurrency low (max 2 getLogs per window × num_windows during phase 1, then sequential multicalls in phase 2) while parallelizing the slowest I/O.

**Chain-level sequencing:** Run chains sequentially, not in parallel. 3 chains × 4 workers = 12 concurrent connections overwhelms Infura's 4,000 credits/sec throughput (Developer plan). Sequential chains with parallel windows within each chain stays within limits.

---

## Optimization 6: Retry with Backoff

RPC providers throttle and timeout under load. Handle gracefully:

```js
for (let attempt = 0; attempt <= maxRetries; attempt++) {
  try {
    return await provider.getLogs(filter);
  } catch (err) {
    if (attempt < maxRetries && isRetryable(err)) {
      await sleep(1000 * (attempt + 1));
      continue;
    }
    throw err;
  }
}
```

Retryable conditions: `TIMEOUT`, HTTP 429, "rate limit", "query returned more than 10000 results" (split, not retry).

---

## Optimization 7: RPC Cost Tracking

Track actual credit usage per method in-process rather than guessing:

```js
const INFURA_CREDITS = { eth_getLogs: 255, eth_call: 80, eth_blockNumber: 80 };
function trackRpc(method, count = 1) {
  rpcStats.credits += INFURA_CREDITS[method] * count;
  rpcStats.calls += count;
}
```

Print at end of run. Infura has no programmatic usage API — the web dashboard at `developer.metamask.io` is the only way to verify, and it resets daily at 00:00 UTC.

---

## Provider-Specific Notes (Infura Developer Plan, $50/mo)

| Parameter | Value |
|---|---|
| Daily credits | 15,000,000 |
| Throughput | 4,000 credits/sec |
| eth_getLogs | 255 credits, no block range limit, 10K result cap |
| eth_call | 80 credits |
| eth_getTransactionReceipt | 80 credits |
| Rate limit signal | HTTP 429, JSON-RPC error -33200 |
| Daily limit signal | HTTP 402, JSON-RPC error -33000 |
| JSON-RPC batching | Supported, each sub-call billed individually |

---

## Optimization 8: Manual ABI Decode

**The bottleneck after RPC optimization is CPU.** Profiling showed ethers.js `Interface.parseLog()` on 107K logs takes 17.8s — 2x longer than the network I/O.

**Root cause:** `parseLog` does full ABI validation, topic matching, dynamic type resolution. For fixed-layout events with only static types (address, uint256), this is pure overhead.

**Fix:** Decode directly from hex data with string slicing. Both KyberSwap events have fixed 32-byte-word layouts:

```js
// Exchange(address pool, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut)
// 5 words × 32 bytes = 160 bytes of data
function decodeExchange(data) {
  const d = data.slice(2); // strip 0x
  return {
    pool:      getAddress('0x' + d.slice(24, 64)),
    tokenIn:   getAddress('0x' + d.slice(88, 128)),
    tokenOut:  getAddress('0x' + d.slice(152, 192)),
    amountIn:  BigInt('0x' + d.slice(192, 256)),
    amountOut: BigInt('0x' + d.slice(256, 320)),
  };
}
```

**Result:** ABI decode phase dropped from 17.8s to <0.5s. Total wall time: 66s → 32s.

**Applies to other aggregators:** Any fixed-layout event can use this pattern. 0x's `BridgeFill(bytes32, address, address, uint256, uint256)` is the same — 5 words, direct slice.

---

## Optimization 9: Adaptive Chunk Sizes per Chain

Infura imposes no hard block range limit — only a 10K result cap per response. Optimal chunk sizes vary by chain activity:

| Chain | Block time | KyberSwap events/block | Optimal chunk | Chunks for 24h |
|---|---|---|---|---|
| Ethereum | 12s | ~1.1 | 5,000 | 2 |
| Base | 2s | ~1.6 | 2,000-5,000 | 9-22 |
| Arbitrum | 0.25s | ~0.02 | 50,000 | 7 |

Base needs smaller chunks because the unfiltered Exchange topic query (no address filter) can exceed 10K results in 5K blocks during peak activity. The collector auto-splits on overflow:

```js
catch (err) {
  if (err.message.includes('10000')) {
    const mid = (filter.fromBlock + filter.toBlock) / 2;
    return [...getLogs({...f, toBlock: mid}), ...getLogs({...f, fromBlock: mid+1})];
  }
}
```

For aggregators with fewer events, larger chunks are safe and reduce call count.

---

## Collision Risk with Topic-Only getLogs

When querying Exchange events without filtering by emitter address, other contracts with the same event signature could match. Measured collision rate:

| Chain | KyberSwap Exchange events/day | Non-KyberSwap matches | Rate |
|---|---|---|---|
| Ethereum | 8,162 | 0 | 0% |
| Base | 70,298 | 0 | 0% |
| Arbitrum | 7,841 | 1 | 0.01% |

Mitigations:
- Join Exchange events with Swapped events by txHash — only keep Exchange events from known KyberSwap transactions.
- Track executor emitter addresses in output. New addresses appear when KyberSwap deploys new executors (seen: 3 unique executors across chains).
- For aggregators with less unique event signatures, filter by known emitter addresses.

---

## Full Year Collection Estimate

| Metric | Value |
|---|---|
| Swaps/day (3 chains) | ~43,500 |
| Swaps/year | ~15.9M |
| Credits/day (cold cache) | ~18,600 |
| Credits/day (warm cache) | ~13,000 |
| **Credits/year** | **~4.6M (0.3 days of budget)** |
| Wall time/day (cold) | ~32s |
| Wall time/day (warm) | ~16s |
| **Wall time/year (serial, warm cache)** | **~1.6 hours** |
| Storage/day | ~57 MB |
| Storage/year | ~21 GB |
