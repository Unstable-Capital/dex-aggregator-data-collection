import { config } from 'dotenv';
import { ethers } from 'ethers';

config({ path: './.env' });

const TOPIC_EXECUTOR_EXCHANGE = '0xa6fee24309b1d83d9ec7b9e4dbb73c6f882746efbfb26db7b7d9e9f2fb6dc95a';
const TOPIC_SWAPPED = '0xd6d4f5681c246c9f42c203e287975af1601f8df8035a9251f79aab5c8f09e2f8';
const ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';

// Known KyberSwap executor addresses
const KNOWN_EXECUTORS = new Set([
  '0x8F10B468b06c6FD214B65F87778827F7D113f996'.toLowerCase(), // mainnet
]);

for (const [chainName, rpcVar, blockTime] of [
  ['mainnet', 'RPC_URL_MAINNET', 12],
  ['base', 'RPC_URL_BASE', 2],
  ['arbitrum', 'RPC_URL_ARBITRUM', 0.25],
]) {
  const rpc = process.env[rpcVar];
  if (!rpc) continue;
  const provider = new ethers.JsonRpcProvider(rpc);
  const latest = await provider.getBlockNumber();
  const blocksPerHour = Math.ceil(3600 / blockTime);
  const fromBlock = latest - blocksPerHour;

  console.log(`\n=== ${chainName}: blocks ${fromBlock}..${latest} ===`);

  // 1. Get all Swapped events from ROUTER → known tx hashes
  const swappedLogs = await provider.getLogs({
    address: ROUTER,
    fromBlock, toBlock: latest,
    topics: [TOPIC_SWAPPED],
  });
  const kyberTxHashes = new Set(swappedLogs.map(l => l.transactionHash));
  console.log(`KyberSwap Swapped events: ${swappedLogs.length} txs`);

  // 2. Get ALL executor Exchange events (no address filter) in same block range
  const chunkSize = 2000;
  let allExchangeLogs = [];
  for (let start = fromBlock; start <= latest; start += chunkSize) {
    const end = Math.min(start + chunkSize - 1, latest);
    const logs = await provider.getLogs({
      fromBlock: start, toBlock: end,
      topics: [TOPIC_EXECUTOR_EXCHANGE],
    });
    allExchangeLogs.push(...logs);
  }
  console.log(`Total Exchange(addr,addr,addr,uint,uint) events: ${allExchangeLogs.length}`);

  // 3. Partition: which are from KyberSwap txs vs other sources
  const kyberExchange = allExchangeLogs.filter(l => kyberTxHashes.has(l.transactionHash));
  const nonKyberExchange = allExchangeLogs.filter(l => !kyberTxHashes.has(l.transactionHash));
  console.log(`  in KyberSwap txs: ${kyberExchange.length}`);
  console.log(`  NOT in KyberSwap txs: ${nonKyberExchange.length} (COLLISIONS)`);

  // 4. Inspect collisions
  if (nonKyberExchange.length > 0) {
    const emitters = {};
    for (const l of nonKyberExchange) {
      const addr = l.address;
      emitters[addr] = (emitters[addr] || 0) + 1;
    }
    console.log(`  collision emitters:`);
    for (const [addr, count] of Object.entries(emitters).sort((a, b) => b[1] - a[1]).slice(0, 10)) {
      console.log(`    ${addr}: ${count} events`);
    }

    // Check unique tx hashes
    const collisionTxs = new Set(nonKyberExchange.map(l => l.transactionHash));
    console.log(`  collision txs: ${collisionTxs.size} unique`);

    // Try to decode one
    const sample = nonKyberExchange[0];
    try {
      const iface = new ethers.Interface([
        'event Exchange(address pool, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut)',
      ]);
      const parsed = iface.parseLog({ topics: sample.topics, data: sample.data });
      console.log(`  sample collision decode: pool=${parsed.args.pool} ${parsed.args.tokenIn.slice(0,10)}→${parsed.args.tokenOut.slice(0,10)}`);
    } catch (e) {
      console.log(`  sample collision decode FAILED: ${e.message.slice(0, 80)}`);
    }
  }

  // 5. Check emitters of KyberSwap exchange events — are they always the same executor?
  const kyberEmitters = {};
  for (const l of kyberExchange) {
    kyberEmitters[l.address] = (kyberEmitters[l.address] || 0) + 1;
  }
  console.log(`  KyberSwap executor addresses:`);
  for (const [addr, count] of Object.entries(kyberEmitters).sort((a, b) => b[1] - a[1])) {
    console.log(`    ${addr}: ${count} events`);
  }
}
