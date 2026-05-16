# 0x Settler Route Data Collection

## Overview

Collect per-hop route data from 0x Settler swaps on Ethereum, Base, and Arbitrum. The Settler emits **zero swap events** — routes are reconstructed from underlying DEX pool events in transaction receipts, with calldata decoding to resolve token addresses (especially for UniswapV4).

**Achieved:** 94.1% fully resolved, 95.5% decoded. Actual miss rate for real DEX swaps <0.3%.

## Prerequisites

- Archive node RPCs for mainnet, Base, Arbitrum (env vars: `RPC_URL_MAINNET`, `RPC_URL_BASE`, `RPC_URL_ARBITRUM`)
- Node.js with `ethers` v6 and `dotenv`
- Files: `collect.js`, `decode_calldata.js`, `inspect.js`

## Static Addresses (same on all chains)

| Contract | Address | Purpose |
|---|---|---|
| AllowanceHolder | `0x0000000000001fF3684f28c67538d4D072C22734` | Token approval entry point |
| Deployer registry | `0x00000000000004533Fe15556B1E086BB1A72cEae` | `ownerOf(2/3/4)` → current Settler |
| Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` | Gasless flow |

**Settler addresses are NOT static.** They rotate every 1-2 months. Query the Deployer registry at runtime.

## Step-by-Step Collection

### 1. Get Current Settler Addresses

```
Deployer.ownerOf(2) → Taker Settler
Deployer.ownerOf(3) → MetaTxn Settler
Deployer.ownerOf(4) → Intent Settler
```

ABI: `function ownerOf(uint256 tokenId) view returns (address)`

For historical ranges: scan ERC721 `Transfer(from, to, tokenId)` events from the Deployer to build the full rotation timeline. Each Transfer of tokenId 2/3/4 = a Settler rotation with exact block number.

### 2. Find Swap Transactions

Scan for ERC20 `Transfer` events where `to` = any Settler address:

```
getLogs({
  topics: [TOPIC_TRANSFER, null, paddedSettlerAddress],
  fromBlock, toBlock
})
```

- `TOPIC_TRANSFER`: `0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef`
- `paddedSettlerAddress`: settler address left-padded to 32 bytes in topic2
- Deduplicate by `txHash`
- Chunk by block range: 2000 blocks for mainnet/Base, 5000 for Arbitrum

Expected volume: ~600 txs/hour mainnet, ~1400/hour Base, ~80/hour Arbitrum.

### 3. Fetch Receipt + Transaction (parallel)

For each unique txHash, fetch both:
- `getTransactionReceipt(txHash)` → all event logs (for DEX swap events and Transfer flows)
- `getTransaction(txHash)` → calldata, tx.to, tx.from, tx.value

Batch 20 at a time with `Promise.all`.

### 4. Parse DEX Swap Events from Receipt

Iterate receipt logs, match `topic[0]` against known DEX Swap events. Only keep events where the Settler is sender or recipient (except V4 where PoolManager is singleton).

| Protocol | Topic0 | Event Signature |
|---|---|---|
| UniswapV3 | `0xc42079f94a6350d7...` | `Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)` |
| UniswapV2 | `0xd78ad95fa46c994b...` | `Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)` |
| UniswapV4 | `0x40e9cecb9f5f1f1c...` | `Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)` |
| AlgebraIntegral | `0x121cb44ee54098b1...` | `Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 price, uint128 liquidity, int24 tick, uint24 overrideFee, uint24 pluginFee)` |
| PancakeSwapV3 | `0x19b47279256b2a23...` | `Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint128 protocolFeesToken0, uint128 protocolFeesToken1)` |
| Curve (int128) | `0x8b3e96f2b889fa77...` | `TokenExchange(address, int128, uint256, int128, uint256)` |
| Curve (uint256) | `0xb2e76ae99761dc13...` | `TokenExchange(address, uint256, uint256, uint256, uint256)` |
| BalancerV2 | `0x2170c741c41531ae...` | `Swap(bytes32, address, address, uint256, uint256)` |
| FluidDex | `0xdc004dbca4ef9c96...` | `Swap(bool swap0to1, uint256 amountIn, uint256 amountOut, address to)` |
| DODOV2 | `0xc2c0245e056d5fb0...` | `DODOSwap(address fromToken, address toToken, uint256 fromAmount, uint256 toAmount, address trader, address receiver)` |

### 5. Resolve Tokens Per Hop

**V3/V2/AlgebraIntegral/PancakeV3:** Call `pool.token0()` and `pool.token1()` (cache by pool address). For V3-like: positive amount0 = token0 is input, negative = output. For V2: nonzero amount0In = token0 is input.

**V4:** PoolManager is a singleton — no `token0/1()` to call. Match swap amounts (as absolute values) against ERC20 Transfer event values across the entire receipt. Fragile when amounts aren't unique.

**Curve/BalancerV2/FluidDex:** Find nearby Transfer events (±3 logIndex) involving the pool or Settler.

**DODOV2:** Token addresses are directly in the `DODOSwap` event (fromToken, toToken).

**Symbol/decimals:** Call `token.symbol()` and `token.decimals()` for display. Cache by `chainId:address`.

### 6. RFQ Fallback (no DEX events)

If step 4 found zero DEX events, scan Transfer events for RFQ-style fills: find counterparty addresses that both **send tokens to** and **receive tokens from** the Settler (excluding user, AllowanceHolder, and other Settlers). Each such counterparty pair = one RFQ fill.

### 7. Calldata Resolution (for remaining V4 gaps)

If any hops still have null tokenIn/tokenOut after steps 5-6:

**Extract Settler calldata:**
- If `tx.to` = AllowanceHolder: ABI-decode `exec(address, address, uint256, address, bytes)` → the `bytes` param is the Settler calldata
- Otherwise: `tx.data` is the Settler calldata directly

**Decode `execute()`:**
```
execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid)
```
Selector: `0x1fff991f`

**Decode each action** in the `bytes[]` array — first 4 bytes = selector, rest = ABI-encoded params:

| Selector | Action | Key Params |
|---|---|---|
| `0x8d68a156` | UNISWAPV3 | recipient, bps, **packed path**, amountOutMin |
| `0x103b48be` | UNISWAPV2 | recipient, **sellToken**, bps, **pool**, swapInfo(uint24), amountOutMin |
| `0xaf72634f` | UNISWAPV4 | recipient, **sellToken**, bps, feeOnTransfer, hashMul, hashMod, **fills**, amountOutMin |
| `0xd92aadfb` | RFQ | recipient, permit, maker, makerSig, **takerToken**, maxTakerAmount |
| `0xf5b99189` | VELODROME | recipient, bps, **pool**, swapInfo, minBuyAmount |
| `0x38c9c147` | BASIC | **sellToken**, bps, **pool**, offset, data |
| `0xc1fb425e` | TRANSFER_FROM | recipient, permit(token, amount), sig |
| `0x34ee90ca` | POSITIVE_SLIPPAGE | recipient, token, expectedAmount, maxBps |
| `0xbd01c226` | NATIVE_CHECK | deadline, msgValue |

**V3 path decoding** (custom packed, NOT ABI):
```
[token0: 20B] [forkId: 1B] [fee: 3B] [sqrtPriceLimit: 20B] [token1: 20B]
```
Multi-hop: each additional hop appends 44 bytes (forkId + fee + sqrtPriceLimit + nextToken).

**V4 fills decoding** (state machine):
```
Per fill:
  bps:             2 bytes
  sqrtPriceLimit:  20 bytes
  caseKey:         1 byte  (0=same tokens, 1=new buy, 2=multihop, 3=both new)
  buyToken:        20 bytes (if caseKey 1 or 2)
  sellToken:       20 bytes (if caseKey 3, before buyToken)
  fee:             3 bytes
  tickSpacing:     3 bytes
  hooks:           20 bytes
  hookDataLen:     3 bytes
  hookData:        hookDataLen bytes
