# ParaSwap V6 Data Collection Guide

Methodology for collecting and decoding ParaSwap V6 swap routes from on-chain data. Designed for handoff to an agent with archive node access.

## Architecture Overview

ParaSwap V6 uses the Augustus V6.2 router (`0x6a000f20005980200259b80c5102003040001068`, same address on all chains) which delegates to three executor contracts. The executors emit zero events — all routing information is encoded in the transaction calldata.

```
User → Augustus V6.2 Router → Executor01/02/03 → DEX Pools (UniV3, Odos, Bebop, etc.)
         (calldata)             (bytecode ops)      (actual swaps)
```

### Key Addresses (same on all chains)

| Contract | Address | Role |
|---|---|---|
| Augustus V6.2 | `0x6a000f20005980200259b80c5102003040001068` | Router (Diamond proxy) |
| Executor01 | `0x000010036C0190E009a000d0fc3541100A07380A` | Simple/multi swap |
| Executor02 | `0x00C600b30fb0400701010F4b080409018B9006E0` | Splits, mega swap |
| Executor03 | `0xa000b020c290d000020aac04026b5306d60050f0` | Buy-side (exactOut) |

## Collection Pipeline

### Step 1: Discover ParaSwap Transactions

Query Transfer events where Augustus V6 is the recipient. Every ParaSwap swap involves ERC20 transfers through the router.

```
eth_getLogs({
  topics: [TRANSFER_TOPIC, null, AUGUSTUS_V6_PADDED],
  fromBlock, toBlock
})
```

This returns txHashes that touched Augustus. ~10% are false positives (arbitrage bots sending tokens to Augustus outside of a swap). These get filtered in Step 3.

**Cost:** ~255 credits per getLogs call, chunked by 3000-5000 blocks.

### Step 2: Fetch Transaction Calldata

Batch-fetch `eth_getTransactionByHash` for all discovered txHashes using JSON-RPC batching (200 per batch).

```json
[
  {"jsonrpc":"2.0","id":0,"method":"eth_getTransactionByHash","params":["0xabc..."]},
  {"jsonrpc":"2.0","id":1,"method":"eth_getTransactionByHash","params":["0xdef..."]},
  ...
]
```

**Cost:** ~42 credits per call on Infura. With archive node: free.

Filter results: keep only txs where `tx.to === AUGUSTUS_V6`.

### Step 3: Decode Calldata

The decoder (`decode.js`) handles 14 function selectors across three categories:

#### A. Executor-based functions (80% of traffic)

| Selector | Function | Executor |
|---|---|---|
| `0xe3ead59e` | `swapExactAmountIn` | 01 or 02 |
| `0x0d893d62` | `swapExactAmountInPro` | 01 or 02 |
| `0x7f457675` | `swapExactAmountOut` | 03 |
| `0x44224add` | `swapExactAmountOutPro` | 03 |

ABI-decode the outer call to extract: `executor address`, `swapData (srcToken, destToken, fromAmount, toAmount, quotedAmount, metadata, beneficiary)`, and `executorData` (raw bytecode).

Then decode the executor bytecode:

**Executor01/02 bytecode format (per operation):**
```
bytes20  targetAddress
bytes4   calldataSize (includes 28-byte zero padding)
bytes2   fromAmountPos
bytes2   destTokenPos
bytes1   returnAmountPos
bytes1   specialDexFlag (0=DEFAULT, 4=SendNative, 6=UniV2Fork, 9=AugustusRFQ, 10=VerticalBranching, ...)
bytes2   flag (% 4 = amount insertion mode, % 3 = balance check mode)
bytes28  zeroPadding
bytes[]  dexCalldata
```

**Executor02 multiSwap metadata wrapper** (wraps all ops when doing multi-hop or split routes):
```
bytes16  calldataSize
bytes8   srcTokenPos
bytes8   percentage (percent × 100, e.g. 10000 = 100%)
bytes[]  inner ops
```

Multiple metadata entries can follow sequentially (e.g., WETH deposit entry + swap entry).

**Vertical branching** (Executor02 splits): `specialDexFlag=10` wraps sub-branches with the same metadata format. Inner data: `zeros28 + zeros4 + offset32 + length32 + branchMetadataEntries`.

Operations are classified as: SWAP, APPROVE, TRANSFER, WETH_WRAP, WETH_UNWRAP, SEND_NATIVE, or VERTICAL_BRANCHING. Only SWAP and VERTICAL_BRANCHING ops are extracted as route hops.

#### B. Direct-DEX functions (15% of traffic)

| Selector | Function | DEX |
|---|---|---|
| `0xe8bb3b6c` | `swapExactAmountInOnUniswapV2` | UniswapV2 |
| `0x876a02f6` | `swapExactAmountInOnUniswapV3` | UniswapV3 |
| `0xd85ca173` | `swapExactAmountInOnBalancerV2` | BalancerV2 |
| `0x1a01c532` | `swapExactAmountInOnCurveV1` | Curve |
| `0xe37ed256` | `swapExactAmountInOnCurveV2` | Curve |
| `0xa76f4eb6` | `swapExactAmountOutOnUniswapV2` | UniswapV2 |
| `0x5e94e28d` | `swapExactAmountOutOnUniswapV3` | UniswapV3 |
| `0xd6ed22e6` | `swapExactAmountOutOnBalancerV2` | BalancerV2 |

Single-pool swaps. ABI-decode the tuple to get srcToken, destToken, amounts. No executor bytecode — create a single hop from the direct DEX type.

#### C. Special functions (5% of traffic)

| Selector | Function |
|---|---|
| `0xda35bb0d` | `swapOnAugustusRFQTryBatchFill` |
| `0x987e7d8e` | `swapExactAmountInOutOnMakerPSM` |

