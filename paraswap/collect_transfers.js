import { config } from 'dotenv';
import { ethers } from 'ethers';
import { writeFileSync, mkdirSync } from 'fs';

config({ path: './.env' });

const AUGUSTUS_V6 = '0x6a000f20005980200259b80c5102003040001068';
const EXECUTOR_01 = '0x000010036c0190e009a000d0fc3541100a07380a';
const EXECUTOR_02 = '0x00c600b30fb0400701010f4b080409018b9006e0';
const EXECUTOR_03 = '0xa000b020c290d000020aac04026b5306d60050f0';
const ALLOWANCE_HOLDER = '0x0000000000001ff3684f28c67538d4d072c22734';

const PARASWAP_ADDRS = new Set([
  AUGUSTUS_V6, EXECUTOR_01, EXECUTOR_02, EXECUTOR_03, ALLOWANCE_HOLDER,
]);

const CHAINS = {
  mainnet:  { rpc: process.env.ALCHEMY_RPC_MAINNET || process.env.RPC_URL_MAINNET,
              blockTime: 12, chunkSize: 5000, chainId: 1,
              weth: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' },
  base:     { rpc: process.env.ALCHEMY_RPC_BASE || process.env.RPC_URL_BASE,
              blockTime: 2,  chunkSize: 3000, chainId: 8453,
              weth: '0x4200000000000000000000000000000000000006' },
  arbitrum: { rpc: process.env.ALCHEMY_RPC_ARBITRUM || process.env.RPC_URL_ARBITRUM,
              blockTime: 0.25, chunkSize: 50000, chainId: 42161,
              weth: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1' },
};

const TOPIC_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TOPIC_WETH_DEPOSIT = '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c';
const TOPIC_WETH_WITHDRAWAL = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';

const rpcStats = { calls: 0, credits: 0 };
function trackRpc(method, count = 1) {
  const costs = { eth_getLogs: 255, eth_blockNumber: 80 };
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

function padAddr(addr) {
  return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
}

function parseTransfer(log) {
  return {
    token: log.address.toLowerCase(),
    from: '0x' + log.topics[1].slice(26),
    to: '0x' + log.topics[2].slice(26),
    value: BigInt(log.data),
    logIndex: log.index,
    txHash: log.transactionHash,
    blockNumber: log.blockNumber,
  };
}

async function collectChain(chainName, hours) {
  const chainCfg = CHAINS[chainName];
  if (!chainCfg?.rpc) return null;

  const provider = new ethers.JsonRpcProvider(chainCfg.rpc);
  const latest = await provider.getBlockNumber();
  trackRpc('eth_blockNumber');
  const blocksPerPeriod = Math.ceil(3600 * hours / chainCfg.blockTime);
  const fromBlock = latest - blocksPerPeriod;

  console.log(`[${chainName}] blocks ${fromBlock}..${latest} (${blocksPerPeriod} blocks, ${hours}h)\n`);

  const baseFilter = { fromBlock, toBlock: latest };
  const cs = chainCfg.chunkSize;

  // Query Transfer events involving each ParaSwap address (TO and FROM)
  const addrs = [AUGUSTUS_V6, EXECUTOR_01, EXECUTOR_02, EXECUTOR_03, ALLOWANCE_HOLDER];
  const labels = ['Augustus', 'Executor01', 'Executor02', 'Executor03', 'AllowanceHolder'];

  const allTransfers = [];
  const t0 = Date.now();

  for (let i = 0; i < addrs.length; i++) {
    const padded = padAddr(addrs[i]);

    const [logsTo, logsFrom] = await Promise.all([
      getLogsChunked(provider, { ...baseFilter, topics: [TOPIC_TRANSFER, null, padded] }, cs),
      getLogsChunked(provider, { ...baseFilter, topics: [TOPIC_TRANSFER, padded] }, cs),
    ]);

    console.log(`  ${labels[i].padEnd(18)} TO=${String(logsTo.length).padStart(6)}  FROM=${String(logsFrom.length).padStart(6)}`);
    for (const log of logsTo) allTransfers.push(log);
    for (const log of logsFrom) allTransfers.push(log);
  }

  // Also query WETH Deposit/Withdrawal for the ParaSwap addresses (native ETH handling)
  const wethAddr = chainCfg.weth;
  const wethDeposits = await getLogsChunked(provider, {
    ...baseFilter, address: wethAddr, topics: [TOPIC_WETH_DEPOSIT],
  }, cs);
  const wethWithdrawals = await getLogsChunked(provider, {
    ...baseFilter, address: wethAddr, topics: [TOPIC_WETH_WITHDRAWAL],
  }, cs);

  // Filter WETH events to only those in ParaSwap txs (we'll know after dedup)
  console.log(`  ${'WETH Deposit'.padEnd(18)} total=${wethDeposits.length}`);
  console.log(`  ${'WETH Withdrawal'.padEnd(18)} total=${wethWithdrawals.length}`);

  const phase1Ms = Date.now() - t0;

  // Dedup transfers (same log can appear in multiple queries if from and to are both ParaSwap addrs)
  const seen = new Set();
  const dedupedTransfers = [];
  for (const log of allTransfers) {
    const key = `${log.transactionHash}:${log.index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedTransfers.push(log);
  }

  // Identify ParaSwap txHashes
  const paraswapTxHashes = new Set(dedupedTransfers.map(l => l.transactionHash));

  // Filter WETH events to ParaSwap txs only
  const paraswapWethDeposits = wethDeposits.filter(l => paraswapTxHashes.has(l.transactionHash));
  const paraswapWethWithdrawals = wethWithdrawals.filter(l => paraswapTxHashes.has(l.transactionHash));

  console.log(`\n[${chainName}] Phase 1 complete (${phase1Ms}ms)`);
  console.log(`  Raw transfer logs: ${allTransfers.length}`);
  console.log(`  Deduped: ${dedupedTransfers.length}`);
  console.log(`  Unique ParaSwap txs: ${paraswapTxHashes.size}`);
  console.log(`  WETH Deposits (ParaSwap): ${paraswapWethDeposits.length}`);
  console.log(`  WETH Withdrawals (ParaSwap): ${paraswapWethWithdrawals.length}`);

  // Parse all transfers
  const parsed = dedupedTransfers.map(parseTransfer);

  // Group by txHash
  const byTx = {};
  for (const t of parsed) {
    if (!byTx[t.txHash]) byTx[t.txHash] = [];
    byTx[t.txHash].push(t);
  }

  // Add WETH deposit/withdrawal pseudo-transfers
  for (const log of paraswapWethDeposits) {
    const dst = '0x' + log.topics[1].slice(26);
    if (!byTx[log.transactionHash]) byTx[log.transactionHash] = [];
    byTx[log.transactionHash].push({
      token: 'ETH',
      from: dst,
      to: wethAddr,
      value: BigInt(log.data),
      logIndex: log.index,
      txHash: log.transactionHash,
      blockNumber: log.blockNumber,
      isWethDeposit: true,
    });
  }
  for (const log of paraswapWethWithdrawals) {
    const src = '0x' + log.topics[1].slice(26);
    if (!byTx[log.transactionHash]) byTx[log.transactionHash] = [];
    byTx[log.transactionHash].push({
      token: 'ETH',
      from: wethAddr,
      to: src,
      value: BigInt(log.data),
      logIndex: log.index,
      txHash: log.transactionHash,
      blockNumber: log.blockNumber,
      isWethWithdrawal: true,
    });
  }

  // Sort each tx's transfers by logIndex
  for (const txHash of Object.keys(byTx)) {
    byTx[txHash].sort((a, b) => a.logIndex - b.logIndex);
  }

  return {
    chain: chainName,
    chainId: chainCfg.chainId,
    fromBlock, toBlock: latest,
    txCount: paraswapTxHashes.size,
    transfersByTx: byTx,
    weth: wethAddr,
  };
}

function serializeResult(result) {
  const txs = {};
  for (const [txHash, transfers] of Object.entries(result.transfersByTx)) {
    txs[txHash] = transfers.map(t => ({
      ...t,
      value: t.value.toString(),
    }));
  }
  return {
    chain: result.chain,
    chainId: result.chainId,
    fromBlock: result.fromBlock,
    toBlock: result.toBlock,
    txCount: result.txCount,
    weth: result.weth,
    transfersByTx: txs,
  };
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

  console.log(`=== ParaSwap Transfer-Only Collection ===`);
  console.log(`Collecting ${hours}h across [${chains.join(', ')}]\n`);

  const outDir = './output/paraswap';
  mkdirSync(outDir, { recursive: true });

  for (const chain of chains) {
    const t0 = Date.now();
    const result = await collectChain(chain.trim(), hours);
    if (!result) continue;

    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outFile = `${outDir}/paraswap_transfers_${chain}_${hours}h_${ts}.json`;
    writeFileSync(outFile, JSON.stringify(serializeResult(result)));

    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    const { statSync } = await import('fs');
    const fileSize = (statSync(outFile).size / 1024 / 1024).toFixed(1);

    console.log(`\n[${chain}] Saved ${outFile} (${fileSize} MB)`);
    console.log(`[${chain}] Total time: ${elapsed}s`);
    console.log(`[${chain}] RPC: ${rpcStats.calls} calls, ${rpcStats.credits.toLocaleString()} credits (${(rpcStats.credits / 15_000_000 * 100).toFixed(4)}% daily budget)`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
