import { config } from 'dotenv';
import { ethers } from 'ethers';
import { writeFileSync, mkdirSync, existsSync } from 'fs';
import { extractSettlerCalldata, decodeExecute, decodeActions, extractHopsFromCalldata } from './decode_calldata.js';

config({ path: './.env' });

// 0x Settler architecture (2025+): Settler contracts emit zero swap events.
// We find txs via Transfer events TO Settler, then reconstruct routes from
// underlying DEX swap events in the receipt. Calldata decoding resolves V4 tokens.

const ALLOWANCE_HOLDER = '0x0000000000001fF3684f28c67538d4D072C22734';
const DEPLOYER = '0x00000000000004533Fe15556B1E086BB1A72cEae';

const TOPIC_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TOPIC_UNIV3_SWAP = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const TOPIC_UNIV2_SWAP = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';
const TOPIC_V4_SWAP = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';
const TOPIC_ALGEBRA_SWAP = '0x121cb44ee54098b1a04743c487e7460d8dd429b27f88b1f4d4767396e1a59f79';
const TOPIC_PANCAKE_V3_SWAP = '0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83';
const TOPIC_CURVE_INT128 = '0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140';
const TOPIC_CURVE_UINT256 = '0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72e18467c3c34cc98';
const TOPIC_BAL_V2_SWAP = '0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b';
const TOPIC_FLUID_SWAP = '0xdc004dbca4ef9c966218431ee5d9133d337ad018dd5b5c5493722803f75c64f7';
const TOPIC_DODO_SWAP = '0xc2c0245e056d5fb095f04cd6373bc770802ebd1e6c918eb78fdef843cdb37b0f';

const V3_SWAP_ABI = new ethers.Interface([
  'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)',
]);
const V2_SWAP_ABI = new ethers.Interface([
  'event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)',
]);
const V4_SWAP_ABI = new ethers.Interface([
  'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)',
]);
// AlgebraIntegral / Aerodrome Slipstream: V3-like with extra uint24 params
const ALGEBRA_SWAP_ABI = new ethers.Interface([
  'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 overrideFee, uint24 pluginFee)',
]);
// PancakeSwapV3: V3-like with uint128 protocol fee fields
const PANCAKE_V3_SWAP_ABI = new ethers.Interface([
  'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint128 protocolFeesToken0, uint128 protocolFeesToken1)',
]);
const FLUID_SWAP_ABI = new ethers.Interface([
  'event Swap(bool swap0to1, uint256 amountIn, uint256 amountOut, address to)',
]);
const DODO_SWAP_ABI = new ethers.Interface([
  'event DODOSwap(address fromToken, address toToken, uint256 fromAmount, uint256 toAmount, address trader, address receiver)',
]);
const TRANSFER_ABI = new ethers.Interface([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

const CHAINS = {
  mainnet:  { rpc: process.env.RPC_URL_MAINNET,  chainId: 1,     blockTime: 12 },
  base:     { rpc: process.env.RPC_URL_BASE,      chainId: 8453,  blockTime: 2 },
  arbitrum: { rpc: process.env.RPC_URL_ARBITRUM,   chainId: 42161, blockTime: 0.25 },
};

const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];
const POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
];

const tokenCache = {};
const poolTokenCache = {};

async function getTokenInfo(provider, chainId, address) {
  const addr = address.toLowerCase();
  if (addr === ethers.ZeroAddress || addr === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee') {
    return { symbol: 'ETH', decimals: 18 };
  }
  const key = `${chainId}:${addr}`;
  if (tokenCache[key]) return tokenCache[key];
  try {
    const c = new ethers.Contract(address, ERC20_ABI, provider);
    const [symbol, decimals] = await Promise.all([c.symbol(), c.decimals()]);
    tokenCache[key] = { symbol, decimals: Number(decimals) };
  } catch {
    tokenCache[key] = { symbol: address.slice(0, 10), decimals: 18 };
  }
  return tokenCache[key];
}

