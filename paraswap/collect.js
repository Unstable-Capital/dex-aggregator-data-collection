import { config } from 'dotenv';
import { ethers } from 'ethers';
import { writeFileSync, readFileSync, mkdirSync, createWriteStream } from 'fs';
import { createGzip } from 'zlib';
import { decodeTransaction, extractSwapOps, SELECTORS, AUGUSTUS_V6, AUGUSTUS_V6_ABI } from './decode.js';

config({ path: './.env' });

const CHAINS = {
  mainnet:  { rpc: process.env.ALCHEMY_RPC_MAINNET || process.env.RPC_URL_MAINNET,  blockTime: 12, chunkSize: 5000,
              weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' },
  base:     { rpc: process.env.ALCHEMY_RPC_BASE || process.env.RPC_URL_BASE,      blockTime: 2,  chunkSize: 3000,
              weth: '0x4200000000000000000000000000000000000006' },
  arbitrum: { rpc: process.env.ALCHEMY_RPC_ARBITRUM || process.env.RPC_URL_ARBITRUM,   blockTime: 0.25, chunkSize: 50000,
              weth: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1' },
};

const CHAIN_IDS = { mainnet: 1, base: 8453, arbitrum: 42161 };

// --- Optimization 7: RPC cost tracking ---
const INFURA_CREDITS = { eth_getLogs: 255, eth_call: 80, eth_blockNumber: 80, eth_getTransactionByHash: 80, eth_chainId: 0 };
const rpcStats = { calls: 0, credits: 0, byMethod: {} };

function trackRpc(method, count = 1) {
  const cost = (INFURA_CREDITS[method] || 80) * count;
  rpcStats.calls += count;
  rpcStats.credits += cost;
  rpcStats.byMethod[method] = (rpcStats.byMethod[method] || { calls: 0, credits: 0 });
  rpcStats.byMethod[method].calls += count;
  rpcStats.byMethod[method].credits += cost;
}

// --- Optimization 3: Persistent shared cache ---
const CACHE_DIR = './cache';
const tokenCache = {};

function loadCache() {
  try { Object.assign(tokenCache, JSON.parse(readFileSync(`${CACHE_DIR}/tokens.json`, 'utf8'))); } catch {}
}

function saveCache() {
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(`${CACHE_DIR}/tokens.json`, JSON.stringify(tokenCache));
}

// --- Optimization 2: Multicall3 for token lookups ---
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL_ABI = [
  'function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])',
];
const symbolSig = '0x95d89b41';
const decimalsSig = '0x313ce567';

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
          await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw err;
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

function tokenSymbol(addr, chainId) {
  if (!addr) return '?';
  const a = addr.toLowerCase();
  if (a === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee') return 'ETH';
  return tokenCache[`${chainId}:${a}`]?.symbol || addr.slice(0, 10);
}

function formatAmount(amount, addr, chainId) {
  if (!amount) return '?';
  const a = (addr || '').toLowerCase();
  if (a === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee') return ethers.formatEther(amount);
  const decimals = tokenCache[`${chainId}:${a}`]?.decimals || 18;
  return ethers.formatUnits(amount, decimals);
}

// --- Optimization 6: Retry with backoff ---
// --- Optimization 4: Adaptive chunk sizes + auto-split on overflow ---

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
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

async function getLogsChunked(provider, filter, chunkSize, concurrency = 3) {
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

// --- Optimization 1: Use Transfer events to find ParaSwap txs instead of fetching full blocks ---
// ParaSwap has no per-hop event, but we can find its txs by querying for ANY event
// emitted by the Augustus V6 router in the block range, then fetch only those tx calldatas.
// However, Augustus V6 is a Diamond proxy and emits almost no events.
// Better approach: query for Transfer events TO or FROM Augustus V6 (every swap
// involves token transfers through the router), then deduplicate by txHash.

// Actually the most efficient: use a minimal event to detect ParaSwap txs.
// We use eth_getLogs with address=AUGUSTUS_V6 — any topic — to discover txHashes,
// then fetch only those tx calldatas with eth_getTransactionByHash.
// If Augustus V6 truly emits no events, we fall back to block scanning.

async function findParaSwapTxHashes(provider, chainName, fromBlock, toBlock) {
  const chainCfg = CHAINS[chainName];

  // Strategy: query for Transfer events where the router is involved
  // topic0 = Transfer, topic1 or topic2 = Augustus V6 (as indexed address)
  const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const augustusPadded = '0x000000000000000000000000' + AUGUSTUS_V6.slice(2);

  // Transfers TO Augustus V6 (token deposits for swaps)
  const logsTo = await getLogsChunked(provider, {
    fromBlock, toBlock,
    topics: [TRANSFER_TOPIC, null, augustusPadded],
  }, chainCfg.chunkSize);

  const txHashes = new Set();
  for (const log of logsTo) txHashes.add(log.transactionHash);

  return txHashes;
}

// --- Main collection ---

async function collectChain(chainName, hours = 1, fromBlockOverride = null, toBlockOverride = null) {
  const chainCfg = CHAINS[chainName];
  if (!chainCfg?.rpc) { console.warn(`skip ${chainName}: no RPC`); return []; }

  const provider = new ethers.JsonRpcProvider(chainCfg.rpc);
  const chainId = CHAIN_IDS[chainName];

  let fromBlock, latest;
  if (fromBlockOverride != null && toBlockOverride != null) {
    fromBlock = fromBlockOverride;
    latest = toBlockOverride;
  } else {
    latest = await provider.getBlockNumber();
    trackRpc('eth_blockNumber');
    const blocksPerPeriod = Math.ceil(3600 * hours / chainCfg.blockTime);
    fromBlock = latest - blocksPerPeriod;
  }

  const totalBlocks = latest - fromBlock;
  const estHours = (totalBlocks * chainCfg.blockTime / 3600).toFixed(0);
  console.log(`[${chainName}] scanning blocks ${fromBlock}..${latest} (${totalBlocks} blocks, ~${estHours}h)`);

  // Phase 1: Find ParaSwap txs via Transfer events (getLogs — cheap)
  const t0 = Date.now();
  const txHashes = await findParaSwapTxHashes(provider, chainName, fromBlock, latest);
  const logsMs = Date.now() - t0;
  console.log(`[${chainName}] found ${txHashes.size} ParaSwap txs via Transfer events (${logsMs}ms)`);

  // Phase 2: Fetch tx calldata via JSON-RPC batch requests (200 per batch, ~4x faster than individual)
  const t1 = Date.now();
  const txHashArray = [...txHashes];
  const BATCH_SIZE = 200;
  const rpcUrl = chainCfg.rpc;
  const rawTxResults = [];

  for (let i = 0; i < txHashArray.length; i += BATCH_SIZE) {
    const batch = txHashArray.slice(i, i + BATCH_SIZE);
    const rpcBatch = batch.map((hash, idx) => ({
      jsonrpc: '2.0', id: i + idx, method: 'eth_getTransactionByHash', params: [hash],
    }));

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const resp = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(rpcBatch),
        });
        const data = await resp.json();

        if (!Array.isArray(data)) {
          throw new Error('Non-array batch response: ' + JSON.stringify(data).slice(0, 100));
        }

        const hasErrors = data.some(d => d.error);
        if (hasErrors) {
          const errSample = data.find(d => d.error);
          if (errSample?.error?.code === -32005 || errSample?.error?.message?.includes('Too Many')) {
            throw new Error('Rate limited: ' + JSON.stringify(errSample.error).slice(0, 80));
          }
        }

        trackRpc('eth_getTransactionByHash', batch.length);
        for (const d of data) {
          if (d.result) rawTxResults.push(d.result);
        }
        break;
      } catch (err) {
        const msg = err.message || '';
        if (attempt < 2 && (msg.includes('Too Many') || msg.includes('429') || msg.includes('rate') || msg.includes('Rate'))) {
          const delay = 2000 * (attempt + 1);
          console.log(`  retry batch in ${delay}ms (${msg.slice(0, 60)})`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        throw err;
      }
    }
    if ((i + BATCH_SIZE) % 1000 < BATCH_SIZE && i > 0) {
      process.stdout.write(`\r[${chainName}] fetched ${Math.min(i + BATCH_SIZE, txHashArray.length)}/${txHashArray.length} txs`);
    }
  }
  if (txHashArray.length > 500) console.log('');

  // Convert raw JSON-RPC results to ethers-like tx objects
  const txs = rawTxResults.filter(r => r && r.to?.toLowerCase() === AUGUSTUS_V6 && r.input?.length > 10).map(r => ({
    hash: r.hash,
    from: r.from,
    to: r.to,
    data: r.input,
    blockNumber: parseInt(r.blockNumber, 16),
  }));
  const fetchMs = Date.now() - t1;
  console.log(`[${chainName}] fetched ${txs.length} tx calldatas (${fetchMs}ms)`);

  // Phase 3: Decode calldata + collect token addresses for enrichment
  const t2 = Date.now();
  const records = [];
  const errors = [];
  const selectorCounts = {};
  const allTokenAddrs = new Set();

  for (const tx of txs) {
    if (tx.to?.toLowerCase() !== AUGUSTUS_V6 || !tx.data || tx.data.length <= 10) continue;

    const selector = tx.data.slice(0, 10);
    selectorCounts[selector] = (selectorCounts[selector] || 0) + 1;

    if (!SELECTORS[selector]) continue;

    try {
      const decoded = decodeTransaction(tx.data);
      if (decoded.decodeError) { errors.push({ tx: tx.hash, error: decoded.decodeError.slice(0, 100) }); continue; }

      const record = {
        chain: chainName, txHash: tx.hash, blockNumber: tx.blockNumber,
        from: tx.from, function: decoded.function, selector,
      };

      if (decoded.swapData) {
        allTokenAddrs.add(decoded.swapData.srcToken);
        allTokenAddrs.add(decoded.swapData.destToken);
        record.swap = {
          srcToken: decoded.swapData.srcToken, destToken: decoded.swapData.destToken,
          fromAmount: decoded.swapData.fromAmount, toAmount: decoded.swapData.toAmount,
          quotedAmount: decoded.swapData.quotedAmount, beneficiary: decoded.swapData.beneficiary,
        };
      }
      if (decoded.executor) record.executor = decoded.executor;
      if (decoded.directDex) {
        record.directDex = decoded.directDex;
        record.hops = [{ targetExchange: 'direct', innerFn: decoded.directDex, specialDex: decoded.directDex }];
      }
      if (decoded.allOps) {
        record.totalOps = decoded.allOps.length;
        record.opsSummary = { approve: 0, transfer: 0, wethWrap: 0, wethUnwrap: 0, sendNative: 0, swap: 0, vertBranch: 0 };
        for (const op of decoded.allOps) {
          if (op.isApprove) record.opsSummary.approve++;
          else if (op.isTransfer) record.opsSummary.transfer++;
          else if (op.isWethDeposit) record.opsSummary.wethWrap++;
          else if (op.isWethWithdraw) record.opsSummary.wethUnwrap++;
          else if (op.isSendNative) record.opsSummary.sendNative++;
          else if (op.isVerticalBranching) record.opsSummary.vertBranch++;
          else record.opsSummary.swap++;
        }
      }
      if (decoded.swapOps) {
        record.hops = decoded.swapOps.map(s => ({
          targetExchange: s.targetExchange, innerFn: s.innerFn,
          specialDex: s.specialDex,
          ...(s.splitPercentage != null ? { splitPercentage: s.splitPercentage } : {}),
        }));
      }
      records.push(record);
    } catch (e) {
      errors.push({ tx: tx.hash, error: e.message?.slice(0, 100) });
    }
  }
  const decodeMs = Date.now() - t2;

  // Phase 4: Enrich tokens via Multicall3
  const t3 = Date.now();
  await batchGetTokenInfo(provider, chainId, [...allTokenAddrs]);
  const enrichMs = Date.now() - t3;

  // Add display amounts to records
  for (const r of records) {
    if (r.swap) {
      r.swap.srcSymbol = tokenSymbol(r.swap.srcToken, chainId);
      r.swap.dstSymbol = tokenSymbol(r.swap.destToken, chainId);
      r.swap.fromAmountDisplay = formatAmount(r.swap.fromAmount, r.swap.srcToken, chainId);
      r.swap.toAmountDisplay = formatAmount(r.swap.toAmount, r.swap.destToken, chainId);
    }
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[${chainName}] done in ${elapsed}s: ${records.length} decoded, ${errors.length} errors`);
  console.log(`[${chainName}]   phases: logs=${logsMs}ms fetch=${fetchMs}ms decode=${decodeMs}ms enrich=${enrichMs}ms`);
  console.log(`[${chainName}]   selectors:`);
  for (const [sel, count] of Object.entries(selectorCounts).sort((a, b) => b[1] - a[1])) {
    const name = SELECTORS[sel]?.name || 'UNKNOWN';
    console.log(`    ${sel} ${name}: ${count}`);
  }

  if (errors.length > 0) {
    console.log(`[${chainName}] first ${Math.min(3, errors.length)} errors:`);
    for (const e of errors.slice(0, 3)) console.log(`    ${e.tx}: ${e.error}`);
  }

  return records;
}

// --- Reporting ---

function printReport(records) {
  console.log(`\n${'='.repeat(80)}`);
  console.log(`=== PARASWAP V6 COLLECTION REPORT ===`);
  console.log(`${'='.repeat(80)}\n`);
  console.log(`Total records: ${records.length}\n`);

  const byFunction = {};
  for (const r of records) byFunction[r.function] = (byFunction[r.function] || 0) + 1;
  console.log('--- By function ---');
  for (const [k, v] of Object.entries(byFunction).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k}: ${v} (${(v / records.length * 100).toFixed(0)}%)`);
  }

  const byChain = {};
  for (const r of records) byChain[r.chain] = (byChain[r.chain] || 0) + 1;
  console.log('\n--- By chain ---');
  for (const [k, v] of Object.entries(byChain).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v}`);

  const executorBased = records.filter(r => r.executor);
  const directBased = records.filter(r => r.directDex);
  console.log(`\n--- Executor vs Direct ---`);
  console.log(`  executor-based: ${executorBased.length}`);
  console.log(`  direct-DEX: ${directBased.length}`);

  const hopCounts = {};
  for (const r of records) { const n = r.hops?.length || 0; hopCounts[n] = (hopCounts[n] || 0) + 1; }
  console.log('\n--- Hop count ---');
  for (const [k, v] of Object.entries(hopCounts).sort((a, b) => Number(a[0]) - Number(b[0]))) console.log(`  ${k}: ${v}`);

  const targetFns = {};
  for (const r of records) for (const h of r.hops || []) targetFns[h.innerFn] = (targetFns[h.innerFn] || 0) + 1;
  console.log('\n--- Target exchanges ---');
  for (const [k, v] of Object.entries(targetFns).sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  ${k}: ${v}`);
}

// --- CLI ---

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
  const correction = Math.round((check.timestamp - target) / blockTime);
  const refined = Math.max(1, estimated - correction);
  const refBlock = await provider.getBlock(refined);
  trackRpc('eth_blockNumber');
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

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { chains: ['mainnet', 'base', 'arbitrum'], hours: null, fromDate: null, toDate: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--chains') opts.chains = args[++i].split(',');
    else if (args[i] === '--hours') opts.hours = Number(args[++i]);
    else if (args[i] === '--from') opts.fromDate = args[++i];
    else if (args[i] === '--to') opts.toDate = args[++i];
    else if (!args[i].startsWith('--')) opts.chains = args[i].split(',');
  }
  if (!opts.hours && !opts.fromDate) opts.hours = 1;
  return opts;
}

