import { config } from 'dotenv';
import { ethers } from 'ethers';

config({ path: './.env' });

const ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';
const TOPIC_SWAPPED = '0xd6d4f5681c246c9f42c203e287975af1601f8df8035a9251f79aab5c8f09e2f8';
const TOPIC_EXECUTOR_EXCHANGE = '0xa6fee24309b1d83d9ec7b9e4dbb73c6f882746efbfb26db7b7d9e9f2fb6dc95a';

const SWAPPED_ABI = new ethers.Interface([
  'event Swapped(address sender, address srcToken, address dstToken, address dstReceiver, uint256 spentAmount, uint256 returnAmount)',
]);
const EXECUTOR_EXCHANGE_ABI = new ethers.Interface([
  'event Exchange(address pool, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut)',
]);

const provider = new ethers.JsonRpcProvider(process.env.RPC_URL_BASE);
const latest = await provider.getBlockNumber();
const from = latest - 43200; // 24h

// Time: getLogs
let t = Date.now();
const chunkSize = 2000;
const swappedLogs = [];
const exchangeLogs = [];
const chunks = [];
for (let s = from; s <= latest; s += chunkSize) {
  chunks.push({ from: s, to: Math.min(s + chunkSize - 1, latest) });
}

// Serial getLogs
for (const c of chunks) {
  const [sw, ex] = await Promise.all([
    provider.getLogs({ address: ROUTER, fromBlock: c.from, toBlock: c.to, topics: [TOPIC_SWAPPED] }),
    provider.getLogs({ fromBlock: c.from, toBlock: c.to, topics: [TOPIC_EXECUTOR_EXCHANGE] }),
  ]);
  swappedLogs.push(...sw);
  exchangeLogs.push(...ex);
}
console.log(`getLogs serial (${chunks.length} chunks × 2): ${Date.now() - t}ms → ${swappedLogs.length} Swapped, ${exchangeLogs.length} Exchange`);

// Time: parallel getLogs (3 concurrent)
t = Date.now();
const sw2 = [], ex2 = [];
for (let i = 0; i < chunks.length; i += 3) {
  const batch = chunks.slice(i, i + 3);
  const results = await Promise.all(batch.flatMap(c => [
    provider.getLogs({ address: ROUTER, fromBlock: c.from, toBlock: c.to, topics: [TOPIC_SWAPPED] }),
    provider.getLogs({ fromBlock: c.from, toBlock: c.to, topics: [TOPIC_EXECUTOR_EXCHANGE] }),
  ]));
  for (let j = 0; j < batch.length; j++) {
    sw2.push(...results[j * 2]);
    ex2.push(...results[j * 2 + 1]);
  }
}
console.log(`getLogs parallel(3): ${Date.now() - t}ms`);

// Time: ABI decode
t = Date.now();
const kyberTxs = new Set(swappedLogs.map(l => l.transactionHash));
for (const log of swappedLogs) {
  SWAPPED_ABI.parseLog({ topics: log.topics, data: log.data });
}
for (const log of exchangeLogs) {
  if (kyberTxs.has(log.transactionHash)) {
    EXECUTOR_EXCHANGE_ABI.parseLog({ topics: log.topics, data: log.data });
  }
}
console.log(`ABI decode ${swappedLogs.length + exchangeLogs.length} logs: ${Date.now() - t}ms`);

// Time: group by tx
t = Date.now();
const byTx = {};
for (const log of exchangeLogs) {
  if (!byTx[log.transactionHash]) byTx[log.transactionHash] = [];
  byTx[log.transactionHash].push(log);
}
console.log(`group ${exchangeLogs.length} logs by tx: ${Date.now() - t}ms`);

// Time: JSON.stringify
t = Date.now();
const lines = [];
for (const log of swappedLogs.slice(0, 1000)) {
  lines.push(JSON.stringify({ txHash: log.transactionHash, blockNumber: log.blockNumber }));
}
const output = lines.join('\n');
console.log(`JSON.stringify 1000 records: ${Date.now() - t}ms`);

// Time: formatUnits
t = Date.now();
for (let i = 0; i < 100000; i++) {
  ethers.formatUnits(BigInt('123456789012345678'), 18);
}
console.log(`formatUnits × 100K: ${Date.now() - t}ms`);