async function getPoolTokens(provider, chainId, poolAddress) {
  const key = `${chainId}:${poolAddress.toLowerCase()}`;
  if (poolTokenCache[key]) return poolTokenCache[key];
  try {
    const c = new ethers.Contract(poolAddress, POOL_ABI, provider);
    const [token0, token1] = await Promise.all([c.token0(), c.token1()]);
    let fee = null;
    try { fee = Number(await c.fee()); } catch {}
    poolTokenCache[key] = { token0, token1, fee };
  } catch {
    poolTokenCache[key] = { token0: null, token1: null, fee: null };
  }
  return poolTokenCache[key];
}

async function getSettlerAddresses(provider) {
  const addrs = new Set();
  const deployerAbi = ['function ownerOf(uint256 tokenId) view returns (address)'];
  const deployer = new ethers.Contract(DEPLOYER, deployerAbi, provider);
  for (const fid of [2, 3, 4]) {
    try {
      const addr = await deployer.ownerOf(fid);
      addrs.add(addr.toLowerCase());
    } catch {}
  }
  return [...addrs];
}

function identifyProtocol(poolAddress, receiptLogs) {
  const addr = poolAddress.toLowerCase();
  for (const log of receiptLogs) {
    if (log.address.toLowerCase() !== addr) continue;
    const t = log.topics[0];
    if (t === TOPIC_UNIV3_SWAP) return 'UniswapV3';
    if (t === TOPIC_UNIV2_SWAP) return 'UniswapV2';
    if (t === TOPIC_CURVE_INT128 || t === TOPIC_CURVE_UINT256) return 'Curve';
    if (t === TOPIC_BAL_V2_SWAP) return 'BalancerV2';
  }
  return null;
}

