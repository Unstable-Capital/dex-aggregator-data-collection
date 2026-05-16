import { config } from 'dotenv';
import { ethers } from 'ethers';
import { writeFileSync, readFileSync, mkdirSync } from 'fs';

config({ path: './.env' });

const AUGUSTUS_V6 = '0x6a000f20005980200259b80c5102003040001068';

const CHAINS = {
  mainnet:  { rpc: process.env.ALCHEMY_RPC_MAINNET || process.env.RPC_URL_MAINNET,
              blockTime: 12, chunkSize: 5000, chainId: 1 },
  base:     { rpc: process.env.ALCHEMY_RPC_BASE || process.env.RPC_URL_BASE,
              blockTime: 2,  chunkSize: 3000, chainId: 8453 },
  arbitrum: { rpc: process.env.ALCHEMY_RPC_ARBITRUM || process.env.RPC_URL_ARBITRUM,
              blockTime: 0.25, chunkSize: 50000, chainId: 42161 },
};

// Event topics we want to capture
const TOPICS = {
  Transfer:       '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  UniV3Swap:      '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67',
  UniV2Swap:      '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822',
  UniV4Swap:      '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f',
  AeroCLSwap:     '0x121cb44ee54098b1a04743c487e7460d8dd429b27f88b1f4d4767396e1a59f79',
  CurveInt128:    '0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140',
  CurveUint256:   '0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72e18467c3c34cc98',
  BalancerV2Swap: '0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b',
  WETHDeposit:    '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c',
  WETHWithdrawal: '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65',
};

const TOPIC_NAMES = {};
for (const [name, topic] of Object.entries(TOPICS)) {
  TOPIC_NAMES[topic] = name;
}

// RPC tracking
const rpcStats = { calls: 0, credits: 0 };
function trackRpc(method, count = 1) {
  const costs = { eth_getLogs: 255, eth_call: 80, eth_blockNumber: 80 };
  rpcStats.calls += count;
  rpcStats.credits += (costs[method] || 80) * count;
}

