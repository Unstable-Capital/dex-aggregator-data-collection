import { config } from 'dotenv';
import { ethers } from 'ethers';
import { writeFileSync, readFileSync, mkdirSync, existsSync, createWriteStream } from 'fs';

config({ path: './.env' });

const ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';

const TOPIC_SWAPPED = '0xd6d4f5681c246c9f42c203e287975af1601f8df8035a9251f79aab5c8f09e2f8';
const TOPIC_EXECUTOR_EXCHANGE = '0xa6fee24309b1d83d9ec7b9e4dbb73c6f882746efbfb26db7b7d9e9f2fb6dc95a';

// Manual decode for hot path — 10x faster than ethers.Interface.parseLog
// Exchange(address pool, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut)
// data = 5 × 32-byte words: pool(padded), tokenIn(padded), tokenOut(padded), amountIn, amountOut
function decodeExchange(data) {
  const d = data.startsWith('0x') ? data.slice(2) : data;
  return {
    pool:     ethers.getAddress('0x' + d.slice(24, 64)),
    tokenIn:  ethers.getAddress('0x' + d.slice(88, 128)),
    tokenOut: ethers.getAddress('0x' + d.slice(152, 192)),
    amountIn: BigInt('0x' + d.slice(192, 256)),
    amountOut: BigInt('0x' + d.slice(256, 320)),
  };
}

// Swapped(address sender, address srcToken, address dstToken, address dstReceiver, uint256 spentAmount, uint256 returnAmount)
function decodeSwapped(data) {
  const d = data.startsWith('0x') ? data.slice(2) : data;
  return {
    sender:       ethers.getAddress('0x' + d.slice(24, 64)),
    srcToken:     ethers.getAddress('0x' + d.slice(88, 128)),
    dstToken:     ethers.getAddress('0x' + d.slice(152, 192)),
    dstReceiver:  ethers.getAddress('0x' + d.slice(216, 256)),
    spentAmount:  BigInt('0x' + d.slice(256, 320)),
    returnAmount: BigInt('0x' + d.slice(320, 384)),
  };
}

const CHAINS = {
  mainnet:  { rpc: process.env.RPC_URL_MAINNET,  blockTime: 12, chunkSize: 5000,
              weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' },
  base:     { rpc: process.env.RPC_URL_BASE,      blockTime: 2,  chunkSize: 3000,
              weth: '0x4200000000000000000000000000000000000006' },
  arbitrum: { rpc: process.env.RPC_URL_ARBITRUM,   blockTime: 0.25, chunkSize: 50000,
              weth: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1' },
};

const ETH_ALIASES = new Set([
  '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  '0x0000000000000000000000000000000000000000',
]);

// Bridged/wrapped tokens that should normalize to the canonical version
const TOKEN_ALIASES = {
  '0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDbC → USDC on Base
};

function normToken(address, chain) {
  if (ETH_ALIASES.has(address.toLowerCase())) return CHAINS[chain].weth;
  const alias = TOKEN_ALIASES[address.toLowerCase()];
  if (alias) return alias;
  return address;
}

const KNOWN_PROTOCOLS = {
  '0x000000000004444c5dc75cb358380d2e3de08a90': 'UniswapV4',
  '0x00000000000014aa86c5d3c41765bb24e11bd701': 'Permit2Router',
  '0x111111125421ca6dc452d289314280a0f8842a65': '1inchV6',
  '0xa188eec8f81263234da3622a406892f3d630f98c': 'SkyPSM',
  '0x136f1efcc3f8f88516b9e94110d56fdbfb1778d1': 'SkySavings',
  '0x4f95c5ba0c7c69fb2f9340e190ccee890b3bd87c': 'FraxRedemption',
  '0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee': 'EtherFiWeETH',
  '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0': 'LidoWstETH',
  '0x85b78aca6deae198fbf201c82daf6ca21942acc6': 'LidoStETH',
  '0xf6e72db5454dd049d0788e411b06cfaf16853042': 'MakerPSM',
  '0x667701e51b4d1ca244f17c78f7ab8744b4c99f9b': 'HashflowRFQ',
  '0xea734b615888c669667038d11950f44b177f15c0': 'HashflowRFQ',
  '0xbbcb91440523216e2b87052a99f69c604a7b6e00': 'BebopRFQ',
  '0xa540ec8c73322200d68e1b86c471a5c850854f22': 'NativeRFQ',
  '0xb535aeb27335b91e1b5bccbd64888ba7574efbf8': 'NativeRFQ',
  '0xba12222222228d8ba445958a75a0704d566bf2c8': 'BalancerV2Vault',
  '0xce29c86c9e559eaa10fb824a75566445095d417c': 'FluidDex',
};

// --- RPC cost tracking (Infura Developer plan) ---
const INFURA_CREDITS = { eth_getLogs: 255, eth_call: 80, eth_blockNumber: 80, eth_chainId: 0 };
const rpcStats = { calls: 0, credits: 0, byMethod: {} };

function trackRpc(method, count = 1) {
  const cost = (INFURA_CREDITS[method] || 80) * count;
  rpcStats.calls += count;
  rpcStats.credits += cost;
  rpcStats.byMethod[method] = (rpcStats.byMethod[method] || { calls: 0, credits: 0 });
  rpcStats.byMethod[method].calls += count;
  rpcStats.byMethod[method].credits += cost;
}

// --- Persistent cache ---
const CACHE_DIR = './cache';
const tokenCache = {};
const poolFeeCache = {};

function loadCache() {
  try { Object.assign(tokenCache, JSON.parse(readFileSync(`${CACHE_DIR}/tokens.json`, 'utf8'))); } catch {}
  try { Object.assign(poolFeeCache, JSON.parse(readFileSync(`${CACHE_DIR}/pool_fees.json`, 'utf8'))); } catch {}
}

function saveCache() {
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(`${CACHE_DIR}/tokens.json`, JSON.stringify(tokenCache));
  writeFileSync(`${CACHE_DIR}/pool_fees.json`, JSON.stringify(poolFeeCache));
}

// --- Multicall3 ---
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL_ABI = [
  'function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])',
];
const symbolSig = '0x95d89b41';
const decimalsSig = '0x313ce567';
const feeSig = '0xddca3f43';

async function multicall(provider, calls) {
  const mc = new ethers.Contract(MULTICALL3, MULTICALL_ABI, provider);
  const results = [];
  const BATCH = 150;
  for (let i = 0; i < calls.length; i += BATCH) {
    const batch = calls.slice(i, i + BATCH);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await mc.tryAggregate.staticCall(false, batch.map(c => ({ target: c.target, callData: c.callData })));
        trackRpc('eth_call');
        results.push(...res);
        break;
      } catch (err) {
        if (attempt < 2) {
          const delay = 1000 * (attempt + 1);
          console.log(`  retry multicall batch in ${delay}ms (${(err.message || '').slice(0, 60)})`);
          await new Promise(r => setTimeout(r, delay));
        } else {
          throw err;
        }
      }
    }
  }
  return results;
}

