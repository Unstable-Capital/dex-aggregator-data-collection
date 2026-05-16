# KyberSwap Calldata Decoding: Agent Findings

**Date:** 2026-05-01

## Overview

Investigation into how KyberSwap MetaAggregationRouterV2 (`0x6131B5fae19EA4f9D964eAc0408E4408b66337b5`) routes and executes swaps, focusing on decoding on-chain calldata and event logs to reconstruct full swap routes (hops, splits, intermediate tokens, pools, and protocols).

## Key Architecture

### Contract Hierarchy

- **Router** (`0x6131...7b5`): Entry point. Emits `Swapped(sender, srcToken, dstToken, dstReceiver, spentAmount, returnAmount)` once per top-level swap.
- **Executor** (`0x8F10B468b06c6FD214B65F87778827F7D113f996` on mainnet): Executes individual pool-level hops. Emits `Exchange(pool, tokenIn, tokenOut, amountIn, amountOut)` for each hop.

### Event Topics

| Event | Topic Hash | Source |
|---|---|---|
| `Swapped` | `0xd6d4f568...` | Router |
| `Exchange` | `0xa6fee243...` | Executor |

The `Exchange` event provides per-hop granularity: which pool was used, what tokens went in/out, and exact amounts.

## Decoding Strategy (What Works)

The approach that was validated and implemented in `collect.js`:

1. **Two-pass log query**: Fetch `Swapped` events from the Router (identifies KyberSwap txs) and `Exchange` events globally (same topic hash, no address filter).
2. **Join on txHash**: Group `Exchange` events by transaction hash, match to their parent `Swapped` event.
3. **Sort by logIndex**: Within a transaction, hops are ordered by `log.index` to reconstruct execution sequence.
4. **Enrich via Multicall3**: Batch-fetch token symbols/decimals and pool fee tiers using `tryAggregate` on Multicall3 (`0xcA11...CA11`).

### No Calldata Decoding Needed

A key finding is that **the Router's calldata does NOT need to be decoded**. The executor's `Exchange` events already emit all the information needed (pool address, token pair, amounts). This is far more reliable than trying to ABI-decode the Router's complex calldata, which uses internal encodings specific to KyberSwap's executor logic.

## Topic Hash Collision

The `Exchange` event topic `0xa6fee243...` is NOT unique to KyberSwap. Other protocols emit events with the same signature `Exchange(address,address,address,uint256,uint256)`. The collector handles this by:

- Only processing `Exchange` events whose `transactionHash` matches a known KyberSwap `Swapped` transaction.
- Collision rate observed: varies by chain, but typically a small number of false matches per hour that are correctly filtered out.

Per-chain executor addresses found:
- **Mainnet**: `0x8F10B468b06c6FD214B65F87778827F7D113f996`
- **Base** and **Arbitrum**: Same Router address; executor addresses discovered dynamically via event emitter.

## Route Structures Identified

Analysis of collected data revealed 4 route categories:

### 1. DIRECT
Single pool, single hop. `Input → Pool → Output`

### 2. SPLIT
Same token pair split across N pools in parallel for better pricing:
```
Input ─┬─ Pool A (X%) ─┬─ Output
       └─ Pool B (Y%) ─┘
```

### 3. SEQUENTIAL
Multi-hop chain through intermediate tokens:
```
Input → Pool A → Intermediate → Pool B → Output
```

### 4. SPLIT + SEQUENTIAL
Combination of splits and sequential hops:
```
Input ─┬─ Pool A → Inter → Pool C ─┬─ Output
       └─ Pool B ──────────────────┘
```

## Validation Results

The `validate.js` script applies 11 validation rules to every collected record:

1. **Input conservation**: `sum(hop.amountIn where tokenIn=src)` must equal `swap.spentAmount`
2. **Output conservation**: `sum(hop.amountOut where tokenOut=dst)` must equal `swap.returnAmount`
3. **Intermediate token conservation**: For each intermediate token, total produced = total consumed
4. **No zero/negative amounts**
5. **Valid pool addresses** (42-char hex)
6. **No same-token hops** (tokenIn != tokenOut)
7. **Split percentage sanity** (no dust-level splits)
8. **Log index ordering** (monotonically increasing)
9. **Gas sanity** (21k < gas < 30M)
10. **Source/destination token presence** in hops
11. **DAG structure** (no duplicate pool+direction edges)

Pass rate on collected data: high (exact rate depends on data window), with most failures being edge cases like zero-address pools (KyberSwap internal/RFQ fills).

## Protocol Identification

Pools are identified via a combination of:

1. **Known address map**: Hardcoded for well-known protocols (UniswapV4, 1inch, Balancer, Lido, Maker PSM, HashflowRFQ, etc.)
2. **Fee tier probe**: If a pool responds to `fee()` (selector `0xddca3f43`), it's classified as UniswapV3-style.
3. **Fallback**: Labeled `Unknown` — further on-chain inspection (`name()`, `symbol()`, `factory()`, `token0()`, `token1()`) can disambiguate.

### Unknown Pool Investigation

The `check_unknowns.js` script probes unidentified pools on-chain. Notable findings:
- `0x0000...0000` (zero address) pools appear in some hops — these are KyberSwap internal/RFQ fills, not actual pool contracts.
- Some pools are Curve-variant contracts or niche DEX pools identifiable by their `name()`/`factory()` responses.

## RPC Cost Analysis

Using Infura Developer plan (15M credits/day):

- **Per 1-hour collection** (3 chains): Dominated by `eth_getLogs` calls.
- **Multicall3 optimization**: Batching token/pool lookups into Multicall3 reduces `eth_call` count by ~97% (e.g., 300 individual calls → 3 batched calls).
- **Token/pool cache**: Persistent cache (`cache/tokens.json`, `cache/pool_fees.json`) avoids redundant lookups. After the first collection, subsequent runs only look up new tokens/pools.
- **Budget usage**: A 1-hour, 3-chain collection uses <0.1% of daily Infura budget with warm cache.

## Files Created by the Agent

| File | Purpose |
|---|---|
| `collect.js` | Main collector — queries Swapped + Exchange events across 3 chains, enriches with token/pool metadata, outputs NDJSON |
| `validate.js` | 11-rule validation suite for collected records, route classification, pass rate by route type |
| `analyze_routes.js` | Route structure analysis — classifies DIRECT/SPLIT/SEQUENTIAL/SPLIT+SEQ, prints examples |
| `inspect.js` | Raw event log inspector — dumps all events from sample transactions with known topic decoding |
| `check_unknowns.js` | On-chain probe for unknown pool contracts (name, symbol, factory, token0/1) |
| `check_topic_collision.js` | Measures Exchange topic hash collisions across chains, identifies non-KyberSwap emitters |
| `decode_executor.js` | Low-level executor event decoder — word-by-word ABI data analysis for reverse engineering |
| `cost_analysis.js` | RPC credit cost modeling (Infura) — per-chain breakdown, scaling projections, cache impact |
| `cache_analysis.js` | Token/pool cache statistics — frequency analysis, Multicall3 savings estimate |

All files are JavaScript (ESM), located in `./kyberswap/`.