async function getLogsWithRetry(provider, filter, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const logs = await provider.getLogs(filter);
      trackRpc('eth_getLogs');
      return logs;
    } catch (err) {
      const msg = err.message || '';
      if (msg.includes('10000') || msg.includes('query returned more') || msg.includes('body') || msg.includes('UNSUPPORTED_OPERATION')) {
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

async function collectChain(chainName, hours) {
  const chainCfg = CHAINS[chainName];
  if (!chainCfg?.rpc) { console.warn(`skip ${chainName}: no RPC`); return null; }

  const provider = new ethers.JsonRpcProvider(chainCfg.rpc);
  const latest = await provider.getBlockNumber();
  trackRpc('eth_blockNumber');
  const blocksPerPeriod = Math.ceil(3600 * hours / chainCfg.blockTime);
  const fromBlock = latest - blocksPerPeriod;

  console.log(`[${chainName}] blocks ${fromBlock}..${latest} (${blocksPerPeriod} blocks, ${hours}h)\n`);

  // Phase 1: Find ParaSwap txHashes via Transfer events TO Augustus V6
  const augustusPadded = '0x000000000000000000000000' + AUGUSTUS_V6.slice(2);
  const t0 = Date.now();

  const transfersToAugustus = await getLogsChunked(provider, {
    fromBlock, toBlock: latest,
    topics: [TOPICS.Transfer, null, augustusPadded],
  }, chainCfg.chunkSize);

  const paraswapTxHashes = new Set();
  for (const log of transfersToAugustus) paraswapTxHashes.add(log.transactionHash);

  const phase1Ms = Date.now() - t0;
  console.log(`[${chainName}] Phase 1: ${paraswapTxHashes.size} ParaSwap txs found via ${transfersToAugustus.length} Transfer events (${phase1Ms}ms)`);

  // Phase 2: Query ALL event types over the same block range (no address filter)
  const t1 = Date.now();
  const allLogs = {};

  // Query each event topic separately so we can track counts per type
  for (const [name, topic] of Object.entries(TOPICS)) {
    if (name === 'Transfer') continue; // handle Transfer separately below

    // Use smaller chunks for broad topic queries (no address filter = much more data)
    const broadChunkSize = Math.min(chainCfg.chunkSize, 1000);
    const logs = await getLogsChunked(provider, {
      fromBlock, toBlock: latest,
      topics: [topic],
    }, broadChunkSize);

    const inParaswap = logs.filter(l => paraswapTxHashes.has(l.transactionHash));
    const notParaswap = logs.filter(l => !paraswapTxHashes.has(l.transactionHash));

    allLogs[name] = { all: logs, paraswap: inParaswap, other: notParaswap };

    console.log(`  ${name.padEnd(18)} total=${String(logs.length).padStart(7)}  paraswap=${String(inParaswap.length).padStart(5)}  other=${String(notParaswap.length).padStart(7)}  ratio=${logs.length > 0 ? (inParaswap.length / logs.length * 100).toFixed(1) + '%' : 'N/A'}`);
  }

  // Also get Transfer events FROM Augustus V6 (output tokens)
  const transfersFromAugustus = await getLogsChunked(provider, {
    fromBlock, toBlock: latest,
    topics: [TOPICS.Transfer, augustusPadded],
  }, chainCfg.chunkSize);

  // And all Transfer events in ParaSwap txs (for routing reconstruction)
  // This is expensive if done via getLogs without address filter, so instead
  // we collect Transfer TO and FROM Augustus, and also TO/FROM the known executors.
  // For now, save what we have and we can refine filters later.

  allLogs['TransferToAugustus'] = { all: transfersToAugustus, paraswap: transfersToAugustus, other: [] };
  allLogs['TransferFromAugustus'] = { all: transfersFromAugustus, paraswap: transfersFromAugustus, other: [] };

  console.log(`  ${'TransferToAugustus'.padEnd(18)} total=${String(transfersToAugustus.length).padStart(7)}  (all paraswap by definition)`);
  console.log(`  ${'TransferFromAugustus'.padEnd(18)} total=${String(transfersFromAugustus.length).padStart(7)}`);

  const phase2Ms = Date.now() - t1;
  console.log(`\n[${chainName}] Phase 2: event queries complete (${phase2Ms}ms)`);

  // Summary stats
  let totalParaswapEvents = 0;
  let totalAllEvents = 0;
  for (const [name, data] of Object.entries(allLogs)) {
    totalAllEvents += data.all.length;
    totalParaswapEvents += data.paraswap.length;
  }
  console.log(`[${chainName}] Total events downloaded: ${totalAllEvents.toLocaleString()}`);
  console.log(`[${chainName}] ParaSwap-relevant events: ${totalParaswapEvents.toLocaleString()} (${(totalParaswapEvents / totalAllEvents * 100).toFixed(1)}%)`);

  return {
    chain: chainName,
    chainId: chainCfg.chainId,
    fromBlock,
    toBlock: latest,
    paraswapTxHashes: [...paraswapTxHashes],
    logs: allLogs,
  };
}

function serializeLogs(logArray) {
  return logArray.map(l => ({
    address: l.address,
    topics: l.topics,
    data: l.data,
    blockNumber: l.blockNumber,
    transactionHash: l.transactionHash,
    logIndex: l.index,
  }));
}

async function main() {
  const args = process.argv.slice(2);
  let chains = ['base'];
  let hours = 24;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--chains') chains = args[++i].split(',');
    else if (args[i] === '--hours') hours = Number(args[++i]);
    else if (!args[i].startsWith('--')) chains = args[i].split(',');
  }

  console.log(`=== ParaSwap Event-Based Collection (Approach D) ===`);
  console.log(`Collecting ${hours}h across [${chains.join(', ')}]\n`);

  const outDir = './output/paraswap';
  mkdirSync(outDir, { recursive: true });

  for (const chain of chains) {
    const t0 = Date.now();
    const result = await collectChain(chain.trim(), hours);
    if (!result) continue;

    // Save raw logs per event type (for iteration)
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outFile = `${outDir}/paraswap_events_${chain}_${hours}h_${ts}.json`;

    const output = {
      chain: result.chain,
      chainId: result.chainId,
      fromBlock: result.fromBlock,
      toBlock: result.toBlock,
      collectedAt: new Date().toISOString(),
      hours,
      paraswapTxCount: result.paraswapTxHashes.length,
      paraswapTxHashes: result.paraswapTxHashes,
      eventCounts: {},
      events: {},
    };

    for (const [name, data] of Object.entries(result.logs)) {
      output.eventCounts[name] = {
        total: data.all.length,
        paraswap: data.paraswap.length,
        other: data.other.length,
      };
      // Save paraswap-relevant logs fully, and a sample of "other" for debugging
      output.events[name] = {
        paraswap: serializeLogs(data.paraswap),
        otherSample: serializeLogs(data.other.slice(0, 20)),
      };
    }

    writeFileSync(outFile, JSON.stringify(output));

    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    const fileSize = (JSON.stringify(output).length / 1024 / 1024).toFixed(1);
    console.log(`\n[${chain}] Saved to ${outFile} (${fileSize} MB)`);
    console.log(`[${chain}] Total time: ${elapsed}s`);
    console.log(`[${chain}] RPC: ${rpcStats.calls} calls, ${rpcStats.credits.toLocaleString()} credits (${(rpcStats.credits / 15_000_000 * 100).toFixed(3)}% daily budget)`);

    // Per-event-type summary
    console.log(`\n[${chain}] === Event Coverage Summary ===`);
    console.log('Event Type           ParaSwap   Total      Ratio    Useful for');
    console.log('-'.repeat(85));
    const notes = {
      UniV3Swap: 'Pool-level swap amounts (amount0, amount1)',
      UniV2Swap: 'Pool-level swap amounts (amountIn/Out)',
      UniV4Swap: 'V4 singleton pool swaps (need Transfer for tokens)',
      AeroCLSwap: 'Aerodrome/Velodrome CL swaps (Base)',
      CurveInt128: 'Curve stable pool exchanges',
      CurveUint256: 'Curve crypto pool exchanges',
      BalancerV2Swap: 'Balancer vault swaps',
      WETHDeposit: 'WETH wrapping (ETH→WETH)',
      WETHWithdrawal: 'WETH unwrapping (WETH→ETH)',
      TransferToAugustus: 'Input tokens entering the router',
      TransferFromAugustus: 'Output tokens leaving the router',
    };
    for (const [name, data] of Object.entries(result.logs)) {
      const ratio = data.all.length > 0 ? (data.paraswap.length / data.all.length * 100).toFixed(1) + '%' : 'N/A';
      const note = notes[name] || '';
      console.log(`${name.padEnd(21)} ${String(data.paraswap.length).padStart(7)}   ${String(data.all.length).padStart(7)}   ${ratio.padStart(7)}    ${note}`);
    }
  }
}

main().catch(err => { console.error(err); process.exit(1); });
