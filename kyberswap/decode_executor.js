import { config } from 'dotenv';
import { ethers } from 'ethers';

config({ path: './.env' });

const p = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);

// Decode the executor's per-hop event
const txHash = '0xe2d29a32cd447e4935757c50d18c2c81c6396c495c5874df4ad86a8df6a71a4a';
const receipt = await p.getTransactionReceipt(txHash);

const EXECUTOR = '0x8F10B468b06c6FD214B65F87778827F7D113f996';
const EXECUTOR_TOPIC = '0xa6fee24309b1d83d'; // partial

console.log('=== Executor events from multi-hop tx ===');
for (const log of receipt.logs) {
  if (log.address.toLowerCase() === EXECUTOR.toLowerCase()) {
    console.log(`\n[${log.index}] EXECUTOR EVENT`);
    console.log(`  topic0: ${log.topics[0]}`);
    console.log(`  topics count: ${log.topics.length}`);
    for (let t = 0; t < log.topics.length; t++) {
      console.log(`  topic${t}: ${log.topics[t]}`);
    }
    console.log(`  data length: ${(log.data.length - 2) / 2} bytes`);
    console.log(`  data: ${log.data}`);

    // Try decoding as ABI-encoded data
    const data = log.data;
    const numWords = (data.length - 2) / 64;
    console.log(`  words: ${numWords}`);
    for (let w = 0; w < numWords; w++) {
      const word = data.slice(2 + w * 64, 2 + (w + 1) * 64);
      const asInt = BigInt('0x' + word);
      const maybeAddr = '0x' + word.slice(24);
      console.log(`    [${w}] 0x${word} = ${asInt}${asInt < 2n ** 160n && asInt > 0n ? ` (addr? ${maybeAddr})` : ''}`);
    }
  }
}

// Also check the complex_0_pools tx - what pool is at 0x9C9fd34850
console.log('\n\n=== complex_0_pools tx events ===');
const txHash2 = '0xa8c01f7b30bf78be3e3a6b4869ee4756047c8b38353ea2fe2452432c4417eb94';
const receipt2 = await p.getTransactionReceipt(txHash2);
for (const log of receipt2.logs) {
  if (log.address.toLowerCase() !== '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'.toLowerCase() &&
      log.address.toLowerCase() !== '0xdac17f958d2ee523a2206206994597c13d831ec7'.toLowerCase()) {
    console.log(`\n[${log.index}] emitter=${log.address}`);
    console.log(`  topic0: ${log.topics[0]}`);
    console.log(`  data length: ${(log.data.length - 2) / 2} bytes`);
    if (log.address.toLowerCase() === EXECUTOR.toLowerCase()) {
      const data = log.data;
      const numWords = (data.length - 2) / 64;
      for (let w = 0; w < numWords; w++) {
        const word = data.slice(2 + w * 64, 2 + (w + 1) * 64);
        const asInt = BigInt('0x' + word);
        console.log(`    [${w}] 0x${word} = ${asInt}`);
      }
    }
  }
}

// Look up 0x9C9fd34850 on chain
const unknownPool = '0x9C9fd34850E38fC324C5AC2c8aD587Ad5b93172E';
console.log(`\n\nUnknown pool ${unknownPool}:`);
try {
  const c = new ethers.Contract(unknownPool, [
    'function name() view returns (string)',
    'function symbol() view returns (string)',
  ], p);
  const [name, symbol] = await Promise.all([c.name().catch(() => 'N/A'), c.symbol().catch(() => 'N/A')]);
  console.log(`  name: ${name}, symbol: ${symbol}`);
} catch {}

// Check topic hash via 4byte-style lookup
console.log('\n\n=== Lookup unknown topic hashes ===');
const topics = [
  '0xcd8b75a7fb6cb82a',
  '0xa6fee24309b1d83d',
];
// Print full topic from the actual logs
for (const log of receipt2.logs) {
  if (log.topics[0]?.startsWith('0xcd8b75a7')) {
    console.log('Curve-like event topic:', log.topics[0]);
    console.log('  emitter:', log.address);
    console.log('  data:', log.data.slice(0, 130) + '..');
  }
}
for (const log of receipt.logs) {
  if (log.topics[0]?.startsWith('0xa6fee243')) {
    console.log('Executor hop event topic:', log.topics[0]);
    break;
  }
}
