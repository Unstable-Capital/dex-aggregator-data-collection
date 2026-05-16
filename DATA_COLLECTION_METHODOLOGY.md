# DEX Aggregator Data Collection Methodology

Handoff document for continuing collection on an archive node.

## What We're Collecting

Per-hop routing data from executed DEX aggregator swaps. Each record captures: which pools were used, in what order, with what amounts, and through which intermediate tokens. This is ground-truth execution data, not quotes.

## KyberSwap Collection (Implemented)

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

For pre-Oct 2025 route data, you need `eth_getTransactionReceipt` per tx and parse pool-native events (UniV3 Swap, UniV2 Swap, Curve TokenExchange, etc.). With an archive node this is free but slow (~10M receipts).

### Known Executor Addresses (for reference, not used as filter)

```
0x63242A4Ea82847b20E506b63B0e2e2eFF0CC6cB0  — mainnet, base (Jul 2025+)
0x8F10B468b06c6FD214B65F87778827F7D113f996  — all chains (Oct 2025+)
0xd3Cf26fdbb282F4C7A851552228ce9B6001E0F12  — base (Oct-Dec 2025)
0xF2F09544418B6D93120DF844c60Dd56F7349514e  — base (Oct 2025-Mar 2026)
0x34ab5ad8b6D735D83EDdb5B0E859A75Dea362E0F  — mainnet (Apr 2026)
0x160AC9CF35903960Ed493264B16Ca6Dc3e308F8c  — mainnet (Jul-Sep 2025)
```

New executors appear when KyberSwap deploys updates. The collector queries by topic (not address) so new executors are captured automatically.

### Output Format (NDJSON)

```json
{
  "chain": "base",
  "txHash": "0x...",
  "blockNumber": 45414012,
  "swap": {
    "srcToken": "0xC02aaA39...",
    "dstToken": "0x833589fC...",
    "srcSymbol": "WETH",
    "dstSymbol": "USDC",
    "spentAmount": "2000000000000000000",
    "returnAmount": "4560123456",
    "spentDisplay": "2.0",
    "returnDisplay": "4560.123456"
  },
  "hops": [
    {
      "logIndex": 42,
      "executor": "0x8F10B468...",
      "pool": "0xdbc69982...",
      "protocol": "UniswapV3",
      "fee": 500,
      "tokenIn": "0xC02aaA39...",
      "tokenInSymbol": "WETH",
      "tokenOut": "0x833589fC...",
      "tokenOutSymbol": "USDC",
      "amountIn": "1400000000000000000",
      "amountOut": "3192086419",
      "amountInDisplay": "1.4",
      "amountOutDisplay": "3192.086419"
    }
  ]
}
```

### Route Types (4 categories, validated across 21M records)

- **DIRECT** (~50%): Single pool hop
- **SEQUENTIAL** (~40%): Multi-hop chain through intermediates (A→B→C)
- **SPLIT** (~2%): Parallel legs to same output token
- **SPLIT_SEQUENTIAL** (~7%): Combination of splits and hops

### Normalizations Applied at Write Time