RFQ batch fills have order arrays with maker/taker assets. MakerPSM has srcToken/destToken in its tuple.

### Step 4: Enrich with Token Metadata

Batch-fetch token symbols and decimals via Multicall3 (`0xcA11bde05977b3631167028862bE2a173976CA11`). Cache results in `cache/tokens.json` (shared across all aggregator collectors).

## Output Format

NDJSON, one decoded route per line:

```json
{
  "chain": "mainnet",
  "txHash": "0x...",
  "blockNumber": 24600000,
  "from": "0x...",
  "function": "swapExactAmountIn",
  "selector": "0xe3ead59e",
  "executor": "0x000010036C01...",
  "swap": {
    "srcToken": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    "destToken": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    "fromAmount": "1000000000",
    "toAmount": "435000000000000000",
    "quotedAmount": "436000000000000000",
    "beneficiary": "0x...",
    "srcSymbol": "USDC",
    "dstSymbol": "WETH",
    "fromAmountDisplay": "1000.0",
    "toAmountDisplay": "0.435"
  },
  "totalOps": 3,
  "opsSummary": { "approve": 0, "transfer": 1, "wethWrap": 0, "wethUnwrap": 0, "sendNative": 0, "swap": 2, "vertBranch": 0 },
  "hops": [
    { "targetExchange": "0xe592427a0aec...", "innerFn": "UniV3Router.exactInput", "specialDex": "DEFAULT" },
    { "targetExchange": "0x66a9893cc07d...", "innerFn": "Odos.swap", "specialDex": "DEFAULT" }
  ]
}
```

## File Inventory

### Production scripts

| File | Purpose |
|---|---|
| `decode.js` | Core decoder — ABI parsing, executor bytecode decoder, all 14 selectors |
| `collect.js` | Production collector — getLogs discovery, batched tx fetch, decode, enrich, output NDJSON |
| `collect_receipts.js` | Fetches both receipts + calldata (for experiments, 2× cost) |

### Analysis/experiment scripts

| File | Purpose |
|---|---|
| `analyze_routes.js` | Route type classification, sample extraction |
| `test_reconstruction.js` | Compares 4 reconstruction methods (Transfer, Transfer+Swap, Calldata, Combined) |
| `collect_transfers.js` | Transfer-only collection experiment |
| `collect_events.js` | Broad DEX event collection experiment |
| `reconstruct_routes.js` | Route reconstruction from Transfer events only |
| `inspect_selectors.js` | Diagnostic — scans on-chain for actual selectors vs ABI |

### Documentation

| File | Purpose |
|---|---|
| `DATA_COLLECTION_GUIDE.md` | This file |
| `COLLECTION_OPTIMIZATIONS.md` | Performance benchmarks, optimization history |
| `CALLDATA_DECODING_FINDINGS.md` | Initial research on KyberSwap decoding (historical) |

## Running the Collector

```bash
# Last 1 hour, mainnet
node paraswap/collect.js --chains mainnet --hours 1

# Date range
node paraswap/collect.js --chains mainnet --from 2026-01-01 --to 2026-04-01

# Multiple chains
node paraswap/collect.js --chains mainnet,base --hours 24
```

Output goes to `output/paraswap/`. Gzipped for periods ≥24h.

## Performance (Measured)

| Metric | RPC provider | Archive node |
|---|---|---|
| Discovery (getLogs) | 255 credits/call | Free |
| Tx fetch | 42 credits/tx (Infura) | Free |
| Decode (CPU) | ~0.5ms/tx | Same |
| Token enrich | 80 credits/multicall | Free |
| **1 day mainnet** | ~110K credits, ~7s | <5s |
| **1 week mainnet** | ~390K credits, ~30s | <30s |
| **1 year mainnet** | ~20M credits | <1 hour |

### Archive Node Advantage

With a local archive node, the entire collection pipeline is free (zero RPC credits). The bottleneck shifts to:
1. `eth_getLogs` query latency (~1-2s per chunk on local node)
2. `eth_getTransactionByHash` latency (~0.5ms per tx on local node)
3. CPU for calldata decoding (~0.5ms per tx)

A full year of mainnet (~500K txs) should complete in under 30 minutes on an archive node.

## Reconstruction Success Rates (Validated on 1 week)

| Chain | Real txs | Decoded | Rate |
|---|---|---|---|
| Base | 34,284 | 34,280 | **100.0%** |
| Mainnet | 7,773 | 7,756 | **99.8%** |

Remaining 0.2%: WETH-only operations (ETH wrap/unwrap with no pool swap) and edge cases where executor address field is WETH contract address.

## Known Limitations

1. **Inner routing opaque**: ~40% of hops delegate to Odos/Bebop/other aggregator routers. We see the delegation but not what happens inside those routers.

2. **No executed amounts**: Calldata contains intended (quoted) amounts, not actual fill amounts. Getting actuals requires receipt events (doubles RPC cost).

3. **False positives in discovery**: ~10% of Transfer-discovered txHashes are not ParaSwap swaps. Filtered by checking `tx.to === Augustus` after fetch. With archive node this cost is negligible.

4. **ParaSwap V5 not covered**: This collector only handles Augustus V6.2. V5 (`0xDEF171Fe48CF0115B1d80b88dc8eAB59176FEe57`) uses a different ABI and emits `SwappedV3` events — a different collection approach.

## Dependencies

```json
{
  "ethers": "^6.14.0",
  "dotenv": "^16.4.0"
}
```

No other dependencies. The decoder is pure JavaScript with manual hex parsing for the executor bytecode (no external ABI libraries beyond ethers for the outer function decode).
