import { config } from 'dotenv';
import { ethers } from 'ethers';

config({ path: './.env' });

const p = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);

const EXECUTOR = '0x8F10B468b06c6FD214B65F87778827F7D113f996';

// Check what the executor contract is
const code = await p.getCode(EXECUTOR);
console.log(`${EXECUTOR} code length: ${code.length} chars (is contract: ${code.length > 2})`);

// Look at a complex_0_pools tx to see ALL events
const txHash = '0xa8c01f7b30bf78be3e3a6b4869ee4756047c8b38353ea2fe2452432c4417eb94';
const receipt = await p.getTransactionReceipt(txHash);
const tx = await p.getTransaction(txHash);

console.log(`\n=== tx ${txHash.slice(0, 18)} ===`);
console.log(`to: ${tx.to}`);
console.log(`from: ${tx.from}`);
console.log(`total logs: ${receipt.logs.length}`);

const KNOWN_TOPICS = {
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef': 'Transfer',
  '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925': 'Approval',
  '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67': 'UniV3.Swap',
  '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822': 'UniV2.Swap',
  '0xddac40937f35385a34f721af292e5a83fc5b840f722bff57c2fc71adba708c48': 'KyberSwap.Exchange',
  '0xd6d4f5681c246c9f42c203e287975af1601f8df8035a9251f79aab5c8f09e2f8': 'KyberSwap.Swapped',
  '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1': 'UniV2.Sync',
  '0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140': 'Curve.TokenExchange',
  '0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72e18467c3c34cc98': 'Curve.TokenExchange256',
  '0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b': 'BalancerV2.Swap',
  '0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83': 'PSM.SellGem',
  '0xcd3829a3813dc3cdd7f6a14f6d7b2bac30585e30b552a1fae5174be9df234ba0': 'PSM.BuyGem',
};

console.log('\nAll events:');
for (const log of receipt.logs) {
  const name = KNOWN_TOPICS[log.topics[0]] || log.topics[0]?.slice(0, 18) + '..';
  console.log(`  [${log.index}] ${name.padEnd(25)} emitter=${log.address.slice(0, 12)}.. data=${log.data.slice(0, 22)}..`);
}

// Now look at a multi-hop tx
console.log('\n\n=== multi_hop_2_pools example ===');
const txHash2 = '0xe2d29a32cd447e4935757c50d18c2c81c6396c495c5874df4ad86a8df6a71a4a';
const receipt2 = await p.getTransactionReceipt(txHash2);
const tx2 = await p.getTransaction(txHash2);
console.log(`to: ${tx2.to}`);
console.log(`total logs: ${receipt2.logs.length}`);
for (const log of receipt2.logs) {
  const name = KNOWN_TOPICS[log.topics[0]] || log.topics[0]?.slice(0, 18) + '..';
  console.log(`  [${log.index}] ${name.padEnd(25)} emitter=${log.address.slice(0, 12)}.. data=${log.data.slice(0, 22)}..`);
}

// Now the parallel split
console.log('\n\n=== parallel_split_2_pools example ===');
const txHash3 = '0xdcc6f31f652c4541fbedf775f2041e96527d7c69e8bc22c4e53b43fa1e826ec7';
const receipt3 = await p.getTransactionReceipt(txHash3);
console.log(`total logs: ${receipt3.logs.length}`);
for (const log of receipt3.logs) {
  const name = KNOWN_TOPICS[log.topics[0]] || log.topics[0]?.slice(0, 18) + '..';
  console.log(`  [${log.index}] ${name.padEnd(25)} emitter=${log.address.slice(0, 12)}.. data=${log.data.slice(0, 22)}..`);
}