function decodeSwapHops(receipt, settlerAddrs) {
  const settlerSet = new Set(settlerAddrs.map(a => a.toLowerCase()));
  const hops = [];

  for (const log of receipt.logs) {
    const t = log.topics[0];

    if (t === TOPIC_UNIV3_SWAP) {
      try {
        const parsed = V3_SWAP_ABI.parseLog({ topics: log.topics, data: log.data });
        const senderIsSettler = settlerSet.has(parsed.args.sender.toLowerCase());
        const recipIsSettler = settlerSet.has(parsed.args.recipient.toLowerCase());
        if (!senderIsSettler && !recipIsSettler) continue;
        hops.push({
          logIndex: log.index,
          pool: log.address,
          protocol: 'UniswapV3',
          amount0: parsed.args.amount0.toString(),
          amount1: parsed.args.amount1.toString(),
        });
      } catch {}
    }

    if (t === TOPIC_UNIV2_SWAP) {
      try {
        const parsed = V2_SWAP_ABI.parseLog({ topics: log.topics, data: log.data });
        const senderIsSettler = settlerSet.has(parsed.args.sender.toLowerCase());
        const toIsSettler = settlerSet.has(parsed.args.to.toLowerCase());
        if (!senderIsSettler && !toIsSettler) continue;
        hops.push({
          logIndex: log.index,
          pool: log.address,
          protocol: 'UniswapV2',
          amount0In: parsed.args.amount0In.toString(),
          amount1In: parsed.args.amount1In.toString(),
          amount0Out: parsed.args.amount0Out.toString(),
          amount1Out: parsed.args.amount1Out.toString(),
        });
      } catch {}
    }

    if (t === TOPIC_V4_SWAP) {
      try {
        const parsed = V4_SWAP_ABI.parseLog({ topics: log.topics, data: log.data });
        hops.push({
          logIndex: log.index,
          pool: log.address,
          poolId: parsed.args.id,
          protocol: 'UniswapV4',
          amount0: parsed.args.amount0.toString(),
          amount1: parsed.args.amount1.toString(),
          v4fee: Number(parsed.args.fee),
        });
      } catch {}
    }

    if (t === TOPIC_ALGEBRA_SWAP) {
      try {
        const parsed = ALGEBRA_SWAP_ABI.parseLog({ topics: log.topics, data: log.data });
        const senderIsSettler = settlerSet.has(parsed.args.sender.toLowerCase());
        const recipIsSettler = settlerSet.has(parsed.args.recipient.toLowerCase());
        if (!senderIsSettler && !recipIsSettler) continue;
        hops.push({
          logIndex: log.index,
          pool: log.address,
          protocol: 'AlgebraIntegral',
          amount0: parsed.args.amount0.toString(),
          amount1: parsed.args.amount1.toString(),
        });
      } catch {}
    }

    if (t === TOPIC_PANCAKE_V3_SWAP) {
      try {
        const parsed = PANCAKE_V3_SWAP_ABI.parseLog({ topics: log.topics, data: log.data });
        const senderIsSettler = settlerSet.has(parsed.args.sender.toLowerCase());
        const recipIsSettler = settlerSet.has(parsed.args.recipient.toLowerCase());
        if (!senderIsSettler && !recipIsSettler) continue;
        hops.push({
          logIndex: log.index,
          pool: log.address,
          protocol: 'PancakeSwapV3',
          amount0: parsed.args.amount0.toString(),
          amount1: parsed.args.amount1.toString(),
        });
      } catch {}
    }

    if (t === TOPIC_FLUID_SWAP) {
      hops.push({
        logIndex: log.index,
        pool: log.address,
        protocol: 'FluidDex',
      });
    }

    if (t === TOPIC_DODO_SWAP) {
      try {
        const parsed = DODO_SWAP_ABI.parseLog({ topics: log.topics, data: log.data });
        hops.push({
          logIndex: log.index,
          pool: log.address,
          protocol: 'DODOV2',
          tokenIn: parsed.args.fromToken,
          tokenOut: parsed.args.toToken,
          dodAmountIn: parsed.args.fromAmount.toString(),
          dodAmountOut: parsed.args.toAmount.toString(),
        });
      } catch {}
    }

    if (t === TOPIC_CURVE_INT128 || t === TOPIC_CURVE_UINT256) {
      hops.push({
        logIndex: log.index,
        pool: log.address,
        protocol: 'Curve',
      });
    }

    if (t === TOPIC_BAL_V2_SWAP) {
      hops.push({
        logIndex: log.index,
        pool: log.address,
        protocol: 'BalancerV2',
      });
    }
  }

  return hops;
}

function parseTransfers(receipt) {
  const transfers = [];
  for (const log of receipt.logs) {
    if (log.topics[0] !== TOPIC_TRANSFER) continue;
    try {
      const parsed = TRANSFER_ABI.parseLog({ topics: log.topics, data: log.data });
      transfers.push({
        logIndex: log.index,
        token: log.address.toLowerCase(),
        from: parsed.args.from.toLowerCase(),
        to: parsed.args.to.toLowerCase(),
        value: parsed.args.value,
      });
    } catch {}
  }
  return transfers;
}

