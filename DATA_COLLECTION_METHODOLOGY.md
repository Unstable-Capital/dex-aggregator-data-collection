# DEX Aggregator Data Collection Methodology

Handoff document for continuing collection on an archive node.

## What We're Collecting

Per-hop routing data from executed DEX aggregator swaps. Each record captures: which pools were used, in what order, with what amounts, and through which intermediate tokens. This is ground-truth execution data, not quotes.

---

## 1. KyberSwap (Implemented, 21M records collected)

### Source Contracts

- **Router**: `0x6131B5fae19EA4f9D964eAc0408E4408b66337b5` (same address all chains via CREATE2)
- **Summary event**: `Swapped(address sender, address srcToken, address dstToken, address dstReceiver, uint256 spentAmount, uint256 returnAmount)`
  - topic0: `0xd6d4f5681c246c9f42c203e287975af1601f8df8035a9251f79aab5c8f09e2f8`
- **Per-hop event**: `Exchange(address pool, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut)`
  - topic0: `0xa6fee24309b1d83d9ec7b9e4dbb73c6f882746efbfb26db7b7d9e9f2fb6dc95a`
  - Emitted by executor contracts (not the router)

### Collection Algorithm

```
1. eth_getLogs(address=ROUTER, topic=Swapped, fromBlock, toBlock)
   → swap summaries with txHash

2. eth_getLogs(topic=ExecutorExchange, fromBlock, toBlock)
   → per-hop data with txHash (no address filter — capture all executors)

3. Join Exchange events to Swapped events by txHash
   - For bundled txs (multiple Swapped per tx): partition Exchange events
     by logIndex range. Each Swapped owns Exchange events with
     logIndex between the previous Swapped and itself.

4. Normalize ETH → WETH (chain-specific), USDbC → USDC (Base)

5. Enrich tokens via Multicall3: symbol(), decimals()
   Enrich pools via Multicall3: fee() (identifies UniswapV3)

6. Write NDJSON, one record per line
```

### Key Constraint: Exchange Events Started October 2025

| Period | Swapped Events | Exchange (hop) Events |
|---|---|---|
| Jan-Sep 2025 | Yes | **No** — executors didn't emit them |
| Oct 2025+ | Yes | Yes |

For pre-Oct 2025 route data, you need `eth_getTransactionReceipt` per tx and parse pool-native events. With an archive node this is free but slow (~10M receipts).

### Known Executor Addresses (for reference, not used as filter)

```
0x63242A4Ea82847b20E506b63B0e2e2eFF0CC6cB0  — mainnet, base (Jul 2025+)
0x8F10B468b06c6FD214B65F87778827F7D113f996  — all chains (Oct 2025+)
0xd3Cf26fdbb282F4C7A851552228ce9B6001E0F12  — base (Oct-Dec 2025)
0xF2F09544418B6D93120DF844c60Dd56F7349514e  — base (Oct 2025-Mar 2026)
0x34ab5ad8b6D735D83EDdb5B0E859A75Dea362E0F  — mainnet (Apr 2026)
0x160AC9CF35903960Ed493264B16Ca6Dc3e308F8c  — mainnet (Jul-Sep 2025)
```

### Output Format (NDJSON)

```json
{
  "chain": "base",
  "txHash": "0x...",
  "blockNumber": 45414012,
  "swap": {
    "srcToken": "0xC02aaA39...", "dstToken": "0x833589fC...",
    "srcSymbol": "WETH", "dstSymbol": "USDC",
    "spentAmount": "2000000000000000000", "returnAmount": "4560123456",
    "spentDisplay": "2.0", "returnDisplay": "4560.123456"
  },
  "hops": [{
    "logIndex": 42, "executor": "0x8F10B468...",
    "pool": "0xdbc69982...", "protocol": "UniswapV3", "fee": 500,
    "tokenIn": "0xC02aaA39...", "tokenInSymbol": "WETH",
    "tokenOut": "0x833589fC...", "tokenOutSymbol": "USDC",
    "amountIn": "1400000000000000000", "amountOut": "3192086419",
    "amountInDisplay": "1.4", "amountOutDisplay": "3192.086419"
  }]
}
```

### Validation Rules

**Errors** (~1.2%): INPUT_MISMATCH (>0.5%), OUTPUT_MISMATCH (>25%), IMBALANCE (>5%), ORPHAN

**Warnings**: PROTOCOL_FEE (0-25% output fee), FEE_ON_TRANSFER_IN/OUT, ZERO_IN/OUT, LEAK

**Info**: SELF_SWAP (USDC arbitrage hops), DUP_POOL_EDGE (price-impact splitting)

### What's Already Collected

Location: `output/kyberswap/` (17.7 GB, 21M records, mainnet + Base)

