import { config } from 'dotenv';
import { ethers } from 'ethers';

config({ path: './.env' });

const TOPIC_SWAPPED = '0xd6d4f5681c246c9f42c203e287975af1601f8df8035a9251f79aab5c8f09e2f8';
const TOPIC_EXECUTOR_EXCHANGE = '0xa6fee24309b1d83d9ec7b9e4dbb73c6f882746efbfb26db7b7d9e9f2fb6dc95a';
const ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';

const provider = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);

// Binary search for when Exchange events started appearing
// We know: Jan 2025 = no events, Jan 2026 = events
// Search monthly

const dates = [
  '2025-01-01', '2025-02-01', '2025-03-01', '2025-04-01',
  '2025-05-01', '2025-06-01', '2025-07-01', '2025-08-01',
  '2025-09-01', '2025-10-01', '2025-11-01', '2025-12-01',
  '2026-01-01',
];

async function getBlockAt(dateStr) {
  const target = Math.floor(new Date(dateStr + 'T00:00:00Z').getTime() / 1000);
  const latest = await provider.getBlockNumber();
  const latestBlock = await provider.getBlock(latest);
  const diff = latestBlock.timestamp - target;
  return Math.max(1, latest - Math.ceil(diff / 12));
}

for (const date of dates) {
  const block = await getBlockAt(date);
  // Check 1000 blocks from that point
  const swapped = await provider.getLogs({
    address: ROUTER,
    fromBlock: block, toBlock: block + 1000,
    topics: [TOPIC_SWAPPED],
  });
  const exchange = await provider.getLogs({
    fromBlock: block, toBlock: block + 1000,
    topics: [TOPIC_EXECUTOR_EXCHANGE],
  });
  console.log(`${date} block ~${block}: ${swapped.length} Swapped, ${exchange.length} Exchange`);

  // If we find the transition, also check what events a Swapped tx actually has
  if (swapped.length > 0 && exchange.length === 0) {
    const receipt = await provider.getTransactionReceipt(swapped[0].transactionHash);
    const topics = new Set(receipt.logs.map(l => l.topics[0]));
    const emitters = new Set(receipt.logs.map(l => l.address));
    console.log(`  sample tx ${swapped[0].transactionHash.slice(0, 18)}: ${receipt.logs.length} logs, ${topics.size} unique topics`);
    // Look for any Exchange-like events
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== ROUTER.toLowerCase() &&
          log.topics[0] !== '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' &&
          log.topics[0] !== '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925' &&
          log.topics[0] !== '0xd6d4f5681c246c9f42c203e287975af1601f8df8035a9251f79aab5c8f09e2f8' &&
          log.topics[0] !== '0xddac40937f35385a34f721af292e5a83fc5b840f722bff57c2fc71adba708c48' &&
          log.topics[0] !== '0x095e66fa4dd6a6f7b43fb8444a7bd0edb870508c7abf639bc216efb0bcff9779' &&
          log.topics[0] !== '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67' &&
          log.topics[0] !== '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822' &&
          log.topics[0] !== '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1') {
        console.log(`  unknown event: topic=${log.topics[0]?.slice(0, 18)}.. emitter=${log.address.slice(0, 14)}.. data=${log.data.length}bytes`);
      }
    }
  }
}