async function enrichHops(hops, receipt, settlerAddrs, provider, chainId) {
  const settlerSet = new Set(settlerAddrs.map(a => a.toLowerCase()));
  const enriched = [];
  const transfers = parseTransfers(receipt);

  for (const hop of hops) {
    let tokenIn, tokenOut, amountIn, amountOut;
    let fee = null;

    if (hop.protocol === 'DODOV2' && hop.tokenIn && hop.tokenOut) {
      tokenIn = hop.tokenIn;
      tokenOut = hop.tokenOut;
      amountIn = BigInt(hop.dodAmountIn);
      amountOut = BigInt(hop.dodAmountOut);
    } else if ((hop.protocol === 'UniswapV3' || hop.protocol === 'AlgebraIntegral' || hop.protocol === 'PancakeSwapV3') && hop.amount0 != null) {
      const poolInfo = await getPoolTokens(provider, chainId, hop.pool);
      if (poolInfo.token0) {
        const a0 = BigInt(hop.amount0);
        const a1 = BigInt(hop.amount1);
        if (a0 > 0n) {
          tokenIn = poolInfo.token0; tokenOut = poolInfo.token1;
          amountIn = a0; amountOut = -a1;
        } else {
          tokenIn = poolInfo.token1; tokenOut = poolInfo.token0;
          amountIn = a1; amountOut = -a0;
        }
        fee = poolInfo.fee != null ? Number(poolInfo.fee) : null;
      }
    } else if (hop.protocol === 'UniswapV4') {
      // V4 PoolManager is a singleton — settlements are batched, so ERC20 Transfers
      // between Settler/PoolManager can be far from the Swap event.
      // Match by amount against ALL transfers involving the PoolManager address.
      const pm = hop.pool.toLowerCase();
      const a0 = BigInt(hop.amount0);
      const a1 = BigInt(hop.amount1);
      const absA0 = a0 < 0n ? -a0 : a0;
      const absA1 = a1 < 0n ? -a1 : a1;

      // Find ERC20 transfers between settler<->PM or settler that match swap amounts
      const pmTransfers = transfers.filter(t =>
        t.from === pm || t.to === pm || settlerSet.has(t.from) || settlerSet.has(t.to)
      );

      // Try to match amounts (amounts in V4 Swap are int128, matching ERC20 Transfer values)
      const matchIn = pmTransfers.find(t => t.value === absA0 || t.value === absA1);
      const matchOut = pmTransfers.find(t =>
        t !== matchIn && (t.value === absA0 || t.value === absA1)
      );

      if (matchIn && matchOut) {
        // Determine direction from signs: positive = token flows to pool
        if (a0 > 0n) {
          tokenIn = (matchIn.value === absA0 ? matchIn : matchOut).token;
          tokenOut = (matchIn.value === absA1 ? matchIn : matchOut).token;
        } else {
          tokenIn = (matchIn.value === absA1 ? matchIn : matchOut).token;
          tokenOut = (matchIn.value === absA0 ? matchIn : matchOut).token;
        }
        amountIn = a0 > 0n ? absA0 : absA1;
        amountOut = a0 > 0n ? absA1 : absA0;
      } else {
        amountIn = a0 > 0n ? absA0 : absA1;
        amountOut = a0 > 0n ? absA1 : absA0;
      }
      fee = hop.v4fee != null ? Number(hop.v4fee) : null;
    } else if (hop.protocol === 'UniswapV2') {
      const poolInfo = await getPoolTokens(provider, chainId, hop.pool);
      if (poolInfo.token0) {
        const a0In = BigInt(hop.amount0In);
        const a1In = BigInt(hop.amount1In);
        const a0Out = BigInt(hop.amount0Out);
        const a1Out = BigInt(hop.amount1Out);
        if (a0In > 0n) {
          tokenIn = poolInfo.token0; tokenOut = poolInfo.token1;
          amountIn = a0In; amountOut = a1Out;
        } else {
          tokenIn = poolInfo.token1; tokenOut = poolInfo.token0;
          amountIn = a1In; amountOut = a0Out;
        }
        fee = poolInfo.fee != null ? Number(poolInfo.fee) : null;
      }
    } else {
      // Curve/Balancer: infer from Transfer events near this log
      const nearby = transfers.filter(t =>
        Math.abs(t.logIndex - hop.logIndex) <= 3 &&
        (settlerSet.has(t.from) || settlerSet.has(t.to) || t.from === hop.pool.toLowerCase() || t.to === hop.pool.toLowerCase())
      );
      const sent = nearby.find(t => settlerSet.has(t.from) || t.to === hop.pool.toLowerCase());
      const received = nearby.find(t => settlerSet.has(t.to) || t.from === hop.pool.toLowerCase());
      if (sent) { tokenIn = sent.token; amountIn = sent.value; }
      if (received) { tokenOut = received.token; amountOut = received.value; }
    }

    if (!tokenIn || !tokenOut) {
      enriched.push({
        logIndex: hop.logIndex,
        pool: hop.pool,
        protocol: hop.protocol,
        fee,
        tokenIn: tokenIn || null,
        tokenOut: tokenOut || null,
        amountIn: amountIn?.toString() || null,
        amountOut: amountOut?.toString() || null,
      });
      continue;
    }

    const [inInfo, outInfo] = await Promise.all([
      getTokenInfo(provider, chainId, tokenIn),
      getTokenInfo(provider, chainId, tokenOut),
    ]);

    enriched.push({
      logIndex: hop.logIndex,
      pool: hop.pool,
      protocol: hop.protocol,
      fee,
      tokenIn,
      tokenInSymbol: inInfo.symbol,
      tokenOut,
      tokenOutSymbol: outInfo.symbol,
      amountIn: amountIn.toString(),
      amountOut: amountOut.toString(),
      amountInDisplay: ethers.formatUnits(amountIn, inInfo.decimals),
      amountOutDisplay: ethers.formatUnits(amountOut, outInfo.decimals),
    });
  }

  return enriched;
}