```
The `sellToken` in the UNISWAPV4 action params is the initial sell token. State carries forward: caseKey=2 means sell=previous buy.

**Match to event hops:** Group calldata hops by protocol, match to unresolved event hops (fee-first, then sequential order). Fill in missing tokenIn/tokenOut.

**Selectors are version-dependent.** These are for the current (April 2026) Settler. If decoding fails (unknown selector), fall back to event-only resolution.

### 8. Determine Overall Swap Input/Output

Priority order:
1. **ERC20 Transfer events:** First transfer from user/AllowanceHolder → Settler = input token. Last transfer from Settler → user = output token.
2. **Native ETH:** If `tx.value > 0` and no input token found → input is ETH. If WETH `Withdrawal` event found and no output token → output is ETH.
3. **Hop inference:** If still null, use first resolved hop's tokenIn as input, last resolved hop's tokenOut as output.

### 9. Classify Route Structure

From resolved hops:
- `single_hop`: 1 hop
- `parallel_split_N`: N hops, all same tokenIn and tokenOut (split across pools)
- `sequential_N_hop`: N hops, each hop's tokenOut = next hop's tokenIn
- `complex_N_hop`: N hops, mixed structure
- `_partial` suffix: some hops have unresolved tokens
- `no_dex_swaps`: zero recognized DEX events (mostly wraps, 4337 bundled ops — 94% are not real swaps)

Split percentages: for parallel splits, compute `hop.amountIn / totalAmountIn * 100` per hop.

### 10. Output Format

NDJSON, one record per transaction:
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
    "inputToken": "0x...",
    "outputToken": "0x...",
    "inputSymbol": "USDC",
    "outputSymbol": "ETH",
    "inputAmount": "1000000000",
    "outputAmount": "435000000000000000",
    "inputDisplay": "1000.0",
    "outputDisplay": "0.435"
  },
  "hops": [
    {
      "logIndex": 42,
      "pool": "0x...",
      "protocol": "UniswapV3",
      "fee": 500,
      "tokenIn": "0x...",
      "tokenInSymbol": "USDC",
      "tokenOut": "0x...",
      "tokenOutSymbol": "WETH",
      "amountIn": "700000000",
      "amountOut": "304500000000000000",
      "amountInDisplay": "700.0",
      "amountOutDisplay": "0.3045",
      "splitPct": 70.0
    }
  ]
}
```