| Raw | Normalized To | Why |
|---|---|---|
| `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE` | Chain WETH address | Swapped uses ETH placeholder, hops use WETH |
| `0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA` (USDbC) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` (USDC) | Base bridged USDC |

### Protocol Identification

Known pool addresses mapped to protocol names:

```
UniswapV4:      0x000000000004444c5dc75cB358380D2e3dE08A90
1inchV6:        0x111111125421cA6dc452d289314280a0f8842A65
SkyPSM:         0xA188EEC8F81263234dA3622A406892F3D630f98c
SkySavings:     0x136f1EFcC3f8f88516B9E94110D56FDBfB1778d1
LidoWstETH:     0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0
LidoStETH:      0x85B78AcA6Deae198fBF201c82DAF6Ca21942acc6
EtherFiWeETH:   0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee
Permit2Router:  0x00000000000014aA86C5d3c41765bb24e11bd701
(+ more in collect.js KNOWN_PROTOCOLS map)
```

Pools not in the known map: check `fee()` via Multicall3. If it returns a uint24, it's UniswapV3. Otherwise "Unknown".

### Validation Rules

**Errors** (structural problems, ~1.2% of records):
- INPUT_MISMATCH: hop inputs don't sum to swap.spentAmount (>0.5%, positive direction)
- OUTPUT_MISMATCH: hop outputs vs swap.returnAmount differs >25%
- IMBALANCE: intermediate token produced vs consumed differs >5%
- ORPHAN: intermediate consumed but never produced

**Warnings** (known patterns, not bugs):
- PROTOCOL_FEE: hops produce 0-25% more than user received (KyberSwap fee)
- FEE_ON_TRANSFER_IN/OUT: tax tokens lose % on transfer
- ZERO_IN/OUT: fee-on-transfer consumed entire amount
- LEAK: intermediate produced but never consumed (wrapping outside Exchange events)

**Info** (normal routing behavior):
- SELF_SWAP: USDC→USDC arbitrage hops between pools
- DUP_POOL_EDGE: same pool used multiple times (price-impact splitting)

---

## What's Already Collected

Location: `output/kyberswap/` (17.7 GB, 21M records)

| File | Period | Records | Hop Data |
|---|---|---|---|
| `kyberswap_2025-01-01_2025-04-01.ndjson` | Jan-Mar 2025 | 2.3M | No |
| `kyberswap_2025-04-01_2025-07-01.ndjson` | Apr-Jun 2025 | 3.5M | No |
| `kyberswap_2025-07-01_2025-10-01.ndjson` | Jul-Sep 2025 | 3.5M | Partial |
| `kyberswap_2025-10-01_2026-01-01.ndjson` | Oct-Dec 2025 | 5.7M | Yes |
| `kyberswap_2026-01-01_2026-04-01.ndjson` | Jan-Mar 2026 | 5.0M | Yes |
| `kyberswap_2026-04-01_2026-05-01.ndjson` | Apr 2026 | 1.1M | Yes |

Chains: Mainnet + Base. Arbitrum was collected for the first 24h of testing but not for the full backfill.

---

## Archive Node Advantages

With a local archive node, the RPC cost constraints that shaped our optimizations disappear:

| Optimization | Still Needed? |
|---|---|
| getLogs instead of receipts | **Optional** — receipts are free now. But getLogs is still faster (batch vs per-tx) |
| Multicall3 batching | **Optional** — individual eth_calls are free. Multicall still faster though |
| Persistent token cache | **Still useful** — avoids redundant calls across runs |
| Streaming output | **Still needed** — memory management for large datasets |
| Bundled tx logIndex partitioning | **Still needed** — correctness fix, not cost optimization |
| ETH/WETH normalization | **Still needed** — data consistency |

### New Opportunities with Archive Node

1. **Receipt-based collection for pre-Oct 2025**: Get full route data for the 9.3M records that currently have 0 hops. Parse pool-native Swap events from receipts.
2. **Add Arbitrum**: Was skipped in backfill to save Infura credits. Free now.
3. **Add `debug_traceTransaction`**: Get internal call traces for deeper route analysis (which contracts were called, in what order, with what calldata).
4. **Block timestamps**: Add actual timestamps to records via `eth_getBlockByNumber`.
5. **No rate limits**: Run at full disk I/O speed instead of 15 getLogs/sec.

---

## Other Aggregators (Not Yet Implemented)

| Aggregator | Method | Key Events/Data |
|---|---|---|
| **0x** | getLogs on Flash Wallet for `BridgeFill` | Protocol ID+name, tokens, amounts per hop |
| **ParaSwap v6** | `getTransactionByHash` → decode calldata | Binary route encoding, needs per-executor decoder |
| **ParaSwap v5** | `getTransactionByHash` → decode calldata | ABI-standard, simpler than v6 |
| **1inch v6** | `getTransactionByHash` → decode calldata | `unoswap` packs pool in uint256, `swap` has executor data |
| **Odos v2** | `getTransactionReceipt` → parse pool events | No per-hop events at all, receipt-only |
| **Uniswap UR** | `getTransactionReceipt` → parse pool events | No router events, pool events only |

Per-tx methods (`getTransactionByHash`, `getTransactionReceipt`) are expensive on Infura (~500K-2M calls/year/aggregator) but free on archive node.

---

## CLI Reference

```bash
# Collect a date range
node kyberswap/collect.js --from 2026-01-01 --to 2026-04-01 --workers 4 --chains mainnet,base

# Collect last N hours
node kyberswap/collect.js --hours 24 --workers 4 --chains mainnet,base

# Validate
node kyberswap/validate.js kyberswap_2026-01-01_2026-04-01.ndjson
```

Env: `.env` with `RPC_URL_MAINNET`, `RPC_URL_BASE`, `RPC_URL_ARBITRUM`.
Cache: `cache/tokens.json`, `cache/pool_fees.json` — persistent across runs.
Output: `output/kyberswap/kyberswap_<from>_<to>.ndjson`