// For txs with no recognized DEX events, try to infer an RFQ/direct fill from Transfer events
async function inferRfqHops(receipt, settlerAddrs, userAddr, provider, chainId) {
  const settlerSet = new Set(settlerAddrs.map(a => a.toLowerCase()));
  const user = userAddr.toLowerCase();
  const ah = ALLOWANCE_HOLDER.toLowerCase();
  const transfers = parseTransfers(receipt);

  // Find counterparties that both send to and receive from settler (excluding user/AH/settler itself)
  const counterparties = new Map();
  for (const t of transfers) {
    if (settlerSet.has(t.from) && !settlerSet.has(t.to) && t.to !== user && t.to !== ah) {
      const cp = counterparties.get(t.to) || { sent: [], received: [] };
      cp.sent.push(t);
      counterparties.set(t.to, cp);
    }
    if (settlerSet.has(t.to) && !settlerSet.has(t.from) && t.from !== user && t.from !== ah) {
      const cp = counterparties.get(t.from) || { sent: [], received: [] };
      cp.received.push(t);
      counterparties.set(t.from, cp);
    }
  }

  const hops = [];
  for (const [cp, { sent, received }] of counterparties) {
    if (sent.length === 0 || received.length === 0) continue;
    // settler sends tokenIn to counterparty, receives tokenOut from counterparty
    const sentT = sent[0];
    const recvT = received[0];
    if (sentT.token === recvT.token) continue;

    const [inInfo, outInfo] = await Promise.all([
      getTokenInfo(provider, chainId, sentT.token),
      getTokenInfo(provider, chainId, recvT.token),
    ]);

    hops.push({
      logIndex: Math.min(sentT.logIndex, recvT.logIndex),
      pool: cp,
      protocol: 'RFQ',
      fee: null,
      tokenIn: sentT.token,
      tokenInSymbol: inInfo.symbol,
      tokenOut: recvT.token,
      tokenOutSymbol: outInfo.symbol,
      amountIn: sentT.value.toString(),
      amountOut: recvT.value.toString(),
      amountInDisplay: ethers.formatUnits(sentT.value, inInfo.decimals),
      amountOutDisplay: ethers.formatUnits(recvT.value, outInfo.decimals),
    });
  }
  return hops;
}

function classifyRoute(hops) {
  const hopCount = hops.length;
  if (hopCount === 0) return 'no_dex_swaps';
  if (hopCount === 1) return 'single_hop';

  const validHops = hops.filter(h => h.tokenIn && h.tokenOut);
  if (validHops.length < 2) return `${hopCount}_hop_partial`;

  const firstIn = validHops[0].tokenIn.toLowerCase();
  const firstOut = validHops[0].tokenOut.toLowerCase();
  const allSameIn = validHops.every(h => h.tokenIn.toLowerCase() === firstIn);
  const allSameOut = validHops.every(h => h.tokenOut.toLowerCase() === firstOut);

  if (allSameIn && allSameOut) return `parallel_split_${hopCount}`;

  const isSequential = validHops.every((h, idx) =>
    idx === 0 || h.tokenIn.toLowerCase() === validHops[idx - 1].tokenOut.toLowerCase()
  );
  if (isSequential) return `sequential_${hopCount}_hop`;
  return `complex_${hopCount}_hop`;
}