async function batchGetTokenInfo(provider, chainId, addresses) {
  const needed = [];
  for (const addr of addresses) {
    const a = addr.toLowerCase();
    if (a === ethers.ZeroAddress || a === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee') continue;
    if (!tokenCache[`${chainId}:${a}`]) needed.push(addr);
  }
  if (needed.length === 0) return;

  const calls = [];
  for (const addr of needed) {
    calls.push({ target: addr, callData: symbolSig });
    calls.push({ target: addr, callData: decimalsSig });
  }

  const results = await multicall(provider, calls);

  for (let i = 0; i < needed.length; i++) {
    const addr = needed[i].toLowerCase();
    const key = `${chainId}:${addr}`;
    const symResult = results[i * 2];
    const decResult = results[i * 2 + 1];

    let symbol = addr.slice(0, 10);
    let decimals = 18;

    if (symResult.success && symResult.returnData.length > 2) {
      try {
        symbol = ethers.AbiCoder.defaultAbiCoder().decode(['string'], symResult.returnData)[0];
      } catch {
        try {
          const raw = symResult.returnData.slice(2);
          if (raw.length === 64) symbol = ethers.toUtf8String('0x' + raw).replace(/\0/g, '');
        } catch {}
      }
    }
    if (decResult.success && decResult.returnData.length > 2) {
      try {
        decimals = Number(ethers.AbiCoder.defaultAbiCoder().decode(['uint8'], decResult.returnData)[0]);
      } catch {}
    }
    tokenCache[key] = { symbol, decimals };
  }
}

async function batchGetPoolFees(provider, chainId, poolAddresses) {
  const needed = [];
  for (const addr of poolAddresses) {
    const key = `${chainId}:${addr.toLowerCase()}`;
    if (poolFeeCache[key] === undefined) needed.push(addr);
  }
  if (needed.length === 0) return;

  const calls = needed.map(addr => ({ target: addr, callData: feeSig }));
  const results = await multicall(provider, calls);

  for (let i = 0; i < needed.length; i++) {
    const key = `${chainId}:${needed[i].toLowerCase()}`;
    if (results[i].success && results[i].returnData.length > 2) {
      try {
        poolFeeCache[key] = Number(ethers.AbiCoder.defaultAbiCoder().decode(['uint24'], results[i].returnData)[0]);
      } catch { poolFeeCache[key] = null; }
    } else {
      poolFeeCache[key] = null;
    }
  }
}

function identifyProtocol(poolAddress) {
  return KNOWN_PROTOCOLS[poolAddress.toLowerCase()] || null;
}

// --- getLogs with adaptive chunking and concurrency ---

async function getLogsWithRetry(provider, filter, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const logs = await provider.getLogs(filter);
      trackRpc('eth_getLogs');
      return logs;
    } catch (err) {
      const msg = err.message || '';
      if (msg.includes('10000') || msg.includes('query returned more')) {
        const mid = Math.floor((filter.fromBlock + filter.toBlock) / 2);
        const [a, b] = await Promise.all([
          getLogsWithRetry(provider, { ...filter, toBlock: mid }),
          getLogsWithRetry(provider, { ...filter, fromBlock: mid + 1 }),
        ]);
        return [...a, ...b];
      }
      if (attempt < maxRetries && (msg.includes('TIMEOUT') || msg.includes('429') || msg.includes('rate'))) {
        const delay = 1000 * (attempt + 1);
        console.log(`  retry getLogs in ${delay}ms (${msg.slice(0, 60)})`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
}

async function getLogsChunked(provider, filter, chunkSize, concurrency = 5) {
  const all = [];
  const chunks = [];
  for (let start = filter.fromBlock; start <= filter.toBlock; start += chunkSize) {
    const end = Math.min(start + chunkSize - 1, filter.toBlock);
    chunks.push({ ...filter, fromBlock: start, toBlock: end });
  }

  for (let i = 0; i < chunks.length; i += concurrency) {
    const batch = chunks.slice(i, i + concurrency);
    const results = await Promise.all(batch.map(f => getLogsWithRetry(provider, f)));
    for (const logs of results) all.push(...logs);
  }
  return all;
}

// --- Main collection ---

async function collectChain(chainName, fromBlock, toBlock) {
  const chainCfg = CHAINS[chainName];
  if (!chainCfg?.rpc) { console.warn(`skip ${chainName}: no RPC`); return []; }

  const provider = new ethers.JsonRpcProvider(chainCfg.rpc);
  const chainId = Number((await provider.getNetwork()).chainId);
  trackRpc('eth_chainId');

  if (!toBlock) {
    toBlock = await provider.getBlockNumber();
    trackRpc('eth_blockNumber');
  }
  if (!fromBlock) {
    fromBlock = toBlock - Math.ceil(3600 / chainCfg.blockTime);
  }

  const totalBlocks = toBlock - fromBlock;
  const chunkSize = chainCfg.chunkSize;
  const numChunks = Math.ceil(totalBlocks / chunkSize);
  console.log(`[${chainName}] blocks ${fromBlock}..${toBlock} (${totalBlocks} blocks, ${numChunks} chunks of ${chunkSize})`);

  const t0 = Date.now();
  const [swappedLogs, exchangeLogs] = await Promise.all([
    getLogsChunked(provider, { address: ROUTER, fromBlock, toBlock, topics: [TOPIC_SWAPPED] }, chunkSize),
    getLogsChunked(provider, { fromBlock, toBlock, topics: [TOPIC_EXECUTOR_EXCHANGE] }, chunkSize),
  ]);
  const logsMs = Date.now() - t0;

  const executorAddrs = new Set();
  for (const l of exchangeLogs) executorAddrs.add(l.address);

  const kyberTxHashes = new Set(swappedLogs.map(l => l.transactionHash));
  let collisionCount = 0;
  for (const l of exchangeLogs) {
    if (!kyberTxHashes.has(l.transactionHash)) collisionCount++;
  }

  console.log(`[${chainName}] ${swappedLogs.length} Swapped, ${exchangeLogs.length} Exchange (${logsMs}ms)${collisionCount ? ` | ${collisionCount} collisions` : ''}`);

  // Partition Exchange events to their owning Swapped event by logIndex.
  // Within a tx, Exchange events precede their Swapped event:
  //   Exchange [logIndex 10] ← hop 1 of swap A
  //   Exchange [logIndex 12] ← hop 2 of swap A
  //   Swapped  [logIndex 14] ← swap A summary
  //   Exchange [logIndex 16] ← hop 1 of swap B
  //   Swapped  [logIndex 18] ← swap B summary
  // Each Swapped owns Exchange events between the previous Swapped's logIndex and its own.

  // Group all logs by tx
  const allLogsByTx = {};
  for (const log of swappedLogs) {
    if (!allLogsByTx[log.transactionHash]) allLogsByTx[log.transactionHash] = { swapped: [], exchange: [] };
    allLogsByTx[log.transactionHash].swapped.push(log);
  }
  for (const log of exchangeLogs) {
    if (!allLogsByTx[log.transactionHash]) continue;
    allLogsByTx[log.transactionHash].exchange.push(log);
  }

  // Collect unique addresses for enrichment (normalized)
  const allTokenAddrs = new Set();
  const allPoolAddrs = new Set();
  for (const log of swappedLogs) {
    try {
      const p = decodeSwapped(log.data);
      allTokenAddrs.add(normToken(p.srcToken, chainName));
      allTokenAddrs.add(normToken(p.dstToken, chainName));
    } catch {}
  }
  for (const log of exchangeLogs) {
    if (!kyberTxHashes.has(log.transactionHash)) continue;
    try {
      const p = decodeExchange(log.data);
      allTokenAddrs.add(normToken(p.tokenIn, chainName));
      allTokenAddrs.add(normToken(p.tokenOut, chainName));
      allPoolAddrs.add(p.pool);
    } catch {}
  }

  const t1 = Date.now();
  await batchGetTokenInfo(provider, chainId, [...allTokenAddrs]);
  const unknownPools = [...allPoolAddrs].filter(p => !identifyProtocol(p));
  await batchGetPoolFees(provider, chainId, unknownPools);
  const enrichMs = Date.now() - t1;

  const cachedTokens = [...allTokenAddrs].filter(a => tokenCache[`${chainId}:${a.toLowerCase()}`]).length;
  console.log(`[${chainName}] enriched ${allTokenAddrs.size} tokens (${allTokenAddrs.size - cachedTokens} new), ${allPoolAddrs.size} pools (${enrichMs}ms)`);

  // Build records
  const records = [];
  let bundledTxCount = 0;

  for (const [txHash, txLogs] of Object.entries(allLogsByTx)) {
    const swappedList = txLogs.swapped.sort((a, b) => a.index - b.index);
    const exchangeList = txLogs.exchange.sort((a, b) => a.index - b.index);

    if (swappedList.length > 1) bundledTxCount++;

    for (let si = 0; si < swappedList.length; si++) {
      const swappedLog = swappedList[si];
      let sp;
      try { sp = decodeSwapped(swappedLog.data); } catch { continue; }
      sp.srcToken = normToken(sp.srcToken, chainName);
      sp.dstToken = normToken(sp.dstToken, chainName);

      const prevSwappedIdx = si > 0 ? swappedList[si - 1].index : -1;
      const thisSwappedIdx = swappedLog.index;
      const myExchangeLogs = exchangeList.filter(l => l.index > prevSwappedIdx && l.index < thisSwappedIdx);

      const hops = [];
      for (const log of myExchangeLogs) {
      let parsed;
      try { parsed = decodeExchange(log.data); } catch { continue; }
      parsed.tokenIn = normToken(parsed.tokenIn, chainName);
      parsed.tokenOut = normToken(parsed.tokenOut, chainName);

      const pool = parsed.pool;
      const protocol = identifyProtocol(pool);
      const inInfo = tokenCache[`${chainId}:${parsed.tokenIn.toLowerCase()}`] || { symbol: parsed.tokenIn.slice(0, 10), decimals: 18 };
      const outInfo = tokenCache[`${chainId}:${parsed.tokenOut.toLowerCase()}`] || { symbol: parsed.tokenOut.slice(0, 10), decimals: 18 };
      const fee = !protocol ? (poolFeeCache[`${chainId}:${pool.toLowerCase()}`] ?? null) : null;

      hops.push({
        logIndex: log.index,
        executor: log.address,
        pool,
        protocol: protocol || (fee != null ? 'UniswapV3' : 'Unknown'),
        fee,
        tokenIn: parsed.tokenIn,
        tokenInSymbol: inInfo.symbol,
        tokenOut: parsed.tokenOut,
        tokenOutSymbol: outInfo.symbol,
        amountIn: parsed.amountIn.toString(),
        amountOut: parsed.amountOut.toString(),
        amountInDisplay: ethers.formatUnits(parsed.amountIn, inInfo.decimals),
        amountOutDisplay: ethers.formatUnits(parsed.amountOut, outInfo.decimals),
      });
    }

    const srcInfo = tokenCache[`${chainId}:${sp.srcToken.toLowerCase()}`] || { symbol: '?', decimals: 18 };
    const dstInfo = tokenCache[`${chainId}:${sp.dstToken.toLowerCase()}`] || { symbol: '?', decimals: 18 };

    records.push({
      chain: chainName,
      txHash: swappedLog.transactionHash,
      blockNumber: swappedLog.blockNumber,
      swap: {
        srcToken: sp.srcToken,
        dstToken: sp.dstToken,
        srcSymbol: srcInfo.symbol,
        dstSymbol: dstInfo.symbol,
        spentAmount: sp.spentAmount.toString(),
        returnAmount: sp.returnAmount.toString(),
        spentDisplay: ethers.formatUnits(sp.spentAmount, srcInfo.decimals),
        returnDisplay: ethers.formatUnits(sp.returnAmount, dstInfo.decimals),
      },
      hops,
    });
    }
  }

  if (bundledTxCount > 0) console.log(`[${chainName}] ${bundledTxCount} bundled txs (multiple swaps per tx)`);
  console.log(`[${chainName}] ${records.length} records | executors: [${[...executorAddrs].join(', ')}]`);
  return records;
}

// --- Time-window parallelism: parallel getLogs, single enrichment pass ---

async function collectChainParallelWindows(chainName, fromBlock, toBlock, numWorkers) {
  const chainCfg = CHAINS[chainName];
  const provider = new ethers.JsonRpcProvider(chainCfg.rpc);
  const chainId = Number((await provider.getNetwork()).chainId);
  trackRpc('eth_chainId');

  const totalBlocks = toBlock - fromBlock;
  const windowSize = Math.ceil(totalBlocks / numWorkers);
  const windows = [];
  for (let start = fromBlock; start < toBlock; start += windowSize) {
    windows.push({ from: start, to: Math.min(start + windowSize - 1, toBlock) });
  }

  console.log(`[${chainName}] ${totalBlocks} blocks → ${windows.length} windows of ~${windowSize} blocks`);

  // Phase 1: parallel getLogs across all windows
  const t0 = Date.now();
  const windowResults = await Promise.all(windows.map(async (w) => {
    const [swapped, exchange] = await Promise.all([
      getLogsChunked(provider, { address: ROUTER, fromBlock: w.from, toBlock: w.to, topics: [TOPIC_SWAPPED] }, chainCfg.chunkSize),
      getLogsChunked(provider, { fromBlock: w.from, toBlock: w.to, topics: [TOPIC_EXECUTOR_EXCHANGE] }, chainCfg.chunkSize),
    ]);
    return { swapped, exchange };
  }));

  const allSwapped = windowResults.flatMap(w => w.swapped);
  const allExchange = windowResults.flatMap(w => w.exchange);
  const logsMs = Date.now() - t0;

  const kyberTxHashes = new Set(allSwapped.map(l => l.transactionHash));
  const collisions = allExchange.filter(l => !kyberTxHashes.has(l.transactionHash)).length;
  const executorAddrs = new Set(allExchange.map(l => l.address));

  console.log(`[${chainName}] ${allSwapped.length} Swapped, ${allExchange.length} Exchange (${logsMs}ms)${collisions ? ` | ${collisions} collisions` : ''}`);

  // Phase 2: single enrichment pass
  const allTokenAddrs = new Set();
  const allPoolAddrs = new Set();
  for (const log of allSwapped) {
    try {
      const p = decodeSwapped(log.data);
      allTokenAddrs.add(normToken(p.srcToken, chainName));
      allTokenAddrs.add(normToken(p.dstToken, chainName));
    } catch {}
  }
  for (const log of allExchange) {
    if (!kyberTxHashes.has(log.transactionHash)) continue;
    try {
      const p = decodeExchange(log.data);
      allTokenAddrs.add(normToken(p.tokenIn, chainName));
      allTokenAddrs.add(normToken(p.tokenOut, chainName));
      allPoolAddrs.add(p.pool);
    } catch {}
  }

  const t1 = Date.now();
  await batchGetTokenInfo(provider, chainId, [...allTokenAddrs]);
  const unknownPools = [...allPoolAddrs].filter(p => !identifyProtocol(p));
  await batchGetPoolFees(provider, chainId, unknownPools);
  const enrichMs = Date.now() - t1;
  console.log(`[${chainName}] enriched ${allTokenAddrs.size} tokens, ${allPoolAddrs.size} pools (${enrichMs}ms)`);

  // Phase 3: build records — partition Exchange events by logIndex range per Swapped
  const allLogsByTx = {};
  for (const log of allSwapped) {
    if (!allLogsByTx[log.transactionHash]) allLogsByTx[log.transactionHash] = { swapped: [], exchange: [] };
    allLogsByTx[log.transactionHash].swapped.push(log);
  }
  for (const log of allExchange) {
    if (!allLogsByTx[log.transactionHash]) continue;
    allLogsByTx[log.transactionHash].exchange.push(log);
  }

  const records = [];
  let bundledTxCount = 0;

  for (const [txHash, txLogs] of Object.entries(allLogsByTx)) {
    const swappedList = txLogs.swapped.sort((a, b) => a.index - b.index);
    const exchangeList = txLogs.exchange.sort((a, b) => a.index - b.index);

    if (swappedList.length > 1) bundledTxCount++;

    for (let si = 0; si < swappedList.length; si++) {
      const swappedLog = swappedList[si];
      let sp;
      try { sp = decodeSwapped(swappedLog.data); } catch { continue; }
      sp.srcToken = normToken(sp.srcToken, chainName);
      sp.dstToken = normToken(sp.dstToken, chainName);

      const prevSwappedIdx = si > 0 ? swappedList[si - 1].index : -1;
      const thisSwappedIdx = swappedLog.index;
      const myExchangeLogs = exchangeList.filter(l => l.index > prevSwappedIdx && l.index < thisSwappedIdx);

      const hops = [];
      for (const log of myExchangeLogs) {
        let parsed;
        try { parsed = decodeExchange(log.data); } catch { continue; }
        parsed.tokenIn = normToken(parsed.tokenIn, chainName);
        parsed.tokenOut = normToken(parsed.tokenOut, chainName);
        const pool = parsed.pool;
        const protocol = identifyProtocol(pool);
        const inInfo = tokenCache[`${chainId}:${parsed.tokenIn.toLowerCase()}`] || { symbol: parsed.tokenIn.slice(0, 10), decimals: 18 };
        const outInfo = tokenCache[`${chainId}:${parsed.tokenOut.toLowerCase()}`] || { symbol: parsed.tokenOut.slice(0, 10), decimals: 18 };
        const fee = !protocol ? (poolFeeCache[`${chainId}:${pool.toLowerCase()}`] ?? null) : null;
        hops.push({
          logIndex: log.index, executor: log.address, pool,
          protocol: protocol || (fee != null ? 'UniswapV3' : 'Unknown'), fee,
          tokenIn: parsed.tokenIn, tokenInSymbol: inInfo.symbol,
          tokenOut: parsed.tokenOut, tokenOutSymbol: outInfo.symbol,
          amountIn: parsed.amountIn.toString(), amountOut: parsed.amountOut.toString(),
          amountInDisplay: ethers.formatUnits(parsed.amountIn, inInfo.decimals),
          amountOutDisplay: ethers.formatUnits(parsed.amountOut, outInfo.decimals),
        });
      }

      const srcInfo = tokenCache[`${chainId}:${sp.srcToken.toLowerCase()}`] || { symbol: '?', decimals: 18 };
      const dstInfo = tokenCache[`${chainId}:${sp.dstToken.toLowerCase()}`] || { symbol: '?', decimals: 18 };
      records.push({
        chain: chainName, txHash: swappedLog.transactionHash, blockNumber: swappedLog.blockNumber,
        swap: {
          srcToken: sp.srcToken, dstToken: sp.dstToken,
          srcSymbol: srcInfo.symbol, dstSymbol: dstInfo.symbol,
          spentAmount: sp.spentAmount.toString(), returnAmount: sp.returnAmount.toString(),
          spentDisplay: ethers.formatUnits(sp.spentAmount, srcInfo.decimals),
          returnDisplay: ethers.formatUnits(sp.returnAmount, dstInfo.decimals),
        },
        hops,
      });
    }
  }

  if (bundledTxCount > 0) console.log(`[${chainName}] ${bundledTxCount} bundled txs (multiple swaps per tx)`);
  console.log(`[${chainName}] ${records.length} records | executors: [${[...executorAddrs].join(', ')}]`);
  return records;
}

// --- Streaming variant for large collections ---

async function collectChainParallelWindowsStreaming(chainName, fromBlock, toBlock, numWorkers, ws) {
  const chainCfg = CHAINS[chainName];
  const provider = new ethers.JsonRpcProvider(chainCfg.rpc);
  const chainId = Number((await provider.getNetwork()).chainId);
  trackRpc('eth_chainId');

  const totalBlocks = toBlock - fromBlock;
  // ~1 day per window to keep memory bounded (~40K-75K swaps each)
  const blocksPerDay = Math.ceil(86400 / chainCfg.blockTime);
  const numWindows = Math.max(numWorkers, Math.ceil(totalBlocks / blocksPerDay));
  const windowSize = Math.ceil(totalBlocks / numWindows);
  const windows = [];
  for (let start = fromBlock; start < toBlock; start += windowSize) {
    windows.push({ from: start, to: Math.min(start + windowSize - 1, toBlock) });
  }

  console.log(`[${chainName}] ${totalBlocks} blocks → ${windows.length} windows of ~${windowSize} blocks (~${(windowSize * chainCfg.blockTime / 3600).toFixed(0)}h each)`);

  let totalRecords = 0;
  let bundledTxCount = 0;
  const executorAddrs = new Set();

  for (let wi = 0; wi < windows.length; wi++) {
    const w = windows[wi];
    const t0 = Date.now();

    // getLogs for this window (two topics in parallel)
    const [swapped, exchange] = await Promise.all([
      getLogsChunked(provider, { address: ROUTER, fromBlock: w.from, toBlock: w.to, topics: [TOPIC_SWAPPED] }, chainCfg.chunkSize),
      getLogsChunked(provider, { fromBlock: w.from, toBlock: w.to, topics: [TOPIC_EXECUTOR_EXCHANGE] }, chainCfg.chunkSize),
    ]);

    for (const l of exchange) executorAddrs.add(l.address);
    const kyberTxHashes = new Set(swapped.map(l => l.transactionHash));
    const collisions = exchange.filter(l => !kyberTxHashes.has(l.transactionHash)).length;

    // Enrichment (cache handles dedup across windows)
    const tokenAddrs = new Set();
    const poolAddrs = new Set();
    for (const log of swapped) {
      try {
        const p = decodeSwapped(log.data);
        tokenAddrs.add(normToken(p.srcToken, chainName));
        tokenAddrs.add(normToken(p.dstToken, chainName));
      } catch {}
    }
    for (const log of exchange) {
      if (!kyberTxHashes.has(log.transactionHash)) continue;
      try {
        const p = decodeExchange(log.data);
        tokenAddrs.add(normToken(p.tokenIn, chainName));
        tokenAddrs.add(normToken(p.tokenOut, chainName));
        poolAddrs.add(p.pool);
      } catch {}
    }
    await batchGetTokenInfo(provider, chainId, [...tokenAddrs]);
    const unknownPools = [...poolAddrs].filter(p => !identifyProtocol(p));
    await batchGetPoolFees(provider, chainId, unknownPools);

    // Build records and stream
    const logsByTx = {};
    for (const log of swapped) {
      if (!logsByTx[log.transactionHash]) logsByTx[log.transactionHash] = { swapped: [], exchange: [] };
      logsByTx[log.transactionHash].swapped.push(log);
    }
    for (const log of exchange) {
      if (!logsByTx[log.transactionHash]) continue;
      logsByTx[log.transactionHash].exchange.push(log);
    }

    let windowRecords = 0;
    for (const [txHash, txLogs] of Object.entries(logsByTx)) {
      const swappedList = txLogs.swapped.sort((a, b) => a.index - b.index);
      const exchangeList = txLogs.exchange.sort((a, b) => a.index - b.index);
      if (swappedList.length > 1) bundledTxCount++;

      for (let si = 0; si < swappedList.length; si++) {
        const swappedLog = swappedList[si];
        let sp;
        try { sp = decodeSwapped(swappedLog.data); } catch { continue; }
        sp.srcToken = normToken(sp.srcToken, chainName);
        sp.dstToken = normToken(sp.dstToken, chainName);

        const prevIdx = si > 0 ? swappedList[si - 1].index : -1;
        const myExchangeLogs = exchangeList.filter(l => l.index > prevIdx && l.index < swappedLog.index);

        const hops = [];
        for (const log of myExchangeLogs) {
          let parsed;
          try { parsed = decodeExchange(log.data); } catch { continue; }
          parsed.tokenIn = normToken(parsed.tokenIn, chainName);
          parsed.tokenOut = normToken(parsed.tokenOut, chainName);
          const pool = parsed.pool;
          const protocol = identifyProtocol(pool);
          const inInfo = tokenCache[`${chainId}:${parsed.tokenIn.toLowerCase()}`] || { symbol: parsed.tokenIn.slice(0, 10), decimals: 18 };
          const outInfo = tokenCache[`${chainId}:${parsed.tokenOut.toLowerCase()}`] || { symbol: parsed.tokenOut.slice(0, 10), decimals: 18 };
          const fee = !protocol ? (poolFeeCache[`${chainId}:${pool.toLowerCase()}`] ?? null) : null;
          hops.push({
            logIndex: log.index, executor: log.address, pool,
            protocol: protocol || (fee != null ? 'UniswapV3' : 'Unknown'), fee,
            tokenIn: parsed.tokenIn, tokenInSymbol: inInfo.symbol,
            tokenOut: parsed.tokenOut, tokenOutSymbol: outInfo.symbol,
            amountIn: parsed.amountIn.toString(), amountOut: parsed.amountOut.toString(),
            amountInDisplay: ethers.formatUnits(parsed.amountIn, inInfo.decimals),
            amountOutDisplay: ethers.formatUnits(parsed.amountOut, outInfo.decimals),
          });
        }

        const srcInfo = tokenCache[`${chainId}:${sp.srcToken.toLowerCase()}`] || { symbol: '?', decimals: 18 };
        const dstInfo = tokenCache[`${chainId}:${sp.dstToken.toLowerCase()}`] || { symbol: '?', decimals: 18 };
        ws.write(JSON.stringify({
          chain: chainName, txHash: swappedLog.transactionHash, blockNumber: swappedLog.blockNumber,
          swap: {
            srcToken: sp.srcToken, dstToken: sp.dstToken,
            srcSymbol: srcInfo.symbol, dstSymbol: dstInfo.symbol,
            spentAmount: sp.spentAmount.toString(), returnAmount: sp.returnAmount.toString(),
            spentDisplay: ethers.formatUnits(sp.spentAmount, srcInfo.decimals),
            returnDisplay: ethers.formatUnits(sp.returnAmount, dstInfo.decimals),
          },
          hops,
        }) + '\n');
        windowRecords++;
      }
    }

    totalRecords += windowRecords;
    saveCache();
    console.log(`[${chainName}] window ${wi + 1}/${windows.length}: ${swapped.length} swaps, ${windowRecords} records (${((Date.now() - t0) / 1000).toFixed(1)}s)${collisions ? ` | ${collisions} collisions` : ''}`);
  }

  if (bundledTxCount > 0) console.log(`[${chainName}] ${bundledTxCount} bundled txs`);
  console.log(`[${chainName}] ${totalRecords} records | executors: [${[...executorAddrs].join(', ')}]`);
  return totalRecords;
}

// --- CLI ---

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    chains: ['mainnet', 'base', 'arbitrum'],
    hours: null,
    fromDate: null,
    toDate: null,
    workers: 1,
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--chains') opts.chains = args[++i].split(',');
    else if (args[i] === '--hours') opts.hours = Number(args[++i]);
    else if (args[i] === '--from') opts.fromDate = args[++i];
    else if (args[i] === '--to') opts.toDate = args[++i];
    else if (args[i] === '--workers') opts.workers = Number(args[++i]);
    else if (!args[i].startsWith('--')) opts.chains = args[i].split(',');
  }
  if (!opts.hours && !opts.fromDate) opts.hours = 1;
  return opts;
}

async function dateToBlock(provider, dateStr, blockTime) {
  const target = Math.floor(new Date(dateStr + 'T00:00:00Z').getTime() / 1000);
  const latest = await provider.getBlockNumber();
  trackRpc('eth_blockNumber');
  const latestBlock = await provider.getBlock(latest);
  trackRpc('eth_blockNumber');
  const diff = latestBlock.timestamp - target;
  const estimated = Math.max(1, latest - Math.ceil(diff / blockTime));
  const check = await provider.getBlock(estimated);
  trackRpc('eth_blockNumber');
  // One correction step based on actual vs expected
  const correction = Math.round((check.timestamp - target) / blockTime);
  const refined = Math.max(1, estimated - correction);
  const refBlock = await provider.getBlock(refined);
  trackRpc('eth_blockNumber');
  // Fine-tune: walk a few blocks if needed
  if (refBlock.timestamp >= target) {
    let b = refined;
    while (b > 1) {
      const prev = await provider.getBlock(b - 1);
      trackRpc('eth_blockNumber');
      if (prev.timestamp < target) return b;
      b--;
    }
    return b;
  } else {
    let b = refined;
    while (true) {
      const next = await provider.getBlock(b + 1);
      trackRpc('eth_blockNumber');
      if (next.timestamp >= target) return b + 1;
      b++;
    }
  }
}

async function main() {
  const opts = parseArgs();
  const outDir = './output/kyberswap';
  mkdirSync(outDir, { recursive: true });
  loadCache();

  const t0 = Date.now();

  // Get block ranges per chain
  const chainJobs = [];
  for (const chainName of opts.chains) {
    const chainCfg = CHAINS[chainName.trim()];
    if (!chainCfg?.rpc) continue;
    const provider = new ethers.JsonRpcProvider(chainCfg.rpc);

    let from, to;
    if (opts.fromDate && opts.toDate) {
      from = await dateToBlock(provider, opts.fromDate, chainCfg.blockTime);
      to = await dateToBlock(provider, opts.toDate, chainCfg.blockTime) - 1;
      console.log(`[${chainName.trim()}] ${opts.fromDate} → block ${from}, ${opts.toDate} → block ${to}`);
    } else {
      const latest = await provider.getBlockNumber();
      trackRpc('eth_blockNumber');
      const blocksPerPeriod = Math.ceil(3600 * opts.hours / chainCfg.blockTime);
      from = latest - blocksPerPeriod;
      to = latest;
    }
    chainJobs.push({ chain: chainName.trim(), from, to });
  }

  const label = opts.fromDate ? `${opts.fromDate}_${opts.toDate}` : `${opts.hours}h`;
  console.log(`\nCollecting ${label} across ${chainJobs.length} chains, ${opts.workers} worker(s)\n`);

  const outFile = `${outDir}/kyberswap_${label}.ndjson`;
  const fileStream = createWriteStream(outFile);
  const ws = fileStream;

  let totalRecords = 0;
  for (const j of chainJobs) {
    if (opts.workers > 1) {
      totalRecords += await collectChainParallelWindowsStreaming(j.chain, j.from, j.to, opts.workers, ws);
    } else {
      const records = await collectChain(j.chain, j.from, j.to);
      for (const r of records) ws.write(JSON.stringify(r) + '\n');
      totalRecords += records.length;
    }
    saveCache();
  }

  ws.end();
  await new Promise(resolve => fileStream.on('finish', resolve));

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  console.log(`\n=== Summary ===`);
  console.log(`records: ${totalRecords}`);
  console.log(`file: ${outFile}`);
  console.log(`time: ${elapsed}s`);
  console.log(`cache: ${Object.keys(tokenCache).length} tokens, ${Object.keys(poolFeeCache).length} pool fees`);

  console.log(`\n=== RPC Cost (Infura credits) ===`);
  for (const [method, stats] of Object.entries(rpcStats.byMethod).sort((a, b) => b[1].credits - a[1].credits)) {
    console.log(`  ${method.padEnd(20)} ${String(stats.calls).padStart(5)} calls  ${stats.credits.toLocaleString().padStart(10)} credits`);
  }
  console.log(`  ${'TOTAL'.padEnd(20)} ${String(rpcStats.calls).padStart(5)} calls  ${rpcStats.credits.toLocaleString().padStart(10)} credits`);
  console.log(`  daily budget used: ${(rpcStats.credits / 15_000_000 * 100).toFixed(3)}%`);
}

main().catch(err => { console.error(err); process.exit(1); });
