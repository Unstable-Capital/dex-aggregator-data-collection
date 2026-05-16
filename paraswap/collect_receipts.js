import { config } from 'dotenv';
import { ethers } from 'ethers';
import { writeFileSync, readFileSync, mkdirSync } from 'fs';

config({ path: './.env' });

const AUGUSTUS_V6 = '0x6a000f20005980200259b80c5102003040001068';

// CHAINS defined in main() below

const TOPIC_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const rpcStats = { calls: 0, credits: 0, byMethod: {} };
function trackRpc(method, count = 1) {
  const costs = { eth_getLogs: 255, eth_call: 80, eth_blockNumber: 80,
                  eth_getTransactionByHash: 80, eth_getTransactionReceipt: 80 };
  const cost = (costs[method] || 80) * count;
  rpcStats.calls += count;
  rpcStats.credits += cost;
  if (!rpcStats.byMethod[method]) rpcStats.byMethod[method] = { calls: 0, credits: 0 };
  rpcStats.byMethod[method].calls += count;
  rpcStats.byMethod[method].credits += cost;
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

async function batchJsonRpc(rpcUrl, method, paramsList, batchSize = 200) {
  const results = [];
  for (let i = 0; i < paramsList.length; i += batchSize) {
    const batch = paramsList.slice(i, i + batchSize);
    const rpcBatch = batch.map((params, idx) => ({
      jsonrpc: '2.0', id: i + idx, method, params,
    }));

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const resp = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(rpcBatch),
        });
        const data = await resp.json();
        if (!Array.isArray(data)) throw new Error('Non-array response');
        const hasRateLimit = data.some(d => d.error?.code === -32005);
        if (hasRateLimit) throw new Error('Rate limited');

        trackRpc(method, batch.length);

        const delivered = new Map();
        for (const d of data) {
          if (d.result) delivered.set(d.id, d.result);
        }

        for (const d of data) {
          if (d.result) results.push(d.result);
        }

        // Retry missing items individually
        const missingItems = rpcBatch.filter(r => !delivered.has(r.id));
        if (missingItems.length > 0 && missingItems.length < batch.length) {
          await new Promise(r => setTimeout(r, 1000));
          for (const item of missingItems) {
            for (let retryAttempt = 0; retryAttempt < 3; retryAttempt++) {
              try {
                const r = await fetch(rpcUrl, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(item),
                });
                const d = await r.json();
                trackRpc(method);
                if (d.result) { results.push(d.result); break; }
                if (retryAttempt < 2) await new Promise(r => setTimeout(r, 1000 * (retryAttempt + 1)));
              } catch {
                if (retryAttempt < 2) await new Promise(r => setTimeout(r, 1000 * (retryAttempt + 1)));
              }
            }
          }
        }
        break;
      } catch (err) {
        if (attempt < 2) {
          const delay = 2000 * (attempt + 1);
          process.stdout.write(` retry(${err.message?.slice(0, 40)})`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        throw err;
      }
    }

    if ((i + batchSize) % 1000 < batchSize && i > 0) {
      process.stdout.write(`\r  fetched ${Math.min(i + batchSize, paramsList.length)}/${paramsList.length}`);
    }
  }
  if (paramsList.length > 500) console.log('');
  return results;
}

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