async function collectChain(chainName) {
  const chainCfg = CHAINS[chainName];
  if (!chainCfg?.rpc) { console.warn(`skip ${chainName}: no RPC`); return []; }

  const provider = new ethers.JsonRpcProvider(chainCfg.rpc);
  const chainId = chainCfg.chainId;

  // Get current Settler addresses from deployer registry
  let settlerAddrs = await getSettlerAddresses(provider);
  if (settlerAddrs.length === 0) {
    console.warn(`[${chainName}] deployer returned no addresses, skipping`);
    return [];
  }
  console.log(`[${chainName}] settlers: ${settlerAddrs.map(a => a.slice(0, 14) + '..').join(', ')}`);

  const latestBlock = await provider.getBlockNumber();
  const blocksPerHour = Math.ceil(3600 / chainCfg.blockTime);
  const fromBlock = latestBlock - blocksPerHour;
  console.log(`[${chainName}] blocks ${fromBlock}..${latestBlock} (~1hr)`);

  // Step 1: find transactions via Transfer events TO any settler address
  const chunkSize = chainName === 'arbitrum' ? 5000 : 2000;
  const txHashSet = new Set();

  for (const settler of settlerAddrs) {
    const paddedSettler = '0x' + settler.slice(2).padStart(64, '0');
    for (let start = fromBlock; start <= latestBlock; start += chunkSize) {
      const end = Math.min(start + chunkSize - 1, latestBlock);
      const logs = await provider.getLogs({
        fromBlock: start, toBlock: end,
        topics: [TOPIC_TRANSFER, null, paddedSettler],
      });
      for (const l of logs) txHashSet.add(l.transactionHash);
    }
  }

  const txHashes = [...txHashSet];
  console.log(`[${chainName}] ${txHashes.length} unique txs`);

  // Step 2: fetch receipts in batches and decode routes
  const BATCH = 20;
  const records = [];

  for (let i = 0; i < txHashes.length; i += BATCH) {
    const batch = txHashes.slice(i, i + BATCH);
    const [receipts, txs] = await Promise.all([
      Promise.all(batch.map(h => provider.getTransactionReceipt(h))),
      Promise.all(batch.map(h => provider.getTransaction(h))),
    ]);

    for (let j = 0; j < batch.length; j++) {
      const receipt = receipts[j];
      const tx = txs[j];
      if (!receipt || !tx) continue;

      // Decode swap hops from DEX events
      const rawHops = decodeSwapHops(receipt, settlerAddrs);
      let hops = await enrichHops(rawHops, receipt, settlerAddrs, provider, chainId);

      // If no DEX events found, try RFQ/direct fill inference
      if (hops.length === 0) {
        hops = await inferRfqHops(receipt, settlerAddrs, tx.from, provider, chainId);
      }

      // Resolve unresolved tokens (especially V4) from calldata
      const unresolvedCount = hops.filter(h => !h.tokenIn || !h.tokenOut).length;
      if (unresolvedCount > 0) {
        try {
          const extracted = extractSettlerCalldata(tx);
          if (extracted) {
            const exec = decodeExecute(extracted.calldata);
            if (exec) {
              const decodedActions = decodeActions(exec.actions);
              const cdHops = extractHopsFromCalldata(decodedActions);
              // Match calldata hops to event hops sequentially by protocol
              const cdByProto = {};
              for (const ch of cdHops) {
                if (!ch.tokenIn || !ch.tokenOut) continue;
                const key = ch.protocol;
                if (!cdByProto[key]) cdByProto[key] = [];
                cdByProto[key].push(ch);
              }
              for (const hop of hops) {
                if (hop.tokenIn && hop.tokenOut) continue;
                const queue = cdByProto[hop.protocol];
                if (!queue || queue.length === 0) continue;
                // Try fee match first, then take next in sequence
                let matchIdx = queue.findIndex(ch => ch.fee === hop.fee);
                if (matchIdx === -1) matchIdx = 0;
                const match = queue.splice(matchIdx, 1)[0];
                if (!hop.tokenIn) hop.tokenIn = match.tokenIn;
                if (!hop.tokenOut) hop.tokenOut = match.tokenOut;
                if (!hop.tokenInSymbol && hop.tokenIn) {
                  const info = await getTokenInfo(provider, chainId, hop.tokenIn);
                  hop.tokenInSymbol = info.symbol;
                  if (hop.amountIn) hop.amountInDisplay = ethers.formatUnits(BigInt(hop.amountIn), info.decimals);
                }
                if (!hop.tokenOutSymbol && hop.tokenOut) {
                  const info = await getTokenInfo(provider, chainId, hop.tokenOut);
                  hop.tokenOutSymbol = info.symbol;
                  if (hop.amountOut) hop.amountOutDisplay = ethers.formatUnits(BigInt(hop.amountOut), info.decimals);
                }
              }
            }
          }
        } catch {}
      }

      const swapType = classifyRoute(hops);

      // Determine overall input/output from Transfer events and tx.value
      const settlerSet = new Set(settlerAddrs);
      const userAddr = tx.from.toLowerCase();
      let inputToken = null, outputToken = null, inputAmount = null, outputAmount = null;

      for (const log of receipt.logs) {
        if (log.topics[0] !== TOPIC_TRANSFER) continue;
        try {
          const parsed = TRANSFER_ABI.parseLog({ topics: log.topics, data: log.data });
          const from = parsed.args.from.toLowerCase();
          const to = parsed.args.to.toLowerCase();
          if (!inputToken && (from === userAddr || from === ALLOWANCE_HOLDER.toLowerCase()) && settlerSet.has(to)) {
            inputToken = log.address;
            inputAmount = parsed.args.value;
          }
          if (settlerSet.has(from) && to === userAddr) {
            outputToken = log.address;
            outputAmount = parsed.args.value;
          }
        } catch {}
      }

      // Native ETH input: user sends ETH via tx.value (no ERC20 Transfer)
      if (!inputToken && tx.value > 0n) {
        inputToken = 'ETH';
        inputAmount = tx.value;
      }
      // Native ETH output: Settler sends ETH directly (detected via WETH Withdrawal + no ERC20 out)
      if (!outputToken) {
        for (const log of receipt.logs) {
          if (log.topics[0] === '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65') {
            try {
              const wad = BigInt(log.data);
              outputToken = 'ETH';
              outputAmount = wad;
            } catch {}
            break;
          }
        }
      }

      // Fallback: infer overall swap tokens from first/last hop
      if ((!inputToken || !outputToken) && hops.length > 0) {
        const resolvedHops = hops.filter(h => h.tokenIn && h.tokenOut);
        if (resolvedHops.length > 0) {
          if (!inputToken) {
            inputToken = resolvedHops[0].tokenIn;
            inputAmount = BigInt(resolvedHops[0].amountIn);
          }
          if (!outputToken) {
            const last = resolvedHops[resolvedHops.length - 1];
            outputToken = last.tokenOut;
            outputAmount = BigInt(last.amountOut);
          }
        }
      }

      const [inInfo, outInfo] = await Promise.all([
        inputToken && inputToken !== 'ETH' ? getTokenInfo(provider, chainId, inputToken) : { symbol: 'ETH', decimals: 18 },
        outputToken && outputToken !== 'ETH' ? getTokenInfo(provider, chainId, outputToken) : { symbol: 'ETH', decimals: 18 },
      ]);

      // Compute split percentages for parallel splits
      if (swapType.startsWith('parallel_split_')) {
        const validHops = hops.filter(h => h.amountIn);
        const totalIn = validHops.reduce((s, h) => s + BigInt(h.amountIn), 0n);
        if (totalIn > 0n) {
          for (const h of validHops) {
            h.splitPct = Number((BigInt(h.amountIn) * 10000n / totalIn)) / 100;
          }
        }
      }

      const entrypoint = tx.to?.toLowerCase() === ALLOWANCE_HOLDER.toLowerCase()
        ? 'allowance_holder' : 'direct';

      records.push({
        chain: chainName,
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed.toString(),
        entrypoint,
        swapType,
        swap: {
          user: tx.from,
          inputToken: inputToken || null,
          outputToken: outputToken || null,
          inputSymbol: inInfo.symbol,
          outputSymbol: outInfo.symbol,
          inputAmount: inputAmount?.toString() || null,
          outputAmount: outputAmount?.toString() || null,
          inputDisplay: inputAmount ? ethers.formatUnits(inputAmount, inInfo.decimals) : null,
          outputDisplay: outputAmount ? ethers.formatUnits(outputAmount, outInfo.decimals) : null,
        },
        hops,
      });
    }

    if ((i + BATCH) % 100 < BATCH) {
      console.log(`[${chainName}] processed ${Math.min(i + BATCH, txHashes.length)}/${txHashes.length}`);
    }
  }

  return records;
}