## Historical Collection (long ranges)

The Settler address rotates. For ranges spanning multiple versions:

1. **Build rotation timeline once:** Scan Deployer for ERC721 Transfer events (topic `0xddf252ad...`) for tokenIds 2, 3, 4. Each event gives `(block, oldSettler, newSettler)`.
2. **Split query range** into sub-ranges per Settler address.
3. **Calldata selectors may differ** between versions. If ABI decode fails for an action, skip calldata resolution for that tx (fall back to event-only).

On mainnet: 17 rotations since May 2024, so a 1-year query splits into ~12 sub-ranges.

## RPC Cost Estimate (archive node = free)

With own archive node, cost is wall time only:

| Step | Calls per 1hr window (3 chains) |
|---|---|
| Deployer registry | 9 |
| getLogs (Transfer scan) | ~30 |
| getTransactionReceipt | ~2400 |
| getTransaction | ~2400 |
| pool.token0/1/fee (cached) | ~400 unique |
| token.symbol/decimals (cached) | ~200 unique |
| **Total** | **~5500** |

Wall time: ~10 minutes for 1 hour of data across 3 chains.

## Known Limitations

- **V4 token resolution** depends on calldata decode (version-coupled) or Transfer amount matching (fragile). ~1.4% of txs end up partial.
- **Unknown protocols:** one unverified proxy on Base (topic `0x56441808...`, ~6 pools) emits unidentifiable Swap events. Minor impact.
- **MetaTxn flow:** `tx.from` is the relayer, not the user. Overall input/output detection falls back to hop inference.
- **ERC-4337 bundled swaps:** detected as no_dex_swaps because the actual swap happens inside a UserOperation context. Events are emitted from smart wallet addresses (appear as EOAs). <0.3% of total.