async function main() {
  const args = process.argv.slice(2);
  let chainName = 'base';
  let hours = 24;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--chain') chainName = args[++i];
    else if (args[i] === '--hours') hours = Number(args[++i]);
  }
  const chainCfg = CHAINS[chainName];
  if (!chainCfg) { console.error('Unknown chain:', chainName); process.exit(1); }
  const rpcUrl = chainCfg.rpc;
  const provider = new ethers.JsonRpcProvider(rpcUrl);

  const latest = await provider.getBlockNumber();
  trackRpc('eth_blockNumber');
  const blocksPerPeriod = Math.ceil(3600 * hours / chainCfg.blockTime);
  const fromBlock = latest - blocksPerPeriod;

  console.log(`=== ParaSwap Receipt + Calldata Collection ===`);
  console.log(`[${chainName}] blocks ${fromBlock}..${latest} (${blocksPerPeriod} blocks, ${hours}h)\n`);

  // Phase 1: Find txHashes via Transfer events
  const t0 = Date.now();
  const augustusPadded = '0x000000000000000000000000' + AUGUSTUS_V6.slice(2);
  const transferLogs = await getLogsChunked(provider, {
    fromBlock, toBlock: latest,
    topics: [TOPIC_TRANSFER, null, augustusPadded],
  }, chainCfg.chunkSize);

  const txHashes = [...new Set(transferLogs.map(l => l.transactionHash))];
  console.log(`Phase 1: ${txHashes.length} txs found (${Date.now() - t0}ms)\n`);

  // Phase 2: Fetch BOTH receipts and tx calldata for all txs (parallel batched)
  const t1 = Date.now();
  console.log('Phase 2: Fetching receipts...');
  const rawReceipts = await batchJsonRpc(rpcUrl, 'eth_getTransactionReceipt',
    txHashes.map(h => [h]), 200);

  console.log('Phase 2: Fetching calldata...');
  const rawTxs = await batchJsonRpc(rpcUrl, 'eth_getTransactionByHash',
    txHashes.map(h => [h]), 200);

  console.log(`Phase 2: done (${Date.now() - t1}ms) — ${rawReceipts.length} receipts, ${rawTxs.length} txs\n`);

  // Index by txHash
  const receiptsByHash = {};
  for (const r of rawReceipts) receiptsByHash[r.transactionHash] = r;
  const txsByHash = {};
  for (const t of rawTxs) {
    if (t.to?.toLowerCase() === AUGUSTUS_V6) txsByHash[t.hash] = t;
  }

  console.log(`Matched: ${Object.keys(txsByHash).length} txs to Augustus V6\n`);

  // Save raw data for reconstruction testing
  const outDir = './output/paraswap';
  mkdirSync(outDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outFile = `${outDir}/paraswap_full_${chainName}_${hours}h_${ts}.json`;

  const txRecords = {};
  for (const txHash of txHashes) {
    const receipt = receiptsByHash[txHash];
    const tx = txsByHash[txHash];
    if (!receipt) continue;

    txRecords[txHash] = {
      blockNumber: parseInt(receipt.blockNumber, 16),
      from: receipt.from,
      to: receipt.to,
      gasUsed: parseInt(receipt.gasUsed, 16),
      logs: receipt.logs.map(l => ({
        address: l.address,
        topics: l.topics,
        data: l.data,
        logIndex: parseInt(l.logIndex, 16),
      })),
      // Only include calldata if tx is to Augustus V6
      calldata: tx?.input || null,
      txValue: tx?.value || '0x0',
    };
  }

  writeFileSync(outFile, JSON.stringify({
    chain: chainName,
    chainId: chainCfg.chainId,
    fromBlock, toBlock: latest,
    weth: chainCfg.weth,
    txCount: Object.keys(txRecords).length,
    txs: txRecords,
  }));

  const { statSync } = await import('fs');
  const fileSize = (statSync(outFile).size / 1024 / 1024).toFixed(1);

  console.log(`Saved ${outFile} (${fileSize} MB)`);
  console.log(`Total time: ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  console.log(`\nRPC costs:`);
  for (const [method, stats] of Object.entries(rpcStats.byMethod).sort((a, b) => b[1].credits - a[1].credits)) {
    console.log(`  ${method.padEnd(30)} ${String(stats.calls).padStart(6)} calls  ${stats.credits.toLocaleString().padStart(10)} credits`);
  }
  console.log(`  ${'TOTAL'.padEnd(30)} ${String(rpcStats.calls).padStart(6)} calls  ${rpcStats.credits.toLocaleString().padStart(10)} credits`);

  // Quick stats on receipt contents
  let totalLogs = 0;
  const topicCounts = {};
  for (const [txHash, data] of Object.entries(txRecords)) {
    totalLogs += data.logs.length;
    for (const log of data.logs) {
      const t = log.topics[0] || 'no_topic';
      topicCounts[t] = (topicCounts[t] || 0) + 1;
    }
  }

  const KNOWN_TOPICS = {
    '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef': 'Transfer',
    '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67': 'UniV3.Swap',
    '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822': 'UniV2.Swap',
    '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f': 'UniV4.Swap',
    '0x121cb44ee54098b1a04743c487e7460d8dd429b27f88b1f4d4767396e1a59f79': 'AeroCL.Swap',
    '0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140': 'Curve.Int128',
    '0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72e18467c3c34cc98': 'Curve.Uint256',
    '0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b': 'BalV2.Swap',
    '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c': 'WETH.Deposit',
    '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65': 'WETH.Withdrawal',
    '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925': 'Approval',
  };

  console.log(`\nReceipt event distribution (${totalLogs} total logs):`);
  for (const [topic, count] of Object.entries(topicCounts).sort((a, b) => b[1] - a[1]).slice(0, 20)) {
    const name = KNOWN_TOPICS[topic] || topic.slice(0, 18) + '..';
    console.log(`  ${name.padEnd(22)} ${count}`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