async function main() {
  const chains = process.argv[2] ? process.argv[2].split(',') : ['mainnet', 'base', 'arbitrum'];
  const outDir = './output';
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

  const allRecords = [];
  for (const chain of chains) {
    try {
      const records = await collectChain(chain.trim());
      allRecords.push(...records);
    } catch (err) {
      console.error(`[${chain}] error: ${err.message}`);
    }
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outFile = `${outDir}/0x_${ts}.ndjson`;
  const lines = allRecords.map(r => JSON.stringify(r));
  writeFileSync(outFile, lines.join('\n') + '\n');
  console.log(`\nwrote ${allRecords.length} records to ${outFile}`);

  // Distribution
  const typeCounts = {};
  const protoCounts = {};
  const entryCounts = {};
  for (const r of allRecords) {
    const key = `${r.chain}:${r.swapType}`;
    typeCounts[key] = (typeCounts[key] || 0) + 1;
    entryCounts[r.entrypoint] = (entryCounts[r.entrypoint] || 0) + 1;
    for (const h of r.hops) {
      protoCounts[h.protocol] = (protoCounts[h.protocol] || 0) + 1;
    }
  }
  console.log('\n=== Swap type distribution ===');
  for (const [k, v] of Object.entries(typeCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k}: ${v}`);
  }
  console.log('\n=== Protocol distribution (across all hops) ===');
  for (const [k, v] of Object.entries(protoCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k}: ${v}`);
  }
  console.log('\n=== Entrypoint distribution ===');
  for (const [k, v] of Object.entries(entryCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k}: ${v}`);
  }

  // Examples
  console.log('\n=== Example records by type ===');
  const shown = new Set();
  for (const r of allRecords) {
    if (shown.has(r.swapType)) continue;
    shown.add(r.swapType);
    console.log(`\n--- ${r.swapType} (${r.chain}) ---`);
    console.log(`tx: ${r.txHash}`);
    console.log(`entry: ${r.entrypoint}`);
    console.log(`swap: ${r.swap.inputDisplay} ${r.swap.inputSymbol} -> ${r.swap.outputDisplay} ${r.swap.outputSymbol}`);
    console.log(`gas: ${r.gasUsed}`);
    console.log(`hops (${r.hops.length}):`);
    for (const h of r.hops) {
      const split = h.splitPct != null ? ` [${h.splitPct}%]` : '';
      const fee = h.fee != null ? ` fee=${h.fee}` : '';
      console.log(`  ${h.amountInDisplay || '?'} ${h.tokenInSymbol || '?'} -> ${h.amountOutDisplay || '?'} ${h.tokenOutSymbol || '?'} via ${h.protocol}${fee} pool=${h.pool.slice(0, 14)}..${split}`);
    }
  }
}

main().catch(err => { console.error(err); process.exit(1); });