async function main() {
  const opts = parseArgs();
  const outDir = './output/paraswap';
  mkdirSync(outDir, { recursive: true });
  loadCache();

  const t0 = Date.now();

  const label = opts.fromDate ? `${opts.fromDate} to ${opts.toDate || 'now'}` : `${opts.hours}h`;
  console.log(`Collecting ParaSwap V6: ${label} across [${opts.chains.join(', ')}]\n`);

  const allRecords = [];
  for (const chainName of opts.chains) {
    const chain = chainName.trim();
    const chainCfg = CHAINS[chain];
    if (!chainCfg?.rpc) continue;

    let fromBlock = null, toBlock = null;
    if (opts.fromDate) {
      const provider = new ethers.JsonRpcProvider(chainCfg.rpc);
      fromBlock = await dateToBlock(provider, opts.fromDate, chainCfg.blockTime);
      if (opts.toDate) {
        toBlock = await dateToBlock(provider, opts.toDate, chainCfg.blockTime) - 1;
      } else {
        toBlock = await provider.getBlockNumber();
        trackRpc('eth_blockNumber');
      }
      console.log(`[${chain}] ${opts.fromDate} → block ${fromBlock}, ${opts.toDate || 'now'} → block ${toBlock}\n`);
    }

    const records = await collectChain(chain, opts.hours, fromBlock, toBlock);
    allRecords.push(...records);
    saveCache();
  }

  printReport(allRecords);

  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const totalHours = opts.hours || Math.round((allRecords.length > 0 ? 1 : 0) * 24);
  const dateLabel = opts.fromDate ? `${opts.fromDate}_to_${opts.toDate || 'now'}` : `${opts.hours}h`;
  const useGzip = (opts.hours && opts.hours >= 24) || opts.fromDate;
  const ext = useGzip ? '.ndjson.gz' : '.ndjson';
  const outFile = `${outDir}/paraswap_${dateLabel}_${ts}${ext}`;

  if (useGzip) {
    const fileStream = createWriteStream(outFile);
    const gz = createGzip();
    gz.pipe(fileStream);
    for (const r of allRecords) gz.write(JSON.stringify(r) + '\n');
    gz.end();
    await new Promise(resolve => fileStream.on('finish', resolve));
  } else {
    writeFileSync(outFile, allRecords.map(r => JSON.stringify(r)).join('\n') + '\n');
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nSaved ${allRecords.length} records to ${outFile}`);
  console.log(`Total time: ${elapsed}s`);
  console.log(`Cache: ${Object.keys(tokenCache).length} tokens`);

  console.log(`\n=== RPC Cost (Infura credits) ===`);
  for (const [method, stats] of Object.entries(rpcStats.byMethod).sort((a, b) => b[1].credits - a[1].credits)) {
    console.log(`  ${method.padEnd(30)} ${String(stats.calls).padStart(5)} calls  ${stats.credits.toLocaleString().padStart(10)} credits`);
  }
  console.log(`  ${'TOTAL'.padEnd(30)} ${String(rpcStats.calls).padStart(5)} calls  ${rpcStats.credits.toLocaleString().padStart(10)} credits`);
  console.log(`  daily budget used: ${(rpcStats.credits / 15_000_000 * 100).toFixed(3)}%`);
}

main().catch(err => { console.error(err); process.exit(1); });