| File | Period | Records | Hop Data |
|---|---|---|---|
| `kyberswap_2025-01-01_2025-04-01.ndjson` | Jan-Mar 2025 | 2.3M | No |
| `kyberswap_2025-04-01_2025-07-01.ndjson` | Apr-Jun 2025 | 3.5M | No |
| `kyberswap_2025-07-01_2025-10-01.ndjson` | Jul-Sep 2025 | 3.5M | Partial |
| `kyberswap_2025-10-01_2026-01-01.ndjson` | Oct-Dec 2025 | 5.7M | Yes |
| `kyberswap_2026-01-01_2026-04-01.ndjson` | Jan-Mar 2026 | 5.0M | Yes |
| `kyberswap_2026-04-01_2026-05-01.ndjson` | Apr 2026 | 1.1M | Yes |

### CLI

```bash
node kyberswap/collect.js --from 2026-01-01 --to 2026-04-01 --workers 4 --chains mainnet,base
node kyberswap/validate.js kyberswap_2026-01-01_2026-04-01.ndjson
```

---

## 2. ParaSwap V6 (Implemented, not yet run at scale)

### Source Contracts

- **Augustus V6**: `0x6A000F20005980200259B80c5102003040001068` (same all chains)
- **No swap events.** V6 is gas-optimized assembly — emits zero events during swap execution.
- **V5** (`0xDEF171Fe48CF0115B1d80b88dc8eAB59176FEe57`): emits `SwappedV3` but no per-hop data.

### Collection Algorithm

```
1. eth_getLogs(topic=Transfer, topic2=paddedAugustusAddress)
   → find txHashes where tokens were transferred TO Augustus V6
   → deduplicate by txHash

2. eth_getTransactionByHash per tx → raw calldata

3. Decode calldata:
   - Identify function selector (swap, multiSwap, megaSwap, etc.)
   - Decode route params: pools, tokens, amounts, split percentages
   - Encoding is executor-specific binary, not standard ABI

4. Enrich tokens via Multicall3 (shared cache with KyberSwap)

5. Write NDJSON
```

### Why Transfer Events (not Swap events)

ParaSwap V6 emits nothing. But every swap involves ERC20 transfers through the router. Transfer is an indexed event with `to` as `topic2` — cheap to query.

### Calldata Decoding

ParaSwap V6 uses internal binary encoding for route data. The calldata contains:
- Source/destination tokens and amounts
- Per-hop pool addresses and swap directions
- Split percentages for parallel routes

Decoding requires understanding each executor's bytecode format. The `decode.js` file handles known selectors.

### Cost Profile

| Phase | RPC Method | Calls/day (Base) | Notes |
|---|---|---|---|
| Find txs | eth_getLogs | ~15 | Transfer events to Augustus |
| Fetch calldata | eth_getTransactionByHash | ~4,600 | One per swap |
| Enrich tokens | eth_call (Multicall3) | ~1 | Warm cache |

**~375K credits/day on Infura. Free on archive node.** Credits dominated by per-tx getTransactionByHash (99%).

### JSON-RPC Batching

Batch 200 getTransactionByHash calls per HTTP request. Doesn't reduce credits but cuts wall time 4x (from 275ms to 41ms per batch of 200).

### Scaling (Base only)

| Period | Estimated txs | Wall time | Storage |
|---|---|---|---|
| 1 day | ~4,000 | ~6s | ~4 MB |
| 1 month | ~120,000 | ~3 min | ~24 MB |
| 1 year | ~1.7M | ~39 min | ~500 MB |

### CLI

```bash
node paraswap/collect.js --from 2026-01-01 --to 2026-04-01 --workers 4 --chains mainnet,base
```

---

## 3. 0x Settler (Implemented, not yet run at scale)

### Source Contracts

- **AllowanceHolder**: `0x0000000000001fF3684f28c67538d4D072C22734` (token approval entry)
- **Deployer registry**: `0x00000000000004533Fe15556B1E086BB1A72cEae` — `ownerOf(2/3/4)` → current Settler
- **Settler addresses rotate every 1-2 months.** Query the Deployer registry at runtime.
- **No swap events.** Route data comes from receipt (pool events) + calldata decode.

### Collection Algorithm

```
1. Get current Settler address:
   Deployer.ownerOf(2) → Taker Settler
   Deployer.ownerOf(3) → MetaTxn Settler
   Deployer.ownerOf(4) → Intent Settler

   For historical ranges: scan ERC721 Transfer events from Deployer
   for tokenIds 2/3/4 to build the rotation timeline.

2. eth_getLogs(topic=Transfer, topic2=paddedSettlerAddress)
   → find txHashes, deduplicate

3. Fetch receipt + transaction in parallel per tx:
   - getTransactionReceipt → all event logs (for DEX swap events)
   - getTransaction → calldata (for V4 token resolution)

4. Parse DEX swap events from receipt (by topic0):
   UniswapV3, V2, V4, PancakeV3, AlgebraIntegral,
   Curve, BalancerV2, FluidDex, DODOV2

5. Resolve tokens per hop:
   - V3/V2: pool.token0(), pool.token1() (cached)
   - V4: match swap amounts against Transfer events, or decode calldata
   - Curve/Balancer: nearby Transfer events (±3 logIndex)
   - DODOV2: tokens directly in event

6. RFQ fallback: if no DEX events found, scan Transfers for
   counterparty addresses that both send to and receive from Settler

7. Calldata decode for remaining V4 gaps:
   - Decode execute() → actions[] array
   - Each action has a selector: UNISWAPV3, UNISWAPV2, UNISWAPV4, RFQ, etc.
   - V3 path: custom packed [token0:20B][forkId:1B][fee:3B][sqrtPriceLimit:20B][token1:20B]
   - V4 fills: state machine with caseKey determining token changes per fill

8. Write NDJSON
```

