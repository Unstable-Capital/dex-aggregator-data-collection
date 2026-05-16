import { config } from 'dotenv';
import { ethers } from 'ethers';

config({ path: './.env' });

const AUGUSTUS_V6 = '0x6a000f20005980200259b80c5102003040001068';
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);

// Compute selectors from our ABI to see if they match
const ABI_FUNCTIONS = [
  'function swapExactAmountIn(address executor, tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData)',
  'function swapExactAmountInPro(address executor, tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData)',
  'function swapExactAmountOut(address executor, tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData)',
  'function swapExactAmountInOnUniswapV2(tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary, bytes pools) uniData, uint256 partnerAndFee, bytes permit)',
  'function swapExactAmountInOnUniswapV3(tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary, bytes pools) uniData, uint256 partnerAndFee, bytes permit)',
  'function swapExactAmountInOnBalancerV2(tuple(uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, uint256 beneficiaryAndApproveFlag) balancerData, uint256 partnerAndFee, bytes permit, bytes data)',
  'function swapExactAmountInOnCurveV1(tuple(uint256 curveData, uint256 curveAssets, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV1Data, uint256 partnerAndFee, bytes permit)',
  'function swapExactAmountInOnCurveV2(tuple(uint256 curveData, uint256 i, uint256 j, address poolAddress, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV2Data, uint256 partnerAndFee, bytes permit)',
];

console.log('=== Computed selectors from dex-lib ABI ===');
const iface = new ethers.Interface(ABI_FUNCTIONS);
for (const fn of ABI_FUNCTIONS) {
  const name = fn.match(/function (\w+)/)[1];
  const fragment = iface.getFunction(name);
  console.log(`  ${fragment.selector}  ${name}`);
}

// Scan recent blocks for actual selectors sent to Augustus V6
console.log('\n=== Scanning for actual selectors on-chain ===');
const latest = await provider.getBlockNumber();
const selectorCounts = {};
const selectorExamples = {};
let totalTxs = 0;

for (let b = latest; b > latest - 3000 && totalTxs < 50; b--) {
  const block = await provider.getBlock(b, true);
  if (!block?.prefetchedTransactions) continue;

  for (const tx of block.prefetchedTransactions) {
    if (tx.to?.toLowerCase() === AUGUSTUS_V6 && tx.data?.length > 10) {
      const selector = tx.data.slice(0, 10);
      selectorCounts[selector] = (selectorCounts[selector] || 0) + 1;
      if (!selectorExamples[selector]) {
        selectorExamples[selector] = { hash: tx.hash, dataLen: tx.data.length, block: b };
      }
      totalTxs++;
    }
  }
}

console.log(`Found ${totalTxs} txs across selectors:\n`);
for (const [sel, count] of Object.entries(selectorCounts).sort((a, b) => b[1] - a[1])) {
  const example = selectorExamples[sel];
  const match = iface.getFunction(sel);
  console.log(`  ${sel}: ${count} txs ${match ? `→ ${match.name}` : '→ UNKNOWN'}`);
  console.log(`    example: ${example.hash} (${example.dataLen} bytes, block ${example.block})`);
}

// For the most common unknown selector, try to fetch the tx and look at the Etherscan verified ABI
console.log('\n=== Trying to decode with Etherscan-fetched ABI ===');
const etherscanKey = process.env.ETHERSCAN_API_KEY;
if (etherscanKey) {
  const resp = await fetch(`https://api.etherscan.io/api?module=contract&action=getabi&address=${AUGUSTUS_V6}&apikey=${etherscanKey}`);
  const data = await resp.json();
  if (data.status === '1') {
    const fullAbi = JSON.parse(data.result);
    const fullIface = new ethers.Interface(fullAbi);
    console.log('\nAll swap-related functions in verified ABI:');
    for (const fn of fullIface.fragments) {
      if (fn.type === 'function' && fn.name.toLowerCase().includes('swap')) {
        console.log(`  ${fn.selector}  ${fn.name}(${fn.inputs.map(i => `${i.type} ${i.name}`).join(', ')})`);
      }
    }

    // Try to decode each selector we found
    console.log('\n--- Decoding actual txs with verified ABI ---');
    for (const [sel, count] of Object.entries(selectorCounts).sort((a, b) => b[1] - a[1]).slice(0, 5)) {
      const example = selectorExamples[sel];
      const tx = await provider.getTransaction(example.hash);
      try {
        const decoded = fullIface.decodeFunctionData(sel, tx.data);
        const fn = fullIface.getFunction(sel);
        console.log(`\n${sel} → ${fn.name} (${count} txs) - DECODED OK`);
        for (let i = 0; i < fn.inputs.length && i < 3; i++) {
          const val = decoded[i];
          const inp = fn.inputs[i];
          if (typeof val === 'string' && val.startsWith('0x') && val.length === 42) {
            console.log(`  ${inp.name}: ${val}`);
          } else if (typeof val === 'bigint') {
            console.log(`  ${inp.name}: ${val.toString().slice(0, 30)}${val.toString().length > 30 ? '...' : ''}`);
          } else if (val && val.toArray) {
            // tuple
            console.log(`  ${inp.name}: [tuple with ${val.length} fields]`);
          } else {
            console.log(`  ${inp.name}: ${String(val).slice(0, 60)}`);
          }
        }
      } catch (e) {
        console.log(`\n${sel} (${count} txs) - DECODE FAILED: ${e.message.slice(0, 100)}`);
      }
    }
  }
} else {
  console.log('No ETHERSCAN_API_KEY in .env - skipping Etherscan ABI fetch');
  console.log('Trying manual decode of first unknown selector...');

  // Manual decode: parse raw calldata
  for (const [sel] of Object.entries(selectorCounts).slice(0, 1)) {
    const tx = await provider.getTransaction(selectorExamples[sel].hash);
    const raw = tx.data.slice(10); // strip selector
    const words = [];
    for (let i = 0; i < raw.length; i += 64) {
      words.push(raw.slice(i, i + 64));
    }
    console.log(`\n${sel} raw calldata (${words.length} words):`);
    for (let i = 0; i < Math.min(words.length, 15); i++) {
      const w = words[i];
      const asInt = BigInt('0x' + w);
      const maybeAddr = '0x' + w.slice(24);
      const isAddr = asInt < 2n ** 160n && asInt > 0n && w.slice(0, 24) === '000000000000000000000000';
      console.log(`  [${i.toString().padStart(2)}] 0x${w} ${isAddr ? `addr=${maybeAddr}` : `uint=${asInt}`}`);
    }
  }
}
