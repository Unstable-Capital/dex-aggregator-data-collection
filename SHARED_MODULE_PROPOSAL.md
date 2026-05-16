# Shared Module Extraction Proposal

Both the KyberSwap and ParaSwap collectors duplicate significant infrastructure code. This proposal outlines 5 modules to extract into `shared/`, reducing maintenance burden and ensuring consistency.

## Current State

| Component | KyberSwap (`kyberswap/collect.js`) | ParaSwap (`paraswap/collect.js`) | Identical? |
|---|---|---|---|
| Token/pool cache load/save | Lines 100-113 | Lines 40-48 | Yes |
| Multicall3 batching | Lines 116-148 | Lines 50-81 | Yes |
| batchGetTokenInfo | Lines 150-193 | Lines 83-114 | Yes |
| getLogsWithRetry | Lines 224-249 | Lines 127-148 | Yes |
| getLogsChunked | Lines 251-265 | Lines 150-161 | Yes |
| RPC cost tracking | Lines 87-97 | Lines 25-33 | Yes |
| Chain config (RPC, blockTime, chunkSize, WETH) | Lines 40-64 | Lines 8-16 | Partial overlap |
| Token symbol/formatAmount | N/A (inline) | Lines 116-124 | ParaSwap only |

## Proposed Modules

### 1. `shared/cache.js`

```
Exports:
  loadCache(cacheDir) → { tokenCache, poolFeeCache }
  saveCache(cacheDir, tokenCache, poolFeeCache)
```

Persistent disk cache for token metadata and pool fees. Both collectors already share the same `cache/tokens.json` file — extracting this ensures they use the same serialization and key format (`{chainId}:{address}`).

### 2. `shared/multicall.js`

```
Exports:
  multicall(provider, calls, { batchSize=150, maxRetries=3 }) → results[]
  batchGetTokenInfo(provider, chainId, addresses, tokenCache) → void (mutates cache)
  batchGetPoolFees(provider, chainId, poolAddresses, poolFeeCache) → void (mutates cache)
```

Multicall3 batching with `tryAggregate`. Handles:
- Batch size splitting (150 per call)
- Retry with backoff on RPC errors
- `bytes32` symbol fallback (MKR-style tokens)
- Cache-aware: skips addresses already in cache

### 3. `shared/rpcUtils.js`

```
Exports:
  getLogsWithRetry(provider, filter, { maxRetries=3 }) → logs[]
  getLogsChunked(provider, filter, chunkSize, { concurrency=3 }) → logs[]
  createRpcTracker(creditTable?) → { trackRpc, getStats, printStats }
```

RPC utilities shared across all collectors:
- Retry with exponential backoff for timeouts and rate limits
- Auto-split on 10K result overflow
- Chunked getLogs with configurable concurrency
- Credit tracking with Infura cost table (configurable for other providers)

### 4. `shared/chainConfig.js`

```
Exports:
  CHAINS: { mainnet, base, arbitrum } → { rpc, blockTime, chunkSize, weth, chainId }
  CHAIN_IDS: { mainnet: 1, base: 8453, arbitrum: 42161 }
  ETH_ALIASES: Set of native token representations
  normToken(address, chain) → canonical address
```

Unified chain configuration. Currently each collector defines its own `CHAINS` object with slightly different fields. Merging avoids drift when adding new chains.

### 5. `shared/tokenEnrich.js`

```
Exports:
  tokenSymbol(addr, chainId, tokenCache) → string
  formatAmount(amount, addr, chainId, tokenCache) → string
  enrichRecordsWithSymbols(records, tokenCache) → void
```

Display formatting for token amounts and symbols. Used by both collectors when building output records and by analysis scripts.

## Migration Path

1. Create `shared/` directory with the 5 modules
2. Update `kyberswap/collect.js` to import from `shared/`
3. Update `paraswap/collect.js` to import from `shared/`
4. Update analysis scripts (`validate.js`, `analyze_routes.js`) to use shared token resolution
5. Run both collectors and verify output matches pre-migration output

## What NOT to Share

- **Aggregator-specific decode logic**: KyberSwap's `decodeExchange`/`decodeSwapped` (event-based) and ParaSwap's `decodeTransaction`/`parseOps` (calldata-based) are fundamentally different approaches. Sharing would add coupling without benefit.
- **Known protocol maps**: `KNOWN_PROTOCOLS` in KyberSwap is pool-address-based. ParaSwap identifies protocols by executor target address and inner selector. Different lookup strategies.
- **Collection strategies**: KyberSwap uses getLogs on executor events. ParaSwap uses Transfer-event discovery + tx fetch + calldata decode. The data acquisition pipelines are structurally different.

## Estimated Impact

| Metric | Before | After |
|---|---|---|
| Duplicated lines | ~250 | ~20 (import statements) |
| Files to update when adding a chain | 2 (kyberswap + paraswap) | 1 (shared/chainConfig.js) |
| Files to update when changing cache format | 2 | 1 (shared/cache.js) |
| Risk of cache key divergence | Present (both write tokens.json) | Eliminated |