### Settler Rotation (Historical Collection)

Settler addresses rotate ~17 times/year on mainnet. For long ranges:
1. Scan Deployer for ERC721 Transfer events for tokenIds 2, 3, 4
2. Split query range into sub-ranges per Settler address
3. Calldata selectors may differ between versions — fall back to event-only if decode fails

### DEX Event Topics

| Protocol | Topic0 |
|---|---|
| UniswapV3 | `0xc42079f94a6350d7...` |
| UniswapV2 | `0xd78ad95fa46c994b...` |
| UniswapV4 | `0x40e9cecb9f5f1f1c...` |
| PancakeSwapV3 | `0x19b47279256b2a23...` |
| AlgebraIntegral | `0x121cb44ee54098b1...` |
| Curve (int128) | `0x8b3e96f2b889fa77...` |
| Curve (uint256) | `0xb2e76ae99761dc13...` |
| BalancerV2 | `0x2170c741c41531ae...` |
| FluidDex | `0xdc004dbca4ef9c96...` |
| DODOV2 | `0xc2c0245e056d5fb0...` |

### Output Format (NDJSON)

```json
{
  "chain": "base",
  "txHash": "0x...",
  "blockNumber": 12345678,
  "gasUsed": "342613",
  "entrypoint": "allowance_holder",
  "swapType": "parallel_split_2",
  "swap": {
    "user": "0x...",
    "inputToken": "0x...", "outputToken": "0x...",
    "inputSymbol": "USDC", "outputSymbol": "ETH",
    "inputAmount": "1000000000", "outputAmount": "435000000000000000",
    "inputDisplay": "1000.0", "outputDisplay": "0.435"
  },
  "hops": [{
    "logIndex": 42, "pool": "0x...",
    "protocol": "UniswapV3", "fee": 500,
    "tokenIn": "0x...", "tokenInSymbol": "USDC",
    "tokenOut": "0x...", "tokenOutSymbol": "WETH",
    "amountIn": "700000000", "amountOut": "304500000000000000",
    "amountInDisplay": "700.0", "amountOutDisplay": "0.3045",
    "splitPct": 70.0
  }]
}
```

### Cost Profile

| Phase | RPC Method | Calls/hr (3 chains) |
|---|---|---|
| Deployer registry | eth_call | 9 |
| Find txs | eth_getLogs | ~30 |
| Fetch receipts | eth_getTransactionReceipt | ~2,400 |
| Fetch calldata | eth_getTransactionByHash | ~2,400 |
| Pool token0/1/fee | eth_call (cached) | ~400 unique |

Wall time: ~10 min/hour of data across 3 chains. Free on archive node.

### Known Limitations

- V4 token resolution depends on calldata decode (version-coupled) or Transfer amount matching (fragile). ~1.4% of txs end up partial.
- MetaTxn flow: `tx.from` is the relayer, not the user.
- ERC-4337 bundled swaps appear as no_dex_swaps (<0.3%).

### CLI

```bash
node 0x/collect.js --from 2026-01-01 --to 2026-04-01 --workers 4 --chains mainnet,base
```

---

## Common Infrastructure

### Shared Cache

`cache/tokens.json` — 108K entries, `{chainId:address → {symbol, decimals}}`
`cache/pool_fees.json` — 51K entries, `{chainId:address → fee|null}`

Shared across all aggregator collectors. Warm cache eliminates most eth_call overhead.

### Normalizations (all collectors)

| Raw | Normalized To |
|---|---|
| `0xEeee...` (native ETH) | Chain WETH address |
| `0xd9aAEc86...` (USDbC) | `0x833589fC...` (USDC on Base) |

### Route Types (consistent across aggregators)

- **DIRECT** (~50%): Single pool hop
- **SEQUENTIAL** (~40%): Multi-hop chain (A→B→C)
- **SPLIT** (~2%): Parallel legs to same output
- **SPLIT_SEQUENTIAL** (~7%): Splits + hops combined

### Archive Node Advantages

| Benefit | Impact |
|---|---|
| Receipts are free | Enables 0x and Odos collection, pre-Oct 2025 KyberSwap routes |
| No rate limits | Full disk I/O speed vs 15 getLogs/sec on Infura |
| debug_traceTransaction | Internal call traces for deep route analysis |
| Block timestamps | Add actual time to records |
| Add Arbitrum | Was skipped in KyberSwap backfill to save credits |

### Env Setup

`.env` with `RPC_URL_MAINNET`, `RPC_URL_BASE`, `RPC_URL_ARBITRUM` pointing to archive node.
